import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CliError, type ToolProject } from './project.js';

/**
 * Build de apps `embed-app` com o Vite do PRÓPRIO projeto da ferramenta (devDependency dele).
 * O CLI só força o que o Host exige: caminhos relativos (`base: './'`), saída na pasta da versão,
 * sem sourcemap e sem polyfill de modulepreload.
 */

interface ViteLike {
  build(config: Record<string, unknown>): Promise<unknown>;
}

interface RollupChunkLike {
  type: 'chunk' | 'asset';
  moduleIds?: string[];
}

/** Importa o `vite` instalado no projeto da ferramenta (não o do SDK). */
export async function importProjectVite(projectDir: string): Promise<ViteLike> {
  const req = createRequire(join(projectDir, 'package.json'));
  let pkgPath: string;
  try {
    pkgPath = req.resolve('vite/package.json');
  } catch {
    throw new CliError('embed-app requer "vite" nas devDependencies do projeto da ferramenta.');
  }
  type Target = string | { import?: Target; default?: Target } | undefined;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { exports?: Target | Record<string, Target>; module?: string; main?: string };
  const pick = (t: Target): string | undefined =>
    typeof t === 'string' ? t : t ? (pick(t.import) ?? pick(t.default)) : undefined;
  const exp = pkg.exports;
  const dot = typeof exp === 'object' && exp !== null && '.' in exp ? (exp as Record<string, Target>)['.'] : (exp as Target);
  const rel = pick(dot) ?? pkg.module ?? pkg.main;
  if (!rel) throw new CliError('Não foi possível localizar o entrypoint ESM do vite.');
  return (await import(pathToFileURL(join(dirname(pkgPath), rel)).href)) as ViteLike;
}

function collectModuleIds(result: unknown): string[] {
  const outputs = Array.isArray(result) ? result : [result];
  const ids = new Set<string>();
  for (const out of outputs) {
    const chunks = (out as { output?: RollupChunkLike[] } | null)?.output ?? [];
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') for (const id of chunk.moduleIds ?? []) ids.add(id);
    }
  }
  return [...ids];
}

const TAG_RE = /<(script|link)\b([^>]*)>/gi;
const ATTR_RE = (name: string) => new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');

function attrValue(attrs: string, name: string): string | null {
  const m = ATTR_RE(name).exec(attrs);
  return m ? (m[2] ?? m[3] ?? '') : null;
}

/**
 * Adiciona `integrity="sha384-…"` aos <script src> e <link rel=stylesheet|modulepreload> do index.html.
 * O Host confere o SHA-256 do index.html (catálogo) antes de montar o iframe; com SRI, o navegador
 * recusa qualquer JS/CSS do app que não seja exatamente o publicado. Recusa referências absolutas
 * ou externas: o app só pode carregar arquivos da própria pasta da versão.
 */
export async function addSubresourceIntegrity(versionDir: string, htmlFile = 'index.html'): Promise<void> {
  const htmlPath = join(versionDir, htmlFile);
  const html = await readFile(htmlPath, 'utf8');
  const root = resolve(versionDir);
  const out = html.replace(TAG_RE, (tag, name: string, attrs: string) => {
    const isScript = name.toLowerCase() === 'script';
    const ref = attrValue(attrs, isScript ? 'src' : 'href');
    if (ref === null) return tag;
    const isExternal = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(ref);
    if (!isScript) {
      const rel = (attrValue(attrs, 'rel') ?? '').toLowerCase();
      if (rel !== 'stylesheet' && rel !== 'modulepreload') {
        // Outros <link> (ex.: ícone) não executam código: só não podem apontar para fora.
        if (isExternal && !/^data:/i.test(ref)) {
          throw new CliError(`index.html referencia recurso externo/absoluto: ${ref}`);
        }
        return tag;
      }
    }
    if (isExternal) {
      throw new CliError(`index.html referencia recurso externo/absoluto: ${ref} (use caminhos relativos).`);
    }
    const file = resolve(root, ref.split(/[?#]/)[0]!);
    if (!file.startsWith(root + sep) || !existsSync(file)) {
      throw new CliError(`index.html referencia arquivo inexistente ou fora da versão: ${ref}`);
    }
    if (attrValue(attrs, 'integrity') !== null) return tag;
    const digest = createHash('sha384').update(readFileSync(file)).digest('base64');
    const selfClosing = /\/\s*$/.test(attrs);
    const base = selfClosing ? attrs.replace(/\/\s*$/, '') : attrs;
    return `<${name}${base} integrity="sha384-${digest}"${selfClosing ? ' /' : ''}>`;
  });
  await writeFile(htmlPath, out);
}

/** Roda o build do Vite do projeto direto em `versionDir` e devolve os módulos embutidos. */
export async function buildEmbedApp(project: ToolProject, versionDir: string): Promise<{ moduleIds: string[] }> {
  const vite = await importProjectVite(project.dir);
  let result: unknown;
  try {
    result = await vite.build({
      root: project.dir,
      base: './',
      logLevel: 'warn',
      clearScreen: false,
      build: {
        outDir: versionDir,
        emptyOutDir: true,
        sourcemap: false,
        reportCompressedSize: false,
        modulePreload: { polyfill: false },
      },
    });
  } catch (err) {
    throw new CliError(`vite build falhou: ${(err as Error).message}`);
  }
  for (const reserved of ['manifest.json', 'locales', 'SHA256SUMS']) {
    if (existsSync(join(versionDir, reserved))) {
      throw new CliError(`O build do app gerou "${reserved}", que é reservado para o pacote da ferramenta.`);
    }
  }
  if (!existsSync(join(versionDir, project.manifest.entry))) {
    throw new CliError(`O build do app não gerou ${project.manifest.entry}.`);
  }
  await addSubresourceIntegrity(versionDir, project.manifest.entry);
  return { moduleIds: collectModuleIds(result) };
}
