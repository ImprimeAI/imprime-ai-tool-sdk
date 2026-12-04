/**
 * Lê um STL binário e devolve triângulos não indexados (9 floats por triângulo).
 * Rejeita arquivos cujo tamanho não corresponde ao número de triângulos declarado.
 */
export function binaryStlToPositions(buffer: ArrayBuffer): Float32Array {
  if (buffer.byteLength < 84) throw new Error('STL binário inválido: arquivo menor que o cabeçalho.');
  const view = new DataView(buffer);
  const count = view.getUint32(80, true);
  if (84 + count * 50 !== buffer.byteLength) {
    throw new Error('STL binário inválido: tamanho não corresponde ao número de triângulos.');
  }
  const out = new Float32Array(count * 9);
  let offset = 84;
  for (let t = 0; t < count; t += 1) {
    offset += 12; // normal
    for (let k = 0; k < 9; k += 1) {
      out[t * 9 + k] = view.getFloat32(offset, true);
      offset += 4;
    }
    offset += 2; // attribute byte count
  }
  return out;
}
