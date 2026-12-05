import { OpenScadClient, type OpenScadClientOptions } from './client.js';

/**
 * Cliente OpenSCAD da ferramenta (um por Worker/app), configurado a partir do ToolHostContext no `setup`.
 * Mesmo padrão de `configureToolFonts`: o gerador chama `getOpenScadClient()` sem depender do Host.
 */
let shared: OpenScadClient | null = null;

export type OpenScadSource =
  | { openscadWorkerUrl?: string; fontsBaseUrl?: string }
  | OpenScadClient
  | null;

export function configureOpenScad(
  source: OpenScadSource,
  options: Omit<OpenScadClientOptions, 'workerUrl' | 'fontsBaseUrl'> = {},
): void {
  shared?.dispose();
  if (source instanceof OpenScadClient || source === null) {
    shared = source;
    return;
  }
  shared = source.openscadWorkerUrl
    ? new OpenScadClient({ ...options, workerUrl: source.openscadWorkerUrl, fontsBaseUrl: source.fontsBaseUrl })
    : null;
}

export function getOpenScadClient(): OpenScadClient {
  if (!shared) throw new Error('OpenSCAD indisponível: o Host não informou openscadWorkerUrl.');
  return shared;
}
