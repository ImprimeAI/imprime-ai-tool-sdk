import type {
  ToolExportPayloadV1,
  ToolFieldSchema,
  ToolHostContext,
  ToolParamValues,
  ToolPreset,
} from './types.js';

export const TOOL_CHANNEL = 'imprimeai:tool:v1' as const;
export type ToolChannel = typeof TOOL_CHANNEL;

export type GenerationMode = 'preview' | 'export';

export type ToolErrorCode =
  | 'aborted'
  | 'init-failed'
  | 'invalid-message'
  | 'generation-failed'
  | 'not-ready';

// ---------------------------------------------------------------------------
// parametric-module: Host -> Worker
// ---------------------------------------------------------------------------

export type HostToWorkerMessage =
  | { channel: ToolChannel; type: 'init'; context: ToolHostContext }
  | {
      channel: ToolChannel;
      type: 'generate';
      requestId: number;
      mode: GenerationMode;
      values: ToolParamValues;
    }
  | { channel: ToolChannel; type: 'cancel'; requestId: number }
  | { channel: ToolChannel; type: 'dispose' };

// ---------------------------------------------------------------------------
// parametric-module: Worker -> Host
// ---------------------------------------------------------------------------

export type WorkerToHostMessage =
  | {
      channel: ToolChannel;
      type: 'ready';
      toolId: string;
      protocolVersion: string;
      schema: readonly ToolFieldSchema[];
      presets: readonly ToolPreset[];
      defaultPresetId?: string;
    }
  | {
      channel: ToolChannel;
      type: 'progress';
      requestId: number;
      percent?: number;
      stage?: string;
    }
  | { channel: ToolChannel; type: 'result'; requestId: number; output: ToolExportPayloadV1 }
  | {
      channel: ToolChannel;
      type: 'error';
      /** null quando o erro não pertence a uma geração (ex.: falha no init). */
      requestId: number | null;
      code: ToolErrorCode;
      message: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Valida estruturalmente uma mensagem recebida pelo Worker. */
export function isHostToWorkerMessage(value: unknown): value is HostToWorkerMessage {
  if (!isRecord(value) || value.channel !== TOOL_CHANNEL) return false;
  switch (value.type) {
    case 'init':
      return isRecord(value.context);
    case 'generate':
      return (
        isRequestId(value.requestId) &&
        (value.mode === 'preview' || value.mode === 'export') &&
        isRecord(value.values)
      );
    case 'cancel':
      return isRequestId(value.requestId);
    case 'dispose':
      return true;
    default:
      return false;
  }
}

/**
 * Valida estruturalmente uma mensagem recebida pelo Host.
 * O conteúdo de `output` deve ser checado em seguida com validateExportPayload.
 */
export function isWorkerToHostMessage(value: unknown): value is WorkerToHostMessage {
  if (!isRecord(value) || value.channel !== TOOL_CHANNEL) return false;
  switch (value.type) {
    case 'ready':
      return (
        typeof value.toolId === 'string' &&
        typeof value.protocolVersion === 'string' &&
        Array.isArray(value.schema) &&
        Array.isArray(value.presets)
      );
    case 'progress':
      return (
        isRequestId(value.requestId) &&
        (value.percent === undefined ||
          (typeof value.percent === 'number' && value.percent >= 0 && value.percent <= 100))
      );
    case 'result':
      return isRequestId(value.requestId) && isRecord(value.output);
    case 'error':
      return (
        (value.requestId === null || isRequestId(value.requestId)) &&
        typeof value.code === 'string' &&
        typeof value.message === 'string'
      );
    default:
      return false;
  }
}
