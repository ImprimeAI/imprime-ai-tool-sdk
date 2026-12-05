import type { Point2D } from './image-trace.js';
import type { SdfPrimitive } from './sdf.js';

/**
 * Biblioteca vetorial de formas para cortadores (coordenadas livres; a escala final é aplicada
 * por fitSdfPrimitives). Todas as formas são uniões de primitivas simples → silhueta conectada.
 */
export const COOKIE_SHAPE_IDS = [
  'heart',
  'star',
  'circle-scalloped',
  'hexagon',
  'cloud',
  'tree',
  'gingerbread',
  'paw',
  'dinosaur',
  'moon',
  'egg',
  'bone',
  'butterfly',
] as const;

export type CookieShapeId = (typeof COOKIE_SHAPE_IDS)[number];

function polygon(points: Point2D[]): SdfPrimitive {
  return { kind: 'polygon', outer: points };
}

function regularStar(points: number, outerR: number, innerR: number, rotation = Math.PI / 2): Point2D[] {
  const out: Point2D[] = [];
  for (let i = 0; i < points * 2; i += 1) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = rotation + (i * Math.PI) / points;
    out.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
  }
  return out;
}

function heartPoints(steps = 160): Point2D[] {
  const out: Point2D[] = [];
  for (let i = 0; i < steps; i += 1) {
    const t = (i / steps) * Math.PI * 2;
    out.push({
      x: 16 * Math.sin(t) ** 3,
      y: 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t),
    });
  }
  return out;
}

function eggPoints(steps = 120): Point2D[] {
  const out: Point2D[] = [];
  for (let i = 0; i < steps; i += 1) {
    const t = (i / steps) * Math.PI * 2;
    const y = Math.sin(t) * 40;
    // Mais largo embaixo, mais estreito no topo
    const widthFactor = 1 - 0.18 * (y / 40);
    out.push({ x: Math.cos(t) * 30 * widthFactor, y });
  }
  return out;
}

const BUILDERS: Record<CookieShapeId, () => SdfPrimitive[]> = {
  heart: () => [polygon(heartPoints())],
  star: () => [
    polygon(regularStar(5, 50, 22)),
    // Pontas levemente arredondadas para facilitar desenformar a massa
    ...regularStar(5, 47, 0)
      .filter((_, i) => i % 2 === 0)
      .map((p): SdfPrimitive => ({ kind: 'circle', cx: p.x, cy: p.y, r: 3 })),
  ],
  'circle-scalloped': () => {
    const prims: SdfPrimitive[] = [{ kind: 'circle', cx: 0, cy: 0, r: 40 }];
    const lobes = 12;
    for (let i = 0; i < lobes; i += 1) {
      const a = (i / lobes) * Math.PI * 2;
      prims.push({ kind: 'circle', cx: Math.cos(a) * 40, cy: Math.sin(a) * 40, r: 10.5 });
    }
    return prims;
  },
  hexagon: () => [polygon(regularStar(6, 50, 50 * Math.cos(Math.PI / 6), 0).filter((_, i) => i % 2 === 0))],
  cloud: () => [
    { kind: 'circle', cx: -30, cy: -6, r: 18 },
    { kind: 'circle', cx: -8, cy: 10, r: 24 },
    { kind: 'circle', cx: 20, cy: 6, r: 20 },
    { kind: 'circle', cx: 38, cy: -8, r: 15 },
    { kind: 'capsule', ax: -30, ay: -12, bx: 38, by: -12, r: 12 },
  ],
  tree: () => [
    polygon([
      { x: -45, y: -20 },
      { x: 45, y: -20 },
      { x: 0, y: 20 },
    ]),
    polygon([
      { x: -36, y: 2 },
      { x: 36, y: 2 },
      { x: 0, y: 38 },
    ]),
    polygon([
      { x: -26, y: 22 },
      { x: 26, y: 22 },
      { x: 0, y: 55 },
    ]),
    polygon([
      { x: -8, y: -36 },
      { x: 8, y: -36 },
      { x: 8, y: -18 },
      { x: -8, y: -18 },
    ]),
  ],
  gingerbread: () => [
    { kind: 'circle', cx: 0, cy: 36, r: 15 },
    { kind: 'ellipse', cx: 0, cy: 2, rx: 20, ry: 24 },
    { kind: 'capsule', ax: -14, ay: 14, bx: -36, by: 4, r: 7.5 },
    { kind: 'capsule', ax: 14, ay: 14, bx: 36, by: 4, r: 7.5 },
    { kind: 'capsule', ax: -9, ay: -14, bx: -18, by: -40, r: 8.5 },
    { kind: 'capsule', ax: 9, ay: -14, bx: 18, by: -40, r: 8.5 },
  ],
  paw: () => {
    const toes: Array<[number, number, number]> = [
      [-27, 10, 0.5],
      [-10, 26, 0.15],
      [10, 26, -0.15],
      [27, 10, -0.5],
    ];
    const prims: SdfPrimitive[] = [{ kind: 'ellipse', cx: 0, cy: -16, rx: 26, ry: 21 }];
    for (const [x, y, rot] of toes) {
      prims.push({ kind: 'ellipse', cx: x, cy: y, rx: 10, ry: 13, rotation: rot });
      // Pontes discretas mantêm a silhueta conectada (cortador de peça única)
      prims.push({ kind: 'capsule', ax: x * 0.6, ay: -6, bx: x, by: y, r: 6 });
    }
    return prims;
  },
  dinosaur: () => [
    // Saurópode: corpo, pescoço, cabeça, cauda e patas
    { kind: 'ellipse', cx: 0, cy: 0, rx: 30, ry: 18 },
    { kind: 'capsule', ax: 18, ay: 6, bx: 34, by: 36, r: 7 },
    { kind: 'ellipse', cx: 40, cy: 40, rx: 10, ry: 7, rotation: 0.2 },
    { kind: 'capsule', ax: -22, ay: 2, bx: -44, by: -4, r: 8 },
    { kind: 'capsule', ax: -44, ay: -4, bx: -58, by: -14, r: 4.5 },
    { kind: 'capsule', ax: -18, ay: -8, bx: -18, by: -30, r: 7 },
    { kind: 'capsule', ax: 16, ay: -8, bx: 16, by: -30, r: 7 },
    // Placas dorsais
    { kind: 'circle', cx: -14, cy: 17, r: 6 },
    { kind: 'circle', cx: 0, cy: 19, r: 6.5 },
    { kind: 'circle', cx: 14, cy: 17, r: 5.5 },
  ],
  moon: () => [
    { kind: 'circle', cx: 0, cy: 0, r: 50 },
    { kind: 'circle', cx: 22, cy: 12, r: 42, subtract: true },
  ],
  egg: () => [polygon(eggPoints())],
  bone: () => [
    { kind: 'capsule', ax: -36, ay: 0, bx: 36, by: 0, r: 11 },
    { kind: 'circle', cx: -40, cy: 10, r: 12 },
    { kind: 'circle', cx: -40, cy: -10, r: 12 },
    { kind: 'circle', cx: 40, cy: 10, r: 12 },
    { kind: 'circle', cx: 40, cy: -10, r: 12 },
  ],
  butterfly: () => [
    { kind: 'ellipse', cx: -22, cy: 14, rx: 22, ry: 17, rotation: 0.45 },
    { kind: 'ellipse', cx: 22, cy: 14, rx: 22, ry: 17, rotation: -0.45 },
    { kind: 'ellipse', cx: -16, cy: -16, rx: 15, ry: 12, rotation: -0.5 },
    { kind: 'ellipse', cx: 16, cy: -16, rx: 15, ry: 12, rotation: 0.5 },
    { kind: 'capsule', ax: 0, ay: -26, bx: 0, by: 26, r: 5 },
  ],
};

export function buildCookieShapePrimitives(id: string): SdfPrimitive[] {
  const builder = BUILDERS[id as CookieShapeId] ?? BUILDERS.heart;
  return builder();
}
