import { describe, expect, it } from 'vitest';
import {
  COOKIE_SHAPE_IDS,
  buildCookieShapePrimitives,
  buildSignedDistanceField,
  countMaskComponents,
  fitSdfPrimitives,
  parseSvgTextToShapes,
  rasterizeImageBlob,
  signedDistanceBandToShapes,
  traceBinaryGridToShapes,
  traceImageFileToShapes,
} from '../src/index.ts';

describe('image-trace', () => {
  it('vetoriza uma grade binária com furo', () => {
    const w = 20;
    const h = 20;
    const grid = new Uint8Array(w * h);
    for (let y = 2; y < 18; y += 1) for (let x = 2; x < 18; x += 1) grid[y * w + x] = 1;
    for (let y = 8; y < 12; y += 1) for (let x = 8; x < 12; x += 1) grid[y * w + x] = 0;
    const shapes = traceBinaryGridToShapes(grid, w, h, { targetSizeMm: 40 });
    expect(shapes).toHaveLength(1);
    expect(shapes[0]!.holes).toHaveLength(1);
  });

  it('lê SVG sem DOM (Worker) e aceita Blob sem nome', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><polygon points="0,0 10,0 10,10 0,10"/></svg>';
    expect(parseSvgTextToShapes(svg)).toHaveLength(1);
    const blob = new Blob([svg], { type: 'image/svg+xml' });
    expect(await traceImageFileToShapes(blob)).toHaveLength(1);
  });

  it('falha de forma controlada sem decodificador de imagem raster', async () => {
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    await expect(rasterizeImageBlob(png, { maxDim: 64, fallbackSize: 64 })).rejects.toThrow(/indisponível/);
    await expect(traceImageFileToShapes(png)).rejects.toThrow('Decodificação de imagem raster indisponível neste ambiente.');
  });
});

describe('silhuetas dos cortadores', () => {
  it.each(COOKIE_SHAPE_IDS)('%s gera uma silhueta conectada', (id) => {
    const prims = fitSdfPrimitives(buildCookieShapePrimitives(id), 60);
    const field = buildSignedDistanceField(prims, { resolutionMm: 0.5, marginMm: 4 });
    expect(field).not.toBeNull();
    expect(countMaskComponents(field!)).toBe(1);
    expect(signedDistanceBandToShapes(field!, null, 0).length).toBeGreaterThan(0);
  });
});
