/**
 * Cliente do dev-host para ferramentas `embed-app`. Simula o Host de forma mínima:
 * iframe do app no lugar do painel de parâmetros, handshake init/ready com reenvio,
 * validação de origem/remetente, requestId monotônico, cancelamento, troca de idioma/tema
 * e lista das placas recebidas (preview do app ou export pedido pelo Host).
 * Não é o Host de produção (esse vive no imprime-ai-ui).
 */
import {
  PROTOCOL_VERSION,
  TOOL_CHANNEL,
  isEmbedToHostMessage,
  validateExportPayload,
  type HostToEmbedMessage,
  type ToolExportPayloadV1,
  type ToolHostContext,
  type ToolLocale,
} from '@imprimeai/tool-protocol';

const HANDSHAKE_TIMEOUT_MS = 20_000;
const GENERATE_TIMEOUT_MS = 180_000;
const root = document.getElementById('app')!;
const base = root.dataset.base!;
const hasOpenscad = root.dataset.openscad === '1';
const params = new URLSearchParams(location.search);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function main() {
  let locale = (params.get('locale') ?? 'pt') as ToolLocale;
  let theme: 'light' | 'dark' = params.get('theme') === 'dark' ? 'dark' : 'light';
  const iframe = el('iframe', { src: `${base}index.html`, title: 'app da ferramenta', class: 'app' });
  const status = el('p', { class: 'status' }, 'Carregando app…');
  const output = el('div', { class: 'output' });
  const btnExport = el('button', { type: 'button' }, 'Pedir export ao app');
  const btnCancel = el('button', { type: 'button', class: 'secondary' }, 'Cancelar');
  const btnTheme = el('button', { type: 'button', class: 'secondary' }, 'Alternar tema');
  const selLocale = el('select');
  for (const l of ['pt', 'en', 'es']) selLocale.append(el('option', l === locale ? { value: l, selected: '' } : { value: l }, l));
  const side = el('section', { class: 'side' });
  side.append(el('h1', {}, 'imprime-tool dev (embed-app)'), status, btnExport, btnCancel, btnTheme, selLocale, output);
  root.append(iframe, side);

  const context = (): ToolHostContext => ({
    hostVersion: '1.0.0',
    protocolVersion: PROTOCOL_VERSION,
    locale,
    theme,
    maxBedMm: 256,
    fontsBaseUrl: new URL('/fonts/', location.origin).href,
    ...(hasOpenscad ? { openscadWorkerUrl: new URL('/openscad/openscad-worker.mjs', location.origin).href } : {}),
  });
  const send = (msg: HostToEmbedMessage) => iframe.contentWindow?.postMessage(msg, location.origin);

  let ready = false;
  let nextId = 1;
  let active: { id: number; timer: number; started: number } | null = null;
  let previews = 0;
  const objectUrls: string[] = [];

  function render(title: string, payload: ToolExportPayloadV1) {
    const check = validateExportPayload(payload);
    if (!check.ok) {
      status.textContent = `Payload inválido: ${check.errors.join('; ')}`;
      return;
    }
    objectUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
    output.replaceChildren(el('h2', {}, `${title}: ${check.value.name} (${check.value.plates.length} placa(s))`));
    for (const plate of check.value.plates) {
      const row = el('p', { class: 'plate' });
      row.append(el('strong', {}, `${plate.name}: `));
      for (const [kind, buf, name] of [
        ['STL', plate.stlBuffer, plate.fileName.replace(/\.(3mf|stl)$/i, '') + '.stl'],
        ['3MF', plate.threeMfBuffer, plate.fileName],
      ] as const) {
        if (!buf) continue;
        const url = URL.createObjectURL(new Blob([buf]));
        objectUrls.push(url);
        row.append(el('a', { href: url, download: name }, `${kind} (${(buf.byteLength / 1024).toFixed(1)} KB)`), document.createTextNode(' '));
      }
      output.append(row);
    }
  }

  function requestExport() {
    if (!ready) return;
    if (active) {
      clearTimeout(active.timer);
      send({ channel: TOOL_CHANNEL, type: 'cancel', requestId: active.id });
    }
    const id = nextId++;
    const timer = window.setTimeout(() => {
      if (active?.id !== id) return;
      active = null;
      send({ channel: TOOL_CHANNEL, type: 'cancel', requestId: id });
      status.textContent = `Timeout de ${GENERATE_TIMEOUT_MS / 1000}s no export.`;
    }, GENERATE_TIMEOUT_MS);
    active = { id, timer, started: performance.now() };
    status.textContent = `Exportando (requestId ${id})…`;
    send({ channel: TOOL_CHANNEL, type: 'generate', requestId: id, mode: 'export' });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== iframe.contentWindow || event.origin !== location.origin) return;
    const msg: unknown = event.data;
    if (!isEmbedToHostMessage(msg)) {
      status.textContent = 'Mensagem inválida recebida do app (descartada).';
      return;
    }
    switch (msg.type) {
      case 'ready':
        ready = true;
        status.textContent = `Pronto (${msg.toolId}, protocolo ${msg.protocolVersion}).`;
        return;
      case 'state':
        status.textContent = msg.error ? `Erro: ${msg.error}` : msg.busy ? 'App gerando…' : 'App ocioso.';
        return;
      case 'preview':
        previews += 1;
        render('Preview do app', msg.output);
        // ?autorun=export: depois do primeiro preview, pede o export (smoke test headless).
        if (previews === 1 && params.get('autorun') === 'export') requestExport();
        return;
      case 'progress':
        if (active?.id === msg.requestId) status.textContent = `Progresso: ${msg.percent ?? '?'}% ${msg.stage ?? ''}`;
        return;
      case 'result': {
        if (active?.id !== msg.requestId) return; // obsoleta
        clearTimeout(active.timer);
        const ms = Math.round(performance.now() - active.started);
        active = null;
        render('Export', msg.output);
        status.textContent = `Concluído em ${ms} ms.`;
        return;
      }
      case 'error':
        if (msg.requestId !== null && active?.id !== msg.requestId) return;
        if (active) clearTimeout(active.timer);
        active = null;
        status.textContent = `Erro [${msg.code}]: ${msg.message}`;
        return;
    }
  });

  iframe.addEventListener('load', () => {
    // Reenvia o init até o app responder (o listener do app pode subir depois do load).
    const started = Date.now();
    const tick = () => {
      if (ready) return;
      if (Date.now() - started > HANDSHAKE_TIMEOUT_MS) {
        status.textContent = `O app não respondeu ao init em ${HANDSHAKE_TIMEOUT_MS / 1000}s.`;
        return;
      }
      send({ channel: TOOL_CHANNEL, type: 'init', context: context() });
      setTimeout(tick, 300);
    };
    tick();
  });

  btnExport.addEventListener('click', requestExport);
  btnCancel.addEventListener('click', () => {
    if (!active) return;
    send({ channel: TOOL_CHANNEL, type: 'cancel', requestId: active.id });
    status.textContent = 'Cancelamento solicitado…';
  });
  btnTheme.addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.classList.toggle('dark', theme === 'dark');
    send({ channel: TOOL_CHANNEL, type: 'set-context', locale, theme });
  });
  selLocale.addEventListener('change', () => {
    locale = selLocale.value as ToolLocale;
    send({ channel: TOOL_CHANNEL, type: 'set-context', locale, theme });
  });
  window.addEventListener('beforeunload', () => send({ channel: TOOL_CHANNEL, type: 'dispose' }));
}

try {
  main();
} catch (err) {
  root.textContent = `Falha no dev-host: ${(err as Error).message}`;
}
