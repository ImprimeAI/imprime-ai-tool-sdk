import { createServer, type ServerResponse } from 'node:http';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { buildProject, type BuildResult } from './build.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

export interface DevOptions {
  dir?: string;
  port?: number;
  /** Pasta com LiberationSans-*.ttf servida em /fonts/ (ex.: ../imprime-ai-ui/public/fonts). */
  fontsDir?: string;
  /** Pasta com openscad-worker.mjs + openscad.js servida em /openscad/ (ex.: ../imprime-ai-ui/public/openscad). */
  openscadDir?: string;
}

/** Resolve caminho dentro de `root` sem permitir sair dele. */
function safeJoin(root: string, urlPath: string): string | null {
  const decoded = decodeURIComponent(urlPath);
  if (decoded.includes('\0')) return null;
  const full = normalize(join(root, decoded));
  return full === root || full.startsWith(root + sep) ? full : null;
}

async function sendFile(res: ServerResponse, path: string | null) {
  if (!path || !existsSync(path) || !(await stat(path)).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[extname(path)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(await readFile(path));
}

async function bundleClient(kind: string): Promise<string> {
  const file = kind === 'embed-app' ? './dev-host/embed-client.js' : './dev-host/client.js';
  const entry = fileURLToPath(new URL(file, import.meta.url));
  const result = await esbuild({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
  });
  return result.outputFiles[0]!.text;
}

export async function startDevServer(options: DevOptions = {}) {
  const port = options.port ?? 5178;
  let current: BuildResult = await buildProject(options.dir ?? '.');
  let lastError: string | null = null;
  const isEmbed = current.project.manifest.kind === 'embed-app';
  const client = await bundleClient(current.project.manifest.kind);
  const fontsDir = options.fontsDir ? resolve(options.fontsDir) : null;
  const openscadDir = options.openscadDir ? resolve(options.openscadDir) : null;
  const { id, version } = current.project.manifest;
  const base = `/tools-runtime/${id}/${version}/`;

  const rebuild = (() => {
    let timer: NodeJS.Timeout | null = null;
    return () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          current = await buildProject(options.dir ?? '.');
          lastError = null;
          console.log(`[imprime-tool] rebuild ok (${new Date().toLocaleTimeString()})`);
        } catch (err) {
          lastError = (err as Error).message;
          console.error(`[imprime-tool] rebuild falhou:\n${lastError}`);
        }
      }, 150);
    };
  })();
  const watchers: FSWatcher[] = [];
  for (const sub of ['src', 'locales', 'assets', 'public']) {
    const p = join(current.project.dir, sub);
    if (existsSync(p)) watchers.push(watch(p, { recursive: true }, rebuild));
  }
  watchers.push(watch(join(current.project.dir, 'manifest.json'), rebuild));
  if (isEmbed && existsSync(join(current.project.dir, 'index.html'))) {
    watchers.push(watch(join(current.project.dir, 'index.html'), rebuild));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    try {
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': MIME['.html']!, 'cache-control': 'no-store' });
        res.end(`<!doctype html><html lang="pt"><head><meta charset="utf-8"><title>imprime-tool dev — ${id}</title>
<style>body{font:14px system-ui;margin:24px;color:#18181b;max-width:720px}form{display:grid;gap:10px;margin:16px 0}
label{display:grid;gap:4px;color:#52525b}input,select,textarea{font:inherit;padding:6px 8px;border:1px solid #e4e4e7;border-radius:6px}
button{font:inherit;padding:8px 12px;border-radius:6px;border:0;background:#7c3aed;color:#fff;margin-right:8px;cursor:pointer}
button.secondary{background:#e4e4e7;color:#18181b}.status{color:#71717a}.warn{color:#b45309}h1{letter-spacing:-.02em}
${isEmbed ? 'body{max-width:none;margin:0}#app{display:flex;gap:16px;height:100vh}iframe.app{width:384px;height:100%;border:0;border-right:1px solid #e4e4e7}.side{padding:16px;overflow:auto;flex:1}.side button,.side select{margin:4px 8px 4px 0}' : ''}</style></head>
<body>${lastError ? `<pre style="color:#b91c1c">${lastError.replace(/[<&]/g, '')}</pre>` : ''}<div id="app" data-base="${base}" data-openscad="${openscadDir ? 1 : 0}"></div>
<script type="module" src="/__dev/client.js"></script></body></html>`);
        return;
      }
      if (url.pathname === '/__dev/client.js') {
        res.writeHead(200, { 'content-type': MIME['.js']!, 'cache-control': 'no-store' }).end(client);
        return;
      }
      if (url.pathname.startsWith('/tools-runtime/')) {
        await sendFile(res, safeJoin(resolve(current.outRoot), url.pathname));
        return;
      }
      if (url.pathname.startsWith('/openscad/') && openscadDir) {
        await sendFile(res, safeJoin(openscadDir, url.pathname.slice('/openscad'.length)));
        return;
      }
      if (url.pathname.startsWith('/fonts/') && fontsDir) {
        await sendFile(res, safeJoin(fontsDir, url.pathname.slice('/fonts'.length)));
        return;
      }
      await sendFile(res, null);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end((err as Error).message);
    }
  });

  await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen));
  const actualPort = (server.address() as AddressInfo).port;
  console.log(`[imprime-tool] dev-host em http://127.0.0.1:${actualPort}/  (ferramenta ${id}@${version})`);
  if (!fontsDir) console.warn('[imprime-tool] sem --fonts: ferramentas que usam texto falharão ao carregar fontes.');
  return {
    port: actualPort,
    close: async () => {
      watchers.forEach((w) => w.close());
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
