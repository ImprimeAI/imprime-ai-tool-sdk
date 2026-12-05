import {
  PROTOCOL_VERSION,
  TOOL_CHANNEL,
  isHostToEmbedMessage,
  type EmbedToHostMessage,
  type GenerationMode,
  type ToolErrorCode,
  type ToolExportPayloadV1,
  type ToolHostContext,
} from '@imprimeai/tool-protocol';
import { isAbortError } from './define.js';

/** Subconjunto de `window` usado pela ponte (permite testar sem navegador). */
export interface EmbedBridgeWindow {
  parent: { postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void };
  location: { origin: string };
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface ToolEmbedBridgeOptions {
  toolId: string;
  /**
   * Origem esperada do Host. Padrão: a própria origem (o app é servido em /tools-runtime/ no mesmo
   * origin). Um origin dedicado no futuro só muda este valor, não o protocolo.
   */
  hostOrigin?: string;
  /** Chamado uma vez no `init` (aplicar idioma/tema, preparar runtimes). Exceção → init-failed. */
  onInit: (context: ToolHostContext) => void | Promise<void>;
  /** Devolve o resultado para o estado atual do app (regerando se necessário). */
  onGenerate: (mode: GenerationMode, signal: AbortSignal) => Promise<ToolExportPayloadV1>;
  /** Troca de idioma/tema no Host. */
  onContext?: (context: ToolHostContext) => void;
  onDispose?: () => void;
  win?: EmbedBridgeWindow;
}

export interface ToolEmbedBridge {
  /** Contexto recebido no init (null antes do handshake). */
  readonly context: ToolHostContext | null;
  /** Envia ao Host um resultado gerado por iniciativa do app (o Host mostra no visualizador 3D). */
  publishPreview(output: ToolExportPayloadV1): void;
  /** Estado para o Host (spinner, botões de export e mensagem de erro no visualizador). */
  setState(busy: boolean, error?: string | null): void;
  stop(): void;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return typeof err === 'string' ? err : 'Falha desconhecida na ferramenta.';
}

/**
 * Liga um app `embed-app` ao protocolo `imprimeai:tool:v1`.
 *
 * Mensagens só são aceitas da janela pai e da origem esperada; as respostas vão com
 * targetOrigin explícito. Os buffers seguem por cópia (structured clone), porque o app
 * continua usando o próprio resultado (cache e exportações seguintes).
 */
export function createToolEmbedBridge(options: ToolEmbedBridgeOptions): ToolEmbedBridge {
  const win = options.win ?? (globalThis as unknown as EmbedBridgeWindow);
  const hostOrigin = options.hostOrigin ?? win.location.origin;
  let context: ToolHostContext | null = null;
  let initPromise: Promise<void> | null = null;
  let stopped = false;
  const running = new Map<number, AbortController>();

  const post = (message: EmbedToHostMessage) => {
    if (!stopped) win.parent.postMessage(message, hostOrigin);
  };
  const postError = (requestId: number | null, code: ToolErrorCode, message: string) =>
    post({ channel: TOOL_CHANNEL, type: 'error', requestId, code, message });

  const listener = (event: MessageEvent) => {
    if (event.source !== (win.parent as unknown) || event.origin !== hostOrigin) return;
    const msg: unknown = event.data;
    if (!isHostToEmbedMessage(msg)) return;

    switch (msg.type) {
      case 'init': {
        // O Host reenvia o init até receber `ready`: responder de novo é inofensivo.
        if (context) {
          post({ channel: TOOL_CHANNEL, type: 'ready', toolId: options.toolId, protocolVersion: PROTOCOL_VERSION });
          return;
        }
        if (initPromise) return;
        const received = msg.context;
        initPromise = Promise.resolve()
          .then(() => options.onInit(received))
          .then(
            () => {
              context = received;
              post({ channel: TOOL_CHANNEL, type: 'ready', toolId: options.toolId, protocolVersion: PROTOCOL_VERSION });
            },
            (err: unknown) => {
              initPromise = null;
              postError(null, 'init-failed', errorMessage(err));
            },
          );
        return;
      }

      case 'set-context': {
        if (!context) return;
        context = { ...context, locale: msg.locale, theme: msg.theme };
        options.onContext?.(context);
        return;
      }

      case 'generate': {
        const { requestId, mode } = msg;
        if (!context) {
          postError(requestId, 'not-ready', 'Ferramenta ainda não inicializada.');
          return;
        }
        const controller = new AbortController();
        running.set(requestId, controller);
        void options
          .onGenerate(mode, controller.signal)
          .then(
            (output) => {
              if (controller.signal.aborted) postError(requestId, 'aborted', 'Geração cancelada.');
              else post({ channel: TOOL_CHANNEL, type: 'result', requestId, output });
            },
            (err: unknown) => {
              if (controller.signal.aborted || isAbortError(err)) postError(requestId, 'aborted', 'Geração cancelada.');
              else postError(requestId, 'generation-failed', errorMessage(err));
            },
          )
          .finally(() => running.delete(requestId));
        return;
      }

      case 'cancel': {
        running.get(msg.requestId)?.abort();
        return;
      }

      case 'dispose': {
        for (const controller of running.values()) controller.abort();
        running.clear();
        options.onDispose?.();
        stop();
        return;
      }
    }
  };

  function stop() {
    stopped = true;
    win.removeEventListener('message', listener);
  }

  win.addEventListener('message', listener);

  return {
    get context() {
      return context;
    },
    publishPreview(output) {
      if (context) post({ channel: TOOL_CHANNEL, type: 'preview', output });
    },
    setState(busy, error = null) {
      if (context) post({ channel: TOOL_CHANNEL, type: 'state', busy, error });
    },
    stop,
  };
}
