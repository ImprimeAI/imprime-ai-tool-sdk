import type * as THREE from 'three';
import {
  loopsToShapesExact,
  simplifyPolygon2D,
  type Point2D,
} from './image-trace.js';

/**
 * Motor de offset 2D por Campo de Distância Assinada (SDF).
 *
 * Por que SDF em vez de offset poligonal direto?
 * - Offsets positivos/negativos em formas côncavas nunca geram auto-interseção;
 * - Uniões de várias primitivas (círculos, polígonos, traços de rota) são triviais;
 * - Os contornos são extraídos com Marching Squares interpolado (sub-pixel), resultando em
 *   loops fechados, sem cruzamentos, prontos para extrusão watertight.
 *
 * Convenção: valores negativos = dentro da forma, positivos = fora (em mm).
 */

export type SdfPrimitive = (
  | { kind: 'polygon'; outer: readonly Point2D[]; holes?: readonly (readonly Point2D[])[] }
  | { kind: 'circle'; cx: number; cy: number; r: number }
  | { kind: 'ellipse'; cx: number; cy: number; rx: number; ry: number; rotation?: number }
  | { kind: 'capsule'; ax: number; ay: number; bx: number; by: number; r: number }
) & {
  /** Quando true, a primitiva é subtraída (aplicada após todas as uniões). */
  subtract?: boolean;
};

export interface SdfBuildOptions {
  /** Tamanho do pixel da grade em mm (menor = mais preciso, mais lento). */
  resolutionMm?: number;
  /** Margem livre ao redor das primitivas em mm (deve cobrir o maior offset positivo). */
  marginMm?: number;
  /** Preenche furos internos (gera a silhueta externa). */
  fillHoles?: boolean;
  /** Limite de células da grade; a resolução é aumentada automaticamente para respeitá-lo. */
  maxCells?: number;
}

export interface SdfField {
  width: number;
  height: number;
  originX: number;
  originY: number;
  resolutionMm: number;
  /** Valores no centro de cada pixel (linha 0 = menor Y). */
  values: Float32Array;
  /** Máscara binária usada para gerar o campo (1 = dentro). */
  mask: Uint8Array;
}

const INF = 1e20;

function primitiveBounds(p: SdfPrimitive): [number, number, number, number] {
  switch (p.kind) {
    case 'circle':
      return [p.cx - p.r, p.cy - p.r, p.cx + p.r, p.cy + p.r];
    case 'ellipse': {
      const cos = Math.cos(p.rotation ?? 0);
      const sin = Math.sin(p.rotation ?? 0);
      const hx = Math.sqrt(p.rx * p.rx * cos * cos + p.ry * p.ry * sin * sin);
      const hy = Math.sqrt(p.rx * p.rx * sin * sin + p.ry * p.ry * cos * cos);
      return [p.cx - hx, p.cy - hy, p.cx + hx, p.cy + hy];
    }
    case 'capsule':
      return [
        Math.min(p.ax, p.bx) - p.r,
        Math.min(p.ay, p.by) - p.r,
        Math.max(p.ax, p.bx) + p.r,
        Math.max(p.ay, p.by) + p.r,
      ];
    case 'polygon': {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const pt of p.outer) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      return [minX, minY, maxX, maxY];
    }
  }
}

export function primitivesBounds(
  primitives: readonly SdfPrimitive[],
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of primitives) {
    if (p.subtract) continue;
    const [a, b, c, d] = primitiveBounds(p);
    if (a < minX) minX = a;
    if (b < minY) minY = b;
    if (c > maxX) maxX = c;
    if (d > maxY) maxY = d;
  }
  if (!Number.isFinite(minX) || maxX - minX <= 1e-6 || maxY - minY <= 1e-6) return null;
  return { minX, minY, maxX, maxY };
}

function rasterizePolygon(
  mask: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  res: number,
  loops: readonly (readonly Point2D[])[],
): void {
  // Scanline com regra par-ímpar sobre todos os loops (externo + furos)
  let minY = Infinity;
  let maxY = -Infinity;
  for (const loop of loops) {
    for (const p of loop) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  const rowStart = Math.max(0, Math.floor((minY - originY) / res - 0.5));
  const rowEnd = Math.min(height - 1, Math.ceil((maxY - originY) / res - 0.5));
  const xs: number[] = [];

  for (let row = rowStart; row <= rowEnd; row += 1) {
    const y = originY + (row + 0.5) * res;
    xs.length = 0;
    for (const loop of loops) {
      const n = loop.length;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const a = loop[i]!;
        const b = loop[j]!;
        if (a.y > y !== b.y > y) {
          xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((m, n) => m - n);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k]! - originX) / res - 0.5));
      const c1 = Math.min(width - 1, Math.floor((xs[k + 1]! - originX) / res - 0.5));
      const base = row * width;
      for (let col = c0; col <= c1; col += 1) {
        mask[base + col] = 1;
      }
    }
  }
}

function rasterizeByPredicate(
  mask: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  res: number,
  bounds: [number, number, number, number],
  inside: (x: number, y: number) => boolean,
): void {
  const c0 = Math.max(0, Math.floor((bounds[0] - originX) / res - 0.5));
  const c1 = Math.min(width - 1, Math.ceil((bounds[2] - originX) / res - 0.5));
  const r0 = Math.max(0, Math.floor((bounds[1] - originY) / res - 0.5));
  const r1 = Math.min(height - 1, Math.ceil((bounds[3] - originY) / res - 0.5));
  for (let row = r0; row <= r1; row += 1) {
    const y = originY + (row + 0.5) * res;
    const base = row * width;
    for (let col = c0; col <= c1; col += 1) {
      if (mask[base + col]) continue;
      const x = originX + (col + 0.5) * res;
      if (inside(x, y)) mask[base + col] = 1;
    }
  }
}

function fillEnclosedHoles(mask: Uint8Array, width: number, height: number): void {
  // Flood fill do "fora" a partir da borda; o que não for alcançado vira dentro
  const outside = new Uint8Array(mask.length);
  const stack: number[] = [];
  const pushIfOpen = (idx: number) => {
    if (!mask[idx] && !outside[idx]) {
      outside[idx] = 1;
      stack.push(idx);
    }
  };
  for (let col = 0; col < width; col += 1) {
    pushIfOpen(col);
    pushIfOpen((height - 1) * width + col);
  }
  for (let row = 0; row < height; row += 1) {
    pushIfOpen(row * width);
    pushIfOpen(row * width + width - 1);
  }
  while (stack.length > 0) {
    const idx = stack.pop()!;
    const col = idx % width;
    const row = (idx - col) / width;
    if (col > 0) pushIfOpen(idx - 1);
    if (col < width - 1) pushIfOpen(idx + 1);
    if (row > 0) pushIfOpen(idx - width);
    if (row < height - 1) pushIfOpen(idx + width);
  }
  for (let i = 0; i < mask.length; i += 1) {
    if (!outside[i]) mask[i] = 1;
  }
}

/** Transformada de distância euclidiana exata 1D (Felzenszwalb & Huttenlocher). */
function edt1d(
  f: Float64Array,
  n: number,
  d: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q += 1) {
    let s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k -= 1;
      s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k += 1;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1]! < q) k += 1;
    const dq = q - v[k]!;
    d[q] = dq * dq + f[v[k]!]!;
  }
}

/** Distância euclidiana ao quadrado (em pixels) até o pixel "alvo" mais próximo. */
function squaredDistanceTo(
  isTarget: (idx: number) => boolean,
  width: number,
  height: number,
): Float64Array {
  const out = new Float64Array(width * height);
  const maxN = Math.max(width, height);
  const f = new Float64Array(maxN);
  const d = new Float64Array(maxN);
  const v = new Int32Array(maxN);
  const z = new Float64Array(maxN + 1);

  for (let col = 0; col < width; col += 1) {
    for (let row = 0; row < height; row += 1) {
      f[row] = isTarget(row * width + col) ? 0 : INF;
    }
    edt1d(f, height, d, v, z);
    for (let row = 0; row < height; row += 1) {
      out[row * width + col] = d[row]!;
    }
  }
  for (let row = 0; row < height; row += 1) {
    const base = row * width;
    for (let col = 0; col < width; col += 1) {
      f[col] = out[base + col]!;
    }
    edt1d(f, width, d, v, z);
    for (let col = 0; col < width; col += 1) {
      out[base + col] = d[col]!;
    }
  }
  return out;
}

function distToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq > 1e-12 ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

/**
 * Rasteriza a união das primitivas e calcula o campo de distância assinada (mm).
 */
export function buildSignedDistanceField(
  primitives: readonly SdfPrimitive[],
  options?: SdfBuildOptions,
): SdfField | null {
  const bounds = primitivesBounds(primitives);
  if (!bounds) return null;

  const margin = Math.max(0.5, options?.marginMm ?? 4);
  const maxCells = Math.max(10_000, options?.maxCells ?? 3_200_000);
  const spanX = bounds.maxX - bounds.minX + margin * 2;
  const spanY = bounds.maxY - bounds.minY + margin * 2;
  let res = Math.max(0.02, options?.resolutionMm ?? 0.2);
  if ((spanX / res) * (spanY / res) > maxCells) {
    res = Math.sqrt((spanX * spanY) / maxCells);
  }

  const width = Math.max(4, Math.ceil(spanX / res) + 2);
  const height = Math.max(4, Math.ceil(spanY / res) + 2);
  const originX = bounds.minX - margin - res;
  const originY = bounds.minY - margin - res;
  const mask = new Uint8Array(width * height);
  const subtractive = primitives.filter((p) => p.subtract);
  const additive = primitives.filter((p) => !p.subtract);

  rasterizePrimitivesInto(mask, width, height, originX, originY, res, additive);
  if (subtractive.length > 0) {
    const cut = new Uint8Array(width * height);
    rasterizePrimitivesInto(cut, width, height, originX, originY, res, subtractive);
    for (let i = 0; i < mask.length; i += 1) {
      if (cut[i]) mask[i] = 0;
    }
  }

  if (options?.fillHoles) {
    fillEnclosedHoles(mask, width, height);
  }

  return signedDistanceFieldFromMask(mask, width, height, originX, originY, res);
}

/**
 * Calcula o SDF (mm) a partir de uma máscara binária já rasterizada (1 = dentro).
 * Útil para seções de malhas 3D rasterizadas por scanline (ex.: Divisor de STL).
 */
export function signedDistanceFieldFromMask(
  mask: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  res: number,
): SdfField {
  const distToInside = squaredDistanceTo((idx) => mask[idx] === 1, width, height);
  const distToOutside = squaredDistanceTo((idx) => mask[idx] === 0, width, height);
  const values = new Float32Array(width * height);
  for (let i = 0; i < values.length; i += 1) {
    values[i] = mask[i]
      ? -(Math.sqrt(distToOutside[i]!) - 0.5) * res
      : (Math.sqrt(distToInside[i]!) - 0.5) * res;
  }

  // O SDF de uma máscara binária é quantizado em "degraus" de pixel. Um blur binomial separável
  // preserva funções lineares (distância a uma borda reta), removendo o serrilhado sub-pixel.
  smoothFieldInPlace(values, width, height, 2);

  return { width, height, originX, originY, resolutionMm: res, values, mask };
}

function smoothFieldInPlace(values: Float32Array, width: number, height: number, passes: number): void {
  const tmp = new Float32Array(values.length);
  for (let pass = 0; pass < passes; pass += 1) {
    for (let row = 0; row < height; row += 1) {
      const base = row * width;
      for (let col = 0; col < width; col += 1) {
        const l = values[base + Math.max(0, col - 1)]!;
        const c = values[base + col]!;
        const r = values[base + Math.min(width - 1, col + 1)]!;
        tmp[base + col] = (l + 2 * c + r) * 0.25;
      }
    }
    for (let row = 0; row < height; row += 1) {
      const up = Math.max(0, row - 1) * width;
      const base = row * width;
      const down = Math.min(height - 1, row + 1) * width;
      for (let col = 0; col < width; col += 1) {
        values[base + col] = (tmp[up + col]! + 2 * tmp[base + col]! + tmp[down + col]!) * 0.25;
      }
    }
  }
}

function rasterizePrimitivesInto(
  mask: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  res: number,
  primitives: readonly SdfPrimitive[],
): void {
  for (const p of primitives) {
    if (p.kind === 'polygon') {
      if (p.outer.length >= 3) {
        rasterizePolygon(mask, width, height, originX, originY, res, [
          p.outer,
          ...(p.holes ?? []),
        ]);
      }
    } else if (p.kind === 'circle') {
      const r2 = p.r * p.r;
      rasterizeByPredicate(mask, width, height, originX, originY, res, primitiveBounds(p), (x, y) => {
        const dx = x - p.cx;
        const dy = y - p.cy;
        return dx * dx + dy * dy <= r2;
      });
    } else if (p.kind === 'ellipse') {
      const cos = Math.cos(-(p.rotation ?? 0));
      const sin = Math.sin(-(p.rotation ?? 0));
      rasterizeByPredicate(mask, width, height, originX, originY, res, primitiveBounds(p), (x, y) => {
        const dx = x - p.cx;
        const dy = y - p.cy;
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        return (lx * lx) / (p.rx * p.rx) + (ly * ly) / (p.ry * p.ry) <= 1;
      });
    } else {
      const r2 = p.r * p.r;
      rasterizeByPredicate(mask, width, height, originX, originY, res, primitiveBounds(p), (x, y) =>
        distToSegmentSq(x, y, p.ax, p.ay, p.bx, p.by) <= r2,
      );
    }
  }
}

/**
 * Extrai loops fechados (mm) da isolinha `level` com Marching Squares interpolado.
 */
export function contourSignedDistanceField(field: SdfField, level: number): Point2D[][] {
  const { width: W, height: H, values, originX, originY, resolutionMm: res } = field;
  const val = (col: number, row: number): number => {
    const v = values[row * W + col]!;
    return v === level ? v + 1e-7 : v;
  };

  const pointByEdge = new Map<number, Point2D>();
  const adjacency = new Map<number, number[]>();
  const hBase = 0;
  const vBase = W * H;

  const edgePoint = (edgeId: number): void => {
    if (pointByEdge.has(edgeId)) return;
    let ax: number;
    let ay: number;
    let bx: number;
    let by: number;
    if (edgeId < vBase) {
      const idx = edgeId - hBase;
      ax = idx % W;
      ay = (idx - ax) / W;
      bx = ax + 1;
      by = ay;
    } else {
      const idx = edgeId - vBase;
      ax = idx % W;
      ay = (idx - ax) / W;
      bx = ax;
      by = ay + 1;
    }
    const va = val(ax, ay);
    const vb = val(bx, by);
    const t = Math.max(0, Math.min(1, (level - va) / (vb - va)));
    pointByEdge.set(edgeId, {
      x: originX + (ax + 0.5 + (bx - ax) * t) * res,
      y: originY + (ay + 0.5 + (by - ay) * t) * res,
    });
  };

  const link = (e1: number, e2: number): void => {
    edgePoint(e1);
    edgePoint(e2);
    const l1 = adjacency.get(e1);
    if (l1) l1.push(e2);
    else adjacency.set(e1, [e2]);
    const l2 = adjacency.get(e2);
    if (l2) l2.push(e1);
    else adjacency.set(e2, [e1]);
  };

  for (let row = 0; row < H - 1; row += 1) {
    for (let col = 0; col < W - 1; col += 1) {
      const a = val(col, row);
      const b = val(col + 1, row);
      const c = val(col + 1, row + 1);
      const d = val(col, row + 1);
      const caseIdx = (a < level ? 1 : 0) | (b < level ? 2 : 0) | (c < level ? 4 : 0) | (d < level ? 8 : 0);
      if (caseIdx === 0 || caseIdx === 15) continue;

      const e0 = hBase + row * W + col; // a-b (baixo)
      const e1 = vBase + row * W + col + 1; // b-c (direita)
      const e2 = hBase + (row + 1) * W + col; // d-c (cima)
      const e3 = vBase + row * W + col; // a-d (esquerda)

      switch (caseIdx) {
        case 1:
        case 14:
          link(e3, e0);
          break;
        case 2:
        case 13:
          link(e0, e1);
          break;
        case 3:
        case 12:
          link(e3, e1);
          break;
        case 4:
        case 11:
          link(e1, e2);
          break;
        case 6:
        case 9:
          link(e0, e2);
          break;
        case 7:
        case 8:
          link(e3, e2);
          break;
        case 5: {
          const centerInside = (a + b + c + d) / 4 < level;
          if (centerInside) {
            link(e0, e1);
            link(e2, e3);
          } else {
            link(e3, e0);
            link(e1, e2);
          }
          break;
        }
        case 10: {
          const centerInside = (a + b + c + d) / 4 < level;
          if (centerInside) {
            link(e3, e0);
            link(e1, e2);
          } else {
            link(e0, e1);
            link(e2, e3);
          }
          break;
        }
        default:
          break;
      }
    }
  }

  const visited = new Set<number>();
  const loops: Point2D[][] = [];
  for (const start of adjacency.keys()) {
    if (visited.has(start)) continue;
    const loop: Point2D[] = [];
    let prev = -1;
    let current = start;
    while (!visited.has(current)) {
      visited.add(current);
      loop.push(pointByEdge.get(current)!);
      const neighbors = adjacency.get(current) ?? [];
      let next = -1;
      for (const nb of neighbors) {
        if (nb !== prev && !visited.has(nb)) {
          next = nb;
          break;
        }
      }
      if (next < 0) break;
      prev = current;
      current = next;
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

export interface BandShapeOptions {
  /** Tolerância de simplificação RDP em mm (padrão: 35% do pixel). */
  simplifyMm?: number;
  /** Descarta ilhas com área menor que este valor (mm²). */
  minAreaMm2?: number;
}

function simplifyLoops(loops: Point2D[][], field: SdfField, options?: BandShapeOptions): Point2D[][] {
  const tol = Math.max(0.005, options?.simplifyMm ?? field.resolutionMm * 0.35);
  return loops
    .map((loop) => removeCollinearVertices(simplifyPolygon2D(loop, tol)))
    .filter((loop) => loop.length >= 3);
}

/**
 * Remove vértices duplicados ou colineares (distância à reta vizinha < eps), evitando
 * triângulos degenerados na triangulação das tampas da extrusão.
 */
export function removeCollinearVertices(loop: readonly Point2D[], eps = 1e-3): Point2D[] {
  const pts = [...loop];
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    for (let i = 0; i < pts.length && pts.length > 3; ) {
      const a = pts[(i - 1 + pts.length) % pts.length]!;
      const b = pts[i]!;
      const c = pts[(i + 1) % pts.length]!;
      const acx = c.x - a.x;
      const acy = c.y - a.y;
      const acLen = Math.hypot(acx, acy);
      const abLen = Math.hypot(b.x - a.x, b.y - a.y);
      const cross = Math.abs(acx * (b.y - a.y) - acy * (b.x - a.x));
      if (abLen < eps || acLen < eps || cross / acLen < eps) {
        pts.splice(i, 1);
        changed = true;
      } else {
        i += 1;
      }
    }
  }
  return pts;
}

/**
 * Região { innerLevel < sdf <= outerLevel } convertida em THREE.Shape[] com furos.
 * innerLevel = null → região sólida { sdf <= outerLevel } (offset da forma).
 * Ex.: anel de lâmina = bandToShapes(field, 0, 1.0) · silhueta erodida = bandToShapes(field, null, -0.6).
 */
export function signedDistanceBandToShapes(
  field: SdfField,
  innerLevel: number | null,
  outerLevel: number,
  options?: BandShapeOptions,
): THREE.Shape[] {
  const minArea = options?.minAreaMm2 ?? Math.max(0.05, field.resolutionMm * field.resolutionMm * 4);
  const loops = simplifyLoops(contourSignedDistanceField(field, outerLevel), field, options);
  if (innerLevel !== null && innerLevel < outerLevel) {
    loops.push(...simplifyLoops(contourSignedDistanceField(field, innerLevel), field, options));
  }
  return loopsToShapesExact(loops, minArea);
}

/**
 * Converte THREE.Shape[] (com furos) em primitivas poligonais para o SDF.
 */
export function shapesToSdfPrimitives(
  shapes: readonly THREE.Shape[],
  divisions = 12,
  options?: { ignoreHoles?: boolean },
): SdfPrimitive[] {
  const out: SdfPrimitive[] = [];
  for (const shape of shapes) {
    const extracted = shape.extractPoints(divisions);
    const outer = extracted.shape.map((p) => ({ x: p.x, y: p.y }));
    if (outer.length < 3) continue;
    const holes = options?.ignoreHoles
      ? []
      : extracted.holes
          .map((hole) => hole.map((p) => ({ x: p.x, y: p.y })))
          .filter((hole) => hole.length >= 3);
    out.push({ kind: 'polygon', outer, holes });
  }
  return out;
}

/** Espelha primitivas no eixo X (x → -x). */
export function mirrorSdfPrimitivesX(primitives: readonly SdfPrimitive[]): SdfPrimitive[] {
  return primitives.map((p) => {
    switch (p.kind) {
      case 'circle':
        return { ...p, cx: -p.cx };
      case 'ellipse':
        return { ...p, cx: -p.cx, rotation: -(p.rotation ?? 0) };
      case 'capsule':
        return { ...p, ax: -p.ax, bx: -p.bx };
      case 'polygon':
        return {
          kind: 'polygon',
          subtract: p.subtract,
          outer: p.outer.map((pt) => ({ x: -pt.x, y: pt.y })).reverse(),
          holes: (p.holes ?? []).map((hole) => hole.map((pt) => ({ x: -pt.x, y: pt.y })).reverse()),
        };
    }
  });
}

/** Escala e centraliza primitivas para que a maior dimensão XY seja `targetSizeMm`. */
export function fitSdfPrimitives(
  primitives: readonly SdfPrimitive[],
  targetSizeMm: number,
): SdfPrimitive[] {
  const b = primitivesBounds(primitives);
  if (!b) return [];
  const span = Math.max(b.maxX - b.minX, b.maxY - b.minY);
  const s = targetSizeMm / span;
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const tx = (x: number) => (x - cx) * s;
  const ty = (y: number) => (y - cy) * s;
  return primitives.map((p) => {
    switch (p.kind) {
      case 'circle':
        return { kind: 'circle', subtract: p.subtract, cx: tx(p.cx), cy: ty(p.cy), r: p.r * s };
      case 'ellipse':
        return { ...p, cx: tx(p.cx), cy: ty(p.cy), rx: p.rx * s, ry: p.ry * s };
      case 'capsule':
        return { kind: 'capsule', subtract: p.subtract, ax: tx(p.ax), ay: ty(p.ay), bx: tx(p.bx), by: ty(p.by), r: p.r * s };
      case 'polygon':
        return {
          kind: 'polygon',
          subtract: p.subtract,
          outer: p.outer.map((pt) => ({ x: tx(pt.x), y: ty(pt.y) })),
          holes: (p.holes ?? []).map((hole) => hole.map((pt) => ({ x: tx(pt.x), y: ty(pt.y) }))),
        };
    }
  });
}

/** Conta componentes conectados (4-vizinhança) da máscara do campo. */
export function countMaskComponents(field: SdfField): number {
  const { width: W, height: H, mask } = field;
  const seen = new Uint8Array(mask.length);
  let count = 0;
  const stack: number[] = [];
  for (let i = 0; i < mask.length; i += 1) {
    if (!mask[i] || seen[i]) continue;
    count += 1;
    seen[i] = 1;
    stack.push(i);
    while (stack.length > 0) {
      const idx = stack.pop()!;
      const col = idx % W;
      const row = (idx - col) / W;
      const nbs = [
        col > 0 ? idx - 1 : -1,
        col < W - 1 ? idx + 1 : -1,
        row > 0 ? idx - W : -1,
        row < H - 1 ? idx + W : -1,
      ];
      for (const nb of nbs) {
        if (nb >= 0 && mask[nb] && !seen[nb]) {
          seen[nb] = 1;
          stack.push(nb);
        }
      }
    }
  }
  return count;
}
