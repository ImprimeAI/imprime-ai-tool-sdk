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

// Cache LRU de placas por script (mesma regra do imprime-ai-ui: só scripts sem arquivos virtuais).
const MAX_CACHE_ENTRIES = 16;
const plateCache = new Map<string, GeneratedPlate[]>();

function buildCacheKey(scadCode: string, options: CompileScadToPlatesOptions): string {
  return [
    scadCode,
    options.entryModule ?? '',
    options.multiPlate ? 'multi' : 'single',
    options.baseFileName ?? '',
    (options.plateLabels ?? []).join('|'),
    options.modelName ?? '',
  ].join('::');
}

function clonePlate(plate: GeneratedPlate): GeneratedPlate {
  return {
    name: plate.name,
    fileName: plate.fileName,
    stlBuffer: plate.stlBuffer.slice(0),
    threeMfBuffer: plate.threeMfBuffer ? plate.threeMfBuffer.slice(0) : undefined,
    previewBuffer: plate.previewBuffer ? plate.previewBuffer.slice(0) : undefined,
    previewFormat: plate.previewFormat,
    detectedColors: plate.detectedColors ? [...plate.detectedColors] : undefined,
  };
}

/** Esvazia o cache de placas (ex.: em testes). */
export function clearScadPlateCache(): void {
  plateCache.clear();
}

/**
 * Compila um script OpenSCAD em placas prontas para o estúdio e o /print (STL, 3MF colorido,
 * preview OFF e cores). Port de compileToolScadToPlates do imprime-ai-ui, com o mesmo cache LRU
 * (16 entradas) para scripts sem arquivos virtuais. Cada chamada devolve cópias dos buffers.
 */
export async function compileScadToPlates(
  client: OpenScadClient,
  scadCode: string,
  options: CompileScadToPlatesOptions = {},
): Promise<GeneratedPlate[]> {
  throwIfAborted(options.signal);
  const cacheKey = options.virtualFiles?.length ? null : buildCacheKey(scadCode, options);
  const cached = cacheKey ? plateCache.get(cacheKey) : undefined;
  if (cacheKey && cached) {
    plateCache.delete(cacheKey);
    plateCache.set(cacheKey, cached);
    return cached.map(clonePlate);
  }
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
  if (cacheKey) {
    plateCache.set(cacheKey, plates.map(clonePlate));
    if (plateCache.size > MAX_CACHE_ENTRIES) {
      const oldest = plateCache.keys().next().value;
      if (oldest !== undefined) plateCache.delete(oldest);
    }
  }
  return plates;
}
