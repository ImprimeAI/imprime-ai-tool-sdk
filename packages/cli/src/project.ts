import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';
import { TOOL_LOCALES, validateManifest, type ToolLocale, type ToolManifestV1 } from '@imprimeai/tool-protocol';
import type { ParametricToolDefinition } from '@imprimeai/tool-core';

/**
 * Convenção de projeto de ferramenta (parametric-module):
 *   manifest.json
 *   src/tool.ts    -> `export default defineParametricTool({...})`
 *   src/worker.ts  -> `runParametricToolWorker(tool)`
 *   locales/{pt,en,es}.json
 *   assets/        (opcional, copiado para o bundle)
 */
export interface ToolProject {
  dir: string;
  manifest: ToolManifestV1;
  toolSource: string;
  workerSource: string;
}

export class CliError extends Error {
  override name = 'CliError';
}

export function loadProject(dirArg = '.'): ToolProject {
  const dir = resolve(dirArg);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new CliError(`manifest.json não encontrado em ${dir}.`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new CliError(`manifest.json não é JSON válido: ${(err as Error).message}`);
  }
  const check = validateManifest(raw);
  if (!check.ok) throw new CliError(`manifest.json inválido:\n- ${check.errors.join('\n- ')}`);
  return {
    dir,
    manifest: check.value,
    toolSource: join(dir, 'src', 'tool.ts'),
    workerSource: join(dir, 'src', 'worker.ts'),
  };
}

export function readLocale(project: ToolProject, locale: ToolLocale): Record<string, unknown> {
  const path = join(project.dir, project.manifest.locales[locale]);
  if (!existsSync(path)) throw new CliError(`Dicionário ${locale} ausente: ${project.manifest.locales[locale]}`);
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(`Dicionário ${locale} deve ser um objeto JSON.`);
  }
  return parsed as Record<string, unknown>;
}

/** Achata { a: { b: 'x' } } em { 'a.b': 'x' }. */
export function flattenMessages(obj: Record<string, unknown>, prefix = '', out = new Map<string, string>()) {
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(full, value);
    else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      flattenMessages(value as Record<string, unknown>, full, out);
    } else {
      throw new CliError(`Valor não textual na chave "${full}".`);
    }
  }
  return out;
}

export function allLocales(project: ToolProject): Record<ToolLocale, Map<string, string>> {
  const result = {} as Record<ToolLocale, Map<string, string>>;
  for (const locale of TOOL_LOCALES) result[locale] = flattenMessages(readLocale(project, locale));
  return result;
}

/** Importa src/tool.ts no Node (bundle temporário dentro do projeto para resolver node_modules dele). */
export async function importToolDefinition(project: ToolProject): Promise<ParametricToolDefinition> {
  if (!existsSync(project.toolSource)) throw new CliError('src/tool.ts não encontrado.');
  const outDir = join(project.dir, 'node_modules', '.imprime-tool');
  await mkdir(outDir, { recursive: true });
  const outFile = join(outDir, `tool-${Date.now()}.mjs`);
  await esbuild({
    entryPoints: [project.toolSource],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
    logLevel: 'silent',
  });
  const mod = (await import(pathToFileURL(outFile).href)) as { default?: ParametricToolDefinition };
  if (!mod.default || typeof mod.default.generate !== 'function') {
    throw new CliError('src/tool.ts deve exportar por padrão o resultado de defineParametricTool().');
  }
  return mod.default;
}

export async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}
