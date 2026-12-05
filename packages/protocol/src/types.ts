/**
 * Contratos de dados das ferramentas paramétricas Imprime AI (plano v2 §5).
 * Tudo aqui é serializável (structured clone / JSON), sem funções.
 */

export type ToolLocale = 'pt' | 'en' | 'es';
export const TOOL_LOCALES: readonly ToolLocale[] = ['pt', 'en', 'es'];

export type ToolCategory =
  | 'image-to-3d'
  | 'gifts'
  | 'kitchen'
  | 'maps-sports'
  | 'organization'
  | 'utilities';
export const TOOL_CATEGORIES: readonly ToolCategory[] = [
  'image-to-3d',
  'gifts',
  'kitchen',
  'maps-sports',
  'organization',
  'utilities',
];

export type ToolStatus = 'ready' | 'beta' | 'coming-soon';
export const TOOL_STATUSES: readonly ToolStatus[] = ['ready', 'beta', 'coming-soon'];

export type ToolKind = 'parametric-module' | 'embed-app' | 'external-route';
export const TOOL_KINDS: readonly ToolKind[] = ['parametric-module', 'embed-app', 'external-route'];

export type PrintMaterial = 'PLA' | 'PETG' | 'TPU' | 'ABS';
export const PRINT_MATERIALS: readonly PrintMaterial[] = ['PLA', 'PETG', 'TPU', 'ABS'];

// ---------------------------------------------------------------------------
// Schema de parâmetros
// ---------------------------------------------------------------------------

export type FieldScalar = string | number | boolean;

/** Regra declarativa de visibilidade (substitui `visibleWhen: (v) => ...`). */
export type FieldVisibilityRule =
  | { op: 'eq'; field: string; value: FieldScalar }
  | { op: 'neq'; field: string; value: FieldScalar }
  | { op: 'in'; field: string; values: readonly FieldScalar[] }
  | { op: 'truthy'; field: string }
  | { op: 'all'; rules: readonly FieldVisibilityRule[] }
  | { op: 'any'; rules: readonly FieldVisibilityRule[] };

/**
 * Tipos de campo renderizados pelo Host.
 * `searchable-tags` está previsto no plano, mas só será adicionado quando houver consumidor real.
 */
export type ToolFieldType = 'number' | 'text' | 'textarea' | 'select' | 'boolean' | 'color' | 'file';
export const TOOL_FIELD_TYPES: readonly ToolFieldType[] = [
  'number',
  'text',
  'textarea',
  'select',
  'boolean',
  'color',
  'file',
];

export interface ToolFieldOption {
  value: string;
  labelKey: string;
}

export interface ToolFieldSchema {
  key: string;
  labelKey: string;
  helpKey?: string;
  groupKey?: string;
  placeholderKey?: string;
  type: ToolFieldType;
  defaultValue: FieldScalar;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  accept?: string;
  colorSwatches?: readonly string[];
  options?: readonly ToolFieldOption[];
  visibleWhen?: FieldVisibilityRule;
}

export interface ToolPreset {
  id: string;
  labelKey: string;
  values: Record<string, FieldScalar>;
}

/** Valores de parâmetros enviados ao Worker (Blob/File atravessam postMessage por structured clone). */
export type ToolParamValue = FieldScalar | Blob | null;
export type ToolParamValues = Record<string, ToolParamValue>;

// ---------------------------------------------------------------------------
// Saída / exportação
// ---------------------------------------------------------------------------

export interface RecommendedPrintSettings {
  material?: PrintMaterial;
  infill?: number;
  layerHeight?: number;
  supports?: boolean;
  notes?: string;
}

/** Mensagem localizável: o Host traduz `key` com o dicionário da ferramenta; `text` é fallback. */
export interface ToolMessage {
  key?: string;
  params?: Record<string, string | number>;
  text: string;
}

export interface GeneratedPlate {
  name: string;
  fileName: string;
  stlBuffer: ArrayBuffer;
  threeMfBuffer?: ArrayBuffer;
  previewBuffer?: ArrayBuffer;
  previewFormat?: 'OFF' | '3MF' | 'STL';
  detectedColors?: string[];
}

export interface ToolExportPayloadV1 {
  name: string;
  plates: GeneratedPlate[];
  recommendedSettings?: RecommendedPrintSettings;
  warnings?: Array<string | ToolMessage>;
}

/** Alias de compatibilidade com o nome usado hoje no imprime-ai-ui. */
export type GeneratedToolOutput = ToolExportPayloadV1;

// ---------------------------------------------------------------------------
// Contexto do Host
// ---------------------------------------------------------------------------

export type ToolTheme = 'light' | 'dark';

export interface ToolHostContext {
  hostVersion: string;
  protocolVersion: string;
  locale: ToolLocale;
  theme: ToolTheme;
  /** Maior dimensão útil da mesa em mm (substitui BUILD_PLATE_LIMIT_MM do imprime-ai-ui). */
  maxBedMm: number;
  /** URL absoluta da pasta de fontes compartilhadas do Host (ex.: https://imprimeai.shop/fonts/). */
  fontsBaseUrl?: string;
  /**
   * URL absoluta do Worker OpenSCAD do Host (runtime compartilhado `openscad`). A ferramenta cria a
   * PRÓPRIA instância (isolada do fluxo de modelos .scad de usuários); o WASM não é empacotado nela.
   */
  openscadWorkerUrl?: string;
}

// ---------------------------------------------------------------------------
// Manifesto e catálogo
// ---------------------------------------------------------------------------

export interface ToolCapabilities {
  preview: boolean;
  export: boolean;
  cancel: boolean;
  progress: boolean;
  stateSnapshot: boolean;
  /** Faixas SemVer de runtimes compartilhados exigidos do Host. */
  sharedRuntimes?: { openscad?: string; fonts?: string };
}

export interface ToolManifestV1 {
  manifestSchemaVersion: 1;
  protocolVersion: string;
  minHostVersion: string;
  id: string;
  version: string;
  sdkVersion?: string;
  kind: ToolKind;
  /** Caminho relativo à pasta da versão (ex.: 'worker.mjs' ou 'index.html'). */
  entry: string;
  category: ToolCategory;
  status: ToolStatus;
  icon: string;
  featuredInDrawer: boolean;
  drawerOrder?: number;
  recommendedMaterial: PrintMaterial;
  supportsMulticolor: boolean;
  keywords?: string[];
  license: string;
  sourceUrl?: string;
  capabilities: ToolCapabilities;
  /** Caminhos relativos aos dicionários de tradução. */
  locales: Record<ToolLocale, string>;
}

export interface ToolsCatalogVersionV1 {
  manifest: ToolManifestV1;
  integrity: { manifestSha256: string; entrySha256: string };
  publishedAt: string;
}

export interface ToolsCatalogEntryV1 {
  id: string;
  /** Invariante: activeVersion ∈ keys(versions). */
  activeVersion: string;
  versions: Record<string, ToolsCatalogVersionV1>;
}

export interface ToolsCatalogV1 {
  catalogSchemaVersion: 1;
  generatedAt: string;
  tools: ToolsCatalogEntryV1[];
}
