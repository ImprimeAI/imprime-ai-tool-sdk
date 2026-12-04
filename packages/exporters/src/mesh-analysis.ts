/**
 * Análise geométrica pura de triângulos não indexados (sem dependências).
 * Origem: imprime-ai-ui `src/utils/production/mesh-analysis.ts` (analyzeTriangles).
 */
export interface Vec3 {
  x: number
  y: number
  z: number
}

/** Resultado da análise geométrica de uma malha. Medidas em mm. */
export interface MeshAnalysis {
  triangles: number
  objects: number
  size: Vec3
  min: Vec3
  max: Vec3
  volumeMm3: number
  surfaceAreaMm2: number
  /** Área das faces apoiadas na mesa (voltadas para baixo, no Z mínimo). */
  baseAreaMm2: number
  degenerateTriangles: number
  /** Arestas usadas por apenas um triângulo (buracos na malha). */
  openEdges: number
  /** Arestas compartilhadas por mais de dois triângulos. */
  nonManifoldEdges: number
  watertight: boolean
}

const DEGENERATE_AREA_MM2 = 1e-8
const VERTEX_QUANTUM = 1e4 // 0,0001 mm
const BASE_TOLERANCE_MM = 0.05
const VERTEX_SLOTS = 67_108_864 // 2^26 vértices distintos cabem num número seguro para chave de aresta

/**
 * Analisa triângulos não indexados (9 números por triângulo, em mm).
 * Mede caixa, volume (teorema da divergência), área, base apoiada na mesa e se a malha é fechada.
 */
export function analyzeTriangles(positions: ArrayLike<number>, objects = 1): MeshAnalysis {
  const triangles = Math.floor(positions.length / 9)
  const min = { x: Infinity, y: Infinity, z: Infinity }
  const max = { x: -Infinity, y: -Infinity, z: -Infinity }
  for (let i = 0; i < triangles * 9; i += 3) {
    const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!
    if (x < min.x) min.x = x
    if (y < min.y) min.y = y
    if (z < min.z) min.z = z
    if (x > max.x) max.x = x
    if (y > max.y) max.y = y
    if (z > max.z) max.z = z
  }
  if (!triangles) {
    const zero = { x: 0, y: 0, z: 0 }
    return {
      triangles: 0, objects, size: zero, min: zero, max: zero, volumeMm3: 0, surfaceAreaMm2: 0,
      baseAreaMm2: 0, degenerateTriangles: 0, openEdges: 0, nonManifoldEdges: 0, watertight: false,
    }
  }

  const vertexIds = new Map<string, number>()
  const edgeUse = new Map<number, number>()
  const vertexId = (i: number) => {
    const key = `${Math.round(positions[i]! * VERTEX_QUANTUM)},${Math.round(positions[i + 1]! * VERTEX_QUANTUM)},${Math.round(positions[i + 2]! * VERTEX_QUANTUM)}`
    let id = vertexIds.get(key)
    if (id === undefined) {
      id = vertexIds.size
      vertexIds.set(key, id)
    }
    return id
  }
  const useEdge = (a: number, b: number) => {
    const key = a < b ? a * VERTEX_SLOTS + b : b * VERTEX_SLOTS + a
    edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1)
  }

  let signedVolume = 0
  let area = 0
  let baseArea = 0
  let degenerate = 0
  const baseZ = min.z + BASE_TOLERANCE_MM

  for (let t = 0; t < triangles; t++) {
    const o = t * 9
    const ax = positions[o]!, ay = positions[o + 1]!, az = positions[o + 2]!
    const bx = positions[o + 3]!, by = positions[o + 4]!, bz = positions[o + 5]!
    const cx = positions[o + 6]!, cy = positions[o + 7]!, cz = positions[o + 8]!

    signedVolume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6

    const ux = bx - ax, uy = by - ay, uz = bz - az
    const vx = cx - ax, vy = cy - ay, vz = cz - az
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const doubleArea = Math.sqrt(nx * nx + ny * ny + nz * nz)
    const triArea = doubleArea / 2
    if (triArea < DEGENERATE_AREA_MM2) {
      degenerate++
      continue
    }
    area += triArea
    if (nz / doubleArea < -0.99 && az <= baseZ && bz <= baseZ && cz <= baseZ) baseArea += triArea

    if (vertexIds.size < VERTEX_SLOTS) {
      const a = vertexId(o), b = vertexId(o + 3), c = vertexId(o + 6)
      useEdge(a, b)
      useEdge(b, c)
      useEdge(c, a)
    }
  }

  let openEdges = 0
  let nonManifoldEdges = 0
  for (const uses of edgeUse.values()) {
    if (uses === 1) openEdges++
    else if (uses > 2) nonManifoldEdges++
  }

  const round = (n: number) => Math.round(n * 100) / 100
  return {
    triangles,
    objects,
    size: { x: round(max.x - min.x), y: round(max.y - min.y), z: round(max.z - min.z) },
    min: { x: round(min.x), y: round(min.y), z: round(min.z) },
    max: { x: round(max.x), y: round(max.y), z: round(max.z) },
    volumeMm3: round(Math.abs(signedVolume)),
    surfaceAreaMm2: round(area),
    baseAreaMm2: round(baseArea),
    degenerateTriangles: degenerate,
    openEdges,
    nonManifoldEdges,
    watertight: openEdges === 0 && nonManifoldEdges === 0,
  }
}
