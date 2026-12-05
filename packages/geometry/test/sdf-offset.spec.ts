import { describe, expect, it } from 'vitest';
import {
  buildSignedDistanceField,
  countMaskComponents,
  mirrorSdfPrimitivesX,
  signedDistanceBandToShapes,
  type SdfPrimitive,
} from '../src/index.ts';
import { extrudeShapesToPositions } from '../src/index.ts';
import { analyzeTriangles } from '@imprimeai/tool-exporters';

const concaveL: SdfPrimitive = {
  kind: 'polygon',
  outer: [
    { x: 0, y: 0 },
    { x: 40, y: 0 },
    { x: 40, y: 10 },
    { x: 10, y: 10 },
    { x: 10, y: 40 },
    { x: 0, y: 40 },
  ],
};

describe('sdf-offset engine', () => {
  it('builds a field whose zero contour matches the source area', () => {
    const field = buildSignedDistanceField([concaveL], { resolutionMm: 0.2, marginMm: 3 })!;
    const shapes = signedDistanceBandToShapes(field, null, 0);
    expect(shapes).toHaveLength(1);
    const pos = extrudeShapesToPositions(shapes, 2);
    const a = analyzeTriangles(pos);
    // área do L = 40*10 + 10*30 = 700 mm² → volume 1400 mm³
    expect(a.volumeMm3).toBeGreaterThan(1400 * 0.97);
    expect(a.volumeMm3).toBeLessThan(1400 * 1.03);
    expect(a.watertight).toBe(true);
    expect(a.degenerateTriangles).toBe(0);
  });

  it('produces a watertight ring band around concave shapes without self intersections', () => {
    const field = buildSignedDistanceField([concaveL], { resolutionMm: 0.15, marginMm: 6 })!;
    const ring = signedDistanceBandToShapes(field, 0, 1.0);
    expect(ring).toHaveLength(1);
    expect(ring[0]!.holes).toHaveLength(1);
    const a = analyzeTriangles(extrudeShapesToPositions(ring, 10));
    expect(a.watertight).toBe(true);
    expect(a.degenerateTriangles).toBe(0);
    expect(a.size.x).toBeGreaterThan(41.8);
    expect(a.size.x).toBeLessThan(42.2);
  });

  it('unions primitives, counts components and mirrors', () => {
    const prims: SdfPrimitive[] = [
      { kind: 'circle', cx: 0, cy: 0, r: 10 },
      { kind: 'circle', cx: 30, cy: 0, r: 5 },
      { kind: 'capsule', ax: 0, ay: 0, bx: 30, by: 0, r: 1 },
    ];
    const joined = buildSignedDistanceField(prims, { resolutionMm: 0.25 })!;
    expect(countMaskComponents(joined)).toBe(1);
    const split = buildSignedDistanceField(prims.slice(0, 2), { resolutionMm: 0.25 })!;
    expect(countMaskComponents(split)).toBe(2);
    const mirrored = mirrorSdfPrimitivesX(prims);
    expect(mirrored[1]).toMatchObject({ kind: 'circle', cx: -30 });
  });
});
