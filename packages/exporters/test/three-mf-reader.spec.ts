import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  extractOffHexColors,
  meshGroupsTo3mf,
  offBufferTo3mf,
  offBufferToBinaryStl,
  readThreeMfModel,
  ThreeMfReadError,
} from '../src/index.ts';

const NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const RELS =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';

async function pack(files: Record<string, string>, compression: 'DEFLATE' | 'STORE' = 'DEFLATE'): Promise<ArrayBuffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return await zip.generateAsync({ type: 'arraybuffer', compression });
}

const TETRA = `<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices>
<triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="0" v2="3" v3="2"/></triangles></mesh>`;

describe('readThreeMfModel', () => {
  it('lê objetos, componentes, itens de build e tipos de recurso', async () => {
    const model = `<?xml version="1.0"?><model unit="millimeter" xmlns="${NS}">
<resources>
  <basematerials id="5"><base name="a" displaycolor="#FF0000"/></basematerials>
  <object id="1" type="model" pid="5" pindex="0">${TETRA}</object>
  <object id="2" type="model"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></components></object>
</resources>
<build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 5"/></build></model>`;
    const parsed = await readThreeMfModel(await pack({ '_rels/.rels': RELS, '3D/3dmodel.model': model }));
    expect(parsed.rootPath).toBe('3D/3dmodel.model');
    expect(parsed.modelParts).toBe(1);
    expect(parsed.resourceTypes.get('3D/3dmodel.model#5')).toBe('material');
    const obj1 = parsed.objects.get('3D/3dmodel.model#1')!;
    expect(obj1.pid).toBe('5');
    expect(obj1.mesh!.triangles).toHaveLength(4);
    expect(Array.from(obj1.mesh!.vertices.slice(3, 6))).toEqual([10, 0, 0]);
    expect(parsed.objects.get('3D/3dmodel.model#2')!.components[0]).toEqual({
      objectKey: '3D/3dmodel.model#1',
      transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 20, 0, 0],
    });
    expect(parsed.build).toEqual([{ objectKey: '3D/3dmodel.model#2', transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 5] }]);
  });

  it('resolve referências entre partes (extensão de produção) e prefixos de namespace', async () => {
    const root = `<model xmlns="${NS}" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"><resources>
<object id="9"><components><p:component p:path="/3D/Objects/part.model" objectid="1"/></components></object></resources>
<build><item objectid="9"/></build></model>`;
    const part = `<model xmlns="${NS}"><resources><object id="1">${TETRA}</object></resources><build/></model>`;
    const parsed = await readThreeMfModel(
      await pack({ '_rels/.rels': RELS, '3D/3dmodel.model': root, '3D/Objects/part.model': part }),
    );
    expect(parsed.modelParts).toBe(2);
    expect(parsed.objects.get('3D/3dmodel.model#9')!.components[0]!.objectKey).toBe('3D/Objects/part.model#1');
  });

  it('sem <build>, cada objeto com malha vira um item; sem _rels usa 3D/3dmodel.model', async () => {
    const model = `<model xmlns="${NS}"><resources><object id="3">${TETRA}</object></resources></model>`;
    const parsed = await readThreeMfModel(await pack({ '3D/3dmodel.model': model }));
    expect(parsed.build).toEqual([{ objectKey: '3D/3dmodel.model#3', transform: null }]);
  });

  it('lê o próprio .3mf gerado pelo SDK', async () => {
    const tri = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const buf = await meshGroupsTo3mf([{ positions: tri, hex: '#FF0000', name: 'A' }]);
    const parsed = await readThreeMfModel(buf);
    const meshes = [...parsed.objects.values()].filter((o) => o.mesh);
    expect(meshes.reduce((n, o) => n + o.mesh!.triangles.length, 0)).toBe(1);
  });

  describe('limites e validação estrutural', () => {
    it('recusa arquivo que não é ZIP e arquivo acima do tamanho máximo', async () => {
      await expect(readThreeMfModel(new TextEncoder().encode('solid x').buffer)).rejects.toThrow(/não é um pacote ZIP/);
      const buf = await pack({ '3D/3dmodel.model': `<model xmlns="${NS}"/>` });
      await expect(readThreeMfModel(buf, { maxFileBytes: 10 })).rejects.toThrow(/tamanho máximo/);
    });

    it('recusa DOCTYPE/ENTITY (sem expansão de entidades)', async () => {
      const bomb = `<?xml version="1.0"?><!DOCTYPE m [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><model xmlns="${NS}"/>`;
      await expect(readThreeMfModel(await pack({ '3D/3dmodel.model': bomb }))).rejects.toThrow(/DTD\/entidade/);
    });

    it('recusa índice de vértice fora do intervalo', async () => {
      const model = `<model xmlns="${NS}"><resources><object id="1"><mesh><vertices><vertex x="0" y="0" z="0"/></vertices>
<triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
      await expect(readThreeMfModel(await pack({ '3D/3dmodel.model': model }))).rejects.toThrow(/fora do intervalo/);
    });

    it('recusa referência a objeto inexistente', async () => {
      const model = `<model xmlns="${NS}"><resources><object id="1">${TETRA}</object></resources><build><item objectid="7"/></build></model>`;
      await expect(readThreeMfModel(await pack({ '3D/3dmodel.model': model }))).rejects.toThrow(ThreeMfReadError);
    });

    it('para a descompressão no limite por parte, no limite total e na razão de compressão', async () => {
      // XML grande e repetitivo: comprime muito (zip bomb em miniatura).
      const filler = `<metadata name="x">${'A'.repeat(4 * 1024 * 1024)}</metadata>`;
      const model = `<model xmlns="${NS}">${filler}<resources><object id="1">${TETRA}</object></resources></model>`;
      const buf = await pack({ '3D/3dmodel.model': model });
      const noRatio = { maxCompressionRatio: 1e9 };
      await expect(readThreeMfModel(buf, { ...noRatio, maxEntryBytes: 1024 * 1024 })).rejects.toThrow(/limite/);
      await expect(readThreeMfModel(buf, { ...noRatio, maxTotalBytes: 1024 * 1024 })).rejects.toThrow(/limites de descompressão/);
      // Razão ~1000:1 (texto repetido) é recusada já pelos limites padrão.
      await expect(readThreeMfModel(buf)).rejects.toThrow(/razão de compressão/);
      await expect(readThreeMfModel(buf, noRatio)).resolves.toBeTruthy();
    });

    it('recusa entradas demais e triângulos demais', async () => {
      const files: Record<string, string> = { '3D/3dmodel.model': `<model xmlns="${NS}"><resources><object id="1">${TETRA}</object></resources></model>` };
      for (let i = 0; i < 5; i += 1) files[`Metadata/x${i}.txt`] = 'x';
      await expect(readThreeMfModel(await pack(files), { maxEntries: 3 })).rejects.toThrow(/entradas demais/);
      await expect(readThreeMfModel(await pack(files), { maxTriangles: 3 })).rejects.toThrow(/triângulos acima/);
    });
  });
});

describe('OFF → STL / 3MF', () => {
  const OFF = `OFF
4 4 0
0 0 0
10 0 0
0 10 0
0 0 10
3 0 2 1 255 0 0
3 0 1 3 255 0 0
3 1 2 3 0 0 255
3 0 3 2 0 0 255
`;

  it('converte OFF colorido em STL, 3MF e lista de cores', async () => {
    const buf = new TextEncoder().encode(OFF).buffer as ArrayBuffer;
    const stl = offBufferToBinaryStl(buf);
    expect(new DataView(stl).getUint32(80, true)).toBe(4);
    expect(extractOffHexColors(buf)).toEqual(['#FF0000', '#0000FF']);
    const mf = await offBufferTo3mf(buf, { modelName: 'T', plateName: 'Mesa 1' });
    const parsed = await readThreeMfModel(mf);
    const total = [...parsed.objects.values()].reduce((n, o) => n + (o.mesh?.triangles.length ?? 0), 0);
    expect(total).toBe(4);
  });
});
