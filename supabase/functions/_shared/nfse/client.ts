import { parseErrorBody, type ErrorCode } from './errors.ts';

export type NfseEnv = 'test' | 'production';

// Constantes não confirmadas até a Task 10: manter tudo aqui.
const BASE_URLS: Record<NfseEnv, string> = {
  test: 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
  production: 'https://sefin.nfse.gov.br/SefinNacional',
};
const PATHS = {
  convenio: (ibge: string) => `/parametros_municipais/${encodeURIComponent(ibge)}/convenio`,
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
 * Failure kinds:
 * - timeout, network, uncertain: the request MAY have arrived; reconcile via
 *   HEAD/GET /dps before any retry. status is 0 for timeout/network.
 * - unavailable (HTTP 503/429): not processed; retry later honoring retryAfterSeconds.
 * - auth (401/403): do not retry; certificate rejected.
 * - rejected: definitive answer from the server.
 */
export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | {
    ok: false;
    status: number;
    kind: 'rejected' | 'timeout' | 'network' | 'auth' | 'unavailable' | 'uncertain';
    codes: ErrorCode[];
    retryAfterSeconds?: number;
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
type CreateHttpClient = (o: { cert: string; key: string }) => any;

// Fetch mTLS: um HttpClient por requisição, fechado por quem consome (close()).
function mtlsFetch(certPem: string, keyPem: string, create: CreateHttpClient): { fetch: typeof fetch; close: () => void } {
  // deno-lint-ignore no-explicit-any
  const client = create({ cert: certPem, key: keyPem }) as any;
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
      res = await doFetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (method !== 'HEAD') text = await res.text();
    } catch (e) {
      if (!opts.fetchImpl && !mtls) {
        // Falha ao criar o cliente mTLS: nunca propagar a mensagem original (pode conter PEM).
        return { ok: false, status: 0, kind: 'network', codes: [{ code: 'CLIENT_CONFIG', message: '' }] };
      }
      const name = (e as { name?: string })?.name;
      const kind = name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'network';
      return { ok: false, status: 0, kind, codes: [] };
    } finally {
      try { mtls?.close(); } catch { /* ignore */ }
    }
    let parsed: unknown = undefined;
    if (text) { try { parsed = JSON.parse(text); } catch { /* corpo não-JSON */ } }
    const s = res.status;
    if (s >= 200 && s < 300) return { ok: true, status: s, data: onOk(s, parsed) };
    if (s === 401 || s === 403) return { ok: false, status: s, kind: 'auth', codes: parseErrorBody(parsed) };
    const codes = parseErrorBody(parsed);
    if (s === 503 || s === 429) {
      const ra = retryAfter(res.headers.get('retry-after'));
      return { ok: false, status: s, kind: 'unavailable', codes: s === 429 ? codes : [], ...(ra === undefined ? {} : { retryAfterSeconds: ra }) };
    }
    const http = [{ code: `HTTP_${s}`, message: '' }];
    if (s >= 500 && (s === 502 || s === 504 || !codes.length)) {
      return { ok: false, status: s, kind: 'uncertain', codes: s === 502 || s === 504 ? (codes.length ? codes : http) : http };
    }
    return { ok: false, status: s, kind: 'rejected', codes: codes.length ? codes : http };
  }

  const obj = (p: unknown) => (p && typeof p === 'object' ? p as Record<string, unknown> : {});
  return {
    getConvenio: (ibge) => request('GET', PATHS.convenio(ibge), undefined, (_s, p) => p),
    postDps: (gz) => request('POST', PATHS.nfse(), { [BODY_DPS]: gz }, (_s, p) => obj(p) as { chaveAcesso?: string; nfseXmlGZipB64?: string }),
    headDps: async (id) => {
      const r = await request('HEAD', PATHS.dps(id), undefined, () => ({ exists: true }));
      if (!r.ok && r.status === 404) return { ok: true, status: 404, data: { exists: false } };
      return r;
    },
    getDps: (id) => request('GET', PATHS.dps(id), undefined, (_s, p) => obj(p) as { chaveAcesso: string }),
    postEvento: (chave, gz) => request('POST', PATHS.eventos(chave), { [BODY_EVENTO]: gz }, (_s, p) => p),
  };
}
