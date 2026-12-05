import {
  VALID_MODULE_IDENT_REGEX,
  detectAnyPreviewGuardFlag,
  detectMakerWorldEntryModules,
  detectPreviewGuardFlag,
  formatOpenScadError,
  hasSyntaxError,
  isEmptyTopLevelObject,
} from './scad-source.js';

/**
 * Cliente do Worker OpenSCAD do Host (`ToolHostContext.openscadWorkerUrl`).
 *
 * Cada ferramenta cria a PRÓPRIA instância do Worker: cancelar ou estourar o tempo encerra só esse
 * Worker, sem afetar o singleton usado pelos modelos .scad enviados por usuários (plano §3.3).
 * Um job por vez; jobs cancelados na fila nem chegam ao Worker. O WASM (GPL-2.0) não é empacotado
 * aqui: é carregado em runtime pelo Worker do Host, como já acontece no imprime-ai-ui.
 */

export interface OpenScadVirtualFile {
  path: string;
  data: Uint8Array | ArrayBuffer | string;
}

export interface OpenScadWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: (event: never) => void): void;
  terminate(): void;
}

export interface OpenScadClientOptions {
  workerUrl: string;
  /** Pasta com LiberationSans-*.ttf (ToolHostContext.fontsBaseUrl). Sem ela, text() não tem fontes. */
  fontsBaseUrl?: string;
  /** Tempo máximo de cada execução do OpenSCAD, contado do início da execução. Padrão: 120 s. */
  timeoutMs?: number;
  workerFactory?: (url: string) => OpenScadWorkerLike;
  fetchImpl?: (url: string) => Promise<Response>;
}

export interface OpenScadCompileOptions {
  entryModule?: string | null;
  virtualFiles?: readonly OpenScadVirtualFile[];
  signal?: AbortSignal;
}

interface LoadedFont {
  filename: string;
  bytes: Uint8Array;
}

interface AttemptResult {
  outputBytes: Uint8Array | null;
  exitCode: number;
  stderrLines: string[];
  thrownError?: unknown;
}

interface WorkerReply {
  id: number;
  outputBuffer: ArrayBuffer | null;
  exitCode: number;
  stderrLines: string[];
  errorMessage?: string;
}

const BUNDLED_FONT_FILES = [
  'LiberationSans-Regular.ttf',
  'LiberationSans-Bold.ttf',
  'LiberationSans-Italic.ttf',
  'LiberationSans-BoldItalic.ttf',
] as const;

export const OPENSCAD_DEFAULT_TIMEOUT_MS = 120_000;

export function createOpenScadAbortError(): Error {
  const err = new Error('Compilação cancelada.');
  err.name = 'AbortError';
  return err;
}

function isValidFontBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const [b0, b1, b2, b3] = bytes;
  return (
    (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) ||
    (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) ||
    (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) ||
    (b0 === 0x74 && b1 === 0x74 && b2 === 0x63 && b3 === 0x66)
  );
}

/** Valida caminhos de arquivos virtuais montados sob /assets/ (mesma regra do imprime-ai-ui). */
export function normalizeVirtualFilePath(rawPath: string): string {
  const normalized = (rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const withoutAssetsPrefix = normalized.startsWith('assets/') ? normalized.slice('assets/'.length) : normalized;
  const segments = withoutAssetsPrefix.split('/').filter(Boolean);
  if (segments.length === 0) throw new Error('O caminho do arquivo virtual OpenSCAD não pode estar vazio.');
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.includes('\0') || /[<>:"|?*]/.test(segment)) {
      throw new Error(`Caminho inválido para arquivo virtual OpenSCAD: "${rawPath}".`);
    }
  }
  return segments.join('/');
}

function serializeVirtualFiles(files?: readonly OpenScadVirtualFile[]): Array<{ path: string; bytes: Uint8Array }> {
  if (!files || files.length === 0) return [];
  const encoder = new TextEncoder();
  return files.map((entry) => {
    const path = normalizeVirtualFilePath(entry.path);
    const bytes =
      typeof entry.data === 'string'
        ? encoder.encode(entry.data)
        : entry.data instanceof Uint8Array
          ? new Uint8Array(entry.data)
          : new Uint8Array(entry.data.slice(0));
    return { path, bytes };
  });
}

export class OpenScadClient {
  readonly #opts: Required<Pick<OpenScadClientOptions, 'workerUrl' | 'timeoutMs'>> & OpenScadClientOptions;
  #worker: OpenScadWorkerLike | null = null;
  #nextId = 1;
  #pending = new Map<number, { resolve: (r: AttemptResult) => void; reject: (e: unknown) => void }>();
  #queue: Promise<unknown> = Promise.resolve();
  #fonts: Promise<LoadedFont[]> | null = null;
  #disposed = false;

  constructor(options: OpenScadClientOptions) {
    if (!options.workerUrl) throw new Error('OpenSCAD indisponível: o Host não informou openscadWorkerUrl.');
    this.#opts = { timeoutMs: OPENSCAD_DEFAULT_TIMEOUT_MS, ...options };
  }

  /** Quantas instâncias de Worker existem agora (0 ou 1). Útil em testes. */
  get hasWorker(): boolean {
    return this.#worker !== null;
  }

  /** Compila para OFF colorido (mesma estratégia do imprime-ai-ui: Manifold → CGAL, flags de preview, mw_*). */
  compileToOff(
    scadCode: string,
    options: OpenScadCompileOptions = {},
  ): Promise<{ buffer: ArrayBuffer; resolvedEntryModule: string | null }> {
    const run = async () => {
      if (this.#disposed) throw new Error('Cliente OpenSCAD encerrado.');
      if (options.signal?.aborted) throw createOpenScadAbortError();
      const { outputBytes, resolvedEntryModule } = await this.#compileInternal(scadCode, options);
      const buffer = outputBytes.buffer.slice(
        outputBytes.byteOffset,
        outputBytes.byteOffset + outputBytes.byteLength,
      ) as ArrayBuffer;
      return { buffer, resolvedEntryModule };
    };
    // Fila: um job por vez. Falha de um job não trava os seguintes.
    const job = this.#queue.then(run, run);
    this.#queue = job.catch(() => undefined);
    return job;
  }

  /** Encerra o Worker e rejeita o que estiver pendente. */
  dispose(): void {
    this.#disposed = true;
    this.#kill(new Error('Cliente OpenSCAD encerrado.'));
  }

  #kill(reason: unknown): void {
    this.#worker?.terminate();
    this.#worker = null;
    for (const pending of this.#pending.values()) pending.reject(reason);
    this.#pending.clear();
  }

  #ensureWorker(): OpenScadWorkerLike {
    if (this.#worker) return this.#worker;
    const factory =
      this.#opts.workerFactory ??
      ((url: string) => new Worker(url, { type: 'module', name: 'openscad-wasm-tool' }) as unknown as OpenScadWorkerLike);
    const worker = factory(this.#opts.workerUrl);
    worker.addEventListener('message', ((event: MessageEvent<WorkerReply>) => {
      const data = event.data;
      if (!data || typeof data.id !== 'number') return;
      const pending = this.#pending.get(data.id);
      if (!pending) return; // resposta tardia de requisição cancelada
      this.#pending.delete(data.id);
      pending.resolve({
        outputBytes: data.outputBuffer ? new Uint8Array(data.outputBuffer) : null,
        exitCode: typeof data.exitCode === 'number' ? data.exitCode : 1,
        stderrLines: Array.isArray(data.stderrLines) ? data.stderrLines : [],
        thrownError: data.errorMessage ? new Error(data.errorMessage) : undefined,
      });
    }) as (event: never) => void);
    worker.addEventListener('error', ((event: ErrorEvent) => {
      event.preventDefault?.();
      const detail = event.message?.trim();
      if (this.#worker === worker) {
        this.#kill(new Error(detail ? `Falha no Web Worker do OpenSCAD: ${detail}` : 'Falha ao executar o Web Worker isolado do OpenSCAD.'));
      }
    }) as (event: never) => void);
    worker.addEventListener('messageerror', (() => {
      if (this.#worker === worker) this.#kill(new Error('Resposta inválida do Web Worker do OpenSCAD.'));
    }) as (event: never) => void);
    this.#worker = worker;
    return worker;
  }

  async #loadFonts(): Promise<LoadedFont[]> {
    const base = this.#opts.fontsBaseUrl;
    if (!base) return [];
    if (!this.#fonts) {
      const fetchImpl = this.#opts.fetchImpl ?? ((url: string) => fetch(url));
      const root = base.replace(/\/?$/, '/');
      this.#fonts = Promise.all(
        BUNDLED_FONT_FILES.map(async (filename): Promise<LoadedFont | null> => {
          try {
            const response = await fetchImpl(`${root}${filename}`);
            if (!response.ok) return null;
            if ((response.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) return null;
            const bytes = new Uint8Array(await response.arrayBuffer());
            return isValidFontBytes(bytes) ? { filename, bytes } : null;
          } catch {
            return null;
          }
        }),
      ).then((entries) => {
        const loaded = entries.filter((e): e is LoadedFont => e !== null);
        if (loaded.length === 0) this.#fonts = null;
        return loaded;
      });
    }
    return await this.#fonts;
  }

  #runOnce(
    scadCode: string,
    fonts: LoadedFont[],
    backend: 'Manifold' | 'CGAL',
    extraArgs: string[],
    virtualFiles: Array<{ path: string; bytes: Uint8Array }>,
    signal?: AbortSignal,
  ): Promise<AttemptResult> {
    if (signal?.aborted) return Promise.reject(createOpenScadAbortError());
    const worker = this.#ensureWorker();
    const id = this.#nextId++;
    return new Promise<AttemptResult>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      // Cancelar ou estourar o tempo encerra só o Worker desta ferramenta; o próximo job cria outro.
      const onAbort = () => {
        cleanup();
        this.#pending.delete(id);
        if (this.#worker === worker) this.#kill(createOpenScadAbortError());
        reject(createOpenScadAbortError());
      };
      const timer = setTimeout(() => {
        cleanup();
        this.#pending.delete(id);
        const err = new Error(`Tempo limite de ${Math.round(this.#opts.timeoutMs / 1000)} s do OpenSCAD excedido.`);
        if (this.#worker === worker) this.#kill(err);
        reject(err);
      }, this.#opts.timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (r) => {
          cleanup();
          resolve(r);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      try {
        worker.postMessage({ id, scadCode, fonts, backend, outputFormat: 'off', extraArgs, virtualFiles });
      } catch (err) {
        cleanup();
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  async #runWithBackendFallback(
    scadCode: string,
    fonts: LoadedFont[],
    extraArgs: string[],
    virtualFiles: Array<{ path: string; bytes: Uint8Array }>,
    signal?: AbortSignal,
  ): Promise<AttemptResult> {
    const manifold = await this.#runOnce(scadCode, fonts, 'Manifold', extraArgs, virtualFiles, signal);
    if (manifold.outputBytes && manifold.outputBytes.byteLength > 0) return manifold;
    if (
      !isEmptyTopLevelObject(manifold.outputBytes, manifold.exitCode, manifold.stderrLines) &&
      !hasSyntaxError(manifold.stderrLines)
    ) {
      return await this.#runOnce(scadCode, fonts, 'CGAL', extraArgs, virtualFiles, signal);
    }
    return manifold;
  }

  async #compileInternal(
    scadCode: string,
    options: OpenScadCompileOptions,
  ): Promise<{ outputBytes: Uint8Array; resolvedEntryModule: string | null }> {
    const trimmed = (scadCode || '').trim();
    if (!trimmed) throw new Error('O código OpenSCAD está vazio.');
    const files = serializeVirtualFiles(options.virtualFiles);
    const fonts = await this.#loadFonts();
    const signal = options.signal;

    const requestedEntry = options.entryModule?.trim() || null;
    if (requestedEntry && VALID_MODULE_IDENT_REGEX.test(requestedEntry)) {
      const anyPreviewFlag = detectAnyPreviewGuardFlag(trimmed);
      const extraArgs = anyPreviewFlag ? ['-D', `${anyPreviewFlag}=false`] : [];
      const attempt = await this.#runWithBackendFallback(`${trimmed}\n\n${requestedEntry}();\n`, fonts, extraArgs, files, signal);
      if (!attempt.outputBytes || attempt.outputBytes.byteLength === 0) {
        throw new Error(formatOpenScadError(attempt.stderrLines, attempt.thrownError));
      }
      return { outputBytes: attempt.outputBytes, resolvedEntryModule: requestedEntry };
    }

    let resolvedEntryModule: string | null = null;
    let attempt = await this.#runWithBackendFallback(trimmed, fonts, [], files, signal);
    if (
      (!attempt.outputBytes || attempt.outputBytes.byteLength === 0) &&
      isEmptyTopLevelObject(attempt.outputBytes, attempt.exitCode, attempt.stderrLines)
    ) {
      const previewFlag = detectPreviewGuardFlag(trimmed);
      if (previewFlag) {
        attempt = await this.#runWithBackendFallback(trimmed, fonts, ['-D', `${previewFlag}=true`], files, signal);
      }
      if (!attempt.outputBytes || attempt.outputBytes.byteLength === 0) {
        for (const modName of detectMakerWorldEntryModules(trimmed)) {
          const entryAttempt = await this.#runWithBackendFallback(`${trimmed}\n\n${modName}();\n`, fonts, [], files, signal);
          attempt = entryAttempt;
          if (entryAttempt.outputBytes && entryAttempt.outputBytes.byteLength > 0) {
            resolvedEntryModule = modName;
            break;
          }
        }
      }
    }
    if (!attempt.outputBytes || attempt.outputBytes.byteLength === 0) {
      throw new Error(formatOpenScadError(attempt.stderrLines, attempt.thrownError));
    }
    return { outputBytes: attempt.outputBytes, resolvedEntryModule };
  }
}
