import { describe, expect, it } from 'vitest';
import {
  createEmptyCatalog,
  manifestUrlFor,
  activeManifest,
  parseCatalogStrict,
  serializeCatalog,
  setActiveVersion,
  upsertCatalogVersion,
  type ToolManifestV1,
} from '../src/index.ts';

const T = '2026-12-04T00:00:00Z';
const H1 = { manifestSha256: '1'.repeat(64), entrySha256: '2'.repeat(64) };
const H2 = { manifestSha256: '3'.repeat(64), entrySha256: '4'.repeat(64) };

function m(id: string, version: string): ToolManifestV1 {
  return {
    manifestSchemaVersion: 1,
    protocolVersion: '1.0.0',
    minHostVersion: '1.0.0',
    id,
    version,
    kind: 'parametric-module',
    entry: 'worker.mjs',
    category: 'gifts',
    status: 'ready',
    icon: 'key-round',
    featuredInDrawer: false,
    recommendedMaterial: 'PLA',
    supportsMulticolor: true,
    license: 'MIT',
    capabilities: { preview: true, export: true, cancel: true, progress: false, stateSnapshot: false },
    locales: { pt: 'locales/pt.json', en: 'locales/en.json', es: 'locales/es.json' },
  };
}

describe('operações de catálogo', () => {
  it('publica, ordena, ativa e faz rollback mantendo URL e manifesto consistentes', () => {
    let c = createEmptyCatalog(T);
    c = upsertCatalogVersion(c, { manifest: m('stamps', '1.0.0'), integrity: H1, publishedAt: T }, T);
    c = upsertCatalogVersion(c, { manifest: m('keychains', '1.0.0'), integrity: H1, publishedAt: T }, T);
    c = upsertCatalogVersion(c, { manifest: m('keychains', '1.10.0'), integrity: H2, publishedAt: T }, T);
    c = upsertCatalogVersion(c, { manifest: m('keychains', '1.2.0'), integrity: H2, publishedAt: T, activate: false }, T);
    expect(c.tools.map((t) => t.id)).toEqual(['keychains', 'stamps']);
    const kc = c.tools[0]!;
    expect(Object.keys(kc.versions)).toEqual(['1.0.0', '1.2.0', '1.10.0']);
    expect(kc.activeVersion).toBe('1.10.0');

    const rolled = setActiveVersion(c, 'keychains', '1.0.0', T);
    const entry = rolled.tools[0]!;
    expect(entry.activeVersion).toBe('1.0.0');
    expect(manifestUrlFor(entry)).toBe('/tools-runtime/keychains/1.0.0/manifest.json');
    expect(activeManifest(entry).version).toBe('1.0.0');
    expect(c.tools[0]!.activeVersion).toBe('1.10.0'); // não muta a entrada
  });

  it('republicação idempotente aceita; conteúdo diferente na mesma versão é recusado', () => {
    let c = upsertCatalogVersion(createEmptyCatalog(T), { manifest: m('keychains', '1.0.0'), integrity: H1, publishedAt: T }, T);
    c = upsertCatalogVersion(c, { manifest: m('keychains', '1.0.0'), integrity: H1, publishedAt: '2030-01-01T00:00:00Z' }, T);
    expect(c.tools[0]!.versions['1.0.0']!.publishedAt).toBe(T); // preserva o registro original
    expect(() => upsertCatalogVersion(c, { manifest: m('keychains', '1.0.0'), integrity: H2, publishedAt: T }, T)).toThrow(/bump/);
  });

  it('rollback para versão inexistente e catálogo com entrada inválida falham', () => {
    const c = upsertCatalogVersion(createEmptyCatalog(T), { manifest: m('keychains', '1.0.0'), integrity: H1, publishedAt: T }, T);
    expect(() => setActiveVersion(c, 'keychains', '9.9.9', T)).toThrow(/não está publicada/);
    expect(() => setActiveVersion(c, 'nope', '1.0.0', T)).toThrow(/não existe/);
    const broken = JSON.parse(serializeCatalog(c));
    broken.tools[0].activeVersion = '2.0.0';
    expect(() => parseCatalogStrict(broken)).toThrow(/activeVersion não existe/);
  });
});
