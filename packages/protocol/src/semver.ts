/** SemVer mínimo (MAJOR.MINOR.PATCH[-pre]) sem dependências externas. */
export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(value: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

export function isSemver(value: unknown): value is string {
  return typeof value === 'string' && parseSemver(value) !== null;
}

/** Compara duas versões; pré-releases são menores que a versão final correspondente. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`Versão SemVer inválida: "${!pa ? a : b}".`);
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

/** Mesmo MAJOR = compatível (minor só adiciona campos opcionais). */
export function isSameMajor(a: string, b: string): boolean {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  return pa !== null && pb !== null && pa.major === pb.major;
}

/**
 * Suporta apenas as formas usadas no manifesto: "^x.y.z", ">=x.y.z" e "x.y.z" exato.
 */
export function satisfiesRange(version: string, range: string): boolean {
  if (!isSemver(version)) return false;
  const trimmed = range.trim();
  if (trimmed.startsWith('^')) {
    const base = trimmed.slice(1);
    const pb = parseSemver(base);
    const pv = parseSemver(version);
    if (!pb || !pv) return false;
    if (compareSemver(version, base) < 0) return false;
    if (pb.major > 0) return pv.major === pb.major;
    if (pb.minor > 0) return pv.major === 0 && pv.minor === pb.minor;
    return pv.major === 0 && pv.minor === 0 && pv.patch === pb.patch;
  }
  if (trimmed.startsWith('>=')) {
    const base = trimmed.slice(2).trim();
    return isSemver(base) && compareSemver(version, base) >= 0;
  }
  return isSemver(trimmed) && compareSemver(version, trimmed) === 0;
}
