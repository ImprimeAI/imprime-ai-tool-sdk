import { describe, expect, it } from 'vitest';
import { TOOL_CHANNEL, type ToolExportPayloadV1, type WorkerToHostMessage } from '@imprimeai/tool-protocol';
import {
  applyPreset,
  createAbortError,
  defineParametricTool,
  evaluateVisibility,
  isFieldVisible,
  runParametricToolWorker,
  type ParametricToolDefinition,
  type ToolWorkerScope,
} from '../src/index.ts';

describe('evaluateVisibility', () => {
  it('reproduz os padrões legados de visibleWhen', () => {
    const v = { shape: 'circle', holeEnabled: false, style: 'pins', count: 0 };
    // (v) => v.shape !== 'circle' && v.shape !== 'heart'
    const notCircleNorHeart = {
      op: 'all',
      rules: [
        { op: 'neq', field: 'shape', value: 'circle' },
        { op: 'neq', field: 'shape', value: 'heart' },
      ],
    } as const;
    expect(evaluateVisibility(notCircleNorHeart, v)).toBe(false);
    expect(evaluateVisibility(notCircleNorHeart, { ...v, shape: 'bone' })).toBe(true);
    // (v) => Boolean(v.holeEnabled)
    expect(evaluateVisibility({ op: 'truthy', field: 'holeEnabled' }, v)).toBe(false);
    expect(evaluateVisibility({ op: 'truthy', field: 'count' }, v)).toBe(false);
    // (v) => v.style === 'pins'
    expect(evaluateVisibility({ op: 'eq', field: 'style', value: 'pins' }, v)).toBe(true);
    expect(evaluateVisibility({ op: 'in', field: 'style', values: ['relief', 'pins'] }, v)).toBe(true);
    expect(
      evaluateVisibility({ op: 'any', rules: [{ op: 'truthy', field: 'holeEnabled' }, { op: 'eq', field: 'shape', value: 'circle' }] }, v),
    ).toBe(true);
  });

  it('applyPreset ignora chaves desconhecidas', () => {
    const schema = [
      { key: 'a', labelKey: 'a', type: 'number', defaultValue: 1 },
      { key: 'b', labelKey: 'b', type: 'boolean', defaultValue: false, visibleWhen: { op: 'eq', field: 'a', value: 2 } },
    ] as const;
    const values = applyPreset(schema, { id: 'p', labelKey: 'p', values: { a: 2, zzz: 9 } });
    expect(values).toEqual({ a: 2, b: false });
    expect(isFieldVisible(schema[1], values)).toBe(true);
  });
});

describe('defineParametricTool', () => {
  it('rejeita preset com campo inexistente e default inexistente', () => {
    expect(() =>
      defineParametricTool({
        id: 'x',
        schema: [{ key: 'a', labelKey: 'a', type: 'number', defaultValue: 1 }],
        presets: [{ id: 'p', labelKey: 'p', values: { b: 1 } }],
        defaultPresetId: 'nope',
        generate: async () => ({ name: 'x', plates: [] }),
      }),
    ).toThrow(/campo inexistente "b"[\s\S]*defaultPresetId/);
  });
});

// ---------------------------------------------------------------------------
// Runtime de Worker com escopo simulado
// ---------------------------------------------------------------------------

function fakeScope() {
  const listeners = new Set<(e: { data: unknown }) => void>();
  const sent: Array<{ msg: WorkerToHostMessage; transfer: Transferable[] }> = [];
  let closed = false;
  const scope: ToolWorkerScope = {
    postMessage: (msg, transfer = []) => sent.push({ msg: msg as WorkerToHostMessage, transfer }),
    addEventListener: (_t, l) => listeners.add(l),
    removeEventListener: (_t, l) => listeners.delete(l),
    close: () => {
      closed = true;
    },
  };
  const emit = (data: unknown) => listeners.forEach((l) => l({ data }));
  const next = async (predicate: (m: WorkerToHostMessage) => boolean) => {
    for (let i = 0; i < 200; i += 1) {
      const found = sent.find((s) => predicate(s.msg));
      if (found) return found;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('mensagem não recebida');
  };
  return { scope, emit, sent, next, isClosed: () => closed, listenerCount: () => listeners.size };
}

const HOST = { hostVersion: '1.0.0', protocolVersion: '1.0.0', locale: 'pt', theme: 'light', maxBedMm: 256 } as const;

function slowTool(): ParametricToolDefinition {
  return defineParametricTool({
    id: 'slow',
    schema: [{ key: 'ms', labelKey: 'ms', type: 'number', defaultValue: 0 }],
    presets: [{ id: 'p', labelKey: 'p', values: { ms: 1 } }],
    defaultPresetId: 'p',
    async generate(values, ctx): Promise<ToolExportPayloadV1> {
      ctx.reportProgress(50, 'meio');
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, Number(values.ms));
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(createAbortError());
        });
      });
      if (values.ms === -1) throw new Error('boom');
      const stlBuffer = new ArrayBuffer(84);
      return { name: 'ok', plates: [{ name: 'p', fileName: 'p.3mf', stlBuffer, previewBuffer: stlBuffer }] };
    },
  });
}

describe('runParametricToolWorker', () => {
  it('init -> ready -> result com transfer list sem duplicatas', async () => {
    const f = fakeScope();
    runParametricToolWorker(slowTool(), f.scope);
    f.emit({ channel: TOOL_CHANNEL, type: 'generate', requestId: 1, mode: 'preview', values: {} });
    expect((await f.next((m) => m.type === 'error')).msg).toMatchObject({ code: 'not-ready', requestId: 1 });

    f.emit({ channel: TOOL_CHANNEL, type: 'init', context: HOST });
    const ready = await f.next((m) => m.type === 'ready');
    expect(ready.msg).toMatchObject({ toolId: 'slow', defaultPresetId: 'p' });

    f.emit({ channel: TOOL_CHANNEL, type: 'generate', requestId: 2, mode: 'export', values: { ms: 1 } });
    const result = await f.next((m) => m.type === 'result');
    expect(result.msg).toMatchObject({ requestId: 2 });
    // stlBuffer e previewBuffer são o mesmo ArrayBuffer: entra uma única vez na transfer list.
    expect(result.transfer).toHaveLength(1);
  });

  it('generate enviado durante o init aguarda o setup assíncrono', async () => {
    const f = fakeScope();
    runParametricToolWorker(
      { ...slowTool(), setup: () => new Promise<void>((r) => setTimeout(r, 20)) },
      f.scope,
    );
    f.emit({ channel: TOOL_CHANNEL, type: 'init', context: HOST });
    f.emit({ channel: TOOL_CHANNEL, type: 'generate', requestId: 1, mode: 'preview', values: { ms: 1 } });
    f.emit({ channel: TOOL_CHANNEL, type: 'generate', requestId: 2, mode: 'preview', values: { ms: 1 } });
    f.emit({ channel: TOOL_CHANNEL, type: 'cancel', requestId: 2 });
    expect((await f.next((m) => m.type === 'result')).msg).toMatchObject({ requestId: 1 });
    expect((await f.next((m) => m.type === 'error')).msg).toMatchObject({ requestId: 2, code: 'aborted' });
    expect(f.sent.findIndex((s) => s.msg.type === 'ready')).toBeLessThan(
      f.sent.findIndex((s) => s.msg.type === 'result'),
    );
  });

  it('cancelamento devolve aborted apenas para a requisição cancelada', async () => {
    const f = fakeScope();
    runParametricToolWorker(slowTool(), f.scope);
    f.emit({ channel: TOOL_CHANNEL, type: 'init', context: HOST });
    await f.next((m) => m.type === 'ready');
    f.emit({ channel: TOOL_CHANNEL, type: 'generate', requestId: 3, mode: 'preview', values: { ms: 5000 } });
    f.emit({ channel: TOOL_CHANNEL, type: 'generate', requestId: 4, mode: 'preview', values: { ms: 5 } });
    await f.next((m) => m.type === 'progress' && m.requestId === 3);
    f.emit({ channel: TOOL_CHANNEL, type: 'cancel', requestId: 3 });
    expect((await f.next((m) => m.type === 'error' && m.requestId === 3)).msg).toMatchObject({ code: 'aborted' });
    expect((await f.next((m) => m.type === 'result')).msg).toMatchObject({ requestId: 4 });
  });

  it('erros de geração, mensagens inválidas e dispose', async () => {
    const f = fakeScope();
    runParametricToolWorker(slowTool(), f.scope);
    f.emit({ channel: TOOL_CHANNEL, type: 'init', context: HOST });
    await f.next((m) => m.type === 'ready');
    f.emit({ channel: TOOL_CHANNEL, type: 'generate', requestId: 5, mode: 'export', values: { ms: -1 } });
    expect((await f.next((m) => m.type === 'error' && m.requestId === 5)).msg).toMatchObject({
      code: 'generation-failed',
      message: 'boom',
    });
    f.emit({ type: 'generate' });
    expect((await f.next((m) => m.type === 'error' && m.code === 'invalid-message')).msg.type).toBe('error');
    f.emit({ channel: TOOL_CHANNEL, type: 'dispose' });
    expect(f.isClosed()).toBe(true);
    expect(f.listenerCount()).toBe(0);
  });

  it('falha no setup gera init-failed e permite novo init', async () => {
    const f = fakeScope();
    let attempts = 0;
    runParametricToolWorker(
      { ...slowTool(), setup: () => { attempts += 1; if (attempts === 1) throw new Error('sem fontes'); } },
      f.scope,
    );
    f.emit({ channel: TOOL_CHANNEL, type: 'init', context: HOST });
    expect((await f.next((m) => m.type === 'error')).msg).toMatchObject({ code: 'init-failed', message: 'sem fontes' });
    f.emit({ channel: TOOL_CHANNEL, type: 'init', context: HOST });
    await f.next((m) => m.type === 'ready');
    expect(attempts).toBe(2);
  });
});
