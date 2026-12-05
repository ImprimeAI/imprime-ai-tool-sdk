import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { meshGroupsTo3mf, positionsToBinaryStl } from '@imprimeai/tool-exporters';
import { loadMeshBuffer, signedDistanceFieldFromMask, threeMfToPositions } from '../src/index.ts';

const NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const TETRA = `<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices>
<triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="0" v2="3" v3="2"/></triangles></mesh>`;

async function pack(model: string): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file('3D/3dmodel.model', model);
  return await zip.generateAsync({ type: 'arraybuffer' });
}

describe('loadMeshBuffer', () => {
  it('STL binário: mesmo buffer, análise de malha fechada', async () => {
    const tetra = new Float32Array([0, 0, 0, 0, 10, 0, 10, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 10, 10, 0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 0, 0, 10, 0, 10, 0]);
    const stl = positionsToBinaryStl(tetra, 'x');
    const mesh = await loadMeshBuffer(stl, 'x.stl');
    expect(Array.from(mesh.positions)).toEqual(Array.from(tetra));
    expect(mesh.analysis.watertight).toBe(true);
    expect(new Uint8Array(mesh.stlBuffer)).toEqual(new Uint8Array(stl));
  });

  it('STL ASCII é aceito (STLLoader do three, como no imprime-ai-ui)', async () => {
    const ascii = `solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n`;
    const mesh = await loadMeshBuffer(new TextEncoder().encode(ascii).buffer as ArrayBuffer, 'a.stl');
    expect(mesh.positions.length).toBe(9);
  });

  it('3MF: aplica transformações de componente e de item de build', async () => {
    const model = `<model xmlns="${NS}"><resources><object id="1">${TETRA}</object>
<object id="2"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></components></object></resources>
<build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 5"/></build></model>`;
    const mesh = await loadMeshBuffer(await pack(model), 'x.3mf');
    expect(mesh.analysis.triangles).toBe(4);
    expect(mesh.analysis.min).toMatchObject({ x: 20, y: 0, z: 5 });
    expect(mesh.analysis.max).toMatchObject({ x: 30, y: 10, z: 15 });
    expect(new DataView(mesh.stlBuffer).getUint32(80, true)).toBe(4);
  });

  it('3MF gerado pelo SDK volta com os mesmos triângulos (multicor)', async () => {
    const a = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const b = new Float32Array([0, 0, 1, 1, 0, 1, 0, 1, 1]);
    const buf = await meshGroupsTo3mf([{ positions: a, hex: '#FF0000' }, { positions: b, hex: '#00FF00' }]);
    const { positions } = await threeMfToPositions(buf);
    expect(positions.length).toBe(18);
  });

  it('3MF sem triângulos → erro com a mesma mensagem do imprime-ai-ui', async () => {
    await expect(loadMeshBuffer(await pack(`<model xmlns="${NS}"><resources/></model>`), 'v.3mf')).rejects.toThrow(
      'Nenhuma malha 3D válida encontrada no arquivo .3mf.',
    );
  });

  it('referência circular de componentes é recusada', async () => {
    const model = `<model xmlns="${NS}"><resources><object id="1"><components><component objectid="2"/></components></object>
<object id="2"><components><component objectid="1"/></components></object></resources><build><item objectid="1"/></build></model>`;
    await expect(loadMeshBuffer(await pack(model), 'c.3mf')).rejects.toThrow(/circular/);
  });
});

describe('signedDistanceFieldFromMask', () => {
  it('negativo dentro, positivo fora, mais profundo no centro', () => {
    const w = 21;
    const mask = new Uint8Array(w * w);
    for (let r = 5; r < 16; r += 1) for (let c = 5; c < 16; c += 1) mask[r * w + c] = 1;
    const f = signedDistanceFieldFromMask(mask, w, w, 0, 0, 0.5);
    const at = (r: number, c: number) => f.values[r * w + c]!;
    expect(at(10, 10)).toBeLessThan(at(6, 10));
    expect(at(10, 10)).toBeLessThan(0);
    expect(at(0, 0)).toBeGreaterThan(0);
  });
});
