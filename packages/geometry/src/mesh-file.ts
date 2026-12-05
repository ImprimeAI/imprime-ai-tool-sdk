import { BufferAttribute, BufferGeometry, Group, Mesh, Matrix4, Vector3, type Object3D } from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import {
  analyzeTriangles,
  positionsToBinaryStl,
  readThreeMfModel,
  ThreeMfReadError,
  type MeshAnalysis,
  type ThreeMfModel,
  type ThreeMfObject,
  type ThreeMfReadLimits,
} from '@imprimeai/tool-exporters';

export interface LoadedToolMesh {
  fileName: string;
  /** Triângulos não indexados (mm). */
  positions: Float32Array;
  /** STL binário (3MF convertido) pronto para virtualFiles do OpenSCAD. */
  stlBuffer: ArrayBuffer;
  analysis: MeshAnalysis;
}

/** Mesmo critério do imprime-ai-ui (slicers/geometry.ts → stlGeometry). */
function positionsFromStl(buffer: ArrayBuffer): Float32Array {
  const geometry = new STLLoader().parse(buffer);
  try {
    const attr = geometry.getAttribute('position');
    if (!attr?.count || attr.count % 3 !== 0 || !(attr.array as Float32Array).every(Number.isFinite)) {
      throw new Error('Invalid or empty STL');
    }
    return new Float32Array(attr.array as ArrayLike<number>);
  } finally {
    geometry.dispose();
  }
}

function transformMatrix(t: number[]): Matrix4 {
  // Mesma ordem do ThreeMFLoader do three (parseTransform).
  return new Matrix4().set(t[0]!, t[3]!, t[6]!, t[9]!, t[1]!, t[4]!, t[7]!, t[10]!, t[2]!, t[5]!, t[8]!, t[11]!, 0, 0, 0, 1);
}

function meshFromTriangles(vertices: Float32Array, tris: ReadonlyArray<{ v1: number; v2: number; v3: number }>): Mesh {
  const data: number[] = [];
  for (const t of tris) {
    data.push(vertices[t.v1 * 3]!, vertices[t.v1 * 3 + 1]!, vertices[t.v1 * 3 + 2]!);
    data.push(vertices[t.v2 * 3]!, vertices[t.v2 * 3 + 1]!, vertices[t.v2 * 3 + 2]!);
    data.push(vertices[t.v3 * 3]!, vertices[t.v3 * 3 + 1]!, vertices[t.v3 * 3 + 2]!);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(data), 3));
  return new Mesh(geometry);
}

/**
 * Monta a cena com as mesmas classes e operações do ThreeMFLoader do three (agrupamento de
 * triângulos por recurso/material, clone + applyMatrix4 em componentes e itens de build).
 * Assim posições e ordem são idênticas às do loader usado no imprime-ai-ui para 3MF de uma parte.
 */
export function threeMfModelToGroup(model: ThreeMfModel): Group {
  const built = new Map<string, Group>();
  const building = new Set<string>();

  function buildObject(obj: ThreeMfObject): Group {
    const cached = built.get(obj.key);
    if (cached) return cached;
    if (building.has(obj.key)) throw new ThreeMfReadError(`3MF: referência circular em ${obj.key}.`);
    building.add(obj.key);
    const group = new Group();
    const part = obj.key.slice(0, obj.key.lastIndexOf('#'));
    if (obj.mesh) {
      const mesh = obj.mesh;
      // Objeto simples: as chaves seguem a ordem de Object.keys, como no three.
      const resourceMap: Record<string, typeof mesh.triangles> = {};
      for (const tri of mesh.triangles) {
        const pid = tri.pid ?? obj.pid ?? 'default';
        (resourceMap[pid] ??= []).push(tri);
      }
      for (const pid of Object.keys(resourceMap)) {
        const type = model.resourceTypes.get(`${part}#${pid}`) ?? (pid === 'default' ? 'default' : undefined);
        const tris = resourceMap[pid]!;
        if (type === 'material') {
          const materialMap: Record<string, typeof tris> = {};
          for (const tri of tris) {
            const index = tri.p1 !== undefined ? String(tri.p1) : String(obj.pindex);
            (materialMap[index] ??= []).push(tri);
          }
          for (const key of Object.keys(materialMap)) group.add(meshFromTriangles(mesh.vertices, materialMap[key]!));
        } else if (type === 'texture' || type === 'vertexColors') {
          group.add(meshFromTriangles(mesh.vertices, tris));
        } else if (type === 'default') {
          // buildDefaultMesh do three usa a malha inteira (indexada).
          const geometry = new BufferGeometry();
          geometry.setIndex(new BufferAttribute(new Uint32Array(mesh.triangles.flatMap((t) => [t.v1, t.v2, t.v3])), 1));
          geometry.setAttribute('position', new BufferAttribute(mesh.vertices, 3));
          group.add(new Mesh(geometry));
        }
        // Recurso desconhecido: o three descarta os triângulos; mantemos o mesmo comportamento.
      }
    } else {
      for (const component of obj.components) {
        const target = model.objects.get(component.objectKey)!;
        const clone = buildObject(target).clone();
        if (component.transform) clone.applyMatrix4(transformMatrix(component.transform));
        group.add(clone);
      }
    }
    building.delete(obj.key);
    built.set(obj.key, group);
    return group;
  }

  const root = new Group();
  for (const item of model.build) {
    const clone = buildObject(model.objects.get(item.objectKey)!).clone();
    if (item.transform) clone.applyMatrix4(transformMatrix(item.transform));
    root.add(clone);
  }
  return root;
}

function geometryPositions(geometry: BufferGeometry, matrix: Matrix4): Float32Array {
  const source = geometry.index ? geometry.toNonIndexed() : geometry;
  const attr = source.getAttribute('position');
  const out = new Float32Array(attr.count * 3);
  const v = new Vector3();
  for (let i = 0; i < attr.count; i += 1) {
    v.fromBufferAttribute(attr, i);
    v.applyMatrix4(matrix);
    out[i * 3] = v.x;
    out[i * 3 + 1] = v.y;
    out[i * 3 + 2] = v.z;
  }
  if (source !== geometry) source.dispose();
  return out;
}

/** Triângulos com as transformações aplicadas (mesma rotina do imprime-ai-ui: collectGroupTriangles). */
export function collectGroupTriangles(group: Object3D): { positions: Float32Array; objects: number } {
  group.updateMatrixWorld(true);
  const parts: Float32Array[] = [];
  group.traverse((child) => {
    if (child instanceof Mesh && child.geometry) parts.push(geometryPositions(child.geometry, child.matrixWorld));
  });
  const total = parts.reduce((n, p) => n + p.length, 0);
  const positions = new Float32Array(total);
  let at = 0;
  for (const p of parts) {
    positions.set(p, at);
    at += p.length;
  }
  return { positions, objects: parts.length };
}

/** Triângulos de um .3mf (leitor com limites, sem DOMParser) com transformações aplicadas. */
export async function threeMfToPositions(
  buffer: ArrayBuffer,
  limits?: Partial<ThreeMfReadLimits>,
): Promise<{ positions: Float32Array; objects: number }> {
  const group = threeMfModelToGroup(await readThreeMfModel(buffer, limits));
  try {
    const result = collectGroupTriangles(group);
    if (result.positions.length < 9) throw new ThreeMfReadError('Nenhuma malha 3D válida encontrada no arquivo .3mf.');
    return result;
  } finally {
    group.traverse((child) => {
      if (child instanceof Mesh) child.geometry?.dispose();
    });
  }
}

/**
 * Lê um .stl ou .3mf, converte para STL binário e analisa a malha
 * (pré-checagem de malha fechada antes de operações booleanas). Paridade com
 * src/tools/engines/mesh-file.ts do imprime-ai-ui.
 */
export async function loadMeshBuffer(
  buffer: ArrayBuffer,
  fileName: string,
  limits?: Partial<ThreeMfReadLimits>,
): Promise<LoadedToolMesh> {
  const isThreeMf = /\.3mf$/i.test(fileName);
  const positions = isThreeMf ? (await threeMfToPositions(buffer, limits)).positions : positionsFromStl(buffer);
  if (positions.length < 9) throw new Error('O arquivo não contém triângulos válidos.');
  const analysis = analyzeTriangles(positions);
  const stlBuffer = isThreeMf ? positionsToBinaryStl(positions, fileName) : buffer.slice(0);
  return { fileName, positions, stlBuffer, analysis };
}

const fileCache = new WeakMap<Blob, Promise<LoadedToolMesh>>();

/** Lê um File/Blob (com cache por arquivo, como no imprime-ai-ui). */
export function loadMeshFile(file: Blob & { name?: string }, limits?: Partial<ThreeMfReadLimits>): Promise<LoadedToolMesh> {
  const cached = fileCache.get(file);
  if (cached) return cached;
  const task = file.arrayBuffer().then((buffer) => loadMeshBuffer(buffer, file.name || 'modelo.stl', limits));
  fileCache.set(file, task);
  task.catch(() => fileCache.delete(file));
  return task;
}
