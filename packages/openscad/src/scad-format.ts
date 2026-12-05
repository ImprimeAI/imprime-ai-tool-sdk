/**
 * Utilitários para gerar código OpenSCAD seguro a partir de parâmetros do Estúdio 3D.
 */

/** Número finito com até 4 casas decimais (sem notação científica). */
export function scadNum(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/** String literal escapada para OpenSCAD. */
export function scadString(value: string): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;
}

/** Cor hexadecimal validada (fallback cinza). */
export function scadColor(hex: unknown, fallback = '#A1A1AA'): string {
  const raw = String(hex ?? '').trim();
  return scadString(/^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toUpperCase() : fallback);
}

export function scadVec(values: readonly number[]): string {
  return `[${values.map(scadNum).join(', ')}]`;
}

/** polygon(points, paths) a partir de anéis 2D (primeiro = externo, demais = furos). */
export function scadPolygon(rings: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>>): string {
  const points: string[] = [];
  const paths: string[] = [];
  let offset = 0;
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const idx: number[] = [];
    for (const p of ring) {
      points.push(`[${scadNum(p.x)},${scadNum(p.y)}]`);
      idx.push(offset);
      offset += 1;
    }
    paths.push(`[${idx.join(',')}]`);
  }
  return `polygon(points=[${points.join(',')}], paths=[${paths.join(',')}])`;
}
