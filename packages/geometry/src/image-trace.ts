import * as THREE from 'three';
import { rasterizeImageBlob } from './raster.js';

export interface Point2D {
  x: number;
  y: number;
}

export interface TraceShapeOptions {
  targetSizeMm?: number;
  simplifyTolerance?: number;
}

export interface TraceImageFileOptions extends TraceShapeOptions {
  threshold?: number;
  invert?: boolean;
  maxResolution?: number;
}

function signedPolygonArea(pts: readonly Point2D[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

function pointInPolygon(pt: Point2D, poly: readonly Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i]!;
    const pj = poly[j]!;
    const intersects =
      pi.y > pt.y !== pj.y > pt.y &&
      pt.x < ((pj.x - pi.x) * (pt.y - pi.y)) / (pj.y - pi.y || 1e-12) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

function perpendicularDistance(pt: Point2D, start: Point2D, end: Point2D): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    return Math.hypot(pt.x - start.x, pt.y - start.y);
  }
  return Math.abs(dy * pt.x - dx * pt.y + end.x * start.y - end.y * start.x) / Math.sqrt(lenSq);
}

function rdpOpen(pts: readonly Point2D[], tolerance: number): Point2D[] {
  if (pts.length <= 2) return [...pts];
  let maxDist = 0;
  let maxIdx = 0;
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const dist = perpendicularDistance(pts[i]!, first, last);
    if (dist > maxDist) {
      maxDist = dist;
      maxIdx = i;
    }
  }
  if (maxDist > tolerance) {
    const left = rdpOpen(pts.slice(0, maxIdx + 1), tolerance);
    const right = rdpOpen(pts.slice(maxIdx), tolerance);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

/**
 * Simplifica um polígono fechado removendo pontos colineares e ruído de escada (RDP).
 */
export function simplifyPolygon2D(
  pts: readonly Point2D[],
  tolerance = 0.6,
): Point2D[] {
  if (pts.length <= 4) return [...pts];
  const deduped: Point2D[] = [];
  for (const p of pts) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-4) {
      deduped.push(p);
    }
  }
  if (deduped.length > 2) {
    const first = deduped[0]!;
    const last = deduped[deduped.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) <= 1e-4) {
      deduped.pop();
    }
  }
  if (deduped.length <= 4) return deduped;

  // Divide nos dois vértices mais distantes para rodar RDP sem artefato de ponto inicial
  const splitA = 0;
  let splitB = Math.floor(deduped.length / 2);
  let bestDistSq = -1;
  const origin = deduped[0]!;
  for (let i = 1; i < deduped.length; i += 1) {
    const dx = deduped[i]!.x - origin.x;
    const dy = deduped[i]!.y - origin.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > bestDistSq) {
      bestDistSq = d2;
      splitB = i;
    }
  }

  const firstHalf = rdpOpen(deduped.slice(splitA, splitB + 1), tolerance);
  const secondHalf = rdpOpen([...deduped.slice(splitB), deduped[splitA]!], tolerance);
  const merged = [...firstHalf.slice(0, -1), ...secondHalf.slice(0, -1)];
  return merged.length >= 3 ? merged : deduped;
}

/**
 * Organiza loops 2D em THREE.Shape[] (CCW externo, CW furos) normalizados para targetSizeMm em (0, 0).
 */
export function assembleLoopsToShapes(
  rawLoops: readonly (readonly Point2D[])[],
  targetSizeMm = 50,
  minAbsArea = 1e-4,
): THREE.Shape[] {
  const validLoops = rawLoops
    .map((pts) => ({ pts: [...pts], area: signedPolygonArea(pts) }))
    .filter((entry) => entry.pts.length >= 3 && Math.abs(entry.area) >= minAbsArea);

  if (validLoops.length === 0) return [];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const loop of validLoops) {
    for (const pt of loop.pts) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
  }

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const maxSpan = Math.max(spanX, spanY);
  if (!Number.isFinite(maxSpan) || maxSpan <= 1e-6) return [];

  const scale = Math.max(2, targetSizeMm) / maxSpan;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;

  const normalized = validLoops.map((loop) =>
    loop.pts.map((p) => ({
      x: (p.x - cx) * scale,
      y: (p.y - cy) * scale,
    })),
  );

  return nestLoopsIntoShapes(normalized);
}

/**
 * Organiza loops 2D já em milímetros (sem normalizar escala/posição) em THREE.Shape[] com furos.
 */
export function loopsToShapesExact(
  rawLoops: readonly (readonly Point2D[])[],
  minAbsArea = 1e-4,
): THREE.Shape[] {
  const valid = rawLoops.filter(
    (pts) => pts.length >= 3 && Math.abs(signedPolygonArea(pts)) >= minAbsArea,
  );
  if (valid.length === 0) return [];
  return nestLoopsIntoShapes(valid.map((pts) => [...pts]));
}

export function polygonSignedArea(pts: readonly Point2D[]): number {
  return signedPolygonArea(pts);
}

export function isPointInPolygon(pt: Point2D, poly: readonly Point2D[]): boolean {
  return pointInPolygon(pt, poly);
}

function nestLoopsIntoShapes(loops: readonly Point2D[][]): THREE.Shape[] {
  const normalized = loops.map((pts) => {
    const area = signedPolygonArea(pts);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    return { pts, absArea: Math.abs(area), area, minX, maxX, minY, maxY };
  });

  // Determina profundidade de aninhamento (par = contorno externo, ímpar = furo)
  const nodes = normalized.map((loop, idx) => {
    let parentIdx = -1;
    let parentArea = Infinity;
    let depth = 0;
    const probe = loop.pts[0]!;

    for (let j = 0; j < normalized.length; j += 1) {
      if (j === idx) continue;
      const candidate = normalized[j]!;
      if (candidate.absArea <= loop.absArea) continue;
      if (
        probe.x < candidate.minX ||
        probe.x > candidate.maxX ||
        probe.y < candidate.minY ||
        probe.y > candidate.maxY
      ) {
        continue;
      }
      if (pointInPolygon(probe, candidate.pts)) {
        depth += 1;
        if (candidate.absArea < parentArea) {
          parentArea = candidate.absArea;
          parentIdx = j;
        }
      }
    }

    return { ...loop, depth, parentIdx, isHole: depth % 2 === 1 };
  });

  const shapeByIndex = new Map<number, THREE.Shape>();
  const shapes: THREE.Shape[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (node.isHole) continue;
    const ccwPts = node.area >= 0 ? node.pts : [...node.pts].reverse();
    const shape = new THREE.Shape(ccwPts.map((p) => new THREE.Vector2(p.x, p.y)));
    shape.closePath();
    shapeByIndex.set(i, shape);
    shapes.push(shape);
  }

  for (const node of nodes) {
    if (!node.isHole || node.parentIdx < 0) continue;
    const parentShape = shapeByIndex.get(node.parentIdx);
    if (!parentShape) continue;
    const cwPts = node.area <= 0 ? node.pts : [...node.pts].reverse();
    const hole = new THREE.Path(cwPts.map((p) => new THREE.Vector2(p.x, p.y)));
    hole.closePath();
    parentShape.holes.push(hole);
  }

  return shapes;
}

interface GridDirectedEdge {
  sx: number;
  sy: number;
  ex: number;
  ey: number;
  used: boolean;
}

/**
 * Traça contornos e furos a partir de uma grade binária (0/1) onde row 0 é o topo.
 */
export function traceBinaryGridToShapes(
  grid: Uint8Array,
  width: number,
  height: number,
  options?: TraceShapeOptions,
): THREE.Shape[] {
  if (width <= 0 || height <= 0 || grid.length < width * height) return [];

  const isActive = (col: number, row: number): boolean => {
    if (col < 0 || col >= width || row < 0 || row >= height) return false;
    return (grid[row * width + col] ?? 0) > 0;
  };

  const edges: GridDirectedEdge[] = [];
  const outgoingByKey = new Map<string, number[]>();

  const addEdge = (sx: number, sy: number, ex: number, ey: number) => {
    const idx = edges.length;
    edges.push({ sx, sy, ex, ey, used: false });
    const key = `${sx},${sy}`;
    const list = outgoingByKey.get(key);
    if (list) list.push(idx);
    else outgoingByKey.set(key, [idx]);
  };

  for (let row = 0; row < height; row += 1) {
    const yTop = height - row;
    const yBot = yTop - 1;
    for (let col = 0; col < width; col += 1) {
      if (!isActive(col, row)) continue;
      if (!isActive(col, row + 1)) addEdge(col, yBot, col + 1, yBot);
      if (!isActive(col + 1, row)) addEdge(col + 1, yBot, col + 1, yTop);
      if (!isActive(col, row - 1)) addEdge(col + 1, yTop, col, yTop);
      if (!isActive(col - 1, row)) addEdge(col, yTop, col, yBot);
    }
  }

  const pickNextEdge = (edge: GridDirectedEdge): number | null => {
    const candidates = outgoingByKey.get(`${edge.ex},${edge.ey}`);
    if (!candidates) return null;
    const available = candidates.filter((idx) => !edges[idx]!.used);
    if (available.length === 0) return null;
    if (available.length === 1) return available[0]!;

    // Em quinas diagonais, escolhe a curva mais à direita para não cruzar o contorno
    const inDx = edge.ex - edge.sx;
    const inDy = edge.ey - edge.sy;
    const inAngle = Math.atan2(inDy, inDx);
    let bestIdx = available[0]!;
    let bestTurn = Infinity;

    for (const candIdx of available) {
      const cand = edges[candIdx]!;
      const outAngle = Math.atan2(cand.ey - cand.sy, cand.ex - cand.sx);
      let delta = outAngle - inAngle;
      while (delta <= -Math.PI) delta += Math.PI * 2;
      while (delta > Math.PI) delta -= Math.PI * 2;
      // Preferência por curva à direita (delta mais próximo de -PI/2)
      const rightScore = delta < 0 ? -Math.PI / 2 - delta : Math.PI * 2 - delta;
      if (rightScore < bestTurn) {
        bestTurn = rightScore;
        bestIdx = candIdx;
      }
    }
    return bestIdx;
  };

  const tolerance = options?.simplifyTolerance ?? 0.65;
  const loops: Point2D[][] = [];

  for (let i = 0; i < edges.length; i += 1) {
    if (edges[i]!.used) continue;
    const rawPts: Point2D[] = [];
    let currentIdx: number | null = i;

    while (currentIdx !== null && !edges[currentIdx]!.used) {
      const e: GridDirectedEdge = edges[currentIdx]!;
      e.used = true;
      rawPts.push({ x: e.sx, y: e.sy });
      if (e.ex === rawPts[0]!.x && e.ey === rawPts[0]!.y) {
        break;
      }
      currentIdx = pickNextEdge(e);
    }

    if (rawPts.length >= 4 && Math.abs(signedPolygonArea(rawPts)) >= 4) {
      const simplified = simplifyPolygon2D(rawPts, tolerance);
      if (simplified.length >= 3) {
        loops.push(simplified);
      }
    }
  }

  return assembleLoopsToShapes(loops, options?.targetSizeMm ?? 50, 1);
}

function readAttr(attrs: string, name: string): string | null {
  const regex = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = regex.exec(attrs);
  return m ? (m[1] ?? m[2] ?? '') : null;
}

function readNumAttr(attrs: string, name: string, fallback = 0): number {
  const raw = readAttr(attrs, name);
  if (!raw) return fallback;
  const num = Number.parseFloat(raw);
  return Number.isFinite(num) ? num : fallback;
}

const SVG_TOKEN_REGEX = /[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g;

function sampleQuadratic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  steps = 8,
): Point2D[] {
  const out: Point2D[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    out.push({
      x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
      y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
    });
  }
  return out;
}

function sampleCubic(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  steps = 10,
): Point2D[] {
  const out: Point2D[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    out.push({
      x:
        mt * mt * mt * p0.x +
        3 * mt * mt * t * p1.x +
        3 * mt * t * t * p2.x +
        t * t * t * p3.x,
      y:
        mt * mt * mt * p0.y +
        3 * mt * mt * t * p1.y +
        3 * mt * t * t * p2.y +
        t * t * t * p3.y,
    });
  }
  return out;
}

function parseSvgPathDataToLoops(d: string): Point2D[][] {
  const tokens = d.match(SVG_TOKEN_REGEX);
  if (!tokens) return [];

  const loops: Point2D[][] = [];
  let current: Point2D[] = [];
  let idx = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCubicCtrl: Point2D | null = null;
  let lastQuadCtrl: Point2D | null = null;

  const isCommand = (tok: string | undefined): tok is string =>
    Boolean(tok && /^[a-zA-Z]$/.test(tok));
  const nextNum = (): number => {
    const raw = tokens[idx];
    idx += 1;
    const n = Number.parseFloat(raw ?? '0');
    return Number.isFinite(n) ? n : 0;
  };
  const flushLoop = () => {
    if (current.length >= 3) {
      loops.push(current.map((p) => ({ x: p.x, y: -p.y })));
    }
    current = [];
  };

  while (idx < tokens.length) {
    if (isCommand(tokens[idx])) {
      cmd = tokens[idx]!;
      idx += 1;
    } else if (!cmd) {
      break;
    }

    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();

    if (upper === 'Z') {
      cx = sx;
      cy = sy;
      flushLoop();
      lastCubicCtrl = null;
      lastQuadCtrl = null;
      cmd = '';
      continue;
    }

    if (upper === 'M') {
      flushLoop();
      const nx = nextNum() + (rel ? cx : 0);
      const ny = nextNum() + (rel ? cy : 0);
      cx = nx;
      cy = ny;
      sx = nx;
      sy = ny;
      current.push({ x: cx, y: cy });
      cmd = rel ? 'l' : 'L';
      lastCubicCtrl = null;
      lastQuadCtrl = null;
      continue;
    }

    if (upper === 'L') {
      cx = nextNum() + (rel ? cx : 0);
      cy = nextNum() + (rel ? cy : 0);
      current.push({ x: cx, y: cy });
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    } else if (upper === 'H') {
      cx = nextNum() + (rel ? cx : 0);
      current.push({ x: cx, y: cy });
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    } else if (upper === 'V') {
      cy = nextNum() + (rel ? cy : 0);
      current.push({ x: cx, y: cy });
      lastCubicCtrl = null;
      lastQuadCtrl = null;
    } else if (upper === 'C') {
      const c1x = nextNum() + (rel ? cx : 0);
      const c1y = nextNum() + (rel ? cy : 0);
      const c2x = nextNum() + (rel ? cx : 0);
      const c2y = nextNum() + (rel ? cy : 0);
      const ex = nextNum() + (rel ? cx : 0);
      const ey = nextNum() + (rel ? cy : 0);
      current.push(
        ...sampleCubic({ x: cx, y: cy }, { x: c1x, y: c1y }, { x: c2x, y: c2y }, { x: ex, y: ey }),
      );
      lastCubicCtrl = { x: c2x, y: c2y };
      lastQuadCtrl = null;
      cx = ex;
      cy = ey;
    } else if (upper === 'S') {
      const c1x = lastCubicCtrl ? 2 * cx - lastCubicCtrl.x : cx;
      const c1y = lastCubicCtrl ? 2 * cy - lastCubicCtrl.y : cy;
      const c2x = nextNum() + (rel ? cx : 0);
      const c2y = nextNum() + (rel ? cy : 0);
      const ex = nextNum() + (rel ? cx : 0);
      const ey = nextNum() + (rel ? cy : 0);
      current.push(
        ...sampleCubic({ x: cx, y: cy }, { x: c1x, y: c1y }, { x: c2x, y: c2y }, { x: ex, y: ey }),
      );
      lastCubicCtrl = { x: c2x, y: c2y };
      lastQuadCtrl = null;
      cx = ex;
      cy = ey;
    } else if (upper === 'Q') {
      const c1x = nextNum() + (rel ? cx : 0);
      const c1y = nextNum() + (rel ? cy : 0);
      const ex = nextNum() + (rel ? cx : 0);
      const ey = nextNum() + (rel ? cy : 0);
      current.push(...sampleQuadratic({ x: cx, y: cy }, { x: c1x, y: c1y }, { x: ex, y: ey }));
      lastQuadCtrl = { x: c1x, y: c1y };
      lastCubicCtrl = null;
      cx = ex;
      cy = ey;
    } else if (upper === 'T') {
      const c1x: number = lastQuadCtrl ? 2 * cx - lastQuadCtrl.x : cx;
      const c1y: number = lastQuadCtrl ? 2 * cy - lastQuadCtrl.y : cy;
      const ex = nextNum() + (rel ? cx : 0);
      const ey = nextNum() + (rel ? cy : 0);
      current.push(...sampleQuadratic({ x: cx, y: cy }, { x: c1x, y: c1y }, { x: ex, y: ey }));
      lastQuadCtrl = { x: c1x, y: c1y };
      lastCubicCtrl = null;
      cx = ex;
      cy = ey;
    } else if (upper === 'A') {
      // Consome parâmetros de arco elíptico conectando ao ponto final
      nextNum();
      nextNum();
      nextNum();
      nextNum();
      nextNum();
      const ex = nextNum() + (rel ? cx : 0);
      const ey = nextNum() + (rel ? cy : 0);
      current.push({ x: ex, y: ey });
      lastCubicCtrl = null;
      lastQuadCtrl = null;
      cx = ex;
      cy = ey;
    } else {
      break;
    }
  }

  flushLoop();
  return loops;
}

/**
 * Converte SVG em texto (<path>, <rect>, <circle>, <ellipse>, <polygon>) para THREE.Shape[].
 */
export function parseSvgTextToShapes(
  svgText: string,
  options?: TraceShapeOptions,
): THREE.Shape[] {
  const loops: Point2D[][] = [];

  for (const match of svgText.matchAll(/<path\b([^>]*?)\/?>/gi)) {
    const attrs = match[1] ?? '';
    const d = readAttr(attrs, 'd');
    if (d) {
      loops.push(...parseSvgPathDataToLoops(d));
    }
  }

  for (const match of svgText.matchAll(/<rect\b([^>]*?)\/?>/gi)) {
    const attrs = match[1] ?? '';
    const x = readNumAttr(attrs, 'x', 0);
    const y = readNumAttr(attrs, 'y', 0);
    const w = readNumAttr(attrs, 'width', 0);
    const h = readNumAttr(attrs, 'height', 0);
    if (w > 0 && h > 0) {
      loops.push([
        { x, y: -y },
        { x, y: -(y + h) },
        { x: x + w, y: -(y + h) },
        { x: x + w, y: -y },
      ]);
    }
  }

  for (const match of svgText.matchAll(/<(circle|ellipse)\b([^>]*?)\/?>/gi)) {
    const tag = (match[1] ?? '').toLowerCase();
    const attrs = match[2] ?? '';
    const cx = readNumAttr(attrs, 'cx', 0);
    const cy = readNumAttr(attrs, 'cy', 0);
    const rx = tag === 'circle' ? readNumAttr(attrs, 'r', 0) : readNumAttr(attrs, 'rx', 0);
    const ry = tag === 'circle' ? rx : readNumAttr(attrs, 'ry', 0);
    if (rx > 0 && ry > 0) {
      const pts: Point2D[] = [];
      const steps = 32;
      for (let i = 0; i < steps; i += 1) {
        const a = (i / steps) * Math.PI * 2;
        pts.push({ x: cx + Math.cos(a) * rx, y: -(cy + Math.sin(a) * ry) });
      }
      loops.push(pts);
    }
  }

  for (const match of svgText.matchAll(/<polygon\b([^>]*?)\/?>/gi)) {
    const attrs = match[1] ?? '';
    const rawPts = readAttr(attrs, 'points');
    if (!rawPts) continue;
    const nums = rawPts
      .trim()
      .split(/[\s,]+/)
      .map(Number)
      .filter(Number.isFinite);
    const pts: Point2D[] = [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      pts.push({ x: nums[i]!, y: -nums[i + 1]! });
    }
    if (pts.length >= 3) {
      loops.push(pts);
    }
  }

  return assembleLoopsToShapes(loops, options?.targetSizeMm ?? 50, 1e-4);
}

async function decodeRasterFileToBinaryGrid(
  file: Blob,
  options?: TraceImageFileOptions,
): Promise<{ grid: Uint8Array; width: number; height: number }> {
  const maxRes = Math.max(32, Math.min(240, options?.maxResolution ?? 140));
  const threshold = Math.max(10, Math.min(245, options?.threshold ?? 140));
  const { width, height, rgba } = await rasterizeImageBlob(file, {
    maxDim: maxRes,
    fallbackSize: 64,
    messages: {
      decode: 'Não foi possível ler a imagem enviada.',
      context: 'Contexto 2D indisponível para vetorizar a imagem.',
      unavailable: 'Decodificação de imagem raster indisponível neste ambiente.',
    },
  });

  let transparentPixels = 0;
  const totalPixels = width * height;
  for (let i = 0; i < totalPixels; i += 1) {
    if ((rgba[i * 4 + 3] ?? 255) < 128) {
      transparentPixels += 1;
    }
  }

  const useAlphaMask = transparentPixels > totalPixels * 0.08;
  const grid = new Uint8Array(totalPixels);

  for (let i = 0; i < totalPixels; i += 1) {
    const r = rgba[i * 4] ?? 255;
    const g = rgba[i * 4 + 1] ?? 255;
    const b = rgba[i * 4 + 2] ?? 255;
    const a = rgba[i * 4 + 3] ?? 255;

    let active: boolean;
    if (useAlphaMask) {
      active = a >= 128;
    } else {
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      active = lum <= threshold;
    }
    if (options?.invert) active = !active;
    grid[i] = active ? 1 : 0;
  }

  return { grid, width, height };
}

/**
 * Converte um File (.svg, .png, .jpg, .webp) em THREE.Shape[] prontos para extrusão 3D.
 */
export async function traceImageFileToShapes(
  file: Blob,
  options?: TraceImageFileOptions,
): Promise<THREE.Shape[]> {
  const lowerName = ('name' in file && typeof file.name === 'string' ? file.name : '').toLowerCase();
  const isSvg =
    lowerName.endsWith('.svg') || (file.type || '').toLowerCase().includes('svg');

  if (isSvg) {
    const svgText = await file.text();
    const shapes = parseSvgTextToShapes(svgText, options);
    if (shapes.length === 0) {
      throw new Error('Nenhuma forma fechada foi encontrada no arquivo SVG enviado.');
    }
    return shapes;
  }

  const { grid, width, height } = await decodeRasterFileToBinaryGrid(file, options);
  const shapes = traceBinaryGridToShapes(grid, width, height, options);
  if (shapes.length === 0) {
    throw new Error('Não foi possível detectar contornos válidos na imagem enviada.');
  }
  return shapes;
}
