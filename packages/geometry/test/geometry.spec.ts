import { afterAll, describe, expect, it } from 'vitest';
import { analyzeTriangles, binaryStlToPositions } from '@imprimeai/tool-exporters';
import { readTestFont, runToolContractSuite } from '@imprimeai/tool-testing';
import {
  buildToolPlateFromColorMeshes,
  clearToolFontCache,
  configureToolFonts,
  createRoundedRectShape,
  extrudeShapesToPositions,
  loadToolFont,
  registerToolFontBuffer,
} from '../src/index.ts';
import { plaqueTool } from './fixture-tool.ts';

describe('fontes', () => {
  afterAll(() => configureToolFonts(null));

  it('sem origem configurada falha com mensagem clara', async () => {
    configureToolFonts(null);
    await expect(loadToolFont('sans')).rejects.toThrow(/configureToolFonts/);
  });

  it('carrega por fetchFontBuffer e faz cache', async () => {
    let calls = 0;
    configureToolFonts({
      fetchFontBuffer: async (name) => {
        calls += 1;
        expect(name).toBe('LiberationSans-Bold.ttf');
        return readTestFont('sans-bold');
      },
    });
    const a = await loadToolFont('sans-bold');
    const b = await loadToolFont('sans-bold');
    expect(a).toBe(b);
    expect(calls).toBe(1);
  });

  it('trata resposta HTML (fallback SPA) como fonte ausente', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as typeof fetch;
    try {
      configureToolFonts({ baseUrl: 'https://example.invalid/fonts/' });
      await expect(loadToolFont('sans')).rejects.toThrow(/resposta HTML/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('extrusão', () => {
  it('retângulo arredondado extrudado é fechado', () => {
    const positions = extrudeShapesToPositions(createRoundedRectShape(40, 20, 5), 3, { curveSegments: 12 });
    const a = analyzeTriangles(positions);
    expect(a.watertight).toBe(true);
    expect(a.degenerateTriangles).toBe(0);
    expect(a.size.z).toBeCloseTo(3, 3);
  });
});

runToolContractSuite(plaqueTool, {
  beforeAll: () => {
    clearToolFontCache();
    registerToolFontBuffer('sans-bold', readTestFont('sans-bold'));
  },
  cases: [{ name: 'sem furo e sem borda', values: { text: 'X', widthMm: 40, heightMm: 20, border: false, hole: false, holeMm: 4 } }],
});

describe('buildToolPlateFromColorMeshes: repairDegenerates', () => {
  // Tetraedro com junção em T na base (triângulo ACB colinear), deslocado para fora da origem.
  const A = [10, 10, 5], B = [11, 10, 5], C = [12, 10, 5], D = [11, 12, 5], E = [11, 11, 7];
  const positions = new Float32Array([A, D, C, A, B, E, B, C, E, C, D, E, D, A, E, A, C, B].flat());

  it('corrige nas coordenadas finais só quando pedido', async () => {
    const plain = await buildToolPlateFromColorMeshes({ name: 'p', fileName: 'p', meshes: [{ positions, hex: '#ffffff', name: 'p' }] });
    const fixed = await buildToolPlateFromColorMeshes({
      name: 'p',
      fileName: 'p',
      meshes: [{ positions, hex: '#ffffff', name: 'p' }],
      repairDegenerates: true,
    });
    const before = analyzeTriangles(binaryStlToPositions(plain.stlBuffer));
    const after = analyzeTriangles(binaryStlToPositions(fixed.stlBuffer));
    expect([before.degenerateTriangles, before.watertight]).toEqual([1, false]);
    expect([after.degenerateTriangles, after.watertight, after.triangles]).toEqual([0, true, before.triangles]);
    expect(after.min.z).toBe(0);
  });
});
