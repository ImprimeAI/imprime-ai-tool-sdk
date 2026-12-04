import { compareSemver } from './semver.js';
import type { ToolManifestV1, ToolsCatalogEntryV1, ToolsCatalogV1 } from './types.js';
import { CATALOG_SCHEMA_VERSION, validateCatalog, validateManifest } from './validate.js';

/**
 * Operações puras sobre o catálogo, usadas pelo publicador central e pelo install-tools local.
 * Todas devolvem um novo objeto (não mutam a entrada) e ordenam ferramentas por id,
 * para que o JSON gerado seja determinístico.
 */

export class CatalogError extends Error {
  override name = 'CatalogError';
}

export function createEmptyCatalog(generatedAt: string): ToolsCatalogV1 {
  return { catalogSchemaVersion: CATALOG_SCHEMA_VERSION, generatedAt, tools: [] };
}

function sortTools(tools: ToolsCatalogEntryV1[]): ToolsCatalogEntryV1[] {
  return [...tools].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function sortVersions(versions: ToolsCatalogEntryV1['versions']): ToolsCatalogEntryV1['versions'] {
  return Object.fromEntries(Object.keys(versions).sort(compareSemver).map((v) => [v, versions[v]!]));
}

/** Lê e valida um catálogo existente, exigindo que nenhuma entrada seja rejeitada (modo estrito do publicador). */
export function parseCatalogStrict(value: unknown): ToolsCatalogV1 {
  const res = validateCatalog(value);
  if (!res.ok) throw new CatalogError(`catalog.json inválido:\n- ${res.errors.join('\n- ')}`);
  if (res.value.rejected.length > 0) {
    const detail = res.value.rejected.map((r) => `${r.id}: ${r.errors.join('; ')}`).join('\n- ');
    throw new CatalogError(`catalog.json contém entradas inválidas:\n- ${detail}`);
  }
  return res.value.catalog;
}

export interface UpsertVersionInput {
  manifest: ToolManifestV1;
  integrity: { manifestSha256: string; entrySha256: string };
  publishedAt: string;
  /** Torna esta versão a ativa (padrão: true). */
  activate?: boolean;
}

/**
 * Registra uma versão publicada. Republicar a mesma versão só é aceito com integridade
 * idêntica (retomada idempotente); hash diferente exige novo bump SemVer.
 */
export function upsertCatalogVersion(catalog: ToolsCatalogV1, input: UpsertVersionInput, generatedAt: string): ToolsCatalogV1 {
  const check = validateManifest(input.manifest);
  if (!check.ok) throw new CatalogError(`manifest inválido:\n- ${check.errors.join('\n- ')}`);
  const { id, version } = check.value;
  const existing = catalog.tools.find((t) => t.id === id);
  const previous = existing?.versions[version];
  if (previous) {
    const same =
      previous.integrity.manifestSha256 === input.integrity.manifestSha256 &&
      previous.integrity.entrySha256 === input.integrity.entrySha256;
    if (!same) {
      throw new CatalogError(`${id}@${version} já publicado com conteúdo diferente: faça bump da versão.`);
    }
  }
  const versions = sortVersions({
    ...(existing?.versions ?? {}),
    [version]: previous ?? { manifest: check.value, integrity: { ...input.integrity }, publishedAt: input.publishedAt },
  });
  const activeVersion = input.activate === false && existing ? existing.activeVersion : version;
  const entry: ToolsCatalogEntryV1 = { id, activeVersion, versions };
  const tools = sortTools([...catalog.tools.filter((t) => t.id !== id), entry]);
  return parseCatalogStrict({ ...catalog, generatedAt, tools });
}

/** Rollback/promoção: altera somente activeVersion (a versão precisa existir no catálogo). */
export function setActiveVersion(catalog: ToolsCatalogV1, id: string, version: string, generatedAt: string): ToolsCatalogV1 {
  const existing = catalog.tools.find((t) => t.id === id);
  if (!existing) throw new CatalogError(`Ferramenta "${id}" não existe no catálogo.`);
  if (!existing.versions[version]) {
    throw new CatalogError(`Versão ${version} de "${id}" não está publicada (disponíveis: ${Object.keys(existing.versions).join(', ')}).`);
  }
  const tools = catalog.tools.map((t) => (t.id === id ? { ...t, activeVersion: version } : t));
  return parseCatalogStrict({ ...catalog, generatedAt, tools });
}

/** Serialização estável (2 espaços + quebra final) para diffs legíveis. */
export function serializeCatalog(catalog: ToolsCatalogV1): string {
  return `${JSON.stringify(catalog, null, 2)}\n`;
}
