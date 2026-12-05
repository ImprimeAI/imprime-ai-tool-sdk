import * as THREE from 'three';
import * as opentypeModule from 'opentype.js';
import type { Font as OpenTypeFont } from 'opentype.js';
import type { GeneratedPlate } from '@imprimeai/tool-protocol';
import { meshGroupsTo3mf, positionsToBinaryStl, repairDegenerateTriangles } from '@imprimeai/tool-exporters';

export type ToolFontId = 'sans' | 'sans-bold' | 'sans-italic' | 'sans-bold-italic';

const FONT_FILE_BY_ID: Record<ToolFontId, string> = {
  sans: 'LiberationSans-Regular.ttf',
  'sans-bold': 'LiberationSans-Bold.ttf',
  'sans-italic': 'LiberationSans-Italic.ttf',
  'sans-bold-italic': 'LiberationSans-BoldItalic.ttf',
};

const opentypeApi = (
  typeof (opentypeModule as { parse?: unknown }).parse === 'function'
    ? opentypeModule
    : (opentypeModule as unknown as { default: typeof opentypeModule }).default
) as typeof opentypeModule;

const fontCache = new Map<ToolFontId, Promise<OpenTypeFont>>();

/**
 * Registra manualmente o buffer de uma fonte (útil em testes unitários headless).
 */
export function registerToolFontBuffer(
  fontId: ToolFontId,
  buffer: ArrayBuffer,
): OpenTypeFont {
  const parsed = opentypeApi.parse(buffer.slice(0));
  fontCache.set(fontId, Promise.resolve(parsed));
  return parsed;
}

export function clearToolFontCache(): void {
  fontCache.clear();
}

export type ToolFontSource =
  | { baseUrl: string }
  | { fetchFontBuffer: (filename: string) => Promise<ArrayBuffer> };

let fontSource: ToolFontSource | null = null;

/**
 * Define de onde as fontes são carregadas. No Worker, use `fontsBaseUrl` do ToolHostContext
 * (URL absoluta). Em testes headless, prefira registerToolFontBuffer.
 */
export function configureToolFonts(source: ToolFontSource | null): void {
  fontSource = source;
  fontCache.clear();
}

async function fetchFontFile(filename: string): Promise<ArrayBuffer> {
  if (!fontSource) {
    throw new Error(
      `Fonte "${filename}" indisponível: chame configureToolFonts() ou registerToolFontBuffer() antes de gerar.`,
    );
  }
  if ('fetchFontBuffer' in fontSource) {
    return await fontSource.fetchFontBuffer(filename);
  }
  if (typeof fetch !== 'function') {
    throw new Error('Fetch indisponível para carregar fontes no ambiente atual.');
  }
  const base = fontSource.baseUrl.replace(/\/?$/, '/');
  const response = await fetch(new URL(filename, base).toString());
  if (!response.ok) {
    throw new Error(`Falha ao carregar fonte "${filename}" (${response.status}).`);
  }
  // A borda responde 200 text/html (fallback SPA) para arquivos inexistentes.
  if ((response.headers.get('content-type') ?? '').includes('text/html')) {
    throw new Error(`Fonte "${filename}" não encontrada (resposta HTML).`);
  }
  return await response.arrayBuffer();
}

/**
 * Carrega e faz cache de uma fonte TTF/OTF a partir da origem configurada.
 */
export async function loadToolFont(fontId: ToolFontId = 'sans-bold'): Promise<OpenTypeFont> {
  const existing = fontCache.get(fontId);
  if (existing) {
    return await existing;
  }

  const filename = FONT_FILE_BY_ID[fontId] ?? FONT_FILE_BY_ID['sans-bold'];
  const loaderPromise = fetchFontFile(filename)
    .then((buffer) => opentypeApi.parse(buffer))
    .catch((err: unknown) => {
      fontCache.delete(fontId);
      throw err;
    });

  fontCache.set(fontId, loaderPromise);
  return await loaderPromise;
}

export interface TextToShapesOptions {
  sizeMm?: number;
  lineHeight?: number;
  align?: 'left' | 'center' | 'right';
  letterSpacingMm?: number;
  centerXY?: boolean;
}

function appendOpenTypePathToShapePath(
  path: ReturnType<OpenTypeFont['getPath']>,
  target: THREE.ShapePath,
  dx = 0,
  dy = 0,
): void {
  for (const cmd of path.commands) {
    if (cmd.type === 'M') {
      target.moveTo(cmd.x + dx, -cmd.y + dy);
    } else if (cmd.type === 'L') {
      target.lineTo(cmd.x + dx, -cmd.y + dy);
    } else if (cmd.type === 'Q') {
      target.quadraticCurveTo(cmd.x1 + dx, -cmd.y1 + dy, cmd.x + dx, -cmd.y + dy);
    } else if (cmd.type === 'C') {
      target.bezierCurveTo(
        cmd.x1 + dx,
        -cmd.y1 + dy,
        cmd.x2 + dx,
        -cmd.y2 + dy,
        cmd.x + dx,
        -cmd.y + dy,
      );
    } else if (cmd.type === 'Z') {
      target.currentPath?.closePath();
    }
  }
}

/**
 * Converte texto UTF-8 (incluindo acentuação PT-BR) em THREE.Shape[] prontos para extrusão Z-up.
 */
export function textToShapes(
  font: OpenTypeFont,
  text: string,
  options?: TextToShapesOptions,
): THREE.Shape[] {
  const normalized = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) return [];

  const fontSize = Math.max(2, options?.sizeMm ?? 10);
  const lineHeight = Math.max(0.8, options?.lineHeight ?? 1.25);
  const align = options?.align ?? 'center';
  const letterSpacingEm = (options?.letterSpacingMm ?? 0) / fontSize;
  const pathOptions = letterSpacingEm !== 0 ? { letterSpacing: letterSpacingEm } : undefined;

  const lines = normalized.split('\n');
  const lineWidths = lines.map((line) =>
    line.trim().length > 0 ? font.getAdvanceWidth(line, fontSize, pathOptions) : 0,
  );
  const maxWidth = Math.max(...lineWidths, 0);

  const linePaths: Array<ReturnType<OpenTypeFont['getPath']>> = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const width = lineWidths[index] ?? 0;
    const x =
      align === 'left'
        ? 0
        : align === 'right'
          ? maxWidth - width
          : (maxWidth - width) / 2;
    const y = index * fontSize * lineHeight;
    const glyphPath = font.getPath(line, x, y, fontSize, pathOptions);
    if (glyphPath.commands.length === 0) return;
    const bb = glyphPath.getBoundingBox();
    if (bb.x1 < minX) minX = bb.x1;
    if (bb.x2 > maxX) maxX = bb.x2;
    if (-bb.y2 < minY) minY = -bb.y2;
    if (-bb.y1 > maxY) maxY = -bb.y1;
    linePaths.push(glyphPath);
  });

  if (linePaths.length === 0) return [];

  const shouldCenter = options?.centerXY !== false && Number.isFinite(minX) && Number.isFinite(minY);
  const dx = shouldCenter ? -(minX + maxX) / 2 : 0;
  const dy = shouldCenter ? -(minY + maxY) / 2 : 0;

  const shapePath = new THREE.ShapePath();
  for (const glyphPath of linePaths) {
    appendOpenTypePathToShapePath(glyphPath, shapePath, dx, dy);
  }

  // Em fontes TrueType (.ttf), contornos sólidos ficam CCW após inverter Y → isCCW = false.
  // Em fontes OpenType CFF (.otf), a orientação é inversa → isCCW = true.
  const isCff = font.outlinesFormat === 'cff';
  return shapePath.toShapes(isCff);
}

/**
 * Cria um retângulo arredondado centralizado em (0, 0).
 */
export function createRoundedRectShape(
  width: number,
  height: number,
  radius: number,
): THREE.Shape {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const r = Math.max(0, Math.min(radius, w / 2 - 0.01, h / 2 - 0.01));
  const hw = w / 2;
  const hh = h / 2;

  const shape = new THREE.Shape();
  if (r <= 0.01) {
    shape.moveTo(-hw, -hh);
    shape.lineTo(hw, -hh);
    shape.lineTo(hw, hh);
    shape.lineTo(-hw, hh);
    shape.closePath();
    return shape;
  }

  shape.moveTo(-hw + r, -hh);
  shape.lineTo(hw - r, -hh);
  shape.quadraticCurveTo(hw, -hh, hw, -hh + r);
  shape.lineTo(hw, hh - r);
  shape.quadraticCurveTo(hw, hh, hw - r, hh);
  shape.lineTo(-hw + r, hh);
  shape.quadraticCurveTo(-hw, hh, -hw, hh - r);
  shape.lineTo(-hw, -hh + r);
  shape.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  shape.closePath();
  return shape;
}

/**
 * Extrai posições de triângulos não indexados (Float32Array) de uma BufferGeometry.
 */
export function extractNonIndexedPositions(
  geometry: THREE.BufferGeometry,
  matrix?: THREE.Matrix4,
): Float32Array {
  const source = geometry.index ? geometry.toNonIndexed() : geometry;
  const attr = source.getAttribute('position');
  const out = new Float32Array(attr.count * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < attr.count; i += 1) {
    v.fromBufferAttribute(attr, i);
    if (matrix) v.applyMatrix4(matrix);
    out[i * 3] = v.x;
    out[i * 3 + 1] = v.y;
    out[i * 3 + 2] = v.z;
  }
  if (source !== geometry) {
    source.dispose();
  }
  return out;
}

export function concatPositions(parts: readonly Float32Array[]): Float32Array {
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}

export function translatePositions(
  positions: Float32Array,
  dx: number,
  dy: number,
  dz: number,
): Float32Array {
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    out[i] = positions[i]! + dx;
    out[i + 1] = positions[i + 1]! + dy;
    out[i + 2] = positions[i + 2]! + dz;
  }
  return out;
}

/**
 * Centraliza um conjunto de malhas no plano XY e apoia o menor Z global em Z = 0.
 */
export function centerAndGroundPositions(parts: readonly Float32Array[]): {
  parts: Float32Array[];
  size: { x: number; y: number; z: number };
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const part of parts) {
    for (let i = 0; i < part.length; i += 3) {
      const x = part[i]!;
      const y = part[i + 1]!;
      const z = part[i + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }

  if (!Number.isFinite(minX)) {
    return {
      parts: parts.map((p) => p.slice()),
      size: { x: 0, y: 0, z: 0 },
    };
  }

  const dx = -(minX + maxX) / 2;
  const dy = -(minY + maxY) / 2;
  const dz = -minZ;

  return {
    parts: parts.map((part) => translatePositions(part, dx, dy, dz)),
    size: {
      x: Math.round((maxX - minX) * 100) / 100,
      y: Math.round((maxY - minY) * 100) / 100,
      z: Math.round((maxZ - minZ) * 100) / 100,
    },
  };
}

export interface ExtrudeShapesOptions {
  bevelEnabled?: boolean;
  bevelThickness?: number;
  bevelSize?: number;
  bevelSegments?: number;
  curveSegments?: number;
  zOffset?: number;
}

/**
 * Extruda formas 2D ao longo do eixo Z positivo (Z-up em mm) e retorna posições não indexadas.
 */
export function extrudeShapesToPositions(
  shapes: THREE.Shape | readonly THREE.Shape[],
  depth: number,
  options?: ExtrudeShapesOptions,
): Float32Array {
  const shapeList = Array.isArray(shapes) ? shapes : [shapes];
  if (shapeList.length === 0 || depth <= 0) {
    return new Float32Array(0);
  }

  const geometry = new THREE.ExtrudeGeometry([...shapeList], {
    depth,
    bevelEnabled: options?.bevelEnabled ?? false,
    bevelThickness: options?.bevelThickness ?? 0.3,
    bevelSize: options?.bevelSize ?? 0.3,
    bevelSegments: options?.bevelSegments ?? 2,
    curveSegments: options?.curveSegments ?? 10,
  });

  try {
    const rawPositions = repairDegenerateSlivers(extractNonIndexedPositions(geometry));
    const zOffset = options?.zOffset ?? 0;
    return zOffset !== 0
      ? translatePositions(rawPositions, 0, 0, zOffset)
      : rawPositions;
  } finally {
    geometry.dispose();
  }
}

const SLIVER_AREA_MM2 = 1e-6;

function triangleAreaAt(t: Float64Array, o: number): number {
  const ux = t[o + 3]! - t[o]!;
  const uy = t[o + 4]! - t[o + 1]!;
  const uz = t[o + 5]! - t[o + 2]!;
  const vx = t[o + 6]! - t[o]!;
  const vy = t[o + 7]! - t[o + 1]!;
  const vz = t[o + 8]! - t[o + 2]!;
  return (
    Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2
  );
}

/**
 * Remove triângulos degenerados (colineares) gerados pela triangulação das tampas sem abrir a malha:
 * o vizinho que compartilha a aresta longa é dividido no vértice do meio (preserva a variedade 2D).
 */
export function repairDegenerateSlivers(positions: Float32Array): Float32Array {
  const triCount = Math.floor(positions.length / 9);
  if (triCount === 0) return positions;

  // Trabalha com coordenadas já arredondadas para float32 (mesma precisão do STL final)
  const tris: Float64Array[] = [];
  let hasSliver = false;
  for (let t = 0; t < triCount; t += 1) {
    const tri = Float64Array.from(positions.subarray(t * 9, t * 9 + 9));
    if (!hasSliver && triangleAreaAt(tri, 0) < SLIVER_AREA_MM2) hasSliver = true;
    tris.push(tri);
  }
  if (!hasSliver) return positions;

  const same = (tri: Float64Array, a: number, other: Float64Array, b: number) =>
    tri[a * 3] === other[b * 3] &&
    tri[a * 3 + 1] === other[b * 3 + 1] &&
    tri[a * 3 + 2] === other[b * 3 + 2];

  const alive: boolean[] = Array.from({ length: tris.length }, () => true);
  let guard = tris.length * 2;

  for (let i = 0; i < tris.length && guard > 0; i += 1) {
    if (!alive[i]) continue;
    const tri = tris[i]!;
    if (triangleAreaAt(tri, 0) >= SLIVER_AREA_MM2) continue;
    guard -= 1;

    // Vértices coincidentes: basta remover o triângulo
    if (same(tri, 0, tri, 1) || same(tri, 1, tri, 2) || same(tri, 0, tri, 2)) {
      alive[i] = false;
      continue;
    }

    const len = (p: number, q: number) =>
      Math.hypot(tri[q * 3]! - tri[p * 3]!, tri[q * 3 + 1]! - tri[p * 3 + 1]!, tri[q * 3 + 2]! - tri[p * 3 + 2]!);

    // Vértices quase coincidentes (ex.: fechamento de arcos completos): solda o vértice p em q
    const nearPairs: Array<[number, number]> = [
      [0, 1],
      [1, 2],
      [2, 0],
    ];
    const near = nearPairs.find(([p, q]) => len(p, q) < 1e-4);
    if (near) {
      const [p, q] = near;
      const fromX = tri[p * 3]!;
      const fromY = tri[p * 3 + 1]!;
      const fromZ = tri[p * 3 + 2]!;
      const toX = tri[q * 3]!;
      const toY = tri[q * 3 + 1]!;
      const toZ = tri[q * 3 + 2]!;
      for (let j = 0; j < tris.length; j += 1) {
        if (!alive[j]) continue;
        const other = tris[j]!;
        for (let k = 0; k < 3; k += 1) {
          if (other[k * 3] === fromX && other[k * 3 + 1] === fromY && other[k * 3 + 2] === fromZ) {
            other[k * 3] = toX;
            other[k * 3 + 1] = toY;
            other[k * 3 + 2] = toZ;
          }
        }
      }
      alive[i] = false;
      // Outros triângulos podem ter colapsado após a solda: reavalia do início
      i = -1;
      continue;
    }

    // Aresta mais longa (a → c) e vértice do meio b
    const edges: Array<[number, number, number]> = [
      [0, 1, 2],
      [1, 2, 0],
      [2, 0, 1],
    ];
    let best = edges[0]!;
    let bestLen = -1;
    for (const e of edges) {
      const l = len(e[0], e[1]);
      if (l > bestLen) {
        bestLen = l;
        best = e;
      }
    }
    const [ia, ic, ib] = best;

    // Vizinho com a aresta invertida (c → a)
    let neighbor = -1;
    let nC = -1;
    let nA = -1;
    let nD = -1;
    for (let j = 0; j < tris.length && neighbor < 0; j += 1) {
      if (j === i || !alive[j]) continue;
      const other = tris[j]!;
      for (let k = 0; k < 3; k += 1) {
        const k1 = (k + 1) % 3;
        if (same(other, k, tri, ic) && same(other, k1, tri, ia)) {
          neighbor = j;
          nC = k;
          nA = k1;
          nD = (k + 2) % 3;
          break;
        }
      }
    }
    if (neighbor < 0) continue;

    const other = tris[neighbor]!;
    const v = (src: Float64Array, idx: number) => [src[idx * 3]!, src[idx * 3 + 1]!, src[idx * 3 + 2]!];
    const C = v(other, nC);
    const A = v(other, nA);
    const D = v(other, nD);
    const B = v(tri, ib);

    alive[i] = false;
    tris[neighbor] = Float64Array.from([...C, ...B, ...D]);
    tris.push(Float64Array.from([...B, ...A, ...D]));
    alive.push(true);
    // Reavalia os novos triângulos (podem ser degenerados em cadeia)
    i = Math.min(i, neighbor) - 1;
  }

  const out: number[] = [];
  for (let t = 0; t < tris.length; t += 1) {
    if (alive[t]) out.push(...tris[t]!);
  }
  return new Float32Array(out);
}

export interface ColorMeshInput {
  positions: Float32Array;
  hex: string;
  name?: string;
}

/**
 * Normaliza malhas coloridas em Z=0, gera STL binário unificado + .3MF multicor e devolve uma GeneratedPlate.
 */
export async function buildToolPlateFromColorMeshes(input: {
  name: string;
  fileName: string;
  meshes: readonly ColorMeshInput[];
  modelName?: string;
  plateName?: string;
  /**
   * Corrige triângulos degenerados de junções em T nas coordenadas finais (após centralizar), com
   * repairDegenerateTriangles. Desligado por padrão: as saídas existentes não mudam.
   */
  repairDegenerates?: boolean;
}): Promise<GeneratedPlate> {
  const nonEmptyMeshes = input.meshes.filter(
    (m) => Math.floor(m.positions.length / 9) > 0,
  );
  if (nonEmptyMeshes.length === 0) {
    throw new Error('Nenhuma geometria 3D válida foi gerada para esta placa.');
  }

  const grounded = centerAndGroundPositions(nonEmptyMeshes.map((m) => m.positions));
  const groundedGroups = nonEmptyMeshes.map((mesh, idx) => ({
    positions: input.repairDegenerates
      ? repairDegenerateTriangles(grounded.parts[idx]!).positions
      : grounded.parts[idx]!,
    hex: mesh.hex,
    name: mesh.name,
  }));

  const unifiedPositions = concatPositions(groundedGroups.map((g) => g.positions));
  const stlBuffer = positionsToBinaryStl(unifiedPositions, input.modelName || input.name);
  const threeMfBuffer = await meshGroupsTo3mf(groundedGroups, {
    modelName: input.modelName || input.name,
    plateName: input.plateName || input.name,
  });

  const detectedColors = Array.from(
    new Set(groundedGroups.map((g) => g.hex.trim().toUpperCase()).filter(Boolean)),
  );

  return {
    name: input.name,
    fileName: input.fileName.endsWith('.3mf') ? input.fileName : `${input.fileName}.3mf`,
    stlBuffer,
    threeMfBuffer,
    previewBuffer: threeMfBuffer.slice(0),
    previewFormat: '3MF',
    detectedColors,
  };
}

/**
 * Espelha uma malha no eixo X preservando a orientação externa dos triângulos.
 */
export function mirrorPositionsX(positions: Float32Array): Float32Array {
  const out = new Float32Array(positions.length);
  const triCount = Math.floor(positions.length / 9);
  for (let t = 0; t < triCount; t += 1) {
    const b = t * 9;
    // v0
    out[b] = -positions[b]!;
    out[b + 1] = positions[b + 1]!;
    out[b + 2] = positions[b + 2]!;
    // troca v1 <-> v2 para manter determinante positivo e normais externas
    out[b + 3] = -positions[b + 6]!;
    out[b + 4] = positions[b + 7]!;
    out[b + 5] = positions[b + 8]!;
    out[b + 6] = -positions[b + 3]!;
    out[b + 7] = positions[b + 4]!;
    out[b + 8] = positions[b + 5]!;
  }
  return out;
}

/**
 * Rotaciona vértices em torno do eixo X (radianos).
 */
export function rotatePositionsX(positions: Float32Array, radians: number): Float32Array {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    out[i] = x;
    out[i + 1] = y * cos - z * sin;
    out[i + 2] = y * sin + z * cos;
  }
  return out;
}

export interface FitBoxXYOptions {
  allowUpscale?: boolean;
  offsetX?: number;
  offsetY?: number;
  zMin?: number;
}

/**
 * Ajusta proporcionalmente em XY para caber em maxWidth × maxHeight sem distorcer a espessura em Z.
 */
export function fitPositionsToBoxXY(
  positions: Float32Array,
  maxWidth: number,
  maxHeight: number,
  options?: FitBoxXYOptions,
): Float32Array {
  if (positions.length === 0 || maxWidth <= 0 || maxHeight <= 0) {
    return new Float32Array(0);
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;

  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
  }

  const width = maxX - minX;
  const height = maxY - minY;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 1e-6 || height <= 1e-6) {
    return new Float32Array(0);
  }

  const rawScale = Math.min(maxWidth / width, maxHeight / height);
  const scale = options?.allowUpscale ? rawScale : Math.min(1, rawScale);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const targetX = options?.offsetX ?? 0;
  const targetY = options?.offsetY ?? 0;
  const dz = options?.zMin !== undefined ? options.zMin - minZ : 0;

  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    out[i] = (positions[i]! - cx) * scale + targetX;
    out[i + 1] = (positions[i + 1]! - cy) * scale + targetY;
    out[i + 2] = positions[i + 2]! + dz;
  }
  return out;
}

function pushTriangle(
  out: Float32Array,
  triIndex: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): void {
  const o = triIndex * 9;
  out[o] = ax;
  out[o + 1] = ay;
  out[o + 2] = az;
  out[o + 3] = bx;
  out[o + 4] = by;
  out[o + 5] = bz;
  out[o + 6] = cx;
  out[o + 7] = cy;
  out[o + 8] = cz;
}

/**
 * Cria um prisma retangular fechado Z-up (12 triângulos) sem overhead de geometria auxiliar.
 */
export function createBoxPositions(
  width: number,
  depth: number,
  height: number,
  centerX = 0,
  centerY = 0,
  zMin = 0,
): Float32Array {
  const w = Math.max(0.01, width);
  const d = Math.max(0.01, depth);
  const h = Math.max(0.01, height);
  const x0 = centerX - w / 2;
  const x1 = centerX + w / 2;
  const y0 = centerY - d / 2;
  const y1 = centerY + d / 2;
  const z0 = zMin;
  const z1 = zMin + h;

  const out = new Float32Array(12 * 9);
  // Bottom (-Z)
  pushTriangle(out, 0, x0, y0, z0, x0, y1, z0, x1, y1, z0);
  pushTriangle(out, 1, x0, y0, z0, x1, y1, z0, x1, y0, z0);
  // Top (+Z)
  pushTriangle(out, 2, x0, y0, z1, x1, y0, z1, x1, y1, z1);
  pushTriangle(out, 3, x0, y0, z1, x1, y1, z1, x0, y1, z1);
  // Front (-Y)
  pushTriangle(out, 4, x0, y0, z0, x1, y0, z0, x1, y0, z1);
  pushTriangle(out, 5, x0, y0, z0, x1, y0, z1, x0, y0, z1);
  // Back (+Y)
  pushTriangle(out, 6, x1, y1, z0, x0, y1, z0, x0, y1, z1);
  pushTriangle(out, 7, x1, y1, z0, x0, y1, z1, x1, y1, z1);
  // Left (-X)
  pushTriangle(out, 8, x0, y1, z0, x0, y0, z0, x0, y0, z1);
  pushTriangle(out, 9, x0, y1, z0, x0, y0, z1, x0, y1, z1);
  // Right (+X)
  pushTriangle(out, 10, x1, y0, z0, x1, y1, z0, x1, y1, z1);
  pushTriangle(out, 11, x1, y0, z0, x1, y1, z1, x1, y0, z1);
  return out;
}

/**
 * Cria um sólido de revolução fechado em torno de Z a partir de pares [raio, z] de baixo para cima.
 */
export function createLathePositionsZUp(
  profile: ReadonlyArray<[number, number]>,
  segments = 36,
): Float32Array {
  const segCount = Math.max(8, Math.round(segments));
  const clean: Array<[number, number]> = [];
  for (const [rawR, rawZ] of profile) {
    const r = Math.max(0, rawR);
    const z = rawZ;
    const prev = clean[clean.length - 1];
    if (prev && Math.abs(prev[0] - r) < 1e-5 && Math.abs(prev[1] - z) < 1e-5) {
      continue;
    }
    clean.push([r, z]);
  }
  if (clean.length < 2) return new Float32Array(0);

  const cosTable = new Float64Array(segCount);
  const sinTable = new Float64Array(segCount);
  for (let i = 0; i < segCount; i += 1) {
    const angle = (i / segCount) * Math.PI * 2;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }

  const tris: number[] = [];
  const pushTri = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
  ) => {
    tris.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  };

  const first = clean[0]!;
  if (first[0] > 1e-4) {
    const r = first[0];
    const z = first[1];
    for (let i = 0; i < segCount; i += 1) {
      const next = (i + 1) % segCount;
      pushTri(
        0,
        0,
        z,
        r * cosTable[next]!,
        r * sinTable[next]!,
        z,
        r * cosTable[i]!,
        r * sinTable[i]!,
        z,
      );
    }
  }

  for (let p = 0; p < clean.length - 1; p += 1) {
    const [r0, z0] = clean[p]!;
    const [r1, z1] = clean[p + 1]!;
    if (r0 <= 1e-4 && r1 <= 1e-4) continue;

    for (let i = 0; i < segCount; i += 1) {
      const next = (i + 1) % segCount;
      const c0 = cosTable[i]!;
      const s0 = sinTable[i]!;
      const c1 = cosTable[next]!;
      const s1 = sinTable[next]!;

      const x00 = r0 * c0;
      const y00 = r0 * s0;
      const x10 = r0 * c1;
      const y10 = r0 * s1;
      const x11 = r1 * c1;
      const y11 = r1 * s1;
      const x01 = r1 * c0;
      const y01 = r1 * s0;

      if (r0 <= 1e-4) {
        pushTri(0, 0, z0, x11, y11, z1, x01, y01, z1);
      } else if (r1 <= 1e-4) {
        pushTri(x00, y00, z0, x10, y10, z0, 0, 0, z1);
      } else {
        pushTri(x00, y00, z0, x10, y10, z0, x11, y11, z1);
        pushTri(x00, y00, z0, x11, y11, z1, x01, y01, z1);
      }
    }
  }

  const last = clean[clean.length - 1]!;
  if (last[0] > 1e-4) {
    const r = last[0];
    const z = last[1];
    for (let i = 0; i < segCount; i += 1) {
      const next = (i + 1) % segCount;
      pushTri(
        0,
        0,
        z,
        r * cosTable[i]!,
        r * sinTable[i]!,
        z,
        r * cosTable[next]!,
        r * sinTable[next]!,
        z,
      );
    }
  }

  return new Float32Array(tris);
}

/**
 * Cria um cilindro ou tronco de cone Z-up fechado com centro XY opcional.
 */
export function createCylinderPositions(
  radiusTop: number,
  radiusBottom: number,
  height: number,
  radialSegments = 32,
  centerX = 0,
  centerY = 0,
  zMin = 0,
): Float32Array {
  const lathe = createLathePositionsZUp(
    [
      [Math.max(0, radiusBottom), zMin],
      [Math.max(0, radiusTop), zMin + Math.max(0.01, height)],
    ],
    radialSegments,
  );
  if (centerX === 0 && centerY === 0) return lathe;
  return translatePositions(lathe, centerX, centerY, 0);
}

function dedupeLoopVector2(pts: readonly THREE.Vector2[], tol = 1e-4): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (!prev || prev.distanceTo(p) > tol) {
      out.push(p);
    }
  }
  while (out.length > 2 && out[0]!.distanceTo(out[out.length - 1]!) <= tol) {
    out.pop();
  }
  return out;
}

/**
 * Cria um furo circular (THREE.Path) pronto para ser inserido em shape.holes.
 */
export function createCirclePath(
  cx: number,
  cy: number,
  radius: number,
  segments = 32,
): THREE.Path {
  const r = Math.max(0.1, radius);
  const steps = Math.max(12, Math.round(segments));
  const hole = new THREE.Path();
  for (let i = 0; i < steps; i += 1) {
    const angle = -(i / steps) * Math.PI * 2;
    const x = cx + Math.cos(angle) * r;
    const y = cy + Math.sin(angle) * r;
    if (i === 0) hole.moveTo(x, y);
    else hole.lineTo(x, y);
  }
  hole.closePath();
  return hole;
}

/**
 * Cria uma forma em anel (borda fechada) usando o contorno interno como furo do externo.
 */
export function createRingShape(
  outer: THREE.Shape,
  inner: THREE.Shape,
  curveSegments = 24,
): THREE.Shape {
  const outerPts = dedupeLoopVector2(outer.getPoints(curveSegments));
  const ring = new THREE.Shape(outerPts);
  ring.closePath();
  const holePts = dedupeLoopVector2(inner.getPoints(curveSegments).reverse());
  if (holePts.length >= 3) {
    const hole = new THREE.Path(holePts);
    hole.closePath();
    ring.holes.push(hole);
  }
  return ring;
}

/**
 * Extruda uma seção transversal (y, z) ao longo do eixo X centrado em [-width/2, +width/2].
 */
export function createExtrudedCrossSectionX(
  crossSectionYZ: THREE.Shape,
  width: number,
  curveSegments = 12,
): Float32Array {
  const w = Math.max(1, width);
  const geo = new THREE.ExtrudeGeometry(crossSectionYZ, {
    depth: w,
    bevelEnabled: false,
    curveSegments,
  });
  try {
    geo.rotateY(Math.PI / 2);
    geo.rotateX(Math.PI / 2);
    geo.translate(-w / 2, 0, 0);
    return extractNonIndexedPositions(geo);
  } finally {
    geo.dispose();
  }
}

/**
 * Gera um suporte inclinado apoiado em Z=0 e posiciona uma malha de relevo sobre sua face frontal.
 */
export function buildTiltedDisplayPositions(input: {
  width: number;
  faceHeight: number;
  thickness: number;
  tiltDeg: number;
  footDepth: number;
  reliefPositions: Float32Array;
}): { standPositions: Float32Array; reliefPositions: Float32Array } {
  const w = Math.max(20, input.width);
  const h = Math.max(20, input.faceHeight);
  const t = Math.max(2.4, input.thickness);
  const theta = (Math.max(10, Math.min(40, input.tiltDeg)) * Math.PI) / 180;
  const sinT = Math.sin(theta);
  const cosT = Math.cos(theta);

  const topFrontY = h * sinT;
  const topFrontZ = h * cosT;
  const topBackY = topFrontY + t * cosT;
  const topBackZ = Math.max(t, topFrontZ - t * sinT);

  // Ponto onde a face traseira da placa encontra o topo do pé traseiro (z = footThickness)
  const footThickness = Math.max(3.2, t);
  const effectiveTopBackZ = Math.max(footThickness + 1, topBackZ);
  const rawJunctionY =
    topBackY - ((effectiveTopBackZ - footThickness) * sinT) / Math.max(0.2, cosT);
  const junctionY = Math.max(t / cosT + 0.5, rawJunctionY);
  const footBackY = Math.max(topBackY + 4, input.footDepth, junctionY + 6);

  const standShape = new THREE.Shape();
  standShape.moveTo(0, 0);
  standShape.lineTo(footBackY, 0);
  standShape.lineTo(footBackY, footThickness);
  standShape.lineTo(Math.min(footBackY - 1, junctionY), footThickness);
  standShape.lineTo(topBackY, effectiveTopBackZ);
  standShape.lineTo(topFrontY, topFrontZ);
  standShape.closePath();

  const standPositions = createExtrudedCrossSectionX(standShape, w);

  const embedDepth = 0.25;
  const alpha = Math.PI / 2 - theta;
  const rotatedRelief = rotatePositionsX(
    translatePositions(input.reliefPositions, 0, 0, -embedDepth),
    alpha,
  );
  const midY = (h / 2) * sinT;
  const midZ = (h / 2) * cosT;
  const positionedRelief = translatePositions(rotatedRelief, 0, midY, midZ);

  return { standPositions, reliefPositions: positionedRelief };
}

/**
 * Rotaciona vértices em torno do eixo Z (radianos), preservando a orientação dos triângulos.
 */
export function rotatePositionsZ(positions: Float32Array, radians: number): Float32Array {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    out[i] = x * cos - y * sin;
    out[i + 1] = x * sin + y * cos;
    out[i + 2] = positions[i + 2]!;
  }
  return out;
}

/**
 * Levanta uma malha desenhada em XY (extrudada em +Z) para ficar em pé no plano XZ,
 * com a espessura voltada para -Y (face legível olhando a partir de -Y).
 */
export function standUpPositions(positions: Float32Array): Float32Array {
  return rotatePositionsX(positions, Math.PI / 2);
}

export function getPositionsBounds(positions: Float32Array): {
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
} {
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    if (x < min.x) min.x = x;
    if (y < min.y) min.y = y;
    if (z < min.z) min.z = z;
    if (x > max.x) max.x = x;
    if (y > max.y) max.y = y;
    if (z > max.z) max.z = z;
  }
  return { min, max };
}

/**
 * Gera texto em arco (caractere a caractere) centrado no ângulo `centerAngle` (radianos),
 * com a base das letras sobre o círculo de raio `radius`. Para arco inferior use `inward = true`.
 */
export function createArcTextPositions(
  font: OpenTypeFont,
  text: string,
  options: {
    sizeMm: number;
    radius: number;
    depth: number;
    centerAngle?: number;
    zOffset?: number;
    letterSpacingMm?: number;
    inward?: boolean;
  },
): Float32Array {
  const chars = Array.from(text || '');
  if (chars.length === 0) return new Float32Array(0);
  const size = Math.max(2, options.sizeMm);
  const spacing = options.letterSpacingMm ?? size * 0.06;
  const widths = chars.map((ch) => font.getAdvanceWidth(ch, size) + spacing);
  const total = widths.reduce((sum, w) => sum + w, 0) - spacing;
  const radius = Math.max(4, options.radius);
  const center = options.centerAngle ?? Math.PI / 2;
  const inward = Boolean(options.inward);
  const parts: Float32Array[] = [];

  let accumulated = 0;
  chars.forEach((ch, idx) => {
    const w = widths[idx]!;
    const mid = (accumulated + (w - spacing) / 2 - total / 2) / radius;
    accumulated += w;
    if (!ch.trim()) return;
    const shapes = textToShapes(font, ch, { sizeMm: size, centerXY: false, align: 'left' });
    if (shapes.length === 0) return;
    const glyph = extrudeShapesToPositions(shapes, options.depth, {
      curveSegments: 6,
      zOffset: options.zOffset ?? 0,
    });
    const glyphWidth = font.getAdvanceWidth(ch, size);
    // Arco superior: letras de fora para dentro lidas da esquerda → direita (sentido horário)
    const angle = inward ? center + mid : center - mid;
    const local = inward
      ? translatePositions(glyph, -glyphWidth / 2, -radius - size * 0.72, 0)
      : translatePositions(glyph, -glyphWidth / 2, radius, 0);
    parts.push(rotatePositionsZ(local, inward ? angle + Math.PI / 2 : angle - Math.PI / 2));
  });

  return concatPositions(parts);
}

/**
 * Círculo poligonal (sem vértice duplicado de fechamento) centrado em (cx, cy).
 */
export function createCircleShape(radius: number, segments = 64, cx = 0, cy = 0): THREE.Shape {
  const steps = Math.max(12, Math.round(segments));
  const pts: THREE.Vector2[] = [];
  for (let i = 0; i < steps; i += 1) {
    const a = (i / steps) * Math.PI * 2;
    pts.push(new THREE.Vector2(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius));
  }
  const shape = new THREE.Shape(pts);
  shape.closePath();
  return shape;
}
