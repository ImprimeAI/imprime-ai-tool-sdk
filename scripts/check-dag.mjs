#!/usr/bin/env node
// Garante o grafo unidirecional de dependências entre os pacotes do SDK (plano §2.1)
// e proíbe imports do imprime-ai-ui (alias "@/").
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED = {
  'tool-protocol': [],
  'tool-core': ['tool-protocol'],
  'tool-exporters': ['tool-protocol'],
  'tool-geometry': ['tool-protocol', 'tool-core', 'tool-exporters'],
  'tool-testing': ['tool-protocol', 'tool-core', 'tool-exporters'],
  'tool-openscad': ['tool-protocol', 'tool-exporters'],
  'tool-ui-tokens': [],
  'tool-cli': ['tool-protocol', 'tool-core'],
};

const pkgsDir = fileURLToPath(new URL('../packages', import.meta.url));
const errors = [];

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) out.push(p);
  }
  return out;
}

for (const dir of readdirSync(pkgsDir)) {
  const pkgPath = join(pkgsDir, dir, 'package.json');
  if (!existsSync(pkgPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const self = pkg.name.replace('@imprimeai/', '');
  const allowed = ALLOWED[self];
  if (!allowed) {
    errors.push(`${pkg.name}: pacote não registrado no DAG (scripts/check-dag.mjs).`);
    continue;
  }

  const runtimeDeps = { ...pkg.dependencies, ...pkg.peerDependencies };
  for (const dep of Object.keys(runtimeDeps)) {
    if (dep.startsWith('@imprimeai/') && !allowed.includes(dep.slice('@imprimeai/'.length))) {
      errors.push(`${pkg.name} não pode depender de ${dep}.`);
    }
  }

  for (const file of walk(join(pkgsDir, dir, 'src'))) {
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec.startsWith('@/')) errors.push(`${file}: import "${spec}" do imprime-ai-ui é proibido.`);
      if (!spec.startsWith('@imprimeai/')) continue;
      const target = spec.slice('@imprimeai/'.length).split('/')[0];
      if (target === self) continue;
      if (!allowed.includes(target)) errors.push(`${file}: import "${spec}" viola o DAG.`);
      else if (!(spec.split('/').slice(0, 2).join('/') in runtimeDeps)) {
        errors.push(`${file}: "${spec}" usado sem declarar em dependencies/peerDependencies.`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('DAG OK');
