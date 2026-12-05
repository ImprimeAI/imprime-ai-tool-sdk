import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { build as esbuild, type BuildOptions } from 'esbuild';
import { TOOL_LOCALES } from '@imprimeai/tool-protocol';
import { buildEmbedApp } from './embed-build.js';
import {
  collectBundledPackages,
  collectBundledPackagesFromFiles,
  formatThirdPartyLicenses,
  type BundledPackage,
} from './licenses.js';
import { CliError, sha256File, type ToolProject } from './project.js';
import { validateProject } from './validate.js';

/** Arquivo com as licenças dos pacotes de terceiros embutidos no bundle. */
export const THIRD_PARTY_LICENSES_FILE = 'THIRD_PARTY_LICENSES.txt';

/** Limite por arquivo do bundle (o maior arquivo de ferramenta hoje fica bem abaixo disso). */
export const MAX_BUNDLE_FILE_BYTES = 8 * 1024 * 1024;

export interface BuildResult {
  project: ToolProject;
  /** Raiz pronta para copiar no bucket/public: contém tools-runtime/<id>/<version>/ */
  outRoot: string;
  versionDir: string;
  files: Array<{ path: string; bytes: number; sha256: string }>;
}

export function workerBuildOptions(project: ToolProject, outfile: string): BuildOptions {
  return {
    entryPoints: [project.workerSource],
    outfile,
    absWorkingDir: project.dir,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    sourcemap: false,
    legalComments: 'linked',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
  };
}

async function listFiles(dir: string, out: string[] = []): Promise<string[]> {
  const { readdir } = await import('node:fs/promises');
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) await listFiles(p, out);
    else out.push(p);
  }
  return out;
}

/**
 * Gera dist/tools-runtime/<id>/<version>/ com worker, manifest, locales, assets e SHA256SUMS.
 * O manifest é copiado sem alterações (o publicador calcula o integrity do catálogo).
 */
export async function buildProject(dir = '.', outDirArg?: string): Promise<BuildResult> {
  const report = await validateProject(dir);
  if (report.errors.length > 0) {
    throw new CliError(`Validação falhou:\n- ${report.errors.join('\n- ')}`);
  }
  const { project } = report;
  const { id, version, entry } = project.manifest;
  const outRoot = outDirArg ?? join(project.dir, 'dist');
  const versionDir = join(outRoot, 'tools-runtime', id, version);
  await rm(versionDir, { recursive: true, force: true });
  await mkdir(versionDir, { recursive: true });

  // Licenças de terceiros: comentários @license nem sempre existem (ex.: opentype.js),
  // então o texto vem do LICENSE de cada pacote que entrou no bundle.
  let bundled: BundledPackage[];
  if (project.manifest.kind === 'embed-app') {
    const { moduleIds } = await buildEmbedApp(project, versionDir);
    bundled = collectBundledPackagesFromFiles(moduleIds);
  } else {
    const built = await esbuild({ ...workerBuildOptions(project, join(versionDir, entry)), metafile: true });
    bundled = collectBundledPackages(built.metafile, project.dir);
  }
  if (bundled.length > 0) {
    await writeFile(join(versionDir, THIRD_PARTY_LICENSES_FILE), formatThirdPartyLicenses(entry, bundled));
  }
  await cp(join(project.dir, 'manifest.json'), join(versionDir, 'manifest.json'));
  for (const locale of TOOL_LOCALES) {
    const rel = project.manifest.locales[locale];
    await mkdir(dirname(join(versionDir, rel)), { recursive: true });
    await cp(join(project.dir, rel), join(versionDir, rel));
  }
  // No embed-app os assets do app são do Vite (public/); assets/ é só para parametric-module.
  const assetsDir = join(project.dir, 'assets');
  if (project.manifest.kind !== 'embed-app' && existsSync(assetsDir)) await cp(assetsDir, join(versionDir, 'assets'), { recursive: true });
  const license = join(project.dir, 'LICENSE');
  if (existsSync(license)) await cp(license, join(versionDir, 'LICENSE.txt'));

  const files: BuildResult['files'] = [];
  for (const file of (await listFiles(versionDir)).sort()) {
    if (basename(file) === 'SHA256SUMS') continue;
    const bytes = (await stat(file)).size;
    if (bytes > MAX_BUNDLE_FILE_BYTES) {
      throw new CliError(`${relative(versionDir, file)} tem ${bytes} bytes (limite ${MAX_BUNDLE_FILE_BYTES}).`);
    }
    files.push({ path: relative(versionDir, file).split('\\').join('/'), bytes, sha256: await sha256File(file) });
  }
  await writeFile(
    join(versionDir, 'SHA256SUMS'),
    files.map((f) => `${f.sha256}  ${f.path}`).join('\n') + '\n',
  );
  return { project, outRoot, versionDir, files };
}
