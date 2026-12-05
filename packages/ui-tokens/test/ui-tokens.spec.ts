import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyHostTheme, imprimeTailwindPreset } from '../src/index.ts';

describe('ui-tokens', () => {
  it('preset usa dark mode por classe e as variáveis do site', () => {
    expect(imprimeTailwindPreset.darkMode).toEqual(['class']);
    expect(imprimeTailwindPreset.theme.extend.borderRadius.lg).toBe('var(--radius)');
    const css = readFileSync(new URL('../css/tokens.css', import.meta.url), 'utf8');
    for (const token of ['--background', '--border', '--radius: 0.5rem', 'html.dark', 'font-size: 15px']) {
      expect(css).toContain(token);
    }
  });

  it('applyHostTheme alterna a classe dark', () => {
    const classes = new Set<string>();
    const root = { classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) } as unknown as DOMTokenList };
    applyHostTheme('dark', root);
    expect(classes.has('dark')).toBe(true);
    applyHostTheme('light', root);
    expect(classes.has('dark')).toBe(false);
  });
});
