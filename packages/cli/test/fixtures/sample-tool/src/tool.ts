import { createAbortError, defineParametricTool } from '@imprimeai/tool-core';

function cubeStl(s: number): ArrayBuffer {
  const v = (x: number, y: number, z: number) => [x * s, y * s, z * s];
  const quads = [
    [v(0, 0, 0), v(0, 1, 0), v(1, 1, 0), v(1, 0, 0)], [v(0, 0, 1), v(1, 0, 1), v(1, 1, 1), v(0, 1, 1)],
    [v(0, 0, 0), v(1, 0, 0), v(1, 0, 1), v(0, 0, 1)], [v(1, 1, 0), v(0, 1, 0), v(0, 1, 1), v(1, 1, 1)],
    [v(0, 1, 0), v(0, 0, 0), v(0, 0, 1), v(0, 1, 1)], [v(1, 0, 0), v(1, 1, 0), v(1, 1, 1), v(1, 0, 1)],
  ];
  const tris: number[][] = [];
  for (const [a, b, c, d] of quads) tris.push([...a!, ...b!, ...c!], [...a!, ...c!, ...d!]);
  const buf = new ArrayBuffer(84 + tris.length * 50);
  const view = new DataView(buf);
  view.setUint32(80, tris.length, true);
  tris.forEach((t, i) => t.forEach((n, k) => view.setFloat32(84 + i * 50 + 12 + k * 4, n, true)));
  return buf;
}

export default defineParametricTool({
  id: 'sample-cube',
  schema: [{ key: 'size', labelKey: 'params.size', type: 'number', defaultValue: 10, min: 1, max: 100 }],
  presets: [{ id: 'big', labelKey: 'presets.big', values: { size: 40 } }],
  async generate(values, ctx) {
    if (ctx.signal.aborted) throw createAbortError();
    return { name: 'Cubo', plates: [{ name: 'Cubo', fileName: 'cubo.stl', stlBuffer: cubeStl(Number(values.size)) }] };
  },
});
