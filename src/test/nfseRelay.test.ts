// @vitest-environment node
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_HOSTS,
  GOV_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_RESPONSE_BYTES,
  RelayResponseTooLargeError,
  RelayTimeoutError,
  handleRelay,
  readRawBody,
  type RelayRequestFn,
  type RelayUpstreamRequest,
} from '../../api/_lib/nfseRelayCore.js';

const SECRET = 'relay-secret-for-tests';
const NOW = 1_800_000_000_000;
const CERT = '-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEbXl0ZXN0Y2VydGlmaWNhdGVmb3J0ZXN0cw==\n-----END CERTIFICATE-----';
const KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----';

const sign = (ts: string, raw: string | Buffer, secret = SECRET) =>
  createHmac('sha256', secret).update(`${ts}.`).update(raw).digest('hex');

type Req = { url: string; method: string; body?: string; certPem?: string; keyPem?: string; timeoutMs?: number };
const pedido = (o: Partial<Req> = {}): Req => ({
  url: 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse',
  method: 'POST',
  body: '{"dpsXmlGZipB64":"GZ"}',
  certPem: CERT,
  keyPem: KEY,
  ...o,
});

function okUpstream(res: Partial<{ status: number; headers: Record<string, string | string[]>; body: string }> = {}) {
  const calls: RelayUpstreamRequest[] = [];
  const request: RelayRequestFn = async (r) => {
    calls.push(r);
    return { status: res.status ?? 201, headers: res.headers ?? { 'content-type': 'application/json' }, body: res.body ?? '{"chaveAcesso":"K"}' };
  };
  return { calls, request };
}

async function run(
  body: unknown,
  o: { ts?: string; sig?: string | null; secret?: string | null; request?: RelayRequestFn; method?: string; raw?: Buffer } = {},
) {
  const raw = o.raw ?? Buffer.from(JSON.stringify(body));
  const ts = o.ts ?? String(Math.floor(NOW / 1000));
  const headers: Record<string, string> = { 'x-nfse-ts': ts };
  if (o.sig !== null) headers['x-nfse-sig'] = o.sig ?? sign(ts, raw);
  const up = okUpstream();
  return await handleRelay({
    method: o.method ?? 'POST',
    headers,
    rawBody: raw,
    secret: o.secret === null ? undefined : (o.secret ?? SECRET),
    nowMs: NOW,
    request: o.request ?? up.request,
  });
}

let logged: string[] = [];
const names = ['log', 'error', 'warn', 'info', 'debug'] as const;
beforeEach(() => {
  logged = [];
  for (const n of names) vi.spyOn(console, n).mockImplementation((...a: unknown[]) => { logged.push(`${n}:${a.map(String).join(' ')}`); });
});
afterEach(() => vi.restoreAllMocks());

describe('nfse-relay: autenticação', () => {
  it('assinatura válida passa e chama o governo', async () => {
    const up = okUpstream();
    const r = await run(pedido(), { request: up.request });
    expect(r.status).toBe(200);
    expect(up.calls).toHaveLength(1);
  });

  it('assinatura errada, ausente, malformada, ts fora de 60 s ou inválido -> 401 idêntico, nada enviado', async () => {
    const up = okUpstream();
    const ts = String(Math.floor(NOW / 1000));
    const casos = [
      { sig: sign(ts, 'outro corpo') },
      { sig: null },
      { sig: 'zz' },
      { sig: sign(ts, Buffer.from(JSON.stringify(pedido())), 'outro-segredo') },
      { ts: String(Math.floor(NOW / 1000) - 61) },
      { ts: String(Math.floor(NOW / 1000) + 61) },
      { ts: 'abc' },
      { ts: '' },
    ];
    const outs: Awaited<ReturnType<typeof run>>[] = [];
    for (const c of casos) outs.push(await run(pedido(), { ...c, request: up.request }));
    for (const o of outs) expect(o).toEqual({ status: 401, body: { code: 'unauthorized' } });
    expect(up.calls).toHaveLength(0);
  });

  it('ts dentro da janela (±60 s) é aceito', async () => {
    for (const d of [-60, 60]) {
      const r = await run(pedido(), { ts: String(Math.floor(NOW / 1000) + d) });
      expect(r.status).toBe(200);
    }
  });

  it('segredo ausente no ambiente -> 500 not_configured', async () => {
    const up = okUpstream();
    const r = await run(pedido(), { secret: null, request: up.request });
    expect(r).toEqual({ status: 500, body: { code: 'not_configured' } });
    expect(up.calls).toHaveLength(0);
  });

  it('método diferente de POST -> 405', async () => {
    const r = await run(pedido(), { method: 'GET' });
    expect(r.status).toBe(405);
  });
});

describe('nfse-relay: validação do pedido', () => {
  it('corpo > 1 MiB -> 413 (antes de qualquer chamada)', async () => {
    const up = okUpstream();
    const raw = Buffer.alloc(MAX_BODY_BYTES + 1, 0x61);
    const r = await run(undefined, { raw, request: up.request });
    expect(r).toEqual({ status: 413, body: { code: 'too_large' } });
    expect(up.calls).toHaveLength(0);
  });

  it('host fora da lista, http, porta, IP, credenciais -> 400 bad_request', async () => {
    const up = okUpstream();
    const urls = [
      'https://sefin.nfse.gov.br.evil.com/SefinNacional/nfse',
      'https://evil.com/?h=sefin.nfse.gov.br',
      'http://sefin.nfse.gov.br/SefinNacional/nfse',
      'https://sefin.nfse.gov.br:8443/SefinNacional/nfse',
      'https://189.9.0.1/SefinNacional/nfse',
      'https://sefin.nfse.gov.br./SefinNacional/nfse',
      'https://user:pw@sefin.nfse.gov.br/SefinNacional/nfse',
      'https://x.sefin.nfse.gov.br/SefinNacional/nfse',
      'nao é url',
    ];
    for (const url of urls) {
      const r = await run(pedido({ url }), { request: up.request });
      expect(r, url).toEqual({ status: 400, body: { code: 'bad_request' } });
    }
    expect(up.calls).toHaveLength(0);
  });

  it('todos os hosts permitidos passam (porta 443 explícita também)', async () => {
    expect([...ALLOWED_HOSTS].sort()).toEqual([
      'adn.nfse.gov.br', 'adn.producaorestrita.nfse.gov.br', 'sefin.nfse.gov.br', 'sefin.producaorestrita.nfse.gov.br',
    ]);
    for (const h of ALLOWED_HOSTS) {
      expect((await run(pedido({ url: `https://${h}/x` }))).status).toBe(200);
    }
    expect((await run(pedido({ url: 'https://sefin.nfse.gov.br:443/x' }))).status).toBe(200);
  });

  it('JSON inválido, método/cert/key/body/timeout inválidos -> 400', async () => {
    const ts = String(Math.floor(NOW / 1000));
    const raw = Buffer.from('{nao json');
    expect((await run(undefined, { raw, sig: sign(ts, raw) })).status).toBe(400);
    const ruins: Partial<Req>[] = [
      { method: 'PUT' }, { method: 'DELETE' }, { certPem: '' }, { keyPem: undefined },
      { body: 123 as unknown as string }, { timeoutMs: -1 }, { timeoutMs: 'x' as unknown as number },
      { method: 'GET', body: 'x' },
    ];
    for (const b of ruins) expect((await run(pedido(b))).status, JSON.stringify(b)).toBe(400);
    expect((await run([1, 2])).status).toBe(400);
  });
});

describe('nfse-relay: chamada ao governo', () => {
  it('request recebe cert/key, método, URL, corpo, cabeçalhos e timeout ≤ 25 s', async () => {
    const up = okUpstream();
    await run(pedido({ timeoutMs: 999_999 }), { request: up.request });
    const c = up.calls[0];
    expect(c.url).toBe('https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse');
    expect(c.method).toBe('POST');
    expect(c.cert).toBe(CERT);
    expect(c.key).toBe(KEY);
    expect(c.body).toBe('{"dpsXmlGZipB64":"GZ"}');
    expect(c.headers['Content-Type']).toBe('application/json');
    expect(c.headers.Accept).toBe('application/json');
    expect(c.timeoutMs).toBe(GOV_TIMEOUT_MS);
    expect(GOV_TIMEOUT_MS).toBe(25_000);
    expect(c.maxResponseBytes).toBe(MAX_RESPONSE_BYTES);

    const up2 = okUpstream();
    await run(pedido({ timeoutMs: 5000 }), { request: up2.request });
    expect(up2.calls[0].timeoutMs).toBe(5000);
    const up3 = okUpstream();
    await run(pedido({ timeoutMs: undefined }), { request: up3.request });
    expect(up3.calls[0].timeoutMs).toBe(25_000);
  });

  it('GET/HEAD sem corpo não mandam Content-Type', async () => {
    for (const method of ['GET', 'HEAD']) {
      const up = okUpstream();
      await run(pedido({ method, body: undefined }), { request: up.request });
      expect(up.calls[0].method).toBe(method);
      expect(up.calls[0].body).toBeUndefined();
      expect(up.calls[0].headers['Content-Type']).toBeUndefined();
    }
  });

  it('3xx é devolvido como status e não é seguido', async () => {
    const up = okUpstream({ status: 302, headers: { location: 'https://evil.com/' }, body: '' });
    const r = await run(pedido(), { request: up.request });
    expect(up.calls).toHaveLength(1);
    expect(r).toEqual({ status: 200, body: { status: 302, headers: {}, body: '' } });
  });

  it('resposta mapeada só com retry-after/content-type', async () => {
    const up = okUpstream({
      status: 503,
      headers: { 'retry-after': '30', 'content-type': 'application/json', 'set-cookie': ['a=b'], server: 'IIS', 'x-outro': 'y' },
      body: '{"erros":[]}',
    });
    const r = await run(pedido(), { request: up.request });
    expect(r).toEqual({
      status: 200,
      body: { status: 503, headers: { 'retry-after': '30', 'content-type': 'application/json' }, body: '{"erros":[]}' },
    });
  });

  it('timeout -> {error:"timeout"}', async () => {
    const request: RelayRequestFn = async () => { throw new RelayTimeoutError(); };
    const r = await run(pedido(), { request });
    expect(r.status).toBe(200);
    expect(r.body.error).toBe('timeout');
  });

  it('erro de rede -> {error:"network", detail} saneado (sem PEM/base64, ≤ 300)', async () => {
    const longB64 = 'A'.repeat(80);
    const request: RelayRequestFn = async () => {
      const e = new Error(`socket hang up ${KEY} ${longB64} ${'x'.repeat(500)}`);
      (e as { cause?: unknown }).cause = { message: `cause ${CERT}` };
      throw e;
    };
    const r = await run(pedido(), { request });
    expect(r.status).toBe(200);
    expect(r.body.error).toBe('network');
    const d = String(r.body.detail);
    expect(d.startsWith('Error: socket hang up')).toBe(true);
    expect(d).not.toContain('BEGIN');
    expect(d).not.toContain('MIIEvQ');
    expect(d).not.toContain(longB64);
    expect(d.length).toBeLessThanOrEqual(300);
  });

  it('resposta > 5 MiB -> response_too_large (erro do transporte ou corpo grande)', async () => {
    const a: RelayRequestFn = async () => { throw new RelayResponseTooLargeError(); };
    expect((await run(pedido(), { request: a })).body).toEqual({ error: 'response_too_large' });
    const b = okUpstream({ status: 200, body: 'x'.repeat(MAX_RESPONSE_BYTES + 1) });
    expect((await run(pedido(), { request: b.request })).body).toEqual({ error: 'response_too_large' });
  });

  it('nada é logado além de console.error("nfse-relay", stage fixo)', async () => {
    const segredo = 'SEGREDO_RESP';
    await run(pedido({ url: 'https://sefin.nfse.gov.br/x?q=QUERY_SECRETA' }), { request: okUpstream({ body: segredo }).request });
    await run(pedido({ url: 'https://sefin.nfse.gov.br/x?q=QUERY_SECRETA' }), {
      request: async () => { throw new Error(`boom ${KEY} QUERY_SECRETA`); },
    });
    await run(pedido(), { request: async () => { throw new RelayTimeoutError(); } });
    await run(pedido({ url: 'https://evil.com/?q=QUERY_SECRETA' }));
    await run(pedido(), { sig: 'ruim' });
    await run(pedido(), { secret: null });
    for (const l of logged) expect(l).toMatch(/^error:nfse-relay [a-z_]+$/);
    const all = logged.join('\n');
    for (const s of ['BEGIN', 'MIIE', segredo, 'QUERY_SECRETA', 'boom', 'dpsXmlGZipB64', SECRET]) expect(all).not.toContain(s);
  });
});

describe('nfse-relay: leitura do corpo bruto', () => {
  it('lê o stream quando ainda não foi consumido', async () => {
    const req = Readable.from([Buffer.from('ab'), Buffer.from('cd')]);
    expect((await readRawBody(req as never, 10)).toString()).toBe('abcd');
  });

  it('para ao passar do limite (devolve > limite para gerar 413)', async () => {
    const req = Readable.from([Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)]);
    const b = await readRawBody(req as never, 10);
    expect(b.length).toBeGreaterThan(10);
  });

  it('usa req.body Buffer/string quando a Vercel já consumiu o stream', async () => {
    const consumed = { readableEnded: true, body: Buffer.from('xyz') };
    expect((await readRawBody(consumed as never, 10)).toString()).toBe('xyz');
    const str = { readableEnded: true, body: 'abc' };
    expect((await readRawBody(str as never, 10)).toString()).toBe('abc');
    const parsed = { readableEnded: true, body: { a: 1 } };
    expect((await readRawBody(parsed as never, 10)).length).toBe(0);
  });
});

describe('nfse-relay: handler da Vercel', () => {
  it('sem NFSE_RELAY_SECRET -> 500 not_configured em JSON, no-store', async () => {
    const { default: handler } = await import('../../api/nfse-relay.js');
    const prev = process.env.NFSE_RELAY_SECRET;
    delete process.env.NFSE_RELAY_SECRET;
    try {
      const req = Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST', headers: {} });
      const hdrs: Record<string, string> = {};
      let sent = '';
      const res = { statusCode: 0, setHeader: (k: string, v: string) => { hdrs[k] = v; }, end: (c?: string) => { sent = c ?? ''; } };
      await handler(req as never, res);
      expect(res.statusCode).toBe(500);
      expect(JSON.parse(sent)).toEqual({ code: 'not_configured' });
      expect(hdrs['Content-Type']).toBe('application/json');
      expect(hdrs['Cache-Control']).toBe('no-store');
    } finally {
      if (prev !== undefined) process.env.NFSE_RELAY_SECRET = prev;
    }
  });

  it('pedido assinado com host proibido -> 400 (lê o corpo bruto do stream)', async () => {
    const { default: handler } = await import('../../api/nfse-relay.js');
    const prev = process.env.NFSE_RELAY_SECRET;
    process.env.NFSE_RELAY_SECRET = SECRET;
    try {
      const raw = Buffer.from(JSON.stringify(pedido({ url: 'https://evil.com/' })));
      const ts = String(Math.floor(Date.now() / 1000));
      const req = Object.assign(Readable.from([raw]), { method: 'POST', headers: { 'x-nfse-ts': ts, 'x-nfse-sig': sign(ts, raw) } });
      let sent = '';
      const res = { statusCode: 0, setHeader: () => undefined, end: (c?: string) => { sent = c ?? ''; } };
      await handler(req as never, res);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(sent)).toEqual({ code: 'bad_request' });
    } finally {
      if (prev === undefined) delete process.env.NFSE_RELAY_SECRET; else process.env.NFSE_RELAY_SECRET = prev;
    }
  });
});
