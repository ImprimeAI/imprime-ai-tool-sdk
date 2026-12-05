import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { TOOL_CHANNEL, type WorkerToHostMessage } from '@imprimeai/tool-protocol';
import { buildProject, startDevServer, THIRD_PARTY_LICENSES_FILE, validateProject } from '../src/index.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/sample-tool', import.meta.url));
const tmpRoots: string[] = [];

/** Cópia do fixture dentro de packages/cli (para resolver @imprimeai/* pelo node_modules do pacote). */
function copyFixture(): string {
  const parent = fileURLToPath(new URL('./fixtures', import.meta.url));
  const dir = mkdtempSync(join(parent, '.tmp-'));
  cpSync(FIXTURE, dir, { recursive: true });
  tmpRoots.push(dir);
  return dir;
}

afterAll(() => tmpRoots.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('imprime-tool validate', () => {
  it('aceita o projeto de exemplo', async () => {
    const report = await validateProject(FIXTURE);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('aponta chaves ausentes entre idiomas e traduções do schema', async () => {
    const dir = copyFixture();
    writeFileSync(join(dir, 'locales/es.json'), JSON.stringify({ meta: { title: 'Cubo' }, presets: { big: 'Grande' } }));
    const report = await validateProject(dir);
    expect(report.errors.join('\n')).toMatch(/"params.size" ausente em es/);
  });

  it('rejeita manifesto inválido', async () => {
    const dir = copyFixture();
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, entry: '../x.mjs' }));
    await expect(validateProject(dir)).rejects.toThrow(/entry deve ser caminho relativo seguro/);
  });
});

describe('imprime-tool build', () => {
  it('gera bundle autocontido com SHA256SUMS e o worker responde pelo protocolo', async () => {
    const out = mkdtempSync(join(tmpdir(), 'imprime-tool-build-'));
    tmpRoots.push(out);
    const result = await buildProject(FIXTURE, out);
    expect(result.versionDir).toBe(join(out, 'tools-runtime/sample-cube/0.0.1'));
    expect(result.files.map((f) => f.path).sort()).toEqual(
      ['locales/en.json', 'locales/es.json', 'locales/pt.json', 'manifest.json', 'worker.mjs'].sort(),
    );
    const sums = readFileSync(join(result.versionDir, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sums).toHaveLength(5);
    const worker = readFileSync(join(result.versionDir, 'worker.mjs'), 'utf8');
    expect(worker).not.toMatch(/from\s*["']@imprimeai\//); // sem imports nus: bundle autocontido

    // Executa o worker.mjs gerado num escopo simulado (mesmo protocolo do navegador).
    const received: WorkerToHostMessage[] = [];
    let listener: ((e: { data: unknown }) => void) | null = null;
    const g = globalThis as Record<string, unknown>;
    g.postMessage = (m: WorkerToHostMessage) => received.push(m);
    g.addEventListener = (_t: string, l: (e: { data: unknown }) => void) => (listener = l);
    g.removeEventListener = () => (listener = null);
    try {
      await import(pathToFileURL(join(result.versionDir, 'worker.mjs')).href);
      listener!({ data: { channel: TOOL_CHANNEL, type: 'init', context: { hostVersion: '1.0.0', protocolVersion: '1.0.0', locale: 'pt', theme: 'light', maxBedMm: 256 } } });
      listener!({ data: { channel: TOOL_CHANNEL, type: 'generate', requestId: 1, mode: 'export', values: { size: 20 } } });
      for (let i = 0; i < 100 && !received.some((m) => m.type === 'result'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      delete g.postMessage;
      delete g.addEventListener;
      delete g.removeEventListener;
    }
    expect(received[0], JSON.stringify(received)).toMatchObject({ type: 'ready', toolId: 'sample-cube' });
    const res = received.find((m) => m.type === 'result');
    expect(res && res.type === 'result' && res.output.plates[0]!.stlBuffer.byteLength).toBe(84 + 12 * 50);
  });
});

describe('imprime-tool build: licenças de terceiros', () => {
  it('gera THIRD_PARTY_LICENSES.txt com o LICENSE de cada pacote de node_modules embutido', async () => {
    const dir = copyFixture();
    // Dependência falsa no layout do pnpm, sem comentário @license no código.
    const pkgDir = join(dir, 'node_modules/.pnpm/fake-geo@2.1.0/node_modules/fake-geo');
    mkdirSync(join(pkgDir, 'lib'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'fake-geo', version: '2.1.0', license: 'MIT', main: 'lib/index.js', dependencies: { 'fake-zlib': '^1.0.0' } }));
    // Dependência embutida no dist do fake-geo (não aparece no metafile), irmã no layout do pnpm.
    const zlibDir = join(dir, 'node_modules/.pnpm/fake-geo@2.1.0/node_modules/fake-zlib');
    mkdirSync(zlibDir, { recursive: true });
    writeFileSync(join(zlibDir, 'package.json'), JSON.stringify({ name: 'fake-zlib', version: '1.0.4', license: '(MIT AND Zlib)' }));
    writeFileSync(join(zlibDir, 'LICENSE'), 'Copyright (c) Fake Zlib');
    writeFileSync(join(pkgDir, 'lib/package.json'), JSON.stringify({ type: 'commonjs' })); // package.json interno sem "name"
    writeFileSync(join(pkgDir, 'lib/index.js'), 'exports.k = 3;');
    writeFileSync(join(pkgDir, 'LICENSE'), 'MIT License\n\nCopyright (c) Fake Geo Authors');
    symlinkSync(pkgDir, join(dir, 'node_modules/fake-geo'), 'dir'); // como o pnpm faz
    const toolPath = join(dir, 'src/tool.ts');
    writeFileSync(toolPath, readFileSync(toolPath, 'utf8').replace(
      "import { createAbortError",
      "import { k } from 'fake-geo';\nexport const K = k;\nimport { createAbortError",
    ).replace('stlBuffer: cubeStl(Number(values.size))', 'stlBuffer: cubeStl(Number(values.size) + K * 0)'));

    const out = mkdtempSync(join(tmpdir(), 'imprime-tool-lic-'));
    tmpRoots.push(out);
    const result = await buildProject(dir, out);
    const file = join(result.versionDir, THIRD_PARTY_LICENSES_FILE);
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('- fake-geo@2.1.0 (MIT)');
    expect(text).toContain('Copyright (c) Fake Geo Authors');
    expect(text).toContain('- fake-zlib@1.0.4 (MIT AND Zlib)');
    expect(text).toContain('Copyright (c) Fake Zlib');
    expect(result.files.map((f) => f.path)).toContain(THIRD_PARTY_LICENSES_FILE); // entra no SHA256SUMS
  });

  it('não gera o arquivo quando o bundle não tem pacotes de node_modules', async () => {
    const out = mkdtempSync(join(tmpdir(), 'imprime-tool-nolic-'));
    tmpRoots.push(out);
    const result = await buildProject(FIXTURE, out);
    expect(existsSync(join(result.versionDir, THIRD_PARTY_LICENSES_FILE))).toBe(false);
  });
});

describe('imprime-tool dev', () => {
  it('serve runtime com MIME correto, 404 real e sem path traversal', async () => {
    const dir = copyFixture();
    const dev = await startDevServer({ dir, port: 0 });
    try {
      const base = `http://127.0.0.1:${dev.port}`;
      const home = await fetch(`${base}/`);
      expect(home.headers.get('content-type')).toMatch(/text\/html/);
      const manifest = await fetch(`${base}/tools-runtime/sample-cube/0.0.1/manifest.json`);
      expect(manifest.headers.get('content-type')).toBe('application/json; charset=utf-8');
      const worker = await fetch(`${base}/tools-runtime/sample-cube/0.0.1/worker.mjs`);
      expect(worker.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
      const client = await fetch(`${base}/__dev/client.js`);
      expect(client.status).toBe(200);
      expect((await fetch(`${base}/tools-runtime/nao-existe.json`)).status).toBe(404);
      expect((await fetch(`${base}/tools-runtime/%2e%2e/%2e%2e/manifest.json`)).status).toBe(404);
      expect((await fetch(`${base}/fonts/x.ttf`)).status).toBe(404);
    } finally {
      await dev.close();
    }
  });
});

describe('embed-app', () => {
  const EMBED = fileURLToPath(new URL('./fixtures/sample-embed', import.meta.url));

  it('validate aceita o projeto Vite e exige index.html/vite.config', async () => {
    expect((await validateProject(EMBED)).errors).toEqual([]);
    const dir = mkdtempSync(join(fileURLToPath(new URL('./fixtures', import.meta.url)), '.tmp-'));
    tmpRoots.push(dir);
    cpSync(EMBED, dir, { recursive: true });
    rmSync(join(dir, 'vite.config.mjs'));
    expect((await validateProject(dir)).errors.join('\n')).toMatch(/vite\.config/);
  });

  it('build roda o Vite do projeto, gera caminhos relativos com SRI e SHA256SUMS', async () => {
    const out = mkdtempSync(join(tmpdir(), 'imprime-tool-embed-'));
    tmpRoots.push(out);
    const result = await buildProject(EMBED, out);
    const paths = result.files.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['index.html', 'manifest.json', 'locales/pt.json']));
    expect(paths.some((p) => /^assets\/.+\.js$/.test(p))).toBe(true);
    expect(paths.some((p) => /^assets\/.+\.css$/.test(p))).toBe(true);
    const html = readFileSync(join(result.versionDir, 'index.html'), 'utf8');
    const script = /<script[^>]+src="(\.\/assets\/[^"]+\.js)"[^>]*>/.exec(html)!;
    expect(script[0]).toMatch(/integrity="sha384-[A-Za-z0-9+/=]+"/);
    expect(/<link[^>]+rel="stylesheet"[^>]+integrity="sha384-/.test(html)).toBe(true);
    expect(html).not.toMatch(/(src|href)="\//);
    // O hash do SRI confere com o arquivo publicado.
    const { createHash } = await import('node:crypto');
    const expected = createHash('sha384').update(readFileSync(join(result.versionDir, script[1]!))).digest('base64');
    expect(script[0]).toContain(`sha384-${expected}`);
  });

  it('SRI recusa referências externas, absolutas ou fora da versão', async () => {
    const { addSubresourceIntegrity } = await import('../src/embed-build.ts');
    for (const bad of [
      '<script type="module" src="https://cdn.test/x.js"></script>',
      '<script type="module" src="/assets/x.js"></script>',
      '<link rel="stylesheet" href="../fora.css">',
      '<link rel="icon" href="https://cdn.test/i.png">',
    ]) {
      const dir = mkdtempSync(join(tmpdir(), 'imprime-tool-sri-'));
      tmpRoots.push(dir);
      writeFileSync(join(dir, 'index.html'), `<!doctype html><html><head>${bad}</head></html>`);
      await expect(addSubresourceIntegrity(dir)).rejects.toThrow(/externo|absoluto|inexistente|fora/);
    }
  });
});
