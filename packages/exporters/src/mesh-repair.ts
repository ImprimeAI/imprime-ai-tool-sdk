/**
 * Reparo de triângulos degenerados (área zero) que costuram junções em T.
 *
 * A triangulação das tampas de uma extrusão pode gerar um triângulo ABC com B exatamente sobre AC
 * (três vértices colineares). Ele tem área zero, mas é necessário para fechar a malha: suas arestas AB e
 * BC fazem par com a parede lateral. Descartá-lo abriria a malha. A correção é a troca de aresta com o
 * vizinho ACD (que contém a aresta A→C): ABC + ACD viram ABD + BCD. Mesma área, mesmo volume, mesma
 * orientação e todas as arestas continuam pareadas. Triângulos com dois vértices iguais são removidos
 * (as duas arestas restantes se anulam).
 *
 * Malhas sem triângulos degenerados saem byte a byte iguais (mesmo buffer de entrada).
 */

const DEGENERATE_AREA_MM2 = 1e-8; // mesmo limite de analyzeTriangles
const VERTEX_QUANTUM = 1e4; // 0,0001 mm, idem

function triArea(p: Float32Array, t: number): number {
  const o = t * 9;
  const ux = p[o + 3]! - p[o]!, uy = p[o + 4]! - p[o + 1]!, uz = p[o + 5]! - p[o + 2]!;
  const vx = p[o + 6]! - p[o]!, vy = p[o + 7]! - p[o + 1]!, vz = p[o + 8]! - p[o + 2]!;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  return Math.sqrt(nx * nx + ny * ny + nz * nz) / 2;
}

export interface RepairDegenerateResult {
  positions: Float32Array;
  /** Trocas de aresta aplicadas. */
  flipped: number;
  /** Triângulos removidos (dois vértices iguais). */
  removed: number;
  /** Degenerados que não puderam ser corrigidos (sem vizinho adequado). */
  remaining: number;
}

export function repairDegenerateTriangles(positions: Float32Array): RepairDegenerateResult {
  const count = Math.floor(positions.length / 9);
  const degenerate: number[] = [];
  for (let t = 0; t < count; t += 1) if (triArea(positions, t) < DEGENERATE_AREA_MM2) degenerate.push(t);
  if (degenerate.length === 0) return { positions, flipped: 0, removed: 0, remaining: 0 };

  const p = positions.slice(0, count * 9);
  const alive = new Uint8Array(count).fill(1);
  const ids = new Map<string, number>();
  const vid = (t: number, k: number) => {
    const o = t * 9 + k * 3;
    const key = `${Math.round(p[o]! * VERTEX_QUANTUM)},${Math.round(p[o + 1]! * VERTEX_QUANTUM)},${Math.round(p[o + 2]! * VERTEX_QUANTUM)}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    return id;
  };
  // Aresta orientada a→b → triângulo dono (e quantos triângulos a usam: só troca em aresta 1:1).
  const edges = new Map<string, number>();
  const uses = new Map<string, number>();
  const triIds = (t: number) => [vid(t, 0), vid(t, 1), vid(t, 2)] as const;
  const index = (t: number, add: boolean) => {
    const [a, b, c] = triIds(t);
    for (const [x, y] of [[a, b], [b, c], [c, a]] as const) {
      const key = `${x},${y}`;
      uses.set(key, (uses.get(key) ?? 0) + (add ? 1 : -1));
      if (add) edges.set(key, t);
      else if (edges.get(key) === t) edges.delete(key);
    }
  };
  for (let t = 0; t < count; t += 1) index(t, true);

  const setTri = (t: number, verts: ReadonlyArray<Float32Array>) => {
    verts.forEach((v, k) => p.set(v, t * 9 + k * 3));
  };
  const vertex = (t: number, k: number) => p.slice(t * 9 + k * 3, t * 9 + k * 3 + 3);

  let flipped = 0;
  let removed = 0;
  // Uma troca pode gerar outro degenerado (D colinear): repete enquanto houver progresso.
  let pending = degenerate;
  for (let pass = 0; pass < 8 && pending.length > 0; pass += 1) {
    const before = flipped + removed;
    for (const t of pending) {
      if (!alive[t] || triArea(p, t) >= DEGENERATE_AREA_MM2) continue;
      const tid = triIds(t);
      if (tid[0] === tid[1] || tid[1] === tid[2] || tid[0] === tid[2]) {
        index(t, false);
        alive[t] = 0;
        removed += 1;
        continue;
      }
      // Vértice do meio = oposto à aresta mais longa. Gira para (A, B, C) com B no meio.
      const len = (i: number, j: number) => {
        const a = vertex(t, i), b = vertex(t, j);
        return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
      };
      const opposite = [len(1, 2), len(2, 0), len(0, 1)];
      const mid = opposite.indexOf(Math.max(...opposite));
      const order = [(mid + 2) % 3, mid, (mid + 1) % 3] as const; // A, B, C na ordem cíclica de t
      const [ia, , ic] = order.map((k) => tid[k]!) as [number, number, number];
      const u = edges.get(`${ia},${ic}`);
      if (u === undefined || u === t || !alive[u]) continue;
      // Aresta não-manifold (corpos encostados): não há vizinho inequívoco.
      if (uses.get(`${ia},${ic}`) !== 1 || uses.get(`${ic},${ia}`) !== 1) continue;
      const uid = triIds(u);
      const ku = uid.indexOf(ia);
      const kd = (ku + 2) % 3; // u = (A, C, D) na ordem cíclica
      if (uid[(ku + 1) % 3] !== ic) continue;
      const A = vertex(t, order[0]), B = vertex(t, order[1]), C = vertex(t, order[2]);
      const D = vertex(u, kd);
      index(t, false);
      index(u, false);
      setTri(t, [A, B, D]);
      setTri(u, [B, C, D]);
      index(t, true);
      index(u, true);
      flipped += 1;
    }
    if (flipped + removed === before) break;
    pending = [];
    for (let t = 0; t < count; t += 1) if (alive[t] && triArea(p, t) < DEGENERATE_AREA_MM2) pending.push(t);
  }
  let remaining = 0;
  for (let t = 0; t < count; t += 1) if (alive[t] && triArea(p, t) < DEGENERATE_AREA_MM2) remaining += 1;

  if (removed === 0) return { positions: p, flipped, removed, remaining };
  const out = new Float32Array((count - removed) * 9);
  let w = 0;
  for (let t = 0; t < count; t += 1) {
    if (!alive[t]) continue;
    out.set(p.subarray(t * 9, t * 9 + 9), w);
    w += 9;
  }
  return { positions: out, flipped, removed, remaining };
}
