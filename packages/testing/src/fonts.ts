import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Fontes de teste empacotadas (Liberation Sans, SIL OFL 1.1 — ver fixtures/fonts/LICENSE-LiberationFonts.txt).
 * As mesmas quatro variações servidas pelo Host em /fonts/ (topper-nameplate usa a Bold Italic).
 */
export const TEST_FONT_FILES = {
  sans: 'LiberationSans-Regular.ttf',
  'sans-bold': 'LiberationSans-Bold.ttf',
  'sans-italic': 'LiberationSans-Italic.ttf',
  'sans-bold-italic': 'LiberationSans-BoldItalic.ttf',
} as const;

export type TestFontId = keyof typeof TEST_FONT_FILES;

/** Lê o buffer de uma fonte de teste (somente Node). */
export function readTestFont(fontId: TestFontId): ArrayBuffer {
  const path = fileURLToPath(new URL(`../fixtures/fonts/${TEST_FONT_FILES[fontId]}`, import.meta.url));
  const buf = readFileSync(path);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}
