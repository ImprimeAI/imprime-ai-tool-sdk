import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  validateExportPayload,
  type ToolHostContext,
  type ToolParamValues,
} from '@imprimeai/tool-protocol';
import {
  applyPreset,
  evaluateVisibility,
  isAbortError,
  type ParametricToolDefinition,
  type ToolGenerationContext,
} from '@imprimeai/tool-core';
import { assertGroundedZ0, assertValid3mf, assertWatertightStl } from './asserts.js';

export const TEST_HOST_CONTEXT: ToolHostContext = {
  hostVersion: '1.0.0',
  protocolVersion: PROTOCOL_VERSION,
  locale: 'pt',
  theme: 'light',
  maxBedMm: 256,
};

export function makeTestContext(
  mode: 'preview' | 'export' = 'export',
  overrides: Partial<ToolGenerationContext> = {},
): ToolGenerationContext {
  return {
    signal: new AbortController().signal,
    mode,
    host: TEST_HOST_CONTEXT,
    reportProgress: () => {},
    ...overrides,
  };
}

export interface ToolContractCase {
  name: string;
  values: ToolParamValues;
}

export interface ToolContractOptions {
  /** Casos extras além de "padrão" e de cada preset. */
  cases?: ToolContractCase[];
  /** Verifica 3MF quando presente (padrão: true). */
  check3mf?: boolean;
  /** Exige malha fechada em cada placa (padrão: true). */
  requireWatertight?: boolean;
  /** Chamado antes dos testes (ex.: registrar fontes). */
  beforeAll?: () => void | Promise<void>;
  host?: ToolHostContext;
}

/**
 * Suíte de contrato padrão de uma ferramenta paramétrica.
 * Para cada caso (padrões + presets + extras) gera em modo export e exige:
 * payload válido, STL watertight sem degenerados, min.z = 0 e 3MF estruturalmente válido.
 */
export function runToolContractSuite(tool: ParametricToolDefinition, options: ToolContractOptions = {}): void {
  const host = options.host ?? TEST_HOST_CONTEXT;
  const cases: ToolContractCase[] = [
    { name: 'valores padrão', values: applyPreset(tool.schema, undefined) },
    ...(tool.presets ?? []).map((preset) => ({
      name: `preset ${preset.id}`,
      values: applyPreset(tool.schema, preset),
    })),
    ...(options.cases ?? []),
  ];

  describe(`contrato da ferramenta ${tool.id}`, () => {
    if (options.beforeAll) {
      it('prepara o ambiente', async () => {
        await options.beforeAll?.();
      });
    }

    it('avalia todas as regras de visibilidade para todos os casos', () => {
      for (const c of cases) {
        for (const field of tool.schema) {
          if (field.visibleWhen) {
            expect(typeof evaluateVisibility(field.visibleWhen, c.values)).toBe('boolean');
          }
        }
      }
    });

    for (const c of cases) {
      it(`gera malha válida: ${c.name}`, async () => {
        const output = await tool.generate(c.values, makeTestContext('export', { host }));
        const check = validateExportPayload(output);
        if (!check.ok) throw new Error(check.errors.join('\n'));
        for (const [i, plate] of output.plates.entries()) {
          const label = `${c.name} / placa ${i + 1}`;
          if (options.requireWatertight !== false) assertWatertightStl(plate.stlBuffer, label);
          assertGroundedZ0(plate.stlBuffer, label);
          if (plate.threeMfBuffer && options.check3mf !== false) {
            await assertValid3mf(plate.threeMfBuffer, label);
          }
        }
      });
    }

    it('respeita cancelamento (AbortSignal já abortado)', async () => {
      const controller = new AbortController();
      controller.abort();
      const values = applyPreset(tool.schema, undefined);
      let error: unknown = null;
      try {
        await tool.generate(values, makeTestContext('export', { host, signal: controller.signal }));
      } catch (err) {
        error = err;
      }
      expect(error, 'generate deveria rejeitar com AbortError').not.toBeNull();
      expect(isAbortError(error)).toBe(true);
    });
  });
}
