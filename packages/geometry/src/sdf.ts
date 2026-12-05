/**
 * Campo de distância assinada a partir de máscara binária (subconjunto de
 * src/tools/engines/sdf-offset.ts do imprime-ai-ui, sem alterações). O restante do módulo
 * (primitivas, contornos, bandas) entra quando as ferramentas que o usam migrarem (Fase 5).
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface SdfField {
  width: number;
  height: number;
  originX: number;
  originY: number;
  resolutionMm: number;
  /** Valores no centro de cada pixel (linha 0 = menor Y). */
  values: Float32Array;
  /** Máscara binária usada para gerar o campo (1 = dentro). */
  mask: Uint8Array;
}

const INF = 1e20;

function edt1d(
  f: Float64Array,
  n: number,
  d: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q += 1) {
    let s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k -= 1;
      s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k += 1;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1]! < q) k += 1;
    const dq = q - v[k]!;
    d[q] = dq * dq + f[v[k]!]!;
  }
}

/** Distância euclidiana ao quadrado (em pixels) até o pixel "alvo" mais próximo. */
function squaredDistanceTo(
  isTarget: (idx: number) => boolean,
  width: number,
  height: number,
): Float64Array {
  const out = new Float64Array(width * height);
  const maxN = Math.max(width, height);
  const f = new Float64Array(maxN);
  const d = new Float64Array(maxN);
  const v = new Int32Array(maxN);
  const z = new Float64Array(maxN + 1);

  for (let col = 0; col < width; col += 1) {
    for (let row = 0; row < height; row += 1) {
      f[row] = isTarget(row * width + col) ? 0 : INF;
    }
    edt1d(f, height, d, v, z);
    for (let row = 0; row < height; row += 1) {
      out[row * width + col] = d[row]!;
    }
  }
  for (let row = 0; row < height; row += 1) {
    const base = row * width;
    for (let col = 0; col < width; col += 1) {
      f[col] = out[base + col]!;
    }
    edt1d(f, width, d, v, z);
    for (let col = 0; col < width; col += 1) {
      out[base + col] = d[col]!;
    }
  }
  return out;
}

export function signedDistanceFieldFromMask(
  mask: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  res: number,
): SdfField {
  const distToInside = squaredDistanceTo((idx) => mask[idx] === 1, width, height);
  const distToOutside = squaredDistanceTo((idx) => mask[idx] === 0, width, height);
  const values = new Float32Array(width * height);
  for (let i = 0; i < values.length; i += 1) {
    values[i] = mask[i]
      ? -(Math.sqrt(distToOutside[i]!) - 0.5) * res
      : (Math.sqrt(distToInside[i]!) - 0.5) * res;
  }

  // O SDF de uma máscara binária é quantizado em "degraus" de pixel. Um blur binomial separável
  // preserva funções lineares (distância a uma borda reta), removendo o serrilhado sub-pixel.
  smoothFieldInPlace(values, width, height, 2);

  return { width, height, originX, originY, resolutionMm: res, values, mask };
}

function smoothFieldInPlace(values: Float32Array, width: number, height: number, passes: number): void {
  const tmp = new Float32Array(values.length);
  for (let pass = 0; pass < passes; pass += 1) {
    for (let row = 0; row < height; row += 1) {
      const base = row * width;
      for (let col = 0; col < width; col += 1) {
        const l = values[base + Math.max(0, col - 1)]!;
        const c = values[base + col]!;
        const r = values[base + Math.min(width - 1, col + 1)]!;
        tmp[base + col] = (l + 2 * c + r) * 0.25;
      }
    }
    for (let row = 0; row < height; row += 1) {
      const up = Math.max(0, row - 1) * width;
      const base = row * width;
      const down = Math.min(height - 1, row + 1) * width;
      for (let col = 0; col < width; col += 1) {
        values[base + col] = (tmp[up + col]! + 2 * tmp[base + col]! + tmp[down + col]!) * 0.25;
      }
    }
  }
}
