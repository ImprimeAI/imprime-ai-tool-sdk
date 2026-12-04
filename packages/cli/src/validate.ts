import { existsSync } from 'node:fs';
import { TOOL_LOCALES } from '@imprimeai/tool-protocol';
import { allLocales, importToolDefinition, loadProject, type ToolProject } from './project.js';

export interface ValidateReport {
  project: ToolProject;
  errors: string[];
  warnings: string[];
}

/**
 * Valida manifesto, paridade dos dicionários pt/en/es e presença de todas as
 * chaves de tradução usadas pelo schema e presets.
 */
export async function validateProject(dir = '.'): Promise<ValidateReport> {
  const project = loadProject(dir);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (project.manifest.kind !== 'parametric-module') {
    errors.push(`kind "${project.manifest.kind}" ainda não é suportado pelo CLI (chega com a PoC embed-app).`);
    return { project, errors, warnings };
  }
  for (const file of [project.toolSource, project.workerSource]) {
    if (!existsSync(file)) errors.push(`Arquivo obrigatório ausente: ${file.slice(project.dir.length + 1)}`);
  }

  const dicts = allLocales(project);
  const [base, ...others] = TOOL_LOCALES;
  for (const locale of others) {
    for (const key of dicts[base!].keys()) {
      if (!dicts[locale].has(key)) errors.push(`Chave "${key}" ausente em ${locale}.`);
    }
    for (const key of dicts[locale].keys()) {
      if (!dicts[base!].has(key)) errors.push(`Chave "${key}" existe em ${locale} mas não em ${base}.`);
    }
  }

  if (errors.length === 0) {
    const tool = await importToolDefinition(project);
    if (tool.id !== project.manifest.id) {
      errors.push(`id da ferramenta (${tool.id}) diverge do manifest (${project.manifest.id}).`);
    }
    const usedKeys = new Set<string>();
    for (const field of tool.schema) {
      for (const key of [field.labelKey, field.helpKey, field.groupKey, field.placeholderKey]) {
        if (key) usedKeys.add(key);
      }
      for (const option of field.options ?? []) usedKeys.add(option.labelKey);
    }
    for (const preset of tool.presets ?? []) usedKeys.add(preset.labelKey);
    for (const key of usedKeys) {
      for (const locale of TOOL_LOCALES) {
        if (!dicts[locale].has(key)) errors.push(`Tradução "${key}" ausente em ${locale}.`);
      }
    }
    for (const key of dicts[base!].keys()) {
      if (!usedKeys.has(key) && !key.startsWith('meta.') && !key.startsWith('messages.')) {
        warnings.push(`Chave "${key}" não é usada pelo schema/presets.`);
      }
    }
  }

  return { project, errors, warnings };
}
