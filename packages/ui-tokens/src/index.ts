/**
 * Tokens visuais do imprime-ai-ui (docs/DESIGN_SYSTEM.md) para apps `embed-app`:
 * preset Tailwind 3 equivalente ao tailwind.config do site e `css/tokens.css`
 * com as variáveis e a base tipográfica (zinc + violet, claro/escuro via classe `dark`).
 * Sem dependências: o app embed traz o próprio Tailwind.
 */

export type HostTheme = 'light' | 'dark';

/** Preset Tailwind 3 (use em `presets: [imprimeTailwindPreset]`). */
export const imprimeTailwindPreset = {
  darkMode: ['class'],
  theme: {
    extend: {
      colors: {
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: { DEFAULT: 'hsl(var(--primary))', foreground: 'hsl(var(--primary-foreground))' },
        secondary: { DEFAULT: 'hsl(var(--secondary))', foreground: 'hsl(var(--secondary-foreground))' },
        destructive: { DEFAULT: 'hsl(var(--destructive))', foreground: 'hsl(var(--destructive-foreground))' },
        muted: { DEFAULT: 'hsl(var(--muted))', foreground: 'hsl(var(--muted-foreground))' },
        accent: { DEFAULT: 'hsl(var(--accent))', foreground: 'hsl(var(--accent-foreground))' },
        popover: { DEFAULT: 'hsl(var(--popover))', foreground: 'hsl(var(--popover-foreground))' },
        card: { DEFAULT: 'hsl(var(--card))', foreground: 'hsl(var(--card-foreground))' },
      },
      borderRadius: {
        xl: 'calc(var(--radius) + 4px)',
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
    },
  },
} as const;

/** Aplica o tema recebido do Host (classe `dark` no <html>, como no site). */
export function applyHostTheme(theme: HostTheme, root: { classList: DOMTokenList } = document.documentElement): void {
  root.classList.toggle('dark', theme === 'dark');
}
