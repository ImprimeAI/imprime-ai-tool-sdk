import type { GeneratedPlate } from '@imprimeai/tool-protocol';
import { extractOffHexColors, offBufferTo3mf, offBufferToBinaryStl } from '@imprimeai/tool-exporters';
import { createOpenScadAbortError, type OpenScadClient, type OpenScadVirtualFile } from './client.js';
import { resolveAllPrintPlateViews } from './scad-source.js';

export interface CompileScadToPlatesOptions {
  modelName?: string;
  baseFileName?: string;
  virtualFiles?: readonly OpenScadVirtualFile[];
  entryModule?: string | null;
  multiPlate?: boolean;
  /** Nomes amigáveis por placa (mw_plate_1 → plateLabels[0]). */
  plateLabels?: readonly string[];
  signal?: AbortSignal;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createOpenScadAbortError();
}

/**
 * Compila um script OpenSCAD em placas prontas para o estúdio e o /print (STL, 3MF colorido,
 * preview OFF e cores). Port de compileToolScadToPlates do imprime-ai-ui; o cache LRU de lá só
 * vale para scripts sem arquivos virtuais e entra quando houver consumidor.
 */
export async function compileScadToPlates(
  client: OpenScadClient,
  scadCode: string,
  options: CompileScadToPlatesOptions = {},
): Promise<GeneratedPlate[]> {
  throwIfAborted(options.signal);
  const baseName = options.modelName?.trim() || 'Modelo 3D';
  const baseSlug = (options.baseFileName?.trim() || 'modelo-3d').replace(/\.3mf$/i, '');

  const targets: Array<{ moduleId: string | null; label: string; suffix: string }> = [];
  if (options.multiPlate) {
    const views = resolveAllPrintPlateViews(scadCode);
    views.forEach((view, index) => {
      targets.push({
        moduleId: view.id,
        label: options.plateLabels?.[index] ?? view.label,
        suffix: views.length > 1 ? `-plate-${index + 1}` : '',
      });
    });
  }
  if (targets.length === 0) targets.push({ moduleId: options.entryModule ?? null, label: 'Mesa 1', suffix: '' });

  const plates: GeneratedPlate[] = [];
  for (const target of targets) {
    throwIfAborted(options.signal);
    const preview = await client.compileToOff(scadCode, {
      entryModule: target.moduleId,
      virtualFiles: options.virtualFiles,
      signal: options.signal,
    });
    throwIfAborted(options.signal);
    const stlBuffer = offBufferToBinaryStl(preview.buffer);
    const threeMfBuffer = await offBufferTo3mf(preview.buffer, { modelName: baseName, plateName: target.label });
    plates.push({
      name: targets.length > 1 ? `${baseName} · ${target.label}` : baseName,
      fileName: `${baseSlug}${target.suffix}.3mf`,
      stlBuffer,
      threeMfBuffer,
      previewBuffer: preview.buffer.slice(0),
      previewFormat: 'OFF',
      detectedColors: extractOffHexColors(preview.buffer),
    });
  }
  return plates;
}
