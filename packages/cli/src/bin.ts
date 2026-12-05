#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buildProject } from './build.js';
import { startDevServer } from './dev.js';
import { CliError } from './project.js';
import { validateProject } from './validate.js';

const USAGE = `imprime-tool <comando> [pasta]

Comandos:
  validate [pasta]                 Valida manifest, dicionários pt/en/es e chaves usadas no schema
  build [pasta] [--out dir]        Gera <out>/tools-runtime/<id>/<versão>/ + SHA256SUMS
  dev [pasta] [--port n] [--fonts dir] [--openscad dir]
                                   Dev-host local (127.0.0.1) com rebuild automático
`;

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      port: { type: 'string' },
      fonts: { type: 'string' },
      openscad: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, dir = '.'] = positionals;
  if (!command || values.help) {
    console.log(USAGE);
    return command ? 0 : 1;
  }

  switch (command) {
    case 'validate': {
      const report = await validateProject(dir);
      for (const w of report.warnings) console.warn(`aviso: ${w}`);
      if (report.errors.length > 0) {
        console.error(report.errors.map((e) => `erro: ${e}`).join('\n'));
        return 1;
      }
      console.log(`✔ ${report.project.manifest.id}@${report.project.manifest.version} válido`);
      return 0;
    }
    case 'build': {
      const result = await buildProject(dir, values.out);
      for (const f of result.files) console.log(`${f.sha256.slice(0, 12)}  ${String(f.bytes).padStart(9)}  ${f.path}`);
      console.log(`✔ bundle em ${result.versionDir}`);
      return 0;
    }
    case 'dev': {
      await startDevServer({
        dir,
        port: values.port ? Number(values.port) : undefined,
        fontsDir: values.fonts,
        openscadDir: values.openscad,
      });
      return await new Promise<number>(() => {}); // mantém o processo vivo
    }
    default:
      console.error(`Comando desconhecido "${command}".\n\n${USAGE}`);
      return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof CliError ? `erro: ${err.message}` : err);
    process.exit(1);
  },
);
