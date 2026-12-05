/**
 * Análise de código OpenSCAD (sem executar nada). Cópia de src/utils/openscad-compiler.ts do
 * imprime-ai-ui: detecção de módulos MakerWorld (mw_plate_N), flags de preview e formatação de erros.
 */

export interface MakerWorldViewOption {
  id: string;
  label: string;
  kind: 'assembly' | 'plate';
}

const PREVIEW_GUARD_FALSE_REGEX =
  /^\s*(local_preview|preview_mode|show_preview|enable_preview)\s*=\s*false\s*;/i;
const PREVIEW_GUARD_ANY_REGEX =
  /^\s*(local_preview|preview_mode|show_preview|enable_preview)\s*=\s*(?:true|false)\s*;/i;
const MW_ASSEMBLY_MODULE_REGEX = /\bmodule\s+mw_assembly_view\s*\(/;
const MW_PLATE_MODULE_REGEX = /\bmodule\s+(mw_plate_(\d+))\s*\(/g;
export const VALID_MODULE_IDENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Remove comentários de linha e de bloco de scripts OpenSCAD preservando literais de string.
 */
export function stripScadComments(code: string): string {
  const source = (code || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let result = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charAt(i);
    const next = source.charAt(i + 1);

    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        result += ' ';
        i += 1;
      } else if (ch === '\n') {
        result += '\n';
      }
      continue;
    }

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        result += '\n';
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
    } else if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
    } else if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
    } else {
      result += ch;
    }
  }

  return result;
}

function updateBraceDepthOutsideStrings(line: string, currentDepth: number): number {
  let depth = currentDepth;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    }
  }

  return depth;
}

function findTopLevelFlag(scadCode: string, pattern: RegExp): string | null {
  const stripped = stripScadComments(scadCode);
  const lines = stripped.split('\n');
  let braceDepth = 0;

  for (const line of lines) {
    if (braceDepth === 0) {
      const match = line.match(pattern);
      if (match && match[1]) {
        return match[1];
      }
    }
    braceDepth = updateBraceDepthOutsideStrings(line, braceDepth);
  }

  return null;
}

/**
 * Detecta variável booleana top-level de preview desativado (ex.: Local_preview = false;).
 */
export function detectPreviewGuardFlag(scadCode: string): string | null {
  return findTopLevelFlag(scadCode, PREVIEW_GUARD_FALSE_REGEX);
}

export function detectAnyPreviewGuardFlag(scadCode: string): string | null {
  return findTopLevelFlag(scadCode, PREVIEW_GUARD_ANY_REGEX);
}

/**
 * Detecta módulos de entrada no padrão MakerWorld (mw_assembly_view, mw_plate_1, ...).
 */
export function detectMakerWorldEntryModules(scadCode: string): string[] {
  const stripped = stripScadComments(scadCode);
  const modules: string[] = [];

  if (MW_ASSEMBLY_MODULE_REGEX.test(stripped)) {
    modules.push('mw_assembly_view');
  }

  const plateMatches: Array<{ name: string; num: number }> = [];
  MW_PLATE_MODULE_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MW_PLATE_MODULE_REGEX.exec(stripped)) !== null) {
    const name = match[1];
    const numStr = match[2];
    if (name && numStr) {
      plateMatches.push({ name, num: Number(numStr) });
    }
  }

  plateMatches.sort((a, b) => a.num - b.num);
  for (const entry of plateMatches) {
    if (!modules.includes(entry.name)) {
      modules.push(entry.name);
    }
  }

  return modules;
}

/**
 * Lista opções de visualização MakerWorld amigáveis para a interface (Montado, Plate 1, ...).
 */
export function detectMakerWorldViews(scadCode: string): MakerWorldViewOption[] {
  return detectMakerWorldEntryModules(scadCode).map((id) => {
    if (id === 'mw_assembly_view') {
      return { id, label: 'Montado', kind: 'assembly' };
    }
    const numMatch = id.match(/^mw_plate_(\d+)$/);
    const plateNum = numMatch?.[1] ?? '1';
    return { id, label: `Plate ${plateNum}`, kind: 'plate' };
  });
}

/**
 * Retorna apenas as vistas de mesa de impressão MakerWorld (mw_plate_1, mw_plate_2, ...).
 */
export function resolveAllPrintPlateViews(scadCode: string): MakerWorldViewOption[] {
  return detectMakerWorldViews(scadCode).filter((v) => v.kind === 'plate');
}

/**
 * Resolve qual módulo de mesa usar em exportações de impressão (.3mf / STL na mesa).
 */
export function resolvePlateExportViewId(
  scadCode: string,
  activeViewId?: string | null,
): string | null {
  const plateViews = resolveAllPrintPlateViews(scadCode);
  if (activeViewId && plateViews.some((v) => v.id === activeViewId)) {
    return activeViewId;
  }
  if (plateViews.length > 0) {
    return plateViews[0]!.id;
  }
  return activeViewId ?? null;
}

export function hasSyntaxError(stderrLines: string[]): boolean {
  return stderrLines.some(
    (line) =>
      /^ERROR:\s*(?:Parser error|syntax error)/i.test(line) || /\bparser error\b/i.test(line),
  );
}

export function isEmptyTopLevelObject(
  outputBytes: Uint8Array | null,
  exitCode: number,
  stderrLines: string[],
): boolean {
  if (outputBytes && outputBytes.byteLength > 0) return false;
  if (stderrLines.some((line) => /current top level object is empty/i.test(line))) {
    return true;
  }
  return exitCode !== 0 && !stderrLines.some((line) => /^ERROR:/i.test(line));
}

/**
 * Formata uma mensagem de erro legível a partir da saída do OpenSCAD.
 */
export function formatOpenScadError(stderrLines: string[], thrownError?: unknown): string {
  const filtered = stderrLines
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !/could not initialize localization/i.test(line));

  const prioritized = filtered.filter((line) =>
    /^(?:ERROR:|WARNING:)|current top level object is empty/i.test(line),
  );
  const selected = (prioritized.length > 0 ? prioritized : filtered).slice(-4).join(' | ');
  if (selected) return selected;

  if (thrownError instanceof Error && thrownError.message.trim()) {
    return thrownError.message.trim();
  }

  return 'Erro ao compilar o código OpenSCAD. Verifique a sintaxe.';
}
