import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { analyzeTriangles, binaryStlToPositions, meshGroupsTo3mf, positionsToBinaryStl } from '../src/index.ts';

/** Cubo fechado de lado `s` com base em z = z0 (12 triângulos, normais para fora). */
function cube(s = 10, x0 = 0, z0 = 0): Float32Array {
  const v = (x: number, y: number, z: number) => [x0 + x * s, y * s, z0 + z * s];
  const quads = [
    [v(0, 0, 0), v(0, 1, 0), v(1, 1, 0), v(1, 0, 0)],
    [v(0, 0, 1), v(1, 0, 1), v(1, 1, 1), v(0, 1, 1)],
    [v(0, 0, 0), v(1, 0, 0), v(1, 0, 1), v(0, 0, 1)],
    [v(1, 1, 0), v(0, 1, 0), v(0, 1, 1), v(1, 1, 1)],
    [v(0, 1, 0), v(0, 0, 0), v(0, 0, 1), v(0, 1, 1)],
    [v(1, 0, 0), v(1, 1, 0), v(1, 1, 1), v(1, 0, 1)],
  ];
  const out: number[] = [];
  for (const [a, b, c, d] of quads) out.push(...a!, ...b!, ...c!, ...a!, ...c!, ...d!);
  return new Float32Array(out);
}

describe('exportadores', () => {
  it('STL binário ida e volta preserva a geometria', () => {
    const positions = cube(12.5);
    const buf = positionsToBinaryStl(positions, 'teste');
    expect(buf.byteLength).toBe(84 + 12 * 50);
    expect(Array.from(binaryStlToPositions(buf))).toEqual(Array.from(positions));
    expect(() => binaryStlToPositions(buf.slice(0, 100))).toThrow(/tamanho/);
  });

  it('analyzeTriangles detecta malha fechada, volume e malha aberta', () => {
    const closed = analyzeTriangles(cube(10));
    expect(closed).toMatchObject({ triangles: 12, watertight: true, degenerateTriangles: 0, volumeMm3: 1000 });
    const open = analyzeTriangles(cube(10).slice(0, 9 * 11));
    expect(open.watertight).toBe(false);
    expect(open.openEdges).toBeGreaterThan(0);
  });

  it('3MF multicor tem estrutura válida e um objeto por cor', async () => {
    const buf = await meshGroupsTo3mf(
      [
        { positions: cube(10), hex: '#18181b', name: 'Base' },
        { positions: cube(5, 20), hex: '#7C3AED', name: 'Texto' },
      ],
      { modelName: 'Teste', plateName: 'Mesa 1' },
    );
    const zip = await JSZip.loadAsync(buf);
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
    const model = await zip.file('3D/3dmodel.model')!.async('string');
    expect(model).toContain('#7C3AED');
    expect(model).toContain('#18181B');
    expect((model.match(/<triangle /g) ?? []).length).toBe(24);
    await expect(meshGroupsTo3mf([{ positions: new Float32Array() }])).rejects.toThrow();
  });
});
