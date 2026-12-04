import {
  PROTOCOL_VERSION,
  TOOL_CHANNEL,
  isHostToWorkerMessage,
  type ToolErrorCode,
  type ToolExportPayloadV1,
  type ToolHostContext,
  type WorkerToHostMessage,
} from '@imprimeai/tool-protocol';
import { isAbortError, type ParametricToolDefinition } from './define.js';

/** Subconjunto do escopo de Worker usado pelo runtime (facilita testes sem Worker real). */
export interface ToolWorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close?: () => void;
}

/** Buffers das placas vão na transfer list (zero-copy); duplicatas são removidas. */
export function collectTransferables(output: ToolExportPayloadV1): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  for (const plate of output.plates) {
    for (const buf of [plate.stlBuffer, plate.threeMfBuffer, plate.previewBuffer]) {
      if (buf instanceof ArrayBuffer && buf.byteLength > 0) seen.add(buf);
    }
  }
  return [...seen];
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return typeof err === 'string' ? err : 'Falha desconhecida na ferramenta.';
}

export interface ParametricWorkerHandle {
  /** Remove o listener (usado em testes). */
  stop(): void;
}

/**
 * Liga uma ferramenta ao protocolo `imprimeai:tool:v1` dentro de um Web Worker.
 *
 * Uso no entrypoint da ferramenta (worker.ts):
 *   runParametricToolWorker(keychainsTool);
 */
export function runParametricToolWorker(
  tool: ParametricToolDefinition,
  scope: ToolWorkerScope = globalThis as unknown as ToolWorkerScope,
): ParametricWorkerHandle {
  let host: ToolHostContext | null = null;
  let initPromise: Promise<void> | null = null;
  const running = new Map<number, AbortController>();

  const post = (message: WorkerToHostMessage, transfer?: Transferable[]) => {
    scope.postMessage(message, transfer ?? []);
  };
  const postError = (requestId: number | null, code: ToolErrorCode, message: string) => {
    post({ channel: TOOL_CHANNEL, type: 'error', requestId, code, message });
  };

  const listener = (event: { data: unknown }) => {
    const msg = event.data;
    if (!isHostToWorkerMessage(msg)) {
      postError(null, 'invalid-message', 'Mensagem do Host inválida.');
      return;
    }

    switch (msg.type) {
      case 'init': {
        if (initPromise) return; // init é idempotente
        const context = msg.context;
        // .then() garante que exceções síncronas do setup também virem init-failed.
        initPromise = Promise.resolve().then(() => tool.setup?.(context)).then(
          () => {
            host = context;
            post({
              channel: TOOL_CHANNEL,
              type: 'ready',
              toolId: tool.id,
              protocolVersion: PROTOCOL_VERSION,
              schema: tool.schema,
              presets: tool.presets ?? [],
              ...(tool.defaultPresetId ? { defaultPresetId: tool.defaultPresetId } : {}),
            });
          },
          (err: unknown) => {
            initPromise = null;
            postError(null, 'init-failed', errorMessage(err));
          },
        );
        return;
      }

      case 'generate': {
        const { requestId, mode, values } = msg;
        if (!host && !initPromise) {
          postError(requestId, 'not-ready', 'Ferramenta ainda não inicializada.');
          return;
        }
        // Registrado antes de aguardar o init, para que um cancel enviado nesse intervalo funcione.
        const controller = new AbortController();
        running.set(requestId, controller);
        const reportProgress = (percent: number, stage?: string) => {
          if (controller.signal.aborted) return;
          const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
          post({
            channel: TOOL_CHANNEL,
            type: 'progress',
            requestId,
            percent: clamped,
            ...(stage ? { stage } : {}),
          });
        };
        void (async () => {
          try {
            // Requisições que chegam durante o init aguardam o setup terminar.
            if (!host) await initPromise;
            if (!host) {
              postError(requestId, 'not-ready', 'Falha na inicialização da ferramenta.');
              return;
            }
            if (controller.signal.aborted) {
              postError(requestId, 'aborted', 'Geração cancelada.');
              return;
            }
            const context = { signal: controller.signal, mode, host, reportProgress };
            const output = await tool.generate(values, context);
            if (controller.signal.aborted) {
              postError(requestId, 'aborted', 'Geração cancelada.');
              return;
            }
            post({ channel: TOOL_CHANNEL, type: 'result', requestId, output }, collectTransferables(output));
          } catch (err) {
            if (controller.signal.aborted || isAbortError(err)) {
              postError(requestId, 'aborted', 'Geração cancelada.');
            } else {
              postError(requestId, 'generation-failed', errorMessage(err));
            }
          } finally {
            running.delete(requestId);
          }
        })();
        return;
      }

      case 'cancel': {
        running.get(msg.requestId)?.abort();
        return;
      }

      case 'dispose': {
        for (const controller of running.values()) controller.abort();
        running.clear();
        scope.removeEventListener('message', listener);
        scope.close?.();
        return;
      }
    }
  };

  scope.addEventListener('message', listener);
  return { stop: () => scope.removeEventListener('message', listener) };
}
