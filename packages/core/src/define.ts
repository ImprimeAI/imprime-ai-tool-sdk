import {
  validateFieldSchema,
  isValidToolId,
  type GenerationMode,
  type ToolExportPayloadV1,
  type ToolFieldSchema,
  type ToolHostContext,
  type ToolParamValues,
  type ToolPreset,
} from '@imprimeai/tool-protocol';

export interface ToolGenerationContext {
  signal: AbortSignal;
  mode: GenerationMode;
  /** Contexto enviado pelo Host no init (locale, tema, mesa, fontes). */
  host: ToolHostContext;
  /** Progresso opcional (0–100). Ignorado se a ferramenta não declarar capabilities.progress. */
  reportProgress: (percent: number, stage?: string) => void;
}

export interface ParametricToolDefinition {
  id: string;
  schema: readonly ToolFieldSchema[];
  presets?: readonly ToolPreset[];
  defaultPresetId?: string;
  /** Executado uma vez no init (ex.: configurar fontes a partir de host.fontsBaseUrl). */
  setup?: (host: ToolHostContext) => void | Promise<void>;
  generate: (values: ToolParamValues, context: ToolGenerationContext) => Promise<ToolExportPayloadV1>;
}

/**
 * Declara uma ferramenta paramétrica e valida schema/presets já na definição,
 * para que erros apareçam nos testes e no `imprime-tool validate`, não em produção.
 */
export function defineParametricTool<T extends ParametricToolDefinition>(definition: T): T {
  const errors: string[] = [];
  if (!isValidToolId(definition.id)) errors.push(`id inválido "${definition.id}".`);
  const schemaCheck = validateFieldSchema(definition.schema);
  if (!schemaCheck.ok) errors.push(...schemaCheck.errors);

  const keys = new Set(definition.schema.map((f) => f.key));
  const presetIds = new Set<string>();
  for (const preset of definition.presets ?? []) {
    if (presetIds.has(preset.id)) errors.push(`preset duplicado "${preset.id}".`);
    presetIds.add(preset.id);
    for (const key of Object.keys(preset.values)) {
      if (!keys.has(key)) errors.push(`preset "${preset.id}" usa campo inexistente "${key}".`);
    }
  }
  if (definition.defaultPresetId && !presetIds.has(definition.defaultPresetId)) {
    errors.push(`defaultPresetId "${definition.defaultPresetId}" não existe.`);
  }
  if (errors.length > 0) {
    throw new Error(`Ferramenta "${definition.id}" inválida:\n- ${errors.join('\n- ')}`);
  }
  return definition;
}

/** Erro de cancelamento padronizado (mesmo nome usado por fetch/AbortSignal). */
export function createAbortError(message = 'Geração cancelada.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw createAbortError();
}
