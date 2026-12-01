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

// Motivo técnico de um erro de rede, seguro para auditoria: sem blocos PEM, sem trechos base64 longos.
function safeNetError(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { message?: string } };
  let msg = `${err?.name ?? 'Error'}: ${err?.message ?? String(e)}`;
  if (err?.cause?.message) msg += ` | cause: ${err.cause.message}`;
  msg = msg
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[pem]')
    .replace(/-----BEGIN[\s\S]*/g, '[pem]')
    .replace(/[A-Za-z0-9+/=]{40,}/g, '[b64]');
  return msg.slice(0, 300);
}

/**
 * Failure kinds:
 * - client_config: falha LOCAL ao montar o cliente mTLS; nada foi enviado (status 0, código CLIENT_CONFIG).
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
};

export type NfseClientOpts = {
  env: NfseEnv;
  certPem: string;
  keyPem: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  createHttpClientImpl?: CreateHttpClient;
};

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

  async function request<T>(
    method: string,
    path: string,
    body: unknown,
    onOk: (status: number, parsed: unknown) => T,
  ): Promise<ApiResult<T>> {
    let res: Response;
    let text = '';
    let mtls: { fetch: typeof fetch; close: () => void } | null = null;
    try {
      if (!opts.fetchImpl) {
        // deno-lint-ignore no-explicit-any
        mtls = mtlsFetch(opts.certPem, opts.keyPem, opts.createHttpClientImpl ?? (Deno as any).createHttpClient);
      }
      const doFetch = opts.fetchImpl ?? mtls!.fetch;
      res = await doFetch(path.startsWith('https://') ? path : base + path, {
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (method !== 'HEAD') text = await res.text();
    } catch (e) {
      if (!opts.fetchImpl && !mtls) {
        // Falha ao criar o cliente mTLS (nada foi enviado): nunca propagar a mensagem original (pode conter PEM).
        return {
          ok: false, status: 0, kind: 'client_config', codes: [{ code: 'CLIENT_CONFIG', message: '' }],
          meta: { httpStatus: 0, responseKeys: [] },
        };
      }
      const name = (e as { name?: string })?.name;
      const kind = name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'network';
      return { ok: false, status: 0, kind, codes: [], meta: { httpStatus: 0, responseKeys: [], netError: safeNetError(e) } };
    } finally {
      try { mtls?.close(); } catch { /* ignore */ }
    }
    let parsed: unknown = undefined;
    if (text) { try { parsed = JSON.parse(text); } catch { /* corpo não-JSON */ } }
    const s = res.status;
    const meta: ApiMeta = { httpStatus: s, responseKeys: topLevelKeys(parsed) };
    if (s >= 200 && s < 300) return { ok: true, status: s, data: onOk(s, parsed), meta };
    if (s === 401 || s === 403) return { ok: false, status: s, kind: 'auth', codes: parseErrorBody(parsed), meta };
    const codes = parseErrorBody(parsed);
    if (s === 503 || s === 429) {
      const ra = retryAfter(res.headers.get('retry-after'));
      return {
        ok: false, status: s, kind: 'unavailable', codes: s === 429 ? codes : [], meta,
        ...(ra === undefined ? {} : { retryAfterSeconds: ra }),
      };
    }
    const http = [{ code: `HTTP_${s}`, message: '' }];
    if (s >= 500 && (s === 502 || s === 504 || !codes.length)) {
      return { ok: false, status: s, kind: 'uncertain', codes: s === 502 || s === 504 ? (codes.length ? codes : http) : http, meta };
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
  };
}
