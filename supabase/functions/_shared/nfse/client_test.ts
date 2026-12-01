import { assert, assertEquals } from '@std/assert';
import { baseUrl, createNfseClient } from './client.ts';

type Call = { url: string; init?: RequestInit };
function fake(res: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(res());
  }) as typeof fetch;
  return { calls, fetchImpl };
}
const mk = (fetchImpl: typeof fetch, env: 'test' | 'production' = 'test') =>
  createNfseClient({ env, certPem: 'CERT', keyPem: 'KEY', fetchImpl });
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

Deno.test('baseUrl por ambiente', () => {
  assertEquals(baseUrl('test'), 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional');
  assertEquals(baseUrl('production'), 'https://sefin.nfse.gov.br/SefinNacional');
});

Deno.test('postDps 200 -> ok, URL de produção restrita, corpo correto', async () => {
  const { calls, fetchImpl } = fake(() => json({ chaveAcesso: 'K1' }, 200));
  const r = await mk(fetchImpl).postDps('GZ');
  assert(r.ok);
  if (r.ok) assertEquals(r.data.chaveAcesso, 'K1');
  assert(calls[0].url.startsWith('https://sefin.producaorestrita.nfse.gov.br/SefinNacional'));
  assertEquals(calls[0].url.endsWith('/nfse'), true);
  assertEquals(calls[0].init?.method, 'POST');
  assertEquals(JSON.parse(String(calls[0].init?.body)), { dpsXmlGZipB64: 'GZ' });
});

Deno.test('postEvento usa o campo de evento', async () => {
  const { calls, fetchImpl } = fake(() => json({}));
  await mk(fetchImpl, 'production').postEvento('CH', 'GZ');
  assertEquals(calls[0].url, 'https://sefin.nfse.gov.br/SefinNacional/nfse/CH/eventos');
  assertEquals(JSON.parse(String(calls[0].init?.body)), { pedidoRegistroEventoXmlGZipB64: 'GZ' });
});

Deno.test('getConvenio / getDps / headDps', async () => {
  const a = fake(() => json({ x: 1 }));
  await mk(a.fetchImpl).getConvenio('5002704');
  assertEquals(a.calls[0].url, 'https://adn.producaorestrita.nfse.gov.br/parametrizacao/5002704/convenio');
  const b = fake(() => json({ chaveAcesso: 'K' }));
  const g = await mk(b.fetchImpl).getDps('D1');
  assert(g.ok && g.data.chaveAcesso === 'K');
  assert(b.calls[0].url.endsWith('/dps/D1'));
  const c = fake(() => new Response(null, { status: 200 }));
  const h = await mk(c.fetchImpl).headDps('D1');
  assert(h.ok && h.data.exists === true);
  assertEquals(c.calls[0].init?.method, 'HEAD');
  const d = fake(() => new Response(null, { status: 404 }));
  const h2 = await mk(d.fetchImpl).headDps('D1');
  assert(h2.ok && h2.data.exists === false);
});

Deno.test('400 com erros -> rejected com códigos', async () => {
  const { fetchImpl } = fake(() => json({ erros: [{ Codigo: 'E1200', Descricao: 'cert' }] }, 400));
  const r = await mk(fetchImpl).postDps('GZ');
  assert(!r.ok);
  if (!r.ok) {
    assertEquals(r.kind, 'rejected');
    assertEquals(r.status, 400);
    assertEquals(r.codes, [{ code: 'E1200', message: 'cert' }]);
  }
});

Deno.test('400 com corpo ilegível -> rejected HTTP_400', async () => {
  const { fetchImpl } = fake(() => new Response('<html>', { status: 400 }));
  const r = await mk(fetchImpl).postDps('GZ');
  assert(!r.ok);
  if (!r.ok) assertEquals(r.codes.map((c) => c.code), ['HTTP_400']);
});

Deno.test('401/403 -> auth', async () => {
  for (const s of [401, 403]) {
    const { fetchImpl } = fake(() => new Response('', { status: s }));
    const r = await mk(fetchImpl).postDps('GZ');
    assert(!r.ok);
    if (!r.ok) assertEquals(r.kind, 'auth');
  }
});

Deno.test('502/504 -> uncertain; 503 -> unavailable', async () => {
  for (const [s, k] of [[502, 'uncertain'], [504, 'uncertain'], [503, 'unavailable']] as const) {
    const { fetchImpl } = fake(() => new Response('', { status: s }));
    const r = await mk(fetchImpl).postDps('GZ');
    assert(!r.ok);
    if (!r.ok) assertEquals(r.kind, k);
  }
});

Deno.test('500 com erros -> rejected; 500 ilegível -> uncertain HTTP_500', async () => {
  const a = fake(() => json({ erros: [{ Codigo: 'E9', Descricao: 'x' }] }, 500));
  const r = await mk(a.fetchImpl).postDps('GZ');
  assert(!r.ok);
  if (!r.ok) { assertEquals(r.kind, 'rejected'); assertEquals(r.codes, [{ code: 'E9', message: 'x' }]); }
  const b = fake(() => new Response('boom', { status: 500 }));
  const r2 = await mk(b.fetchImpl).postDps('GZ');
  assert(!r2.ok);
  if (!r2.ok) { assertEquals(r2.kind, 'uncertain'); assertEquals(r2.codes, [{ code: 'HTTP_500', message: '' }]); }
});

Deno.test('falha ao criar cliente mTLS -> client_config CLIENT_CONFIG sem vazar erro (nada enviado)', async () => {
  const c = createNfseClient({
    env: 'test', certPem: 'CERT', keyPem: 'KEY',
    createHttpClientImpl: () => { throw new Error('PEM-SECRET-CONTEXT'); },
  });
  const r = await c.postDps('GZ');
  assert(!r.ok);
  if (!r.ok) {
    assertEquals(r.kind, 'client_config');
    assertEquals(r.status, 0);
    assertEquals(r.codes, [{ code: 'CLIENT_CONFIG', message: '' }]);
    assertEquals(r.meta, { httpStatus: 0, responseKeys: [] });
  }
  assert(!JSON.stringify(r).includes('PEM-SECRET'));
});

Deno.test('meta: http status e só os NOMES das chaves de topo da resposta (nunca valores)', async () => {
  const a = fake(() => json({ chaveAcesso: 'VALOR-SECRETO', nfseXmlGZipB64: 'GZ-SECRETO', dataHoraProcessamento: 'x' }, 201));
  const r = await mk(a.fetchImpl).postDps('GZ');
  assertEquals(r.meta, { httpStatus: 201, responseKeys: ['chaveAcesso', 'nfseXmlGZipB64', 'dataHoraProcessamento'] });
  assert(!JSON.stringify(r.meta).includes('SECRETO'));
  const b = fake(() => json({ erros: [{ Codigo: 'E1', Descricao: 'd' }] }, 400));
  const r2 = await mk(b.fetchImpl).postDps('GZ');
  assertEquals(r2.meta, { httpStatus: 400, responseKeys: ['erros'] });
  const c = fake(() => new Response('<html>', { status: 502 }));
  assertEquals((await mk(c.fetchImpl).postDps('GZ')).meta, { httpStatus: 502, responseKeys: [] });
  const d = fake(() => json([{ a: 1 }]));
  assertEquals((await mk(d.fetchImpl).getConvenio('1')).meta, { httpStatus: 200, responseKeys: [] });
  // nome de chave estranho (não parece identificador) é descartado
  const e = fake(() => json({ ok: 1, 'valor com espaço e 123.456.789-09': 2 }));
  assertEquals((await mk(e.fetchImpl).getConvenio('1')).meta, { httpStatus: 200, responseKeys: ['ok'] });
  const f = fake(() => new Response(null, { status: 404 }));
  assertEquals((await mk(f.fetchImpl).headDps('D')).meta, { httpStatus: 404, responseKeys: [] });
  const g = (() => Promise.reject(new TypeError('x'))) as typeof fetch;
  assertEquals((await mk(g).postDps('GZ')).meta, { httpStatus: 0, responseKeys: [], netError: 'TypeError: x' });
});

Deno.test('AbortError / TimeoutError -> timeout', async () => {
  for (const name of ['AbortError', 'TimeoutError']) {
    const fetchImpl = (() => Promise.reject(new DOMException('t', name))) as typeof fetch;
    const r = await mk(fetchImpl).postDps('GZ');
    assert(!r.ok);
    if (!r.ok) assertEquals(r.kind, 'timeout');
  }
});

Deno.test('TypeError -> network', async () => {
  const fetchImpl = (() => Promise.reject(new TypeError('conn'))) as typeof fetch;
  const r = await mk(fetchImpl).postDps('GZ');
  assert(!r.ok);
  if (!r.ok) assertEquals(r.kind, 'network');
});

Deno.test('passa signal de timeout', async () => {
  const { calls, fetchImpl } = fake(() => json({}));
  await mk(fetchImpl).getConvenio('1');
  assert(calls[0].init?.signal instanceof AbortSignal);
});

Deno.test('nenhum console.* recebe corpo, PEM ou cabeçalhos', async () => {
  const names = ['log', 'error', 'warn', 'info', 'debug'] as const;
  const seen: string[] = [];
  const orig = names.map((n) => console[n]);
  names.forEach((n) => { console[n] = (...a: unknown[]) => { seen.push(a.map(String).join(' ')); }; });
  try {
    const ok = fake(() => json({ chaveAcesso: 'SEGREDO_RESP' }));
    await mk(ok.fetchImpl).postDps('dpsXmlGZipB64-SECRET');
    const bad = fake(() => json({ erros: [{ Codigo: 'E1', Descricao: 'SEGREDO_RESP' }] }, 400));
    await mk(bad.fetchImpl).postDps('dpsXmlGZipB64-SECRET');
    const net = (() => Promise.reject(new TypeError('x'))) as typeof fetch;
    await mk(net).postDps('dpsXmlGZipB64-SECRET');
  } finally {
    names.forEach((n, i) => { console[n] = orig[i]; });
  }
  const all = seen.join('\n');
  for (const s of ['dpsXmlGZipB64', 'SECRET', 'SEGREDO_RESP', 'CERT', 'KEY']) assert(!all.includes(s), s);
});

Deno.test('429/503 -> unavailable com Retry-After', async () => {
  const run = async (s: number, h?: string) => {
    const { fetchImpl } = fake(() => new Response('', { status: s, headers: h ? { 'Retry-After': h } : {} }));
    return await mk(fetchImpl).postDps('GZ');
  };
  const a = await run(429);
  assert(!a.ok);
  if (!a.ok) { assertEquals(a.kind, 'unavailable'); assertEquals(a.status, 429); assertEquals('retryAfterSeconds' in a, false); }
  const b = await run(429, '120');
  assert(!b.ok);
  if (!b.ok) { assertEquals(b.kind, 'unavailable'); assertEquals(b.retryAfterSeconds, 120); }
  const c = await run(503, '30');
  assert(!c.ok);
  if (!c.ok) { assertEquals(c.kind, 'unavailable'); assertEquals(c.retryAfterSeconds, 30); }
  const d = await run(429, new Date(Date.now() + 60_000).toUTCString());
  assert(!d.ok);
  if (!d.ok) assert((d.retryAfterSeconds ?? -1) >= 55 && d.retryAfterSeconds! <= 60);
  const e = await run(429, 'lixo');
  assert(!e.ok);
  if (!e.ok) assertEquals('retryAfterSeconds' in e, false);
  const f = await run(401);
  assert(!f.ok);
  if (!f.ok) assertEquals(f.kind, 'auth');
  const g = await run(400);
  assert(!g.ok);
  if (!g.ok) assertEquals(g.kind, 'rejected');
});

Deno.test('convênio em produção usa o host ADN de produção', async () => {
  const a = fake(() => json({}));
  await mk(a.fetchImpl, 'production').getConvenio('2914901');
  assertEquals(a.calls[0].url, 'https://adn.nfse.gov.br/parametrizacao/2914901/convenio');
});

Deno.test('erro de rede: meta.netError traz nome e motivo, sem PEM nem base64 longo', async () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----';
  const longB64 = 'A'.repeat(80);
  const fetchImpl = (() => {
    const err = new TypeError(`error sending request: client error (Connect): received fatal alert: HandshakeFailure ${pem} ${longB64}`);
    return Promise.reject(err);
  }) as unknown as typeof fetch;
  const r = await createNfseClient({ env: 'test', certPem: 'C', keyPem: 'K', fetchImpl }).getConvenio('1');
  assertEquals(r.ok, false);
  const ne = (r as { meta?: { netError?: string } }).meta?.netError ?? '';
  assert(ne.startsWith('TypeError: error sending request'), ne);
  assert(ne.includes('HandshakeFailure'), ne);
  assert(!ne.includes('BEGIN'), ne);
  assert(!ne.includes('MIIEvQ'), ne);
  assert(!ne.includes(longB64), ne);
  assert(ne.length <= 300, String(ne.length));
});

Deno.test('cliente mTLS força HTTP/1.1 (a Sefin/IIS recusa HTTP/2 com certificado de cliente)', async () => {
  let seenOpts: Record<string, unknown> | undefined;
  const client = createNfseClient({
    env: 'test', certPem: 'CERT', keyPem: 'KEY',
    createHttpClientImpl: (o: Record<string, unknown>) => {
      seenOpts = o;
      return { close() {} };
    },
  } as unknown as Parameters<typeof createNfseClient>[0]);
  // fetch real não é chamado com sucesso aqui (cliente falso); só importa o que foi passado ao criar o cliente
  await client.headDps('DPS' + '1'.repeat(42)).catch(() => {});
  assertEquals(seenOpts?.http2, false);
  assertEquals(seenOpts?.http1, true);
  assertEquals(seenOpts?.cert, 'CERT');
  assertEquals(seenOpts?.key, 'KEY');
});
