/**
 * Cliente do dev-host local (`imprime-tool dev`). Simula o Host de forma mínima:
 * init/ready, formulário com regras de visibilidade, presets, requestId monotônico,
 * descarte de respostas obsoletas, cancelamento e timeout com worker.terminate().
 * Não é o Host de produção (esse vive no imprime-ai-ui).
 */
import {
  PROTOCOL_VERSION,
  TOOL_CHANNEL,
  isWorkerToHostMessage,
  validateExportPayload,
  type HostToWorkerMessage,
  type ToolFieldSchema,
  type ToolLocale,
  type ToolManifestV1,
  type ToolParamValues,
  type ToolPreset,
} from '@imprimeai/tool-protocol';
import { applyPreset, isFieldVisible } from '@imprimeai/tool-core';

const GENERATE_TIMEOUT_MS = 30_000;
const root = document.getElementById('app')!;
const base = root.dataset.base!;
const locale = (new URLSearchParams(location.search).get('locale') ?? 'pt') as ToolLocale;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function flatten(obj: Record<string, unknown>, prefix = '', out = new Map<string, string>()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.set(key, v);
    else if (v && typeof v === 'object') flatten(v as Record<string, unknown>, key, out);
  }
  return out;
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { cache: 'no-store' });
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.includes('application/json')) throw new Error(`Falha ao carregar ${url} (${res.status}, ${type}).`);
  return await res.json();
}

async function main() {
  const manifest = (await fetchJson(`${base}manifest.json`)) as ToolManifestV1;
  const messages = flatten((await fetchJson(`${base}${manifest.locales[locale]}`)) as Record<string, unknown>);
  const t = (key?: string) => (key ? messages.get(key) ?? `⟦${key}⟧` : '');

  const status = el('p', { class: 'status' }, 'Inicializando Worker…');
  const form = el('form');
  const output = el('div', { class: 'output' });
  const actions = el('div', { class: 'actions' });
  const btnPreview = el('button', { type: 'button' }, 'Gerar preview');
  const btnExport = el('button', { type: 'button' }, 'Exportar');
  const btnCancel = el('button', { type: 'button', class: 'secondary' }, 'Cancelar');
  actions.append(btnPreview, btnExport, btnCancel);
  root.append(el('h1', {}, `${manifest.id} @ ${manifest.version}`), status, form, actions, output);

  let worker: Worker | null = null;
  let schema: readonly ToolFieldSchema[] = [];
  let presets: readonly ToolPreset[] = [];
  let values: ToolParamValues = {};
  let nextRequestId = 1;
  let activeRequestId: number | null = null;
  let timeoutHandle: number | null = null;
  let startedAt = 0;
  const objectUrls: string[] = [];

  const send = (msg: HostToWorkerMessage) => worker?.postMessage(msg);

  function clearActive() {
    activeRequestId = null;
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    timeoutHandle = null;
  }

  function spawn() {
    worker?.terminate();
    worker = new Worker(`${base}${manifest.entry}`, { type: 'module', name: manifest.id });
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', (e) => {
      status.textContent = `Erro no Worker: ${e.message}`;
      clearActive();
    });
    send({
      channel: TOOL_CHANNEL,
      type: 'init',
      context: {
        hostVersion: '1.0.0',
        protocolVersion: PROTOCOL_VERSION,
        locale,
        theme: 'light',
        maxBedMm: 256,
        fontsBaseUrl: `${location.origin}/fonts/`,
      },
    });
  }

  function renderForm() {
    form.replaceChildren();
    if (presets.length > 0) {
      const select = el('select', { 'aria-label': 'Preset' });
      select.append(el('option', { value: '' }, '— preset —'));
      for (const p of presets) select.append(el('option', { value: p.id }, t(p.labelKey)));
      select.addEventListener('change', () => {
        values = applyPreset(schema, presets.find((p) => p.id === select.value));
        renderForm();
      });
      form.append(select);
    }
    for (const field of schema) {
      if (!isFieldVisible(field, values)) continue;
      const label = el('label', {}, t(field.labelKey) + (field.unit ? ` (${field.unit})` : ''));
      let input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
      const current = values[field.key];
      if (field.type === 'select') {
        input = el('select');
        for (const o of field.options ?? []) input.append(el('option', { value: o.value }, t(o.labelKey)));
        input.value = String(current ?? field.defaultValue);
      } else if (field.type === 'textarea') {
        input = el('textarea');
        input.value = String(current ?? '');
      } else {
        input = el('input');
        const type = { number: 'number', text: 'text', boolean: 'checkbox', color: 'color', file: 'file' }[field.type];
        input.type = type ?? 'text';
        if (field.type === 'boolean') input.checked = Boolean(current);
        else if (field.type !== 'file') input.value = String(current ?? '');
        for (const key of ['min', 'max', 'step'] as const) {
          if (field[key] !== undefined) input.setAttribute(key, String(field[key]));
        }
        if (field.accept) input.accept = field.accept;
      }
      input.addEventListener('change', () => {
        if (input instanceof HTMLInputElement && field.type === 'boolean') values[field.key] = input.checked;
        else if (input instanceof HTMLInputElement && field.type === 'file') values[field.key] = input.files?.[0] ?? null;
        else if (field.type === 'number') values[field.key] = Number(input.value);
        else values[field.key] = input.value;
        renderForm();
      });
      label.append(input);
      form.append(label);
    }
  }

  function generate(mode: 'preview' | 'export') {
    if (!worker) spawn();
    if (activeRequestId !== null) send({ channel: TOOL_CHANNEL, type: 'cancel', requestId: activeRequestId });
    const requestId = nextRequestId++;
    clearActive();
    activeRequestId = requestId;
    startedAt = performance.now();
    status.textContent = `Gerando (${mode}, requestId ${requestId})…`;
    timeoutHandle = window.setTimeout(() => {
      if (activeRequestId !== requestId) return;
      status.textContent = `Timeout de ${GENERATE_TIMEOUT_MS / 1000}s: worker.terminate() e recriação.`;
      clearActive();
      spawn();
    }, GENERATE_TIMEOUT_MS);
    send({ channel: TOOL_CHANNEL, type: 'generate', requestId, mode, values: { ...values } });
  }

  function onMessage(event: MessageEvent) {
    const msg = event.data;
    if (!isWorkerToHostMessage(msg)) {
      status.textContent = 'Mensagem inválida recebida do Worker (descartada).';
      return;
    }
    if (msg.type === 'ready') {
      schema = msg.schema;
      presets = msg.presets;
      values = applyPreset(schema, presets.find((p) => p.id === msg.defaultPresetId));
      status.textContent = `Pronto (protocolo ${msg.protocolVersion}).`;
      renderForm();
      // ?autorun=preview|export dispara uma geração ao abrir (smoke test em navegador headless).
      const autorun = new URLSearchParams(location.search).get('autorun');
      if (autorun === 'preview' || autorun === 'export') generate(autorun);
      return;
    }
    if (msg.requestId !== null && msg.requestId !== activeRequestId) return; // resposta obsoleta
    if (msg.type === 'progress') {
      status.textContent = `Progresso: ${msg.percent ?? '?'}% ${msg.stage ?? ''}`;
    } else if (msg.type === 'error') {
      status.textContent = `Erro [${msg.code}]: ${msg.message}`;
      if (msg.requestId !== null) clearActive();
    } else if (msg.type === 'result') {
      const ms = Math.round(performance.now() - startedAt);
      clearActive();
      const check = validateExportPayload(msg.output);
      if (!check.ok) {
        status.textContent = `Payload inválido: ${check.errors.join('; ')}`;
        return;
      }
      objectUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
      output.replaceChildren(el('h2', {}, `${check.value.name} — ${ms} ms`));
      for (const plate of check.value.plates) {
        const row = el('p');
        const files: Array<[string, ArrayBuffer | undefined, string]> = [
          ['STL', plate.stlBuffer, plate.fileName.replace(/\.(3mf|stl)$/i, '') + '.stl'],
          ['3MF', plate.threeMfBuffer, plate.fileName],
        ];
        row.append(el('strong', {}, `${plate.name}: `));
        for (const [kind, buf, name] of files) {
          if (!buf) continue;
          const url = URL.createObjectURL(new Blob([buf]));
          objectUrls.push(url);
          const a = el('a', { href: url, download: name }, `${kind} (${(buf.byteLength / 1024).toFixed(1)} KB)`);
          row.append(a, document.createTextNode(' '));
        }
        output.append(row);
      }
      for (const w of check.value.warnings ?? []) output.append(el('p', { class: 'warn' }, typeof w === 'string' ? w : w.text));
      status.textContent = `Concluído em ${ms} ms.`;
    }
  }

  btnPreview.addEventListener('click', () => generate('preview'));
  btnExport.addEventListener('click', () => generate('export'));
  btnCancel.addEventListener('click', () => {
    if (activeRequestId === null) return;
    send({ channel: TOOL_CHANNEL, type: 'cancel', requestId: activeRequestId });
    status.textContent = 'Cancelamento solicitado…';
  });
  window.addEventListener('beforeunload', () => {
    send({ channel: TOOL_CHANNEL, type: 'dispose' });
    worker?.terminate();
  });
  spawn();
}

main().catch((err: unknown) => {
  root.textContent = `Falha no dev-host: ${(err as Error).message}`;
});
