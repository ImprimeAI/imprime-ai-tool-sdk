import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';

/**
 * Leitor de pacotes .3mf (núcleo 3MF + referências entre partes da extensão de produção),
 * sem DOMParser: funciona em Web Worker. Só extrai geometria (vértices, triângulos,
 * componentes e itens de build com transformações); cores e texturas são ignoradas.
 *
 * Proteções: tamanho máximo do arquivo, número de entradas, tamanho descomprimido por entrada
 * e total (contado DURANTE a descompressão, não só pelo cabeçalho), razão de compressão,
 * rejeição de DOCTYPE/ENTITY (sem expansão de entidades) e índices de vértice fora do intervalo.
 */

export interface ThreeMfReadLimits {
  /** Tamanho máximo do .3mf (bytes). */
  maxFileBytes: number;
  /** Número máximo de entradas no ZIP. */
  maxEntries: number;
  /** Máximo descomprimido por parte lida (.model / .rels). */
  maxEntryBytes: number;
  /** Máximo descomprimido somando todas as partes lidas. */
  maxTotalBytes: number;
  /** Razão máxima descomprimido/comprimido por parte (zip bomb). */
  maxCompressionRatio: number;
  /** Máximo de triângulos somando todos os objetos. */
  maxTriangles: number;
}

export const DEFAULT_THREE_MF_READ_LIMITS: ThreeMfReadLimits = {
  maxFileBytes: 256 * 1024 * 1024,
  maxEntries: 10_000,
  maxEntryBytes: 512 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxCompressionRatio: 500,
  maxTriangles: 20_000_000,
};

export class ThreeMfReadError extends Error {
  override name = 'ThreeMfReadError';
}

export interface ThreeMfTriangle {
  v1: number;
  v2: number;
  v3: number;
  /** Propriedade do vértice 1 (índice no grupo de materiais/cores), quando presente. */
  p1?: number;
  pid?: string;
}

export interface ThreeMfMesh {
  /** Coordenadas já arredondadas para float32, como no ThreeMFLoader do three. */
  vertices: Float32Array;
  triangles: ThreeMfTriangle[];
}

export interface ThreeMfComponent {
  /** Chave global do objeto referenciado (`<parte>#<id>`). */
  objectKey: string;
  /** 12 números do atributo transform (ordem do arquivo), ou null. */
  transform: number[] | null;
}

export interface ThreeMfObject {
  key: string;
  id: string;
  pid?: string;
  pindex?: string;
  mesh: ThreeMfMesh | null;
  components: ThreeMfComponent[];
}

export interface ThreeMfBuildItem {
  objectKey: string;
  transform: number[] | null;
}

export type ThreeMfResourceType = 'material' | 'texture' | 'vertexColors';

export interface ThreeMfModel {
  /** Tipo de cada recurso de propriedades (`<parte>#<id>`), para agrupar triângulos como o three. */
  resourceTypes: Map<string, ThreeMfResourceType>;
  /** Parte raiz (alvo do relacionamento 3dmodel em _rels/.rels). */
  rootPath: string;
  objects: Map<string, ThreeMfObject>;
  build: ThreeMfBuildItem[];
  /** Quantas partes .model o pacote tem. */
  modelParts: number;
  /** Indica metadados de cores de fatiador (Bambu/Orca/Prusa). */
  hasSlicerMetadata: boolean;
}

const MODEL_PATH = '3D/3dmodel.model';
const PACKAGE_ORIGIN = 'https://3mf.invalid';

function partPath(path: string, relativeTo = ''): string {
  return decodeURIComponent(new URL(path, `${PACKAGE_ORIGIN}/${relativeTo}`).pathname.slice(1));
}

type XmlNode = Record<string, unknown>;

const ARRAY_TAGS = new Set([
  'vertex',
  'triangle',
  'object',
  'component',
  'item',
  'Relationship',
  'basematerials',
  'colorgroup',
  'texture2dgroup',
]);

function createParser(): XMLParser {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    removeNSPrefix: true,
    parseAttributeValue: false,
    parseTagValue: false,
    ignoreDeclaration: true,
    ignorePiTags: true,
    processEntities: false,
    isArray: (name) => ARRAY_TAGS.has(name),
  });
}

function assertNoDoctype(xml: string, path: string): void {
  // 3MF proíbe DTD; recusar evita expansão de entidades (billion laughs) e entidades externas.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new ThreeMfReadError(`3MF: DTD/entidade não permitida em ${path}.`);
}

function asNode(value: unknown): XmlNode | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as XmlNode) : null;
}

function asArray(value: unknown): XmlNode[] {
  return Array.isArray(value) ? (value.filter((v) => asNode(v)) as XmlNode[]) : [];
}

function attr(node: XmlNode, name: string): string | undefined {
  const v = node[name];
  return typeof v === 'string' ? v : undefined;
}

function parseTransform(raw: string | undefined): number[] | null {
  if (!raw) return null;
  const t = raw.split(' ').map((s) => parseFloat(s));
  return t;
}

interface JsZipStream {
  on(event: 'data', cb: (chunk: Uint8Array) => void): JsZipStream;
  on(event: 'error', cb: (err: Error) => void): JsZipStream;
  on(event: 'end', cb: () => void): JsZipStream;
  pause(): JsZipStream;
  resume(): JsZipStream;
}

interface ReadBudget {
  total: number;
}

async function readEntry(
  zip: JSZip,
  name: string,
  limits: ThreeMfReadLimits,
  budget: ReadBudget,
): Promise<string> {
  const file = zip.file(name);
  if (!file) throw new ThreeMfReadError(`3MF: parte ausente ${name}.`);
  const compressed = (file as unknown as { _data?: { compressedSize?: number } })._data?.compressedSize;
  const declared = (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
  if (typeof declared === 'number') {
    if (declared > limits.maxEntryBytes) throw new ThreeMfReadError(`3MF: ${name} excede o limite descomprimido.`);
    if (typeof compressed === 'number' && compressed > 0 && declared / compressed > limits.maxCompressionRatio) {
      throw new ThreeMfReadError(`3MF: razão de compressão suspeita em ${name}.`);
    }
  }
  // O cabeçalho pode mentir: conta os bytes reais durante a descompressão e aborta no limite.
  const chunks: Uint8Array[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    // internalStream é API documentada do JSZip (StreamHelper), ausente nos tipos publicados.
    const stream = (file as unknown as { internalStream(type: 'uint8array'): JsZipStream }).internalStream('uint8array');
    let failed = false;
    stream
      .on('data', (chunk: Uint8Array) => {
        if (failed) return;
        size += chunk.byteLength;
        budget.total += chunk.byteLength;
        const ratioLimit = typeof compressed === 'number' && compressed > 0 ? compressed * limits.maxCompressionRatio : Infinity;
        if (size > limits.maxEntryBytes || budget.total > limits.maxTotalBytes || size > Math.max(ratioLimit, 1024 * 1024)) {
          failed = true;
          stream.pause();
          reject(new ThreeMfReadError(`3MF: ${name} excede os limites de descompressão.`));
          return;
        }
        chunks.push(chunk);
      })
      .on('error', (err: Error) => {
        if (!failed) reject(new ThreeMfReadError(`3MF: falha ao descomprimir ${name}: ${err.message}`));
      })
      .on('end', () => {
        if (!failed) resolve();
      })
      .resume();
  });
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function rootTargetFromRels(xml: string, parser: XMLParser): string | undefined {
  const doc = asNode(parser.parse(xml));
  const rels = asNode(doc?.Relationships);
  for (const rel of asArray(rels?.Relationship)) {
    const type = attr(rel, 'Type');
    const target = attr(rel, 'Target');
    if (type?.endsWith('/3dmodel') && target) return target;
  }
  return undefined;
}

function parseMesh(meshNode: XmlNode, key: string, budget: { triangles: number }, limits: ThreeMfReadLimits): ThreeMfMesh {
  const vertexNodes = asArray(asNode(meshNode.vertices)?.vertex);
  const coords: number[] = new Array(vertexNodes.length * 3);
  vertexNodes.forEach((v, i) => {
    coords[i * 3] = parseFloat(attr(v, 'x') ?? '');
    coords[i * 3 + 1] = parseFloat(attr(v, 'y') ?? '');
    coords[i * 3 + 2] = parseFloat(attr(v, 'z') ?? '');
  });
  const vertices = new Float32Array(coords);
  for (let i = 0; i < vertices.length; i += 1) {
    if (!Number.isFinite(vertices[i]!)) throw new ThreeMfReadError(`3MF: vértice inválido no objeto ${key}.`);
  }
  const count = vertexNodes.length;
  const triangles: ThreeMfTriangle[] = [];
  for (const t of asArray(asNode(meshNode.triangles)?.triangle)) {
    const v1 = parseInt(attr(t, 'v1') ?? '', 10);
    const v2 = parseInt(attr(t, 'v2') ?? '', 10);
    const v3 = parseInt(attr(t, 'v3') ?? '', 10);
    for (const v of [v1, v2, v3]) {
      if (!Number.isInteger(v) || v < 0 || v >= count) {
        throw new ThreeMfReadError(`3MF: índice de vértice fora do intervalo no objeto ${key}.`);
      }
    }
    const tri: ThreeMfTriangle = { v1, v2, v3 };
    const p1 = attr(t, 'p1');
    if (p1) tri.p1 = parseInt(p1, 10);
    const pid = attr(t, 'pid');
    if (pid) tri.pid = pid;
    triangles.push(tri);
  }
  budget.triangles += triangles.length;
  if (budget.triangles > limits.maxTriangles) throw new ThreeMfReadError('3MF: número de triângulos acima do limite.');
  return { vertices, triangles };
}

/**
 * Lê a estrutura geométrica de um .3mf. Para obter triângulos com as transformações aplicadas
 * use `loadMeshBuffer`/`threeMfModelToPositions` de @imprimeai/tool-geometry.
 */
export async function readThreeMfModel(
  buffer: ArrayBuffer,
  limitsOverride: Partial<ThreeMfReadLimits> = {},
): Promise<ThreeMfModel> {
  const limits = { ...DEFAULT_THREE_MF_READ_LIMITS, ...limitsOverride };
  if (buffer.byteLength > limits.maxFileBytes) throw new ThreeMfReadError('3MF: arquivo acima do tamanho máximo.');
  const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  if (head[0] !== 0x50 || head[1] !== 0x4b) throw new ThreeMfReadError('3MF: o arquivo não é um pacote ZIP.');

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (err) {
    throw new ThreeMfReadError(`3MF: ZIP inválido (${(err as Error).message}).`);
  }
  const entries = Object.values(zip.files);
  if (entries.length > limits.maxEntries) throw new ThreeMfReadError('3MF: entradas demais no pacote.');

  const parser = createParser();
  const budget: ReadBudget = { total: 0 };
  const paths = entries.filter((f) => !f.dir && f.name.toLowerCase().endsWith('.model')).map((f) => f.name);
  if (paths.length === 0) throw new ThreeMfReadError('Nenhuma malha 3D válida encontrada no arquivo .3mf.');

  let rootTarget: string | undefined;
  if (zip.file('_rels/.rels')) {
    const relsXml = await readEntry(zip, '_rels/.rels', limits, budget);
    assertNoDoctype(relsXml, '_rels/.rels');
    rootTarget = rootTargetFromRels(relsXml, parser);
  }
  const rootCandidate = rootTarget ? partPath(rootTarget) : MODEL_PATH;
  const rootPath = paths.includes(rootCandidate) ? rootCandidate : paths.includes(MODEL_PATH) ? MODEL_PATH : paths[0]!;

  const objects = new Map<string, ThreeMfObject>();
  const resourceTypes = new Map<string, ThreeMfResourceType>();
  const triangleBudget = { triangles: 0 };
  let build: ThreeMfBuildItem[] = [];

  for (const path of paths) {
    const xml = await readEntry(zip, path, limits, budget);
    assertNoDoctype(xml, path);
    let doc: XmlNode | null;
    try {
      doc = asNode(parser.parse(xml));
    } catch (err) {
      throw new ThreeMfReadError(`3MF: XML inválido em ${path} (${(err as Error).message}).`);
    }
    const model = asNode(doc?.model);
    if (!model) throw new ThreeMfReadError(`3MF: XML inválido em ${path}`);
    const resources = asNode(model.resources);
    for (const [tag, type] of [['basematerials', 'material'], ['texture2dgroup', 'texture'], ['colorgroup', 'vertexColors']] as const) {
      for (const res of asArray(resources?.[tag])) {
        const id = attr(res, 'id');
        if (id) resourceTypes.set(`${path}#${id}`, type);
      }
    }
    for (const obj of asArray(resources?.object)) {
      const id = attr(obj, 'id');
      if (!id) continue;
      const key = `${path}#${id}`;
      const meshNode = asNode(obj.mesh);
      const components = asArray(asNode(obj.components)?.component).flatMap((c): ThreeMfComponent[] => {
        const objectId = attr(c, 'objectid');
        if (!objectId) return [];
        const ref = attr(c, 'path');
        return [{ objectKey: `${ref ? partPath(ref, path) : path}#${objectId}`, transform: parseTransform(attr(c, 'transform')) }];
      });
      objects.set(key, {
        key,
        id,
        ...(attr(obj, 'pid') ? { pid: attr(obj, 'pid') } : {}),
        ...(attr(obj, 'pindex') ? { pindex: attr(obj, 'pindex') } : {}),
        mesh: meshNode ? parseMesh(meshNode, key, triangleBudget, limits) : null,
        components,
      });
    }
    if (path === rootPath) {
      build = asArray(asNode(model.build)?.item).flatMap((item): ThreeMfBuildItem[] => {
        const objectId = attr(item, 'objectid');
        if (!objectId) return [];
        const ref = attr(item, 'path');
        return [{ objectKey: `${ref ? partPath(ref, path) : path}#${objectId}`, transform: parseTransform(attr(item, 'transform')) }];
      });
    }
  }

  // Sem <build>: cada objeto com malha da raiz vira um item (mesmo comportamento do imprime-ai-ui).
  if (build.length === 0) {
    for (const obj of objects.values()) {
      if (obj.key.startsWith(`${rootPath}#`) && obj.mesh) build.push({ objectKey: obj.key, transform: null });
    }
  }
  for (const item of build) {
    if (!objects.has(item.objectKey)) throw new ThreeMfReadError(`3MF: referência de objeto inválida em ${rootPath}`);
  }
  for (const obj of objects.values()) {
    for (const c of obj.components) {
      if (!objects.has(c.objectKey)) throw new ThreeMfReadError(`3MF: referência de objeto inválida em ${obj.key}`);
    }
  }

  return {
    rootPath,
    resourceTypes,
    objects,
    build,
    modelParts: paths.length,
    hasSlicerMetadata: Boolean(zip.file('Metadata/project_settings.config') || zip.file('Metadata/Slic3r_PE.config')),
  };
}
