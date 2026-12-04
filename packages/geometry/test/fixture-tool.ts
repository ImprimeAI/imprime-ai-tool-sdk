import { createAbortError, defineParametricTool } from '@imprimeai/tool-core';
import {
  buildToolPlateFromColorMeshes,
  concatPositions,
  createCirclePath,
  createRingShape,
  createRoundedRectShape,
  extrudeShapesToPositions,
  fitPositionsToBoxXY,
  loadToolFont,
  textToShapes,
} from '../src/index.ts';

/**
 * Ferramenta mínima de teste ("plaquinha") que exercita o mesmo pipeline do keychains:
 * contorno arredondado com furo, borda em anel, texto em relevo e .3mf de 2 cores.
 */
export const plaqueTool = defineParametricTool({
  id: 'sdk-plaque-fixture',
  schema: [
    { key: 'text', labelKey: 'text', type: 'text', defaultValue: 'Imprime AÍ' },
    { key: 'widthMm', labelKey: 'width', type: 'number', defaultValue: 60, min: 30, max: 110 },
    { key: 'heightMm', labelKey: 'height', type: 'number', defaultValue: 24, min: 18, max: 70 },
    { key: 'border', labelKey: 'border', type: 'boolean', defaultValue: true },
    { key: 'hole', labelKey: 'hole', type: 'boolean', defaultValue: true },
    { key: 'holeMm', labelKey: 'holeMm', type: 'number', defaultValue: 4, visibleWhen: { op: 'truthy', field: 'hole' } },
  ],
  presets: [
    { id: 'small', labelKey: 'small', values: { text: 'OI', widthMm: 34, heightMm: 18, border: false } },
    { id: 'long', labelKey: 'long', values: { text: 'Ação Çedilha 123', widthMm: 100, heightMm: 30, holeMm: 6 } },
  ],
  defaultPresetId: 'small',
  async generate(values, ctx) {
    if (ctx.signal.aborted) throw createAbortError();
    const w = Math.max(30, Math.min(110, Number(values.widthMm)));
    const h = Math.max(18, Math.min(70, Number(values.heightMm)));
    const outer = createRoundedRectShape(w, h, Math.min(w, h) * 0.22);
    if (values.hole) {
      const r = Number(values.holeMm) / 2;
      outer.holes.push(createCirclePath(-w / 2 + 2.6 + r, 0, r));
    }
    const base = extrudeShapesToPositions(outer, 3, { curveSegments: 16 });
    const accent: Float32Array[] = [];
    if (values.border) {
      const ring = createRingShape(
        createRoundedRectShape(w, h, Math.min(w, h) * 0.22),
        createRoundedRectShape(w - 3.6, h - 3.6, Math.min(w, h) * 0.22),
        24,
      );
      accent.push(extrudeShapesToPositions(ring, 1.1, { curveSegments: 14, zOffset: 2.85 }));
    }
    const font = await loadToolFont('sans-bold');
    const shapes = textToShapes(font, String(values.text), { sizeMm: h * 0.42, align: 'center' });
    if (shapes.length > 0) {
      const raw = extrudeShapesToPositions(shapes, 1.35, { curveSegments: 8 });
      accent.push(fitPositionsToBoxXY(raw, w * 0.6, h * 0.6, { allowUpscale: false, offsetX: 4, zMin: 2.85 }));
    }
    const meshes = [{ positions: base, hex: '#18181B', name: 'Base' }];
    const merged = concatPositions(accent);
    if (merged.length > 0) meshes.push({ positions: merged, hex: '#7C3AED', name: 'Texto' });
    const plate = await buildToolPlateFromColorMeshes({ name: 'Plaquinha', fileName: 'plaquinha', meshes });
    return { name: 'Plaquinha', plates: [plate] };
  },
});
