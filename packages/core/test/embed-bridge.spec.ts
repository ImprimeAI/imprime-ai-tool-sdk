import { describe, expect, it } from 'vitest';
import { TOOL_CHANNEL, isEmbedToHostMessage, isHostToEmbedMessage, type ToolExportPayloadV1 } from '@imprimeai/tool-protocol';
import { createAbortError, createToolEmbedBridge, type EmbedBridgeWindow } from '../src/index.ts';

const ORIGIN = 'https://imprimeai.test';
const CONTEXT = { hostVersion: '1.0.0', protocolVersion: '1.0.0', locale: 'pt', theme: 'light', maxBedMm: 256 } as const;

function payload(name = 'x'): ToolExportPayloadV1 {
  return { name, plates: [{ name: 'p', fileName: 'p.3mf', stlBuffer: new ArrayBuffer(84) }] };
}

function fakeWindow() {
  const sent: Array<{ msg: unknown; origin: string }> = [];
  let listener: ((e: MessageEvent) => void) | null = null;
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win: EmbedBridgeWindow = {
    parent,
    location: { origin: ORIGIN },
    addEventListener: (_t, l) => (listener = l),
    removeEventListener: () => (listener = null),
  };
  const deliver = (data: unknown, opts: { source?: unknown; origin?: string } = {}) =>
    listener?.({ data, source: opts.source ?? parent, origin: opts.origin ?? ORIGIN } as unknown as MessageEvent);
  const tick = () => new Promise((r) => setTimeout(r, 5));
  return { win, sent, deliver, tick, hasListener: () => listener !== null };
}

describe('protocolo embed-app', () => {
  it('valida mensagens nos dois sentidos', () => {
    expect(isHostToEmbedMessage({ channel: TOOL_CHANNEL, type: 'generate', requestId: 1, mode: 'export' })).toBe(true);
    expect(isHostToEmbedMessage({ channel: TOOL_CHANNEL, type: 'generate', requestId: 0, mode: 'export' })).toBe(false);
    expect(isHostToEmbedMessage({ channel: TOOL_CHANNEL, type: 'set-context', locale: 'fr', theme: 'dark' })).toBe(false);
    expect(isHostToEmbedMessage({ channel: 'outro', type: 'dispose' })).toBe(false);
    expect(isEmbedToHostMessage({ channel: TOOL_CHANNEL, type: 'state', busy: true, error: null })).toBe(true);
    expect(isEmbedToHostMessage({ channel: TOOL_CHANNEL, type: 'preview', output: {} })).toBe(true);
    expect(isEmbedToHostMessage({ channel: TOOL_CHANNEL, type: 'ready', toolId: 1 })).toBe(false);
  });
});

describe('createToolEmbedBridge', () => {
  it('handshake: init → ready, com contexto; init repetido responde ready de novo', async () => {
    const w = fakeWindow();
    const inits: unknown[] = [];
    const bridge = createToolEmbedBridge({ toolId: 'stl-splitter', win: w.win, onInit: (c) => void inits.push(c), onGenerate: async () => payload() });
    expect(bridge.context).toBeNull();
    w.deliver({ channel: TOOL_CHANNEL, type: 'init', context: CONTEXT });
    await w.tick();
    w.deliver({ channel: TOOL_CHANNEL, type: 'init', context: CONTEXT });
    await w.tick();
    expect(inits).toHaveLength(1);
    expect(w.sent.map((s) => (s.msg as { type: string }).type)).toEqual(['ready', 'ready']);
    expect(w.sent.every((s) => s.origin === ORIGIN)).toBe(true);
    expect(bridge.context).toMatchObject({ locale: 'pt' });
  });

  it('ignora mensagens de outra janela, de outra origem ou fora do protocolo', async () => {
    const w = fakeWindow();
    createToolEmbedBridge({ toolId: 't', win: w.win, onInit: () => {}, onGenerate: async () => payload() });
    w.deliver({ channel: TOOL_CHANNEL, type: 'init', context: CONTEXT }, { source: {} });
    w.deliver({ channel: TOOL_CHANNEL, type: 'init', context: CONTEXT }, { origin: 'https://evil.test' });
    w.deliver({ type: 'init' });
    await w.tick();
    expect(w.sent).toHaveLength(0);
  });

  it('init com falha → init-failed; generate antes do init → not-ready', async () => {
    const w = fakeWindow();
    createToolEmbedBridge({ toolId: 't', win: w.win, onInit: () => { throw new Error('sem openscad'); }, onGenerate: async () => payload() });
    w.deliver({ channel: TOOL_CHANNEL, type: 'generate', requestId: 1, mode: 'export' });
    w.deliver({ channel: TOOL_CHANNEL, type: 'init', context: CONTEXT });
    await w.tick();
    expect(w.sent.map((s) => s.msg)).toEqual([
      { channel: TOOL_CHANNEL, type: 'error', requestId: 1, code: 'not-ready', message: 'Ferramenta ainda não inicializada.' },
      { channel: TOOL_CHANNEL, type: 'error', requestId: null, code: 'init-failed', message: 'sem openscad' },
    ]);
  });

  it('generate → result; cancel → aborted; falha → generation-failed', async () => {
    const w = fakeWindow();
    createToolEmbedBridge({
      toolId: 't',
      win: w.win,
      onInit: () => {},
      onGenerate: (mode, signal) =>
        new Promise((resolve, reject) => {
          if (mode === 'preview') return reject(new Error('quebrou'));
          const timer = setTimeout(() => resolve(payload(mode)), 20);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(createAbortError());
          });
        }),
    });
    w.deliver({ channel: TOOL_CHANNEL, type: 'init', context: CONTEXT });
    await w.tick();
    w.sent.length = 0;
    w.deliver({ channel: TOOL_CHANNEL, type: 'generate', requestId: 2, mode: 'export' });
    w.deliver({ channel: TOOL_CHANNEL, type: 'generate', requestId: 3, mode: 'export' });
    w.deliver({ channel: TOOL_CHANNEL, type: 'cancel', requestId: 3 });
    w.deliver({ channel: TOOL_CHANNEL, type: 'generate', requestId: 4, mode: 'preview' });
    await new Promise((r) => setTimeout(r, 40));
    const byId = Object.fromEntries(w.sent.map((s) => { const m = s.msg as { requestId: number; type: string; code?: string }; return [m.requestId, m.code ?? m.type]; }));
    expect(byId).toEqual({ 2: 'result', 3: 'aborted', 4: 'generation-failed' });
  });

  it('preview/state só depois do init; set-context atualiza o contexto; dispose aborta e remove o listener', async () => {
    const w = fakeWindow();
    const contexts: string[] = [];
    let disposed = false;
    let aborted = false;
    const bridge = createToolEmbedBridge({
      toolId: 't',
      win: w.win,
      onInit: () => {},
      onContext: (c) => contexts.push(`${c.locale}/${c.theme}`),
      onDispose: () => (disposed = true),
      onGenerate: (_m, signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => { aborted = true; reject(createAbortError()); })),
    });
    bridge.publishPreview(payload());
    bridge.setState(true);
    expect(w.sent).toHaveLength(0);
    w.deliver({ channel: TOOL_CHANNEL, type: 'init', context: CONTEXT });
    await w.tick();
    bridge.publishPreview(payload('p'));
    bridge.setState(false, 'erro x');
    w.deliver({ channel: TOOL_CHANNEL, type: 'set-context', locale: 'es', theme: 'dark' });
    w.deliver({ channel: TOOL_CHANNEL, type: 'generate', requestId: 9, mode: 'export' });
    w.deliver({ channel: TOOL_CHANNEL, type: 'dispose' });
    await w.tick();
    expect(w.sent.slice(1, 3).map((s) => (s.msg as { type: string }).type)).toEqual(['preview', 'state']);
    expect(contexts).toEqual(['es/dark']);
    expect(bridge.context?.locale).toBe('es');
    expect(aborted && disposed && !w.hasListener()).toBe(true);
  });
});
