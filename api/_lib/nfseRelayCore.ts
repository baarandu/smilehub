/**
 * Núcleo do relé mTLS da NFS-e (lógica pura, testável; o handler da Vercel fica em api/nfse-relay.ts).
 *
 * Por quê: a Sefin (IIS) pede o certificado do cliente por renegociação TLS, que o rustls do Deno
 * (edge functions da Supabase) não suporta. O Node (OpenSSL) suporta. Toda a lógica continua na
 * Supabase; aqui só se faz o transporte HTTPS com certificado de cliente.
 *
 * Modelo de segurança (decisão do usuário):
 * - A edge function decifra a chave A1 e envia `certPem` + `keyPem` no corpo de um POST HTTPS,
 *   autenticado por HMAC-SHA256 (`x-nfse-sig` sobre `${x-nfse-ts}.${corpo bruto}`, janela de 60 s,
 *   comparação em tempo constante) com o segredo NFSE_RELAY_SECRET.
 * - O relé usa cert/chave só em memória, para UMA chamada (agente HTTPS próprio, sem pool), e descarta.
 *   Não há segunda camada de cifra: seria mais um segredo a guardar na Vercel.
 * - Só fala com os hosts do governo da lista fechada abaixo, em https e porta padrão; nunca segue 3xx.
 * - Logs: nenhum corpo, chave, URL ou mensagem de exceção; no máximo console.error('nfse-relay', stage).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { request as httpsRequest, Agent } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'sefin.producaorestrita.nfse.gov.br',
  'sefin.nfse.gov.br',
  'adn.producaorestrita.nfse.gov.br',
  'adn.nfse.gov.br',
]);
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const GOV_TIMEOUT_MS = 25_000;
export const SIG_WINDOW_S = 60;

const METHODS = new Set(['GET', 'HEAD', 'POST']);

export type RelayUpstreamRequest = {
  url: string;
  method: 'GET' | 'HEAD' | 'POST';
  headers: Record<string, string>;
  body?: string;
  cert: string;
  key: string;
  timeoutMs: number;
  maxResponseBytes: number;
};
export type RelayUpstreamResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};
export type RelayRequestFn = (r: RelayUpstreamRequest) => Promise<RelayUpstreamResponse>;

export class RelayTimeoutError extends Error {
  constructor() { super('upstream timeout'); this.name = 'TimeoutError'; }
}
export class RelayResponseTooLargeError extends Error {
  constructor() { super('upstream response too large'); this.name = 'ResponseTooLargeError'; }
}

export type RelayInput = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  secret?: string;
  nowMs?: number;
  request: RelayRequestFn;
};
export type RelayOutput = { status: number; body: Record<string, unknown> };

type Stage = 'not_configured' | 'unauthorized' | 'timeout' | 'network' | 'response_too_large';
function logStage(stage: Stage): void {
  console.error('nfse-relay', stage);
}

/** Mesmo saneamento do safeNetError de supabase/functions/_shared/nfse/client.ts (manter em sincronia). */
export function safeNetError(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { message?: string } };
  let msg = `${err?.name ?? 'Error'}: ${err?.message ?? String(e)}`;
  if (err?.cause?.message) msg += ` | cause: ${err.cause.message}`;
  msg = msg
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[pem]')
    .replace(/-----BEGIN[\s\S]*/g, '[pem]')
    .replace(/[A-Za-z0-9+/=]{40,}/g, '[b64]');
  return msg.slice(0, 300);
}

function header(h: RelayInput['headers'], name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

function validSignature(secret: string, tsHeader: string | undefined, sigHeader: string | undefined, raw: Buffer, nowMs: number): boolean {
  const expected = createHmac('sha256', secret).update(`${tsHeader ?? ''}.`).update(raw).digest();
  const sigOk = typeof sigHeader === 'string' && /^[0-9a-fA-F]{64}$/.test(sigHeader);
  // Sempre compara (tempo constante), mesmo com assinatura ausente/malformada.
  const given = sigOk ? Buffer.from(sigHeader, 'hex') : Buffer.alloc(expected.length);
  const equal = timingSafeEqual(expected, given);
  const tsOk = typeof tsHeader === 'string' && /^\d{1,12}$/.test(tsHeader)
    && Math.abs(Math.floor(nowMs / 1000) - Number(tsHeader)) <= SIG_WINDOW_S;
  return sigOk && equal && tsOk;
}

type Parsed = { url: string; method: 'GET' | 'HEAD' | 'POST'; body?: string; certPem: string; keyPem: string; timeoutMs: number };

function parsePedido(raw: Buffer): Parsed | null {
  let p: unknown;
  try { p = JSON.parse(raw.toString('utf8')); } catch { return null; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const o = p as Record<string, unknown>;
  if (typeof o.url !== 'string' || typeof o.method !== 'string' || !METHODS.has(o.method)) return null;
  if (typeof o.certPem !== 'string' || !o.certPem || typeof o.keyPem !== 'string' || !o.keyPem) return null;
  if (o.body !== undefined && typeof o.body !== 'string') return null;
  if (o.body !== undefined && o.method !== 'POST') return null;
  let timeoutMs = GOV_TIMEOUT_MS;
  if (o.timeoutMs !== undefined) {
    if (typeof o.timeoutMs !== 'number' || !Number.isFinite(o.timeoutMs) || o.timeoutMs <= 0) return null;
    timeoutMs = Math.min(Math.floor(o.timeoutMs) || 1, GOV_TIMEOUT_MS);
  }
  let u: URL;
  try { u = new URL(o.url); } catch { return null; }
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname) || u.port !== '' || u.username || u.password) return null;
  return { url: u.toString(), method: o.method as Parsed['method'], body: o.body as string | undefined, certPem: o.certPem, keyPem: o.keyPem, timeoutMs };
}

function pickHeaders(h: RelayUpstreamResponse['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['retry-after', 'content-type']) {
    const v = h[name];
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s === 'string') out[name] = s;
  }
  return out;
}

export async function handleRelay(input: RelayInput): Promise<RelayOutput> {
  if (!input.secret) {
    logStage('not_configured');
    return { status: 500, body: { code: 'not_configured' } };
  }
  if ((input.method ?? '').toUpperCase() !== 'POST') return { status: 405, body: { code: 'method_not_allowed' } };
  if (input.rawBody.length > MAX_BODY_BYTES) return { status: 413, body: { code: 'too_large' } };
  const ok = validSignature(
    input.secret, header(input.headers, 'x-nfse-ts'), header(input.headers, 'x-nfse-sig'), input.rawBody, input.nowMs ?? Date.now(),
  );
  if (!ok) {
    logStage('unauthorized');
    return { status: 401, body: { code: 'unauthorized' } };
  }
  const p = parsePedido(input.rawBody);
  if (!p) return { status: 400, body: { code: 'bad_request' } };

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (p.body !== undefined) headers['Content-Type'] = 'application/json';
  let res: RelayUpstreamResponse;
  try {
    res = await input.request({
      url: p.url, method: p.method, headers, body: p.body, cert: p.certPem, key: p.keyPem,
      timeoutMs: p.timeoutMs, maxResponseBytes: MAX_RESPONSE_BYTES,
    });
  } catch (e) {
    if (e instanceof RelayResponseTooLargeError) {
      logStage('response_too_large');
      return { status: 200, body: { error: 'response_too_large' } };
    }
    const name = (e as { name?: string; code?: string })?.name;
    if (e instanceof RelayTimeoutError || name === 'TimeoutError' || name === 'AbortError') {
      logStage('timeout');
      return { status: 200, body: { error: 'timeout', detail: safeNetError(e) } };
    }
    logStage('network');
    return { status: 200, body: { error: 'network', detail: safeNetError(e) } };
  }
  const body = typeof res.body === 'string' ? res.body : '';
  if (Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) {
    logStage('response_too_large');
    return { status: 200, body: { error: 'response_too_large' } };
  }
  return { status: 200, body: { status: res.status, headers: pickHeaders(res.headers), body } };
}

type RawReq = NodeJS.ReadableStream & { readableEnded?: boolean; body?: unknown };

/**
 * Corpo bruto do pedido (necessário para o HMAC). Se o stream ainda não foi lido, lê até limit+1 bytes
 * (o excedente gera 413). Se os helpers da Vercel já o consumiram, usa req.body quando for Buffer/string;
 * corpo já convertido em objeto não serve para conferir a assinatura (vira buffer vazio -> 401). Por isso
 * a edge envia Content-Type: application/octet-stream.
 */
export async function readRawBody(req: RawReq, limit: number): Promise<Buffer> {
  if (req.readableEnded || typeof (req as { on?: unknown }).on !== 'function') {
    const b = req.body;
    if (Buffer.isBuffer(b)) return b;
    if (typeof b === 'string') return Buffer.from(b, 'utf8');
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer | string>) {
    const buf = typeof c === 'string' ? Buffer.from(c, 'utf8') : c;
    chunks.push(buf);
    n += buf.length;
    if (n > limit) break;
  }
  return Buffer.concat(chunks);
}

/**
 * Transporte real: node:https (HTTP/1.1, OpenSSL; aceita a renegociação pedida pelo IIS), agente
 * exclusivo desta chamada (cert/chave não ficam em pool), sem seguir redirecionamento, prazo total
 * timeoutMs e corpo de resposta limitado a maxResponseBytes.
 */
export const nodeHttpsRequest: RelayRequestFn = (r) =>
  new Promise<RelayUpstreamResponse>((resolve, reject) => {
    const u = new URL(r.url);
    const agent = new Agent({ keepAlive: false, maxSockets: 1 });
    let done = false;
    // eslint-disable-next-line prefer-const -- atribuído depois de criar o pedido (o callback usa req)
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
      agent.destroy();
    };
    const headers: Record<string, string> = { ...r.headers };
    if (r.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(r.body, 'utf8'));
    const req = httpsRequest({
      protocol: 'https:', hostname: u.hostname, port: 443, path: u.pathname + u.search, method: r.method,
      headers, cert: r.cert, key: r.key, agent, servername: u.hostname,
    }, (res) => {
      const chunks: Buffer[] = [];
      let n = 0;
      res.on('data', (c: Buffer) => {
        n += c.length;
        if (n > r.maxResponseBytes) {
          finish(() => reject(new RelayResponseTooLargeError()));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => finish(() => resolve({
        status: res.statusCode ?? 0, headers: res.headers as IncomingHttpHeaders, body: Buffer.concat(chunks).toString('utf8'),
      })));
      res.on('error', (e) => finish(() => reject(e)));
      res.on('close', () => finish(() => reject(new Error('upstream connection closed'))));
    });
    timer = setTimeout(() => {
      finish(() => reject(new RelayTimeoutError()));
      req.destroy();
    }, r.timeoutMs);
    req.on('error', (e) => finish(() => reject(e)));
    if (r.body !== undefined) req.write(r.body);
    req.end();
  });
