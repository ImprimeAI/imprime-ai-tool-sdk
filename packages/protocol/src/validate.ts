import { isSameMajor, isSemver, compareSemver, satisfiesRange } from './semver.js';
import {
  PRINT_MATERIALS,
  TOOL_CATEGORIES,
  TOOL_FIELD_TYPES,
  TOOL_KINDS,
  TOOL_LOCALES,
  TOOL_STATUSES,
  type FieldVisibilityRule,
  type ToolExportPayloadV1,
  type ToolFieldSchema,
  type ToolManifestV1,
  type ToolsCatalogEntryV1,
  type ToolsCatalogV1,
} from './types.js';

export const PROTOCOL_VERSION = '1.0.0';
export const MANIFEST_SCHEMA_VERSION = 1;
export const CATALOG_SCHEMA_VERSION = 1;
/** Prefixo público dos runtimes no mesmo origin do Host. */
export const TOOLS_RUNTIME_PREFIX = '/tools-runtime/';

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const TOOL_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidToolId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && TOOL_ID_RE.test(value);
}

/**
 * Caminho relativo seguro dentro da pasta da versão: sem esquema, sem "//", sem "..",
 * sem barra inicial, sem barra invertida e sem caracteres de controle.
 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false;
  if (/[\u0000-\u001f\\?#%]/.test(value)) return false;
  if (value.startsWith('/') || value.includes('//') || /^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return false;
  }
  return value.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** URL relativa ao mesmo origin da pasta de uma versão publicada. */
export function toolVersionBaseUrl(toolId: string, version: string): string {
  if (!isValidToolId(toolId) || !isSemver(version)) {
    throw new Error('toolId ou versão inválidos para montar URL do runtime.');
  }
  return `${TOOLS_RUNTIME_PREFIX}${toolId}/${version}/`;
}

export function manifestUrlFor(entry: Pick<ToolsCatalogEntryV1, 'id' | 'activeVersion'>): string {
  return `${toolVersionBaseUrl(entry.id, entry.activeVersion)}manifest.json`;
}

export function activeManifest(entry: ToolsCatalogEntryV1): ToolManifestV1 {
  const version = entry.versions[entry.activeVersion];
  if (!version) throw new Error(`Versão ativa ${entry.activeVersion} ausente em ${entry.id}.`);
  return version.manifest;
}

// ---------------------------------------------------------------------------
// Regras de visibilidade e schema
// ---------------------------------------------------------------------------

const MAX_RULE_DEPTH = 8;

function validateRule(rule: unknown, path: string, errors: string[], depth = 0): void {
  if (depth > MAX_RULE_DEPTH) {
    errors.push(`${path}: regra aninhada demais.`);
    return;
  }
  if (!isRecord(rule)) {
    errors.push(`${path}: regra inválida.`);
    return;
  }
  const isScalar = (v: unknown) => ['string', 'number', 'boolean'].includes(typeof v);
  switch (rule.op) {
    case 'eq':
    case 'neq':
      if (typeof rule.field !== 'string' || !isScalar(rule.value)) {
        errors.push(`${path}: "${String(rule.op)}" exige field e value escalar.`);
      }
      return;
    case 'in':
      if (typeof rule.field !== 'string' || !Array.isArray(rule.values) || !rule.values.every(isScalar)) {
        errors.push(`${path}: "in" exige field e values escalares.`);
      }
      return;
    case 'truthy':
      if (typeof rule.field !== 'string') errors.push(`${path}: "truthy" exige field.`);
      return;
    case 'all':
    case 'any':
      if (!Array.isArray(rule.rules) || rule.rules.length === 0) {
        errors.push(`${path}: "${rule.op}" exige rules não vazio.`);
        return;
      }
      rule.rules.forEach((r, i) => validateRule(r, `${path}.rules[${i}]`, errors, depth + 1));
      return;
    default:
      errors.push(`${path}: operador desconhecido "${String(rule.op)}".`);
  }
}

function collectRuleFields(rule: FieldVisibilityRule, out: Set<string>): void {
  if (rule.op === 'all' || rule.op === 'any') rule.rules.forEach((r) => collectRuleFields(r, out));
  else out.add(rule.field);
}

export function validateFieldSchema(schema: unknown): ValidationResult<ToolFieldSchema[]> {
  const errors: string[] = [];
  if (!Array.isArray(schema)) return { ok: false, errors: ['schema deve ser um array.'] };
  const keys = new Set<string>();
  schema.forEach((field: unknown, i) => {
    const p = `schema[${i}]`;
    if (!isRecord(field)) {
      errors.push(`${p}: campo inválido.`);
      return;
    }
    if (typeof field.key !== 'string' || field.key.length === 0) errors.push(`${p}: key obrigatória.`);
    else if (keys.has(field.key)) errors.push(`${p}: key duplicada "${field.key}".`);
    else keys.add(field.key);
    if (typeof field.labelKey !== 'string') errors.push(`${p}: labelKey obrigatória.`);
    if (!TOOL_FIELD_TYPES.includes(field.type as never)) errors.push(`${p}: type inválido "${String(field.type)}".`);
    if (!['string', 'number', 'boolean'].includes(typeof field.defaultValue)) {
      errors.push(`${p}: defaultValue deve ser escalar.`);
    }
    if (field.type === 'select') {
      const options = field.options;
      if (!Array.isArray(options) || options.length === 0) errors.push(`${p}: select exige options.`);
      else if (!options.some((o: unknown) => isRecord(o) && o.value === field.defaultValue)) {
        errors.push(`${p}: defaultValue não está entre as options.`);
      }
    }
    if (field.visibleWhen !== undefined) validateRule(field.visibleWhen, `${p}.visibleWhen`, errors);
  });
  // Regras só podem referenciar campos existentes.
  schema.forEach((field: unknown, i) => {
    if (!isRecord(field) || field.visibleWhen === undefined || errors.length > 0) return;
    const refs = new Set<string>();
    collectRuleFields(field.visibleWhen as FieldVisibilityRule, refs);
    for (const ref of refs) {
      if (!keys.has(ref)) errors.push(`schema[${i}].visibleWhen: referencia campo inexistente "${ref}".`);
    }
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: schema as ToolFieldSchema[] };
}

// ---------------------------------------------------------------------------
// Manifesto
// ---------------------------------------------------------------------------

export function validateManifest(value: unknown): ValidationResult<ToolManifestV1> {
  const errors: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ['manifest deve ser um objeto.'] };
  const m = value;
  if (m.manifestSchemaVersion !== MANIFEST_SCHEMA_VERSION) {
    errors.push(`manifestSchemaVersion não suportado: ${String(m.manifestSchemaVersion)}.`);
  }
  for (const key of ['protocolVersion', 'minHostVersion', 'version'] as const) {
    if (!isSemver(m[key])) errors.push(`${key} deve ser SemVer.`);
  }
  if (m.sdkVersion !== undefined && !isSemver(m.sdkVersion)) errors.push('sdkVersion deve ser SemVer.');
  if (!isValidToolId(m.id)) errors.push('id inválido (use kebab-case minúsculo, até 64 caracteres).');
  if (!TOOL_KINDS.includes(m.kind as never)) errors.push(`kind inválido "${String(m.kind)}".`);
  if (!isSafeRelativePath(m.entry)) errors.push('entry deve ser caminho relativo seguro.');
  else if (m.kind === 'parametric-module' && !/\.(m?js)$/.test(m.entry)) {
    errors.push('entry de parametric-module deve ser .js/.mjs.');
  } else if (m.kind === 'embed-app' && !/\.html$/.test(m.entry)) {
    errors.push('entry de embed-app deve ser .html.');
  }
  if (!TOOL_CATEGORIES.includes(m.category as never)) errors.push(`category inválida "${String(m.category)}".`);
  if (!TOOL_STATUSES.includes(m.status as never)) errors.push(`status inválido "${String(m.status)}".`);
  if (typeof m.icon !== 'string' || m.icon.length === 0) errors.push('icon obrigatório.');
  if (typeof m.featuredInDrawer !== 'boolean') errors.push('featuredInDrawer deve ser boolean.');
  if (m.drawerOrder !== undefined && typeof m.drawerOrder !== 'number') errors.push('drawerOrder deve ser number.');
  if (!PRINT_MATERIALS.includes(m.recommendedMaterial as never)) errors.push('recommendedMaterial inválido.');
  if (typeof m.supportsMulticolor !== 'boolean') errors.push('supportsMulticolor deve ser boolean.');
  if (typeof m.license !== 'string' || m.license.length === 0) errors.push('license obrigatória.');
  if (m.keywords !== undefined && (!Array.isArray(m.keywords) || !m.keywords.every((k) => typeof k === 'string'))) {
    errors.push('keywords deve ser array de strings.');
  }
  if (m.sourceUrl !== undefined && (typeof m.sourceUrl !== 'string' || !m.sourceUrl.startsWith('https://'))) {
    errors.push('sourceUrl deve ser https://.');
  }

  if (!isRecord(m.capabilities)) errors.push('capabilities obrigatório.');
  else {
    for (const key of ['preview', 'export', 'cancel', 'progress', 'stateSnapshot'] as const) {
      if (typeof m.capabilities[key] !== 'boolean') errors.push(`capabilities.${key} deve ser boolean.`);
    }
    const shared = m.capabilities.sharedRuntimes;
    if (shared !== undefined) {
      if (!isRecord(shared)) errors.push('capabilities.sharedRuntimes inválido.');
      else {
        for (const [name, range] of Object.entries(shared)) {
          if (!['openscad', 'fonts'].includes(name)) errors.push(`runtime compartilhado desconhecido "${name}".`);
          if (typeof range !== 'string') errors.push(`sharedRuntimes.${name} deve ser faixa SemVer.`);
        }
      }
    }
  }

  if (!isRecord(m.locales)) errors.push('locales obrigatório.');
  else {
    for (const locale of TOOL_LOCALES) {
      if (!isSafeRelativePath(m.locales[locale]) || !String(m.locales[locale]).endsWith('.json')) {
        errors.push(`locales.${locale} deve ser caminho relativo .json.`);
      }
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: m as unknown as ToolManifestV1 };
}

// ---------------------------------------------------------------------------
// Catálogo
// ---------------------------------------------------------------------------

export interface CatalogValidation {
  catalog: ToolsCatalogV1;
  /** Erros por ferramenta: a entrada fica de fora sem derrubar as demais. */
  rejected: Array<{ id: string; errors: string[] }>;
}

/**
 * Valida o catálogo. Erros na raiz invalidam tudo; erros numa entrada só removem aquela entrada.
 */
export function validateCatalog(value: unknown): ValidationResult<CatalogValidation> {
  if (!isRecord(value)) return { ok: false, errors: ['catalog deve ser um objeto.'] };
  if (value.catalogSchemaVersion !== CATALOG_SCHEMA_VERSION) {
    return { ok: false, errors: [`catalogSchemaVersion não suportado: ${String(value.catalogSchemaVersion)}.`] };
  }
  if (!Array.isArray(value.tools)) return { ok: false, errors: ['catalog.tools deve ser um array.'] };

  const tools: ToolsCatalogEntryV1[] = [];
  const rejected: CatalogValidation['rejected'] = [];
  const seen = new Set<string>();

  value.tools.forEach((raw: unknown, i) => {
    const errors: string[] = [];
    const id = isRecord(raw) && typeof raw.id === 'string' ? raw.id : `#${i}`;
    if (!isRecord(raw)) {
      rejected.push({ id, errors: ['entrada inválida.'] });
      return;
    }
    if (!isValidToolId(raw.id)) errors.push('id inválido.');
    else if (seen.has(raw.id)) errors.push('id duplicado.');
    if (!isSemver(raw.activeVersion)) errors.push('activeVersion deve ser SemVer.');
    if (!isRecord(raw.versions) || Object.keys(raw.versions).length === 0) {
      errors.push('versions deve ter ao menos uma versão.');
    } else {
      if (typeof raw.activeVersion === 'string' && !(raw.activeVersion in raw.versions)) {
        errors.push('activeVersion não existe em versions.');
      }
      for (const [ver, entry] of Object.entries(raw.versions)) {
        if (!isSemver(ver)) {
          errors.push(`versions["${ver}"]: chave não é SemVer.`);
          continue;
        }
        if (!isRecord(entry)) {
          errors.push(`versions["${ver}"]: inválida.`);
          continue;
        }
        const mv = validateManifest(entry.manifest);
        if (!mv.ok) errors.push(...mv.errors.map((e) => `versions["${ver}"].manifest: ${e}`));
        else {
          if (mv.value.id !== raw.id) errors.push(`versions["${ver}"].manifest.id diverge da entrada.`);
          if (mv.value.version !== ver) errors.push(`versions["${ver}"].manifest.version diverge da chave.`);
        }
        const integrity = entry.integrity;
        if (
          !isRecord(integrity) ||
          typeof integrity.manifestSha256 !== 'string' ||
          !SHA256_RE.test(integrity.manifestSha256) ||
          typeof integrity.entrySha256 !== 'string' ||
          !SHA256_RE.test(integrity.entrySha256)
        ) {
          errors.push(`versions["${ver}"].integrity inválida (sha256 hex).`);
        }
        if (typeof entry.publishedAt !== 'string' || Number.isNaN(Date.parse(entry.publishedAt))) {
          errors.push(`versions["${ver}"].publishedAt inválido.`);
        }
      }
    }
    if (errors.length > 0) rejected.push({ id, errors });
    else {
      seen.add(raw.id as string);
      tools.push(raw as unknown as ToolsCatalogEntryV1);
    }
  });

  return {
    ok: true,
    value: {
      catalog: {
        catalogSchemaVersion: 1,
        generatedAt: typeof value.generatedAt === 'string' ? value.generatedAt : '',
        tools,
      },
      rejected,
    },
  };
}

// ---------------------------------------------------------------------------
// Compatibilidade Host <-> ferramenta
// ---------------------------------------------------------------------------

export type CompatibilityResult =
  | { compatible: true }
  | { compatible: false; reason: 'protocol' | 'host-version' | 'shared-runtime'; detail: string };

export function checkCompatibility(
  manifest: ToolManifestV1,
  host: { hostVersion: string; protocolVersion?: string; sharedRuntimes?: Partial<Record<'openscad' | 'fonts', string>> },
): CompatibilityResult {
  const protocol = host.protocolVersion ?? PROTOCOL_VERSION;
  if (!isSameMajor(manifest.protocolVersion, protocol)) {
    return { compatible: false, reason: 'protocol', detail: `${manifest.protocolVersion} ≠ ${protocol}` };
  }
  if (compareSemver(manifest.minHostVersion, host.hostVersion) > 0) {
    return { compatible: false, reason: 'host-version', detail: `requer Host ≥ ${manifest.minHostVersion}` };
  }
  for (const [name, range] of Object.entries(manifest.capabilities.sharedRuntimes ?? {})) {
    const available = host.sharedRuntimes?.[name as 'openscad' | 'fonts'];
    if (!range) continue;
    if (!available || !satisfiesRange(available, range)) {
      return { compatible: false, reason: 'shared-runtime', detail: `${name} ${range}` };
    }
  }
  return { compatible: true };
}

// ---------------------------------------------------------------------------
// Payload de exportação
// ---------------------------------------------------------------------------

export interface ExportPayloadLimits {
  maxPlates: number;
  maxBytesPerFile: number;
}

export const DEFAULT_EXPORT_LIMITS: ExportPayloadLimits = {
  maxPlates: 16,
  maxBytesPerFile: 60 * 1024 * 1024,
};

/** Remove caracteres perigosos de nomes de arquivo vindos da ferramenta. */
export function sanitizeFileName(raw: string, fallback = 'modelo'): string {
  const cleaned = raw
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

function isBinaryStl(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 84) return false;
  const count = new DataView(buffer).getUint32(80, true);
  return 84 + count * 50 === buffer.byteLength;
}

function isZip(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const b = new Uint8Array(buffer, 0, 4);
  return b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}

/** Valida o payload recebido do Worker/iframe antes de baixar ou enviar ao /print. */
export function validateExportPayload(
  value: unknown,
  limits: ExportPayloadLimits = DEFAULT_EXPORT_LIMITS,
): ValidationResult<ToolExportPayloadV1> {
  const errors: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ['payload deve ser um objeto.'] };
  if (typeof value.name !== 'string') errors.push('name obrigatório.');
  if (!Array.isArray(value.plates) || value.plates.length === 0) {
    return { ok: false, errors: [...errors, 'plates deve ter ao menos uma placa.'] };
  }
  if (value.plates.length > limits.maxPlates) errors.push(`máximo de ${limits.maxPlates} placas.`);
  value.plates.forEach((plate: unknown, i) => {
    const p = `plates[${i}]`;
    if (!isRecord(plate)) {
      errors.push(`${p}: inválida.`);
      return;
    }
    if (typeof plate.name !== 'string' || typeof plate.fileName !== 'string') {
      errors.push(`${p}: name/fileName obrigatórios.`);
    }
    const check = (key: string, kind: 'stl' | 'zip' | 'any', required: boolean) => {
      const buf = plate[key];
      if (buf === undefined && !required) return;
      if (!(buf instanceof ArrayBuffer)) {
        errors.push(`${p}.${key}: deve ser ArrayBuffer.`);
        return;
      }
      if (buf.byteLength > limits.maxBytesPerFile) errors.push(`${p}.${key}: excede ${limits.maxBytesPerFile} bytes.`);
      if (kind === 'stl' && !isBinaryStl(buf)) errors.push(`${p}.${key}: STL binário inválido.`);
      if (kind === 'zip' && !isZip(buf)) errors.push(`${p}.${key}: 3MF sem assinatura ZIP.`);
    };
    check('stlBuffer', 'stl', true);
    check('threeMfBuffer', 'zip', false);
    check('previewBuffer', 'any', false);
    if (plate.previewFormat !== undefined && !['OFF', '3MF', 'STL'].includes(plate.previewFormat as string)) {
      errors.push(`${p}.previewFormat inválido.`);
    }
  });
  if (value.warnings !== undefined && !Array.isArray(value.warnings)) errors.push('warnings deve ser array.');
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: value as unknown as ToolExportPayloadV1 };
}
