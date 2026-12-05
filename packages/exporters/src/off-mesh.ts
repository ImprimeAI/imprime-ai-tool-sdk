export interface ParsedOffMesh {
  positions: Float32Array;
  colors: Float32Array | null;
  triangleCount: number;
  hasColors: boolean;
}

const DEFAULT_NEUTRAL_SRGB: readonly [number, number, number] = [
  203 / 255, // #cbd5e1
  213 / 255,
  225 / 255,
];

function srgbToLinear(c: number): number {
  const clamped = c < 0 ? 0 : c > 1 ? 1 : c;
  return clamped < 0.04045
    ? clamped * 0.0773993808
    : Math.pow(clamped * 0.9478672986 + 0.0521327014, 2.4);
}

const DEFAULT_LINEAR_COLOR: readonly [number, number, number] = [
  srgbToLinear(DEFAULT_NEUTRAL_SRGB[0]),
  srgbToLinear(DEFAULT_NEUTRAL_SRGB[1]),
  srgbToLinear(DEFAULT_NEUTRAL_SRGB[2]),
];

/**
 * Verifica se o buffer contém geometria no formato ASCII OFF / COFF.
 */
export function isOffBuffer(buffer: ArrayBuffer): boolean {
  if (!buffer || buffer.byteLength < 10) return false;

  if (buffer.byteLength >= 84) {
    const triCount = new DataView(buffer).getUint32(80, true);
    if (triCount > 0 && 84 + triCount * 50 === buffer.byteLength) {
      return false;
    }
  }

  const headText = new TextDecoder().decode(buffer.slice(0, 256));
  const cleanLines = headText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean);

  if (cleanLines.length === 0) return false;
  const headerSample = cleanLines.slice(0, 2).join('\n');
  return /^C?OFF(?:\s+\d+\s+\d+\s+\d+|\s*\r?\n\s*\d+\s+\d+\s+\d+)/.test(headerSample);
}

function pointInTriangle2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  sign: number,
): boolean {
  const c1 = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) * sign;
  const c2 = ((cx - bx) * (py - by) - (cy - by) * (px - bx)) * sign;
  const c3 = ((ax - cx) * (py - cy) - (ay - cy) * (px - cx)) * sign;
  const eps = -1e-9;
  return c1 >= eps && c2 >= eps && c3 >= eps;
}

function triangulatePolygon(
  faceIndices: number[],
  vertices: Float32Array,
  emitTri: (ia: number, ib: number, ic: number) => void,
): void {
  const n = faceIndices.length;
  if (n === 3) {
    emitTri(faceIndices[0]!, faceIndices[1]!, faceIndices[2]!);
    return;
  }
  if (n === 4) {
    emitTri(faceIndices[0]!, faceIndices[1]!, faceIndices[2]!);
    emitTri(faceIndices[0]!, faceIndices[2]!, faceIndices[3]!);
    return;
  }

  // Normal de Newell para projetar o polígono em 2D preservando orientação
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < n; i += 1) {
    const curr = faceIndices[i]! * 3;
    const next = faceIndices[(i + 1) % n]! * 3;
    const x0 = vertices[curr]!;
    const y0 = vertices[curr + 1]!;
    const z0 = vertices[curr + 2]!;
    const x1 = vertices[next]!;
    const y1 = vertices[next + 1]!;
    const z1 = vertices[next + 2]!;
    nx += (y0 - y1) * (z0 + z1);
    ny += (z0 - z1) * (x0 + x1);
    nz += (x0 - x1) * (y0 + y1);
  }

  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  const pts2d = new Float32Array(n * 2);

  for (let i = 0; i < n; i += 1) {
    const base = faceIndices[i]! * 3;
    const vx = vertices[base]!;
    const vy = vertices[base + 1]!;
    const vz = vertices[base + 2]!;
    if (ax >= ay && ax >= az) {
      pts2d[i * 2] = vy;
      pts2d[i * 2 + 1] = vz;
    } else if (ay >= ax && ay >= az) {
      pts2d[i * 2] = vz;
      pts2d[i * 2 + 1] = vx;
    } else {
      pts2d[i * 2] = vx;
      pts2d[i * 2 + 1] = vy;
    }
  }

  let area2 = 0;
  for (let i = 0; i < n; i += 1) {
    const j = (i + 1) % n;
    area2 += pts2d[i * 2]! * pts2d[j * 2 + 1]! - pts2d[j * 2]! * pts2d[i * 2 + 1]!;
  }
  const sign = area2 >= 0 ? 1 : -1;

  const ring: number[] = [];
  for (let i = 0; i < n; i += 1) {
    ring.push(i);
  }

  let guard = n * n;
  while (ring.length > 3 && guard > 0) {
    guard -= 1;
    let earFound = false;
    const m = ring.length;

    for (let i = 0; i < m; i += 1) {
      const prevIdx = ring[(i - 1 + m) % m]!;
      const currIdx = ring[i]!;
      const nextIdx = ring[(i + 1) % m]!;

      const pax = pts2d[prevIdx * 2]!;
      const pay = pts2d[prevIdx * 2 + 1]!;
      const pbx = pts2d[currIdx * 2]!;
      const pby = pts2d[currIdx * 2 + 1]!;
      const pcx = pts2d[nextIdx * 2]!;
      const pcy = pts2d[nextIdx * 2 + 1]!;

      const cross = ((pbx - pax) * (pcy - pay) - (pby - pay) * (pcx - pax)) * sign;
      if (cross <= 1e-10) continue;

      let hasPointInside = false;
      for (let j = 0; j < m; j += 1) {
        const testIdx = ring[j]!;
        if (testIdx === prevIdx || testIdx === currIdx || testIdx === nextIdx) continue;
        if (
          pointInTriangle2D(
            pts2d[testIdx * 2]!,
            pts2d[testIdx * 2 + 1]!,
            pax,
            pay,
            pbx,
            pby,
            pcx,
            pcy,
            sign,
          )
        ) {
          hasPointInside = true;
          break;
        }
      }

      if (!hasPointInside) {
        emitTri(faceIndices[prevIdx]!, faceIndices[currIdx]!, faceIndices[nextIdx]!);
        ring.splice(i, 1);
        earFound = true;
        break;
      }
    }

    if (!earFound) break;
  }

  // Último triângulo restante ou fallback em leque se degenerado
  if (ring.length >= 3) {
    const anchor = faceIndices[ring[0]!]!;
    for (let i = 1; i < ring.length - 1; i += 1) {
      emitTri(anchor, faceIndices[ring[i]!]!, faceIndices[ring[i + 1]!]!);
    }
  }
}

/**
 * Faz o parse de um buffer OFF/COFF extraindo posições trianguladas e cores lineares por vértice.
 */
export function parseOffMesh(buffer: ArrayBuffer): ParsedOffMesh {
  const text = new TextDecoder().decode(buffer);
  const lines = text.split(/\r?\n/);
  let lineCursor = 0;

  const nextTokens = (): string[] | null => {
    while (lineCursor < lines.length) {
      let line = lines[lineCursor++]!;
      const hashIdx = line.indexOf('#');
      if (hashIdx >= 0) {
        line = line.slice(0, hashIdx);
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      return trimmed.split(/\s+/);
    }
    return null;
  };

  const headerTokens = nextTokens();
  if (!headerTokens || (headerTokens[0] !== 'OFF' && headerTokens[0] !== 'COFF')) {
    throw new Error('Cabeçalho OFF inválido no modelo 3D.');
  }

  let countTokens: string[] | null;
  if (headerTokens.length >= 4) {
    countTokens = headerTokens.slice(1);
  } else if (headerTokens.length === 1) {
    countTokens = nextTokens();
  } else {
    throw new Error('Contagem de vértices e faces inválida no arquivo OFF.');
  }

  if (!countTokens || countTokens.length < 3) {
    throw new Error('Cabeçalho OFF incompleto: contagens ausentes.');
  }

  const vCount = Number(countTokens[0]);
  const fCount = Number(countTokens[1]);
  if (!Number.isInteger(vCount) || vCount <= 0 || !Number.isInteger(fCount) || fCount <= 0) {
    throw new Error('Arquivo OFF sem vértices ou faces válidos.');
  }

  const vertices = new Float32Array(vCount * 3);
  for (let v = 0; v < vCount; v += 1) {
    const tokens = nextTokens();
    if (!tokens || tokens.length < 3) {
      throw new Error(`Vértice OFF inválido no índice ${v}.`);
    }
    const x = Number(tokens[0]);
    const y = Number(tokens[1]);
    const z = Number(tokens[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error(`Coordenadas inválidas no vértice OFF ${v}.`);
    }
    vertices[v * 3] = x;
    vertices[v * 3 + 1] = y;
    vertices[v * 3 + 2] = z;
  }

  let capacity = Math.max(fCount, 1) * 9;
  let positions = new Float32Array(capacity);
  let colors: Float32Array | null = null;
  let posLen = 0;
  let hasColors = false;

  const ensureCapacity = (needed: number) => {
    if (posLen + needed <= capacity) return;
    while (posLen + needed > capacity) {
      capacity *= 2;
    }
    const nextPositions = new Float32Array(capacity);
    nextPositions.set(positions.subarray(0, posLen));
    positions = nextPositions;

    if (colors) {
      const nextColors = new Float32Array(capacity);
      nextColors.set(colors.subarray(0, posLen));
      colors = nextColors;
    }
  };

  let currentColorR = DEFAULT_LINEAR_COLOR[0];
  let currentColorG = DEFAULT_LINEAR_COLOR[1];
  let currentColorB = DEFAULT_LINEAR_COLOR[2];

  const emitTri = (ia: number, ib: number, ic: number) => {
    ensureCapacity(9);
    const a = ia * 3;
    const b = ib * 3;
    const c = ic * 3;

    positions[posLen] = vertices[a]!;
    positions[posLen + 1] = vertices[a + 1]!;
    positions[posLen + 2] = vertices[a + 2]!;
    positions[posLen + 3] = vertices[b]!;
    positions[posLen + 4] = vertices[b + 1]!;
    positions[posLen + 5] = vertices[b + 2]!;
    positions[posLen + 6] = vertices[c]!;
    positions[posLen + 7] = vertices[c + 1]!;
    positions[posLen + 8] = vertices[c + 2]!;

    if (colors) {
      colors[posLen] = currentColorR;
      colors[posLen + 1] = currentColorG;
      colors[posLen + 2] = currentColorB;
      colors[posLen + 3] = currentColorR;
      colors[posLen + 4] = currentColorG;
      colors[posLen + 5] = currentColorB;
      colors[posLen + 6] = currentColorR;
      colors[posLen + 7] = currentColorG;
      colors[posLen + 8] = currentColorB;
    }

    posLen += 9;
  };

  for (let f = 0; f < fCount; f += 1) {
    const tokens = nextTokens();
    if (!tokens || tokens.length < 4) {
      throw new Error(`Face OFF inválida no índice ${f}.`);
    }
    const n = Number(tokens[0]);
    if (!Number.isInteger(n) || n < 3 || tokens.length < 1 + n) {
      throw new Error(`Definição de face OFF inconsistente no índice ${f}.`);
    }

    const faceIndices: number[] = Array.from({ length: n }, () => 0);
    for (let k = 0; k < n; k += 1) {
      const idx = Number(tokens[1 + k]);
      if (!Number.isInteger(idx) || idx < 0 || idx >= vCount) {
        throw new Error(`Índice de vértice fora dos limites (${idx}) na face ${f}.`);
      }
      faceIndices[k] = idx;
    }

    const extraCount = tokens.length - (1 + n);
    if (extraCount >= 3) {
      const rawR = tokens[1 + n]!;
      const rawG = tokens[2 + n]!;
      const rawB = tokens[3 + n]!;
      const rNum = Number(rawR);
      const gNum = Number(rawG);
      const bNum = Number(rawB);
      if (Number.isFinite(rNum) && Number.isFinite(gNum) && Number.isFinite(bNum)) {
        const isUnitFloat =
          (rawR.includes('.') || rawG.includes('.') || rawB.includes('.')) &&
          rNum >= 0 &&
          rNum <= 1 &&
          gNum >= 0 &&
          gNum <= 1 &&
          bNum >= 0 &&
          bNum <= 1;
        const sr = isUnitFloat ? rNum : rNum / 255;
        const sg = isUnitFloat ? gNum : gNum / 255;
        const sb = isUnitFloat ? bNum : bNum / 255;

        currentColorR = srgbToLinear(sr);
        currentColorG = srgbToLinear(sg);
        currentColorB = srgbToLinear(sb);

        if (!hasColors) {
          hasColors = true;
          colors = new Float32Array(capacity);
          for (let p = 0; p < posLen; p += 3) {
            colors[p] = DEFAULT_LINEAR_COLOR[0];
            colors[p + 1] = DEFAULT_LINEAR_COLOR[1];
            colors[p + 2] = DEFAULT_LINEAR_COLOR[2];
          }
        }
      } else {
        currentColorR = DEFAULT_LINEAR_COLOR[0];
        currentColorG = DEFAULT_LINEAR_COLOR[1];
        currentColorB = DEFAULT_LINEAR_COLOR[2];
      }
    } else {
      currentColorR = DEFAULT_LINEAR_COLOR[0];
      currentColorG = DEFAULT_LINEAR_COLOR[1];
      currentColorB = DEFAULT_LINEAR_COLOR[2];
    }

    triangulatePolygon(faceIndices, vertices, emitTri);
  }

  if (posLen === 0) {
    throw new Error('O arquivo OFF não contém geometria triangular válida.');
  }

  return {
    positions: positions.slice(0, posLen),
    colors: hasColors && colors ? colors.slice(0, posLen) : null,
    triangleCount: posLen / 9,
    hasColors,
  };
}

/**
 * Converte um buffer OFF em arquivo STL binário padrão (Z-up em mm).
 */
export function offBufferToBinaryStl(buffer: ArrayBuffer): ArrayBuffer {
  const { positions, triangleCount } = parseOffMesh(buffer);
  const outBuffer = new ArrayBuffer(84 + triangleCount * 50);
  const headerBytes = new Uint8Array(outBuffer, 0, 80);
  const label = 'Binary STL generated from OpenSCAD OFF';
  for (let i = 0; i < label.length && i < 80; i += 1) {
    headerBytes[i] = label.charCodeAt(i);
  }

  const view = new DataView(outBuffer);
  view.setUint32(80, triangleCount, true);

  for (let t = 0; t < triangleCount; t += 1) {
    const pBase = t * 9;
    const ax = positions[pBase]!;
    const ay = positions[pBase + 1]!;
    const az = positions[pBase + 2]!;
    const bx = positions[pBase + 3]!;
    const by = positions[pBase + 4]!;
    const bz = positions[pBase + 5]!;
    const cx = positions[pBase + 6]!;
    const cy = positions[pBase + 7]!;
    const cz = positions[pBase + 8]!;

    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;

    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 0) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = 0;
      ny = 0;
      nz = 0;
    }

    const offset = 84 + t * 50;
    view.setFloat32(offset, nx, true);
    view.setFloat32(offset + 4, ny, true);
    view.setFloat32(offset + 8, nz, true);

    view.setFloat32(offset + 12, ax, true);
    view.setFloat32(offset + 16, ay, true);
    view.setFloat32(offset + 20, az, true);

    view.setFloat32(offset + 24, bx, true);
    view.setFloat32(offset + 28, by, true);
    view.setFloat32(offset + 32, bz, true);

    view.setFloat32(offset + 36, cx, true);
    view.setFloat32(offset + 40, cy, true);
    view.setFloat32(offset + 44, cz, true);

    view.setUint16(offset + 48, 0, true);
  }

  return outBuffer;
}

function linearToSrgbByte(linear: number): number {
  const clamped = linear < 0 ? 0 : linear > 1 ? 1 : linear;
  const srgb =
    clamped <= 0.0031308
      ? clamped * 12.92
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(srgb * 255)));
}

/**
 * Converte um triplet Linear RGB [0..1] para string hexadecimal #RRGGBB.
 */
export function linearRgbToHex(r: number, g: number, b: number): string {
  const rb = linearToSrgbByte(r).toString(16).padStart(2, '0');
  const gb = linearToSrgbByte(g).toString(16).padStart(2, '0');
  const bb = linearToSrgbByte(b).toString(16).padStart(2, '0');
  return `#${rb}${gb}${bb}`.toUpperCase();
}

/**
 * Extrai a paleta de cores hexadecimais únicas presentes em uma malha OFF.
 */
export function extractOffHexColors(parsedOrBuffer: ParsedOffMesh | ArrayBuffer): string[] {
  const parsed =
    'positions' in parsedOrBuffer ? parsedOrBuffer : parseOffMesh(parsedOrBuffer);
  if (!parsed.hasColors || !parsed.colors) return [];

  const seen = new Set<string>();
  const result: string[] = [];
  const colors = parsed.colors;

  for (let i = 0; i + 2 < colors.length; i += 9) {
    const hex = linearRgbToHex(colors[i]!, colors[i + 1]!, colors[i + 2]!);
    if (!seen.has(hex)) {
      seen.add(hex);
      result.push(hex);
    }
  }

  return result;
}
