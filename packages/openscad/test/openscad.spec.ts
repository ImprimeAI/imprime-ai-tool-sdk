import { afterEach, describe, expect, it } from 'vitest';
import {
  OpenScadClient,
  clearScadPlateCache,
  configureOpenScad,
  getOpenScadClient,
  compileScadToPlates,
  normalizeVirtualFilePath,
  resolveAllPrintPlateViews,
  scadColor,
  scadNum,
  scadVec,
  type OpenScadWorkerLike,
} from '../src/index.ts';

const OFF = `OFF
4 4 0
0 0 0
10 0 0
0 10 0
0 0 10
3 0 2 1 124 58 237
3 0 1 3 124 58 237
3 1 2 3 124 58 237
3 0 3 2 124 58 237
`;

interface Job {
  id: number;
  scadCode: string;
  backend: string;
  extraArgs: string[];
  fonts: Array<{ filename: string }>;
  virtualFiles: Array<{ path: string; bytes: Uint8Array }>;
}

type Reply = { outputBuffer: ArrayBuffer | null; exitCode?: number; stderrLines?: string[] } | 'hang';

/** Worker falso: registra jobs e responde conforme `respond` (ou nunca, com 'hang'). */
class FakeWorker implements OpenScadWorkerLike {
  static all: FakeWorker[] = [];
  jobs: Job[] = [];
  terminated = false;
  #listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(private respond: (job: Job) => Reply) {
    FakeWorker.all.push(this);
  }
  addEventListener(type: string, l: (e: never) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), l as (e: unknown) => void]);
  }
  postMessage(msg: unknown) {
    const job = msg as Job;
    this.jobs.push(job);
    const reply = this.respond(job);
    if (reply === 'hang') return;
    setTimeout(() => {
      if (this.terminated) return;
      for (const l of this.#listeners.get('message') ?? []) {
        l({ data: { id: job.id, exitCode: 0, stderrLines: [], ...reply } });
      }
    }, 5);
  }
  terminate() {
    this.terminated = true;
  }
}

const off = () => new TextEncoder().encode(OFF).buffer as ArrayBuffer;
const fontResponse = (bytes: number[]) =>
  new Response(new Uint8Array(bytes), { headers: { 'content-type': 'font/ttf' } });

function client(respond: (job: Job) => Reply, extra: Partial<ConstructorParameters<typeof OpenScadClient>[0]> = {}) {
  return new OpenScadClient({
    workerUrl: 'https://host.test/openscad/openscad-worker.mjs',
    workerFactory: () => new FakeWorker(respond),
    ...extra,
  });
}

afterEach(() => {
  FakeWorker.all = [];
});

describe('scad-format / scad-source', () => {
  it('formata números, vetores e cores como no imprime-ai-ui', () => {
    expect(scadNum(1.234567)).toBe('1.2346');
    expect(scadNum(-0.00001)).toBe('0');
    expect(scadVec([1, 2.5, Number.NaN])).toBe('[1, 2.5, 0]');
    expect(scadColor('#7c3aed')).toBe('"#7C3AED"');
    expect(scadColor('red; evil()')).toBe('"#A1A1AA"');
  });

  it('detecta mesas mw_plate_N em ordem numérica, ignorando comentários', () => {
    const code = '// module mw_plate_9() {}\nmodule mw_plate_2() {}\nmodule mw_plate_1() {}\n/* module mw_plate_3() */';
    expect(resolveAllPrintPlateViews(code).map((v) => v.id)).toEqual(['mw_plate_1', 'mw_plate_2']);
  });

  it('valida caminhos virtuais', () => {
    expect(normalizeVirtualFilePath('/assets/input.stl')).toBe('input.stl');
    expect(() => normalizeVirtualFilePath('../x')).toThrow(/inválido/);
  });
});

describe('OpenScadClient', () => {
  it('exige a URL do Worker do Host', () => {
    expect(() => new OpenScadClient({ workerUrl: '' })).toThrow(/openscadWorkerUrl/);
  });

  it('compila com Manifold e cai para CGAL em erro que não é de sintaxe', async () => {
    const c = client((job) => (job.backend === 'Manifold' ? { outputBuffer: null, exitCode: 1, stderrLines: ['ERROR: CGAL needed (manifold failed)'] } : { outputBuffer: off() }));
    const res = await c.compileToOff('cube(1);');
    expect(new TextDecoder().decode(res.buffer)).toContain('OFF');
    expect(FakeWorker.all[0]!.jobs.map((j) => j.backend)).toEqual(['Manifold', 'CGAL']);
  });

  it('não tenta CGAL em erro de sintaxe e formata a mensagem', async () => {
    const c = client(() => ({ outputBuffer: null, exitCode: 1, stderrLines: ['ERROR: Parser error in file x'] }));
    await expect(c.compileToOff('cube(;')).rejects.toThrow(/Parser error/);
    expect(FakeWorker.all[0]!.jobs).toHaveLength(1);
  });

  it('entryModule acrescenta a chamada do módulo; virtualFiles e fontes vão ao Worker', async () => {
    const fetched: string[] = [];
    const c = client(() => ({ outputBuffer: off() }), {
      fontsBaseUrl: 'https://host.test/fonts',
      fetchImpl: async (url) => {
        fetched.push(url);
        return url.endsWith('Bold.ttf') ? fontResponse([0, 1, 0, 0, 9]) : new Response('<html>', { headers: { 'content-type': 'text/html' } });
      },
    });
    await c.compileToOff('module mw_plate_1() { cube(1); }', {
      entryModule: 'mw_plate_1',
      virtualFiles: [{ path: 'input.stl', data: new Uint8Array([1, 2, 3]) }],
    });
    const job = FakeWorker.all[0]!.jobs[0]!;
    expect(job.scadCode.trim().endsWith('mw_plate_1();')).toBe(true);
    expect(job.virtualFiles[0]!.path).toBe('input.stl');
    expect(job.fonts.map((f) => f.filename)).toEqual(['LiberationSans-Bold.ttf']); // HTML (fallback SPA) descartado
    expect(fetched).toHaveLength(4);
  });

  it('executa um job por vez (fila no cliente)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const c = client(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => (inFlight -= 1), 4);
      return { outputBuffer: off() };
    });
    await Promise.all([c.compileToOff('a();'), c.compileToOff('b();'), c.compileToOff('c();')]);
    expect(maxInFlight).toBe(1);
    expect(FakeWorker.all[0]!.jobs.map((j) => j.scadCode)).toEqual(['a();', 'b();', 'c();']);
  });

  it('cancelar o job em execução encerra só este Worker; o próximo job recria e conclui', async () => {
    const c = client((job) => (job.scadCode.startsWith('lento') ? 'hang' : { outputBuffer: off() }));
    const controller = new AbortController();
    const slow = c.compileToOff('lento();', { signal: controller.signal });
    const next = c.compileToOff('rapido();');
    setTimeout(() => controller.abort(), 10);
    await expect(slow).rejects.toMatchObject({ name: 'AbortError' });
    await expect(next).resolves.toBeTruthy();
    expect(FakeWorker.all).toHaveLength(2);
    expect(FakeWorker.all[0]!.terminated).toBe(true);
    expect(FakeWorker.all[1]!.jobs.map((j) => j.scadCode)).toEqual(['rapido();']);
  });

  it('job cancelado ainda na fila nunca chega ao Worker', async () => {
    const c = client((job) => (job.scadCode === 'primeiro();' ? 'hang' : { outputBuffer: off() }), { timeoutMs: 30 });
    const controller = new AbortController();
    const first = c.compileToOff('primeiro();');
    const queued = c.compileToOff('fila();', { signal: controller.signal });
    const after = c.compileToOff('depois();');
    controller.abort();
    await expect(first).rejects.toThrow(/Tempo limite/);
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    await expect(after).resolves.toBeTruthy();
    const sent = FakeWorker.all.flatMap((w) => w.jobs.map((j) => j.scadCode));
    expect(sent).toEqual(['primeiro();', 'depois();']);
  });

  it('timeout conta a partir da execução e encerra o Worker', async () => {
    const c = client(() => 'hang', { timeoutMs: 20 });
    await expect(c.compileToOff('x();')).rejects.toThrow(/Tempo limite/);
    expect(FakeWorker.all[0]!.terminated).toBe(true);
    expect(c.hasWorker).toBe(false);
  });
});

describe('compileScadToPlates', () => {
  it('gera uma placa por mw_plate_N com STL, 3MF, preview OFF, cores e nomes', async () => {
    const c = client(() => ({ outputBuffer: off() }));
    const plates = await compileScadToPlates(c, 'module mw_plate_1() {}\nmodule mw_plate_2() {}', {
      modelName: 'vaso',
      baseFileName: 'modelo-dividido',
      multiPlate: true,
      plateLabels: ['Parte 1', 'Parte 2'],
    });
    expect(plates.map((p) => [p.name, p.fileName])).toEqual([
      ['vaso · Parte 1', 'modelo-dividido-plate-1.3mf'],
      ['vaso · Parte 2', 'modelo-dividido-plate-2.3mf'],
    ]);
    expect(new DataView(plates[0]!.stlBuffer).getUint32(80, true)).toBe(4);
    expect(plates[0]!.previewFormat).toBe('OFF');
    expect(plates[0]!.detectedColors).toEqual(['#7C3AED']);
    expect(new Uint8Array(plates[0]!.threeMfBuffer!).slice(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]));
  });

  it('cache LRU: repete o script sem compilar de novo e devolve cópias; arquivos virtuais não usam cache', async () => {
    clearScadPlateCache();
    let compiles = 0;
    const c = client(() => {
      compiles += 1;
      return { outputBuffer: off() };
    });
    const a = await compileScadToPlates(c, 'cube(1);', { modelName: 'caixa' });
    const b = await compileScadToPlates(c, 'cube(1);', { modelName: 'caixa' });
    expect(compiles).toBe(1);
    expect(b[0]!.stlBuffer).not.toBe(a[0]!.stlBuffer);
    expect(new Uint8Array(b[0]!.stlBuffer)).toEqual(new Uint8Array(a[0]!.stlBuffer));
    await compileScadToPlates(c, 'cube(1);', { modelName: 'caixa', virtualFiles: [{ path: 'a.stl', data: 'x' }] });
    await compileScadToPlates(c, 'cube(1);', { modelName: 'caixa', virtualFiles: [{ path: 'a.stl', data: 'x' }] });
    expect(compiles).toBe(3);
    clearScadPlateCache();
    await compileScadToPlates(c, 'cube(1);', { modelName: 'caixa' });
    expect(compiles).toBe(4);
  });
});

describe('configureOpenScad', () => {
  it('cria o cliente a partir do contexto do Host e encerra o anterior ao reconfigurar', async () => {
    configureOpenScad(null);
    expect(() => getOpenScadClient()).toThrow(/openscadWorkerUrl/);
    const first = client(() => ({ outputBuffer: off() }));
    configureOpenScad(first);
    expect(getOpenScadClient()).toBe(first);
    await first.compileToOff('cube(1);');
    expect(first.hasWorker).toBe(true);
    configureOpenScad({ openscadWorkerUrl: 'https://host.test/openscad/openscad-worker.mjs' });
    expect(first.hasWorker).toBe(false);
    expect(getOpenScadClient()).toBeInstanceOf(OpenScadClient);
    expect(getOpenScadClient()).not.toBe(first);
    configureOpenScad({});
    expect(() => getOpenScadClient()).toThrow(/openscadWorkerUrl/);
  });
});
