import { describe, expect, it } from 'vitest';
import { analyzeTriangles, repairDegenerateTriangles } from '../src/index.ts';

const A = [0, 0, 0];
const B = [1, 0, 0]; // sobre a aresta AC
const C = [2, 0, 0];
const D = [1, 2, 0];
const E = [1, 1, 2];
const tri = (...v: number[][]) => v.flat();

/** Tetraedro ACDE com a face lateral ACE dividida em B: a base fica com uma junção em T costurada por ACB. */
function tJunctionTetra(): Float32Array {
  return new Float32Array([
    ...tri(A, D, C),
    ...tri(A, B, E),
    ...tri(B, C, E),
    ...tri(C, D, E),
    ...tri(D, A, E),
    ...tri(A, C, B), // degenerado, necessário para fechar a malha
  ]);
}

describe('repairDegenerateTriangles', () => {
  it('troca a aresta da junção em T: zero degenerados, malha fechada, mesmo volume e área', () => {
    const input = tJunctionTetra();
    const before = analyzeTriangles(input);
    expect(before.degenerateTriangles).toBe(1);
    expect(before.watertight).toBe(false);

    const result = repairDegenerateTriangles(input);
    const after = analyzeTriangles(result.positions);
    expect(result).toMatchObject({ flipped: 1, removed: 0, remaining: 0 });
    expect(after.degenerateTriangles).toBe(0);
    expect(after.watertight).toBe(true);
    expect(after.triangles).toBe(before.triangles);
    expect(after.volumeMm3).toBe(before.volumeMm3);
    expect(after.surfaceAreaMm2).toBeCloseTo(before.surfaceAreaMm2, 6);
  });

  it('devolve o mesmo buffer quando não há degenerados', () => {
    const closed = new Float32Array([...tri(A, D, C), ...tri(A, C, E), ...tri(C, D, E), ...tri(D, A, E)]);
    expect(analyzeTriangles(closed).watertight).toBe(true);
    const result = repairDegenerateTriangles(closed);
    expect(result.positions).toBe(closed);
    expect(result).toMatchObject({ flipped: 0, removed: 0, remaining: 0 });
  });

  it('remove triângulos com vértices repetidos', () => {
    const closed = [...tri(A, D, C), ...tri(A, C, E), ...tri(C, D, E), ...tri(D, A, E)];
    const result = repairDegenerateTriangles(new Float32Array([...closed, ...tri(A, A, C)]));
    expect(result).toMatchObject({ removed: 1, remaining: 0 });
    expect(Array.from(result.positions)).toEqual(closed);
  });

  it('não troca arestas compartilhadas por mais de dois triângulos (corpos sobrepostos)', () => {
    const one = tJunctionTetra();
    const twice = new Float32Array([...one, ...one]);
    const result = repairDegenerateTriangles(twice);
    expect(result).toMatchObject({ flipped: 0, remaining: 2 });
    expect(Array.from(result.positions)).toEqual(Array.from(twice));
  });
});
