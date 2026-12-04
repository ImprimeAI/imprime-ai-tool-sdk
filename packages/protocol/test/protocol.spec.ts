import { describe, expect, it } from 'vitest';
import {
  TOOL_CHANNEL,
  activeManifest,
  checkCompatibility,
  compareSemver,
  isHostToWorkerMessage,
  isSafeRelativePath,
  isWorkerToHostMessage,
  manifestUrlFor,
  sanitizeFileName,
  satisfiesRange,
  validateCatalog,
  validateExportPayload,
  validateFieldSchema,
  validateManifest,
  type ToolManifestV1,
} from '../src/index.ts';

const SHA = 'a'.repeat(64);

function manifest(overrides: Partial<ToolManifestV1> = {}): ToolManifestV1 {
  return {
    manifestSchemaVersion: 1,
    protocolVersion: '1.0.0',
    minHostVersion: '1.0.0',
    id: 'keychains',
    version: '1.0.0',
    kind: 'parametric-module',
    entry: 'worker.mjs',
    category: 'gifts',
    status: 'ready',
    icon: 'key-round',
    featuredInDrawer: true,
    recommendedMaterial: 'PLA',
    supportsMulticolor: true,
    license: 'MIT',
    capabilities: { preview: true, export: true, cancel: true, progress: false, stateSnapshot: false },
    locales: { pt: 'locales/pt.json', en: 'locales/en.json', es: 'locales/es.json' },
    ...overrides,
  };
}

function stl(triangles = 1): ArrayBuffer {
  const buf = new ArrayBuffer(84 + triangles * 50);
  new DataView(buf).setUint32(80, triangles, true);
  return buf;
}

function zip(): ArrayBuffer {
  return new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]).buffer;
}

describe('semver', () => {
  it('compara e avalia faixas', () => {
    expect(compareSemver('1.2.0', '1.10.0')).toBe(-1);
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(satisfiesRange('1.4.2', '^1.0.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.0.0')).toBe(false);
    expect(satisfiesRange('0.2.5', '^0.2.0')).toBe(true);
    expect(satisfiesRange('0.3.0', '^0.2.0')).toBe(false);
    expect(satisfiesRange('2021.1.0', '>=2021.0.0')).toBe(true);
  });
});

describe('caminhos e nomes', () => {
  it('aceita apenas caminhos relativos seguros', () => {
    expect(isSafeRelativePath('worker.mjs')).toBe(true);
    expect(isSafeRelativePath('locales/pt.json')).toBe(true);
    for (const bad of ['../x.mjs', '/abs.mjs', '//cdn.evil/x.js', 'javascript:alert(1)', 'data:text/js,1', 'a/../b', 'a\\b', 'a//b', 'x.js?y', '']) {
      expect(isSafeRelativePath(bad), bad).toBe(false);
    }
  });

  it('sanitiza nomes de arquivo', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('etcpasswd');
    expect(sanitizeFileName('chaveiro <b>.3mf')).toBe('chaveiro b.3mf');
    expect(sanitizeFileName('   ')).toBe('modelo');
  });

  it('deriva a URL do manifesto da versão ativa', () => {
    expect(manifestUrlFor({ id: 'keychains', activeVersion: '1.2.0' })).toBe(
      '/tools-runtime/keychains/1.2.0/manifest.json',
    );
    expect(() => manifestUrlFor({ id: '../x', activeVersion: '1.0.0' })).toThrow();
  });
});

describe('validateManifest', () => {
  it('aceita manifesto válido', () => {
    expect(validateManifest(manifest()).ok).toBe(true);
  });

  it('rejeita campos inválidos', () => {
    const res = validateManifest(manifest({ entry: '../evil.mjs', id: 'Key Chains', version: '1.0' as string }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.length).toBeGreaterThanOrEqual(3);
    expect(validateManifest({ ...manifest(), manifestSchemaVersion: 2 }).ok).toBe(false);
    expect(validateManifest(manifest({ kind: 'embed-app', entry: 'worker.mjs' })).ok).toBe(false);
  });
});

describe('validateCatalog', () => {
  const version = (m: ToolManifestV1) => ({
    manifest: m,
    integrity: { manifestSha256: SHA, entrySha256: SHA },
    publishedAt: '2026-12-04T00:00:00Z',
  });

  it('isola entradas inválidas sem derrubar o catálogo', () => {
    const res = validateCatalog({
      catalogSchemaVersion: 1,
      generatedAt: '2026-12-04T00:00:00Z',
      tools: [
        { id: 'keychains', activeVersion: '1.0.0', versions: { '1.0.0': version(manifest()) } },
        { id: 'stamps', activeVersion: '2.0.0', versions: { '1.0.0': version(manifest({ id: 'stamps' })) } },
        { id: 'qr-sign', activeVersion: '1.0.0', versions: { '1.0.0': version(manifest({ id: 'outro' })) } },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.catalog.tools.map((t) => t.id)).toEqual(['keychains']);
    expect(res.value.rejected.map((r) => r.id)).toEqual(['stamps', 'qr-sign']);
    expect(res.value.rejected[0]!.errors.join()).toMatch(/activeVersion não existe/);
    expect(activeManifest(res.value.catalog.tools[0]!).id).toBe('keychains');
  });

  it('rejeita schema de catálogo desconhecido', () => {
    expect(validateCatalog({ catalogSchemaVersion: 2, tools: [] }).ok).toBe(false);
    expect(validateCatalog('<!doctype html>').ok).toBe(false);
  });
});

describe('checkCompatibility', () => {
  it('bloqueia protocolo, Host antigo e runtime compartilhado ausente', () => {
    expect(checkCompatibility(manifest(), { hostVersion: '1.0.0' }).compatible).toBe(true);
    expect(checkCompatibility(manifest({ protocolVersion: '2.0.0' }), { hostVersion: '1.0.0' })).toMatchObject({ reason: 'protocol' });
    expect(checkCompatibility(manifest({ minHostVersion: '1.3.0' }), { hostVersion: '1.2.9' })).toMatchObject({ reason: 'host-version' });
    const scad = manifest({
      capabilities: { preview: true, export: true, cancel: true, progress: true, stateSnapshot: false, sharedRuntimes: { openscad: '^1.0.0' } },
    });
    expect(checkCompatibility(scad, { hostVersion: '1.0.0' })).toMatchObject({ reason: 'shared-runtime' });
    expect(checkCompatibility(scad, { hostVersion: '1.0.0', sharedRuntimes: { openscad: '1.1.0' } }).compatible).toBe(true);
  });
});

describe('validateFieldSchema', () => {
  it('valida regras declarativas e referências', () => {
    const ok = validateFieldSchema([
      { key: 'holeEnabled', labelKey: 'a', type: 'boolean', defaultValue: true },
      { key: 'hole', labelKey: 'b', type: 'number', defaultValue: 4, visibleWhen: { op: 'truthy', field: 'holeEnabled' } },
    ]);
    expect(ok.ok).toBe(true);
    const bad = validateFieldSchema([
      { key: 'x', labelKey: 'a', type: 'number', defaultValue: 1, visibleWhen: { op: 'eq', field: 'nope', value: 1 } },
      { key: 'x', labelKey: 'a', type: 'select', defaultValue: 'z', options: [{ value: 'y', labelKey: 'y' }] },
    ]);
    expect(bad.ok).toBe(false);
    expect(validateFieldSchema([{ key: 'f', labelKey: 'a', type: 'custom', defaultValue: 1 }]).ok).toBe(false);
  });
});

describe('mensagens', () => {
  it('valida mensagens Host -> Worker e Worker -> Host', () => {
    expect(isHostToWorkerMessage({ channel: TOOL_CHANNEL, type: 'generate', requestId: 1, mode: 'preview', values: {} })).toBe(true);
    expect(isHostToWorkerMessage({ channel: TOOL_CHANNEL, type: 'generate', requestId: 0, mode: 'preview', values: {} })).toBe(false);
    expect(isHostToWorkerMessage({ channel: 'outro', type: 'dispose' })).toBe(false);
    expect(isWorkerToHostMessage({ channel: TOOL_CHANNEL, type: 'progress', requestId: 2, percent: 150 })).toBe(false);
    expect(isWorkerToHostMessage({ channel: TOOL_CHANNEL, type: 'error', requestId: null, code: 'init-failed', message: 'x' })).toBe(true);
  });
});

describe('validateExportPayload', () => {
  it('aceita payload válido e rejeita buffers inválidos ou grandes', () => {
    const plate = { name: 'p', fileName: 'p.3mf', stlBuffer: stl(2), threeMfBuffer: zip() };
    expect(validateExportPayload({ name: 'x', plates: [plate] }).ok).toBe(true);
    expect(validateExportPayload({ name: 'x', plates: [{ ...plate, stlBuffer: new ArrayBuffer(90) }] }).ok).toBe(false);
    expect(validateExportPayload({ name: 'x', plates: [{ ...plate, threeMfBuffer: stl(1) }] }).ok).toBe(false);
    expect(validateExportPayload({ name: 'x', plates: [plate] }, { maxPlates: 4, maxBytesPerFile: 100 }).ok).toBe(false);
    expect(validateExportPayload({ name: 'x', plates: Array(5).fill(plate) }, { maxPlates: 4, maxBytesPerFile: 1e6 }).ok).toBe(false);
    expect(validateExportPayload({ name: 'x', plates: [] }).ok).toBe(false);
  });
});
