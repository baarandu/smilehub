import { parseErrorBody, type ErrorCode } from './errors.ts';

export type NfseEnv = 'test' | 'production';

// Constantes não confirmadas até a Task 10: manter tudo aqui.
const BASE_URLS: Record<NfseEnv, string> = {
  test: 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
  production: 'https://sefin.nfse.gov.br/SefinNacional',
};
// Parâmetros municipais ficam no ADN (/parametrizacao), não na Sefin. Confirmado em 01/12/2026:
// sefin…/SefinNacional/parametros_municipais/* responde 404.
const PARAM_URLS: Record<NfseEnv, string> = {
  test: 'https://adn.producaorestrita.nfse.gov.br/parametrizacao',
  production: 'https://adn.nfse.gov.br/parametrizacao',
};
const PATHS = {
  nfse: () => '/nfse',
  dps: (id: string) => `/dps/${encodeURIComponent(id)}`,
  eventos: (chave: string) => `/nfse/${encodeURIComponent(chave)}/eventos`,
  nfseByChave: (chave: string) => `/nfse/${encodeURIComponent(chave)}`,
  // 101101 = cancelamento, sequência 1. 404 = nada registrado (confirmado em 01-02/12/2026).
  cancelEvent: (chave: string) => `/nfse/${encodeURIComponent(chave)}/eventos/101101/1`,
};
const BODY_DPS = 'dpsXmlGZipB64';
const BODY_EVENTO = 'pedidoRegistroEventoXmlGZipB64';

export function baseUrl(env: NfseEnv): string {
  return BASE_URLS[env];
}

/**
 * meta: diagnóstico seguro para auditoria (Task 10 confirma os nomes reais dos campos): status HTTP
 * (0 = não houve resposta) e só os NOMES das chaves de topo do JSON devolvido — nunca valores.
 */
export type ApiMeta = { httpStatus: number; responseKeys: string[]; netError?: string };

// Texto seguro para auditoria: sem blocos PEM, sem trechos base64 longos, ≤ 300 caracteres.
// (O relé da Vercel, api/_lib/nfseRelayCore.ts, aplica o mesmo saneamento: manter em sincronia.)
function sanitizeNetText(msg: string): string {
  return msg
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[pem]')
    .replace(/-----BEGIN[\s\S]*/g, '[pem]')
    .replace(/[A-Za-z0-9+/=]{40,}/g, '[b64]')
    .slice(0, 300);
}

// Motivo técnico de um erro de rede, seguro para auditoria.
function safeNetError(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { message?: string } };
  let msg = `${err?.name ?? 'Error'}: ${err?.message ?? String(e)}`;
  if (err?.cause?.message) msg += ` | cause: ${err.cause.message}`;
  return sanitizeNetText(msg);
}

/**
 * Failure kinds:
 * - client_config: falha LOCAL ao montar o cliente mTLS (código CLIENT_CONFIG) ou o relé recusou o pedido
 *   antes de chamar o governo (401/400/413/500 do relé -> código RELAY_<status>); nada foi enviado, status 0.
 * - timeout, network, uncertain: the request MAY have arrived; reconcile via
 *   HEAD/GET /dps before any retry. status is 0 for timeout/network.
 * - unavailable (HTTP 503/429): not processed; retry later honoring retryAfterSeconds.
 * - auth (401/403): do not retry; certificate rejected.
 * - rejected: definitive answer from the server.
 */
export type ApiResult<T> =
  | { ok: true; status: number; data: T; meta?: ApiMeta }
  | {
    ok: false;
    status: number;
    kind: 'rejected' | 'timeout' | 'network' | 'auth' | 'unavailable' | 'uncertain' | 'client_config';
    codes: ErrorCode[];
    retryAfterSeconds?: number;
    meta?: ApiMeta;
  };

export type NfseClient = {
  getConvenio(ibge: string): Promise<ApiResult<unknown>>;
  postDps(gzipB64: string): Promise<ApiResult<{ chaveAcesso?: string; nfseXmlGZipB64?: string }>>;
  headDps(dpsId: string): Promise<ApiResult<{ exists: boolean }>>;
  getDps(dpsId: string): Promise<ApiResult<{ chaveAcesso: string }>>;
  postEvento(chave: string, gzipB64: string): Promise<ApiResult<unknown>>;
  getNfse(chave: string): Promise<ApiResult<{ nfseXmlGZipB64?: string; chaveAcesso?: string }>>;
  /** 200 -> registered:true; 404 -> ok:true, registered:false (não é erro). */
  getCancelEvent(chave: string): Promise<ApiResult<{ registered: boolean }>>;
};

export type NfseClientOpts = {
  env: NfseEnv;
  certPem: string;
  keyPem: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  createHttpClientImpl?: CreateHttpClient;
  /**
   * Relé mTLS na Vercel (api/nfse-relay.ts). undefined: usa NFSE_RELAY_URL + NFSE_RELAY_SECRET do ambiente
   * quando as duas existem; null: desliga (mTLS direto do Deno). Com relé, fetchImpl é usado para chamar o relé.
   */
  relay?: { url: string; secret: string } | null;
};

/** Prazo edge -> relé (o relé limita relé -> governo a 25 s). */
export const RELAY_TIMEOUT_MS = 40000;

// Recusas que o relé (api/_lib/nfseRelayCore.ts) devolve ANTES de chamar o governo.
const RELAY_REFUSALS: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  405: 'method_not_allowed',
  413: 'too_large',
  500: 'not_configured',
};

function relayFromEnv(): { url: string; secret: string } | null {
  try {
    const url = Deno.env.get('NFSE_RELAY_URL');
    const secret = Deno.env.get('NFSE_RELAY_SECRET');
    return url && secret ? { url, secret } : null;
  } catch {
    return null;
  }
}

async function hmacSha256Hex(secret: string, msg: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

// deno-lint-ignore no-explicit-any
type CreateHttpClient = (o: { cert: string; key: string; http1: boolean; http2: boolean }) => any;

// Fetch mTLS: um HttpClient por requisição, fechado por quem consome (close()).
function mtlsFetch(certPem: string, keyPem: string, create: CreateHttpClient): { fetch: typeof fetch; close: () => void } {
  // deno-lint-ignore no-explicit-any
  // HTTP/1.1 apenas: a Sefin (IIS) recusa HTTP/2 com certificado de cliente
  // ("http2 error: endpoint requires HTTP/1.1", visto em produção restrita em 01/12/2026).
  const client = create({ cert: certPem, key: keyPem, http1: true, http2: false }) as any;
  // deno-lint-ignore no-explicit-any
  return { fetch: ((i: any, init: any) => fetch(i, { ...init, client })) as typeof fetch, close: () => client.close?.() };
}

function retryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const t = h.trim();
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return undefined;
  return Math.max(0, Math.round((ms - Date.now()) / 1000));
}

const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const MAX_KEYS = 50;

// Nomes das chaves de topo de um objeto JSON (nunca valores). Nome que não parece identificador é descartado.
function topLevelKeys(parsed: unknown): string[] {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  return Object.keys(parsed).filter((k) => KEY_NAME.test(k)).slice(0, MAX_KEYS);
}

export function createNfseClient(opts: NfseClientOpts): NfseClient {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const base = baseUrl(opts.env);

  const relay = opts.relay === undefined ? relayFromEnv() : opts.relay;

  type Raw = { status: number; text: string; retryAfter: string | null };
  type Fail = Extract<ApiResult<never>, { ok: false }>;

  // Transporte direto: mTLS do Deno (Deno.createHttpClient, HTTP/1.1).
  async function directTransport(method: string, url: string, body: unknown): Promise<Raw | Fail> {
    let mtls: { fetch: typeof fetch; close: () => void } | null = null;
    try {
      if (!opts.fetchImpl) {
        // deno-lint-ignore no-explicit-any
        mtls = mtlsFetch(opts.certPem, opts.keyPem, opts.createHttpClientImpl ?? (Deno as any).createHttpClient);
      }
      const doFetch = opts.fetchImpl ?? mtls!.fetch;
      const res = await doFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = method !== 'HEAD' ? await res.text() : '';
      return { status: res.status, text, retryAfter: res.headers.get('retry-after') };
    } catch (e) {
      if (!opts.fetchImpl && !mtls) {
        // Falha ao criar o cliente mTLS (nada foi enviado): nunca propagar a mensagem original (pode conter PEM).
        return {
          ok: false, status: 0, kind: 'client_config', codes: [{ code: 'CLIENT_CONFIG', message: '' }],
          meta: { httpStatus: 0, responseKeys: [] },
        };
      }
      return netFail(e);
    } finally {
      try { mtls?.close(); } catch { /* ignore */ }
    }
  }

  function netFail(e: unknown): Fail {
    const name = (e as { name?: string })?.name;
    const kind = name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'network';
    return { ok: false, status: 0, kind, codes: [], meta: { httpStatus: 0, responseKeys: [], netError: safeNetError(e) } };
  }

  // Transporte relé: POST assinado (HMAC-SHA256 de `${ts}.${corpo}`) para o relé Node na Vercel, que faz o mTLS.
  async function relayTransport(r: { url: string; secret: string }, method: string, url: string, body: unknown): Promise<Raw | Fail> {
    const pedido: Record<string, unknown> = { url, method, certPem: opts.certPem, keyPem: opts.keyPem };
    if (body !== undefined) pedido.body = JSON.stringify(body);
    if (opts.timeoutMs !== undefined) pedido.timeoutMs = opts.timeoutMs;
    const raw = JSON.stringify(pedido);
    let status: number;
    let text: string;
    try {
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await hmacSha256Hex(r.secret, `${ts}.${raw}`);
      const res = await (opts.fetchImpl ?? fetch)(r.url, {
        method: 'POST',
        // octet-stream: o relé precisa do corpo bruto para conferir o HMAC (a Vercel converteria JSON em objeto).
        headers: { 'Content-Type': 'application/octet-stream', 'x-nfse-ts': ts, 'x-nfse-sig': sig },
        body: raw,
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      // Incerto: o relé pode ter chamado o governo antes de a conexão cair.
      return netFail(e);
    }
    const none: ApiMeta = { httpStatus: 0, responseKeys: [] };
    if (status !== 200) {
      // Só as recusas JSON do próprio relé (status + code conhecidos) garantem que nada foi ao governo.
      // Qualquer outro status (500/502/504 da plataforma, timeout da função etc.) pode ter ocorrido
      // depois de a Sefin receber a DPS: incerto, reconciliar — nunca tratar como rejeitada.
      let code: unknown;
      try { code = (JSON.parse(text) as Record<string, unknown>)?.code; } catch { /* abaixo */ }
      if (RELAY_REFUSALS[status] !== undefined && RELAY_REFUSALS[status] === code) {
        return { ok: false, status: 0, kind: 'client_config', codes: [{ code: `RELAY_${status}`, message: '' }], meta: none };
      }
      return { ok: false, status: 0, kind: 'uncertain', codes: [{ code: `RELAY_HTTP_${status}`, message: '' }], meta: none };
    }
    let o: Record<string, unknown> | null = null;
    try {
      const p = JSON.parse(text);
      if (p && typeof p === 'object' && !Array.isArray(p)) o = p as Record<string, unknown>;
    } catch { /* abaixo */ }
    const detail = typeof o?.detail === 'string' ? sanitizeNetText(o.detail) : undefined;
    if (o?.error === 'timeout') {
      return { ok: false, status: 0, kind: 'timeout', codes: [], meta: { ...none, ...(detail ? { netError: detail } : {}) } };
    }
    if (o?.error === 'network') {
      return { ok: false, status: 0, kind: 'network', codes: [], meta: { ...none, ...(detail ? { netError: detail } : {}) } };
    }
    if (o?.error === 'response_too_large') {
      return { ok: false, status: 0, kind: 'uncertain', codes: [{ code: 'RELAY_RESPONSE_TOO_LARGE', message: '' }], meta: none };
    }
    if (!o || typeof o.status !== 'number' || typeof o.body !== 'string') {
      // Resposta do relé ilegível: não dá para saber se o governo recebeu -> reconciliar.
      return { ok: false, status: 0, kind: 'uncertain', codes: [{ code: 'RELAY_BAD_RESPONSE', message: '' }], meta: none };
    }
    const h = (o.headers && typeof o.headers === 'object' ? o.headers : {}) as Record<string, unknown>;
    const ra = h['retry-after'];
    return { status: o.status, text: method === 'HEAD' ? '' : o.body, retryAfter: typeof ra === 'string' ? ra : null };
  }

  async function request<T>(
    method: string,
    path: string,
    body: unknown,
    onOk: (status: number, parsed: unknown) => T,
  ): Promise<ApiResult<T>> {
    const url = path.startsWith('https://') ? path : base + path;
    const raw = relay ? await relayTransport(relay, method, url, body) : await directTransport(method, url, body);
    if ('ok' in raw) return raw;
    const { text } = raw;
    let parsed: unknown = undefined;
    if (text) { try { parsed = JSON.parse(text); } catch { /* corpo não-JSON */ } }
    const s = raw.status;
    const meta: ApiMeta = { httpStatus: s, responseKeys: topLevelKeys(parsed) };
    if (s >= 200 && s < 300) return { ok: true, status: s, data: onOk(s, parsed), meta };
    if (s === 401 || s === 403) return { ok: false, status: s, kind: 'auth', codes: parseErrorBody(parsed), meta };
    const codes = parseErrorBody(parsed);
    if (s === 503 || s === 429) {
      const ra = retryAfter(raw.retryAfter);
      return {
        ok: false, status: s, kind: 'unavailable', codes: s === 429 ? codes : [], meta,
        ...(ra === undefined ? {} : { retryAfterSeconds: ra }),
      };
    }
    const http = [{ code: `HTTP_${s}`, message: '' }];
    // Texto sem código (SEM_CODIGO) não prova rejeição: 5xx assim continua incerto.
    if (s >= 500 && (s === 502 || s === 504 || !codes.some((c) => c.code !== 'SEM_CODIGO'))) {
      // Os códigos/textos lidos vão junto (só para auditoria e diagnóstico; não mudam a classificação).
      return { ok: false, status: s, kind: 'uncertain', codes: codes.length ? [...http, ...codes] : http, meta };
    }
    return { ok: false, status: s, kind: 'rejected', codes: codes.length ? codes : http, meta };
  }

  const obj = (p: unknown) => (p && typeof p === 'object' ? p as Record<string, unknown> : {});
  return {
    getConvenio: (ibge) =>
      request('GET', `${PARAM_URLS[opts.env]}/${encodeURIComponent(ibge)}/convenio`, undefined, (_s, p) => p),
    postDps: (gz) => request('POST', PATHS.nfse(), { [BODY_DPS]: gz }, (_s, p) => obj(p) as { chaveAcesso?: string; nfseXmlGZipB64?: string }),
    headDps: async (id) => {
      const r = await request('HEAD', PATHS.dps(id), undefined, () => ({ exists: true }));
      if (!r.ok && r.status === 404) return { ok: true, status: 404, data: { exists: false }, meta: r.meta };
      return r;
    },
    getDps: (id) => request('GET', PATHS.dps(id), undefined, (_s, p) => obj(p) as { chaveAcesso: string }),
    postEvento: (chave, gz) => request('POST', PATHS.eventos(chave), { [BODY_EVENTO]: gz }, (_s, p) => p),
    getNfse: (chave) => request('GET', PATHS.nfseByChave(chave), undefined, (_s, p) => obj(p) as { nfseXmlGZipB64?: string; chaveAcesso?: string }),
    getCancelEvent: async (chave) => {
      const r = await request('GET', PATHS.cancelEvent(chave), undefined, () => ({ registered: true }));
      // O 404 genérico vira 'rejected'; aqui significa "evento não registrado" (como headDps).
      if (!r.ok && r.status === 404) return { ok: true, status: 404, data: { registered: false }, meta: r.meta };
      return r;
    },
  };
}
