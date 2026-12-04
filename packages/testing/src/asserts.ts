import JSZip from 'jszip';
import { analyzeTriangles, binaryStlToPositions, type MeshAnalysis } from '@imprimeai/tool-exporters';

export class ToolAssertionError extends Error {
  override name = 'ToolAssertionError';
}

function fail(message: string): never {
  throw new ToolAssertionError(message);
}

/** Analisa um STL binário (watertight, degenerados, caixa). */
export function analyzeStl(buffer: ArrayBuffer): MeshAnalysis {
  return analyzeTriangles(binaryStlToPositions(buffer));
}

/** Malha fechada, sem triângulos degenerados e com ao menos um triângulo. */
export function assertWatertightStl(buffer: ArrayBuffer, label = 'STL'): MeshAnalysis {
  const analysis = analyzeStl(buffer);
  if (analysis.triangles === 0) fail(`${label}: nenhum triângulo.`);
  if (analysis.degenerateTriangles !== 0) {
    fail(`${label}: ${analysis.degenerateTriangles} triângulo(s) degenerado(s).`);
  }
  if (!analysis.watertight) {
    fail(`${label}: malha aberta (openEdges=${analysis.openEdges}, nonManifold=${analysis.nonManifoldEdges}).`);
  }
  return analysis;
}

/** Peça apoiada na mesa: min.z = 0 (tolerância em mm). */
export function assertGroundedZ0(buffer: ArrayBuffer, label = 'STL', toleranceMm = 1e-3): MeshAnalysis {
  const analysis = analyzeStl(buffer);
  if (Math.abs(analysis.min.z) > toleranceMm) fail(`${label}: min.z = ${analysis.min.z} (esperado 0).`);
  return analysis;
}

/** Cabe na mesa (maior dimensão XY e altura). */
export function assertFitsBed(buffer: ArrayBuffer, maxBedMm: number, label = 'STL'): MeshAnalysis {
  const analysis = analyzeStl(buffer);
  const { x, y, z } = analysis.size;
  if (x > maxBedMm || y > maxBedMm || z > maxBedMm) {
    fail(`${label}: ${x}×${y}×${z} mm excede a mesa de ${maxBedMm} mm.`);
  }
  return analysis;
}

/** Estrutura mínima de um .3mf: ZIP com content types, rels e modelo com malha. */
export async function assertValid3mf(buffer: ArrayBuffer, label = '3MF'): Promise<void> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    fail(`${label}: não é um ZIP válido.`);
  }
  for (const required of ['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model']) {
    if (!zip.file(required)) fail(`${label}: arquivo obrigatório ausente "${required}".`);
  }
  const model = await zip.file('3D/3dmodel.model')!.async('string');
  if (!/<model[\s>]/.test(model) || !/<mesh[\s>]/.test(model) || !/<triangle[\s/]/.test(model)) {
    fail(`${label}: 3dmodel.model sem <model>/<mesh>/<triangle>.`);
  }
}
