import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Metafile } from 'esbuild';

export interface BundledPackage {
  name: string;
  version: string;
  license: string;
  licenseText: string | null;
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;

/** Sobe a partir do arquivo até o package.json com "name" (ignora package.json internos sem nome). */
function findPackageRoot(file: string): string | null {
  let dir = dirname(file);
  while (dir.includes('node_modules')) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        if (typeof JSON.parse(readFileSync(pkg, 'utf8')).name === 'string') return dir;
      } catch {
        // package.json ilegível: continua subindo
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Resolve uma dependência a partir da raiz de um pacote (algoritmo do Node: sobe procurando node_modules/<dep>). */
function resolveDependencyRoot(fromRoot: string, dep: string): string | null {
  let dir = fromRoot;
  for (;;) {
    const candidate = join(dir, 'node_modules', dep);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function licenseString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof (raw as { type?: unknown }).type === 'string') {
    return (raw as { type: string }).type;
  }
  return 'NÃO DECLARADA';
}

/**
 * Lista os pacotes de node_modules que entraram no bundle (pelo metafile do esbuild) e,
 * de forma conservadora, as dependências declaradas deles (dists pré-empacotados, como o
 * jszip.min.js, embutem pako e outros sem aparecer no metafile). Inclui a licença declarada
 * e o texto dos arquivos LICENSE/NOTICE de cada um.
 */
export function collectBundledPackages(metafile: Metafile, workingDir: string): BundledPackage[] {
  return collectBundledPackagesFromFiles(Object.keys(metafile.inputs).map((input) => resolve(workingDir, input)));
}

/** Mesmo levantamento a partir de caminhos absolutos dos módulos embutidos (ex.: moduleIds do Rollup/Vite). */
export function collectBundledPackagesFromFiles(files: Iterable<string>): BundledPackage[] {
  const roots = new Set<string>();
  for (const raw of files) {
    const file = raw.split('?')[0]!;
    if (!file.includes('node_modules') || file.startsWith('\0')) continue;
    const root = findPackageRoot(file);
    if (root) roots.add(realpathSync(root));
  }
  const queue = [...roots];
  while (queue.length > 0) {
    const root = queue.pop()!;
    const deps = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }).dependencies;
    for (const dep of Object.keys(deps ?? {})) {
      const depRoot = resolveDependencyRoot(root, dep);
      if (depRoot && !roots.has(depRoot)) {
        roots.add(depRoot);
        queue.push(depRoot);
      }
    }
  }
  const packages = new Map<string, BundledPackage>();
  for (const root of roots) {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
    const name = String(pkg.name);
    const version = String(pkg.version ?? '0.0.0');
    const texts = readdirSync(root)
      .filter((f) => LICENSE_FILE.test(f))
      .sort()
      .map((f) => readFileSync(join(root, f), 'utf8').trim());
    packages.set(`${name}@${version}`, {
      name,
      version,
      license: licenseString(pkg.license),
      licenseText: texts.length > 0 ? texts.join('\n\n') : null,
    });
  }
  return [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

export function formatThirdPartyLicenses(entry: string, packages: readonly BundledPackage[]): string {
  const lines = [
    `Licenças de terceiros incluídas em ${entry}`,
    `Third-party licenses bundled in ${entry}`,
    '',
    ...packages.map((p) => `- ${p.name}@${p.version} ${p.license.startsWith("(") ? p.license : `(${p.license})`}`),
  ];
  for (const p of packages) {
    lines.push('', '='.repeat(72), `${p.name}@${p.version} — ${p.license}`, '='.repeat(72), '');
    lines.push(p.licenseText ?? `(o pacote não inclui arquivo de licença; licença declarada: ${p.license})`);
  }
  return lines.join('\n') + '\n';
}
