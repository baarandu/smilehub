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

// ---------------------------------------------------------------------------
// Transporte "relay" (Task 11): relé mTLS na Vercel (Node/OpenSSL), assinado com HMAC-SHA256.
// ---------------------------------------------------------------------------
const RELAY = { url: 'https://relay.example.test/api/nfse-relay', secret: 'RELAY-SECRET' };
const mkRelay = (fetchImpl: typeof fetch, env: 'test' | 'production' = 'test') =>
  createNfseClient({ env, certPem: 'CERT-PEM', keyPem: 'KEY-PEM', fetchImpl, relay: RELAY });
const relayOk = (status: number, body = '', headers: Record<string, string> = {}) =>
  json({ status, headers, body }, 200);

async function hmacHex(secret: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.test('relay: POST assinado (HMAC-SHA256 de `${ts}.${corpo}`) com url/método/corpo/cert/chave', async () => {
  const { calls, fetchImpl } = fake(() => relayOk(201, '{"chaveAcesso":"K1"}', { 'content-type': 'application/json' }));
  const r = await mkRelay(fetchImpl).postDps('GZ');
  assert(r.ok);
  if (r.ok) assertEquals(r.data.chaveAcesso, 'K1');
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, RELAY.url);
  assertEquals(calls[0].init?.method, 'POST');
  assert(calls[0].init?.signal instanceof AbortSignal);
  const h = new Headers(calls[0].init?.headers);
  const ts = h.get('x-nfse-ts')!;
  assert(/^\d+$/.test(ts));
  assert(Math.abs(Number(ts) - Math.floor(Date.now() / 1000)) <= 5);
  const raw = String(calls[0].init?.body);
  assertEquals(h.get('x-nfse-sig'), await hmacHex(RELAY.secret, `${ts}.${raw}`));
  assertEquals(h.get('content-type'), 'application/octet-stream');
  const sent = JSON.parse(raw);
  assertEquals(sent.url, 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse');
  assertEquals(sent.method, 'POST');
  assertEquals(JSON.parse(sent.body), { dpsXmlGZipB64: 'GZ' });
  assertEquals(sent.certPem, 'CERT-PEM');
  assertEquals(sent.keyPem, 'KEY-PEM');
});

Deno.test('relay: GET/HEAD sem corpo; convênio vai para o host ADN', async () => {
  const a = fake(() => relayOk(200, '{"x":1}'));
  const g = await mkRelay(a.fetchImpl).getConvenio('5002704');
  assert(g.ok);
  const sa = JSON.parse(String(a.calls[0].init?.body));
  assertEquals(sa.url, 'https://adn.producaorestrita.nfse.gov.br/parametrizacao/5002704/convenio');
  assertEquals(sa.method, 'GET');
  assertEquals('body' in sa, false);
  const b = fake(() => relayOk(404));
  const h = await mkRelay(b.fetchImpl).headDps('D1');
  assert(h.ok && h.data.exists === false);
  assertEquals(JSON.parse(String(b.calls[0].init?.body)).method, 'HEAD');
});

Deno.test('relay: mesmo mapeamento de status/corpo/retry-after/meta do transporte direto', async () => {
  const rej = await mkRelay(fake(() => relayOk(400, JSON.stringify({ erros: [{ Codigo: 'E1200', Descricao: 'cert' }] }))).fetchImpl).postDps('GZ');
  assert(!rej.ok);
  if (!rej.ok) {
    assertEquals(rej.kind, 'rejected');
    assertEquals(rej.status, 400);
    assertEquals(rej.codes, [{ code: 'E1200', message: 'cert' }]);
    assertEquals(rej.meta, { httpStatus: 400, responseKeys: ['erros'] });
  }
  const un = await mkRelay(fake(() => relayOk(503, '', { 'retry-after': '30' })).fetchImpl).postDps('GZ');
  assert(!un.ok);
  if (!un.ok) { assertEquals(un.kind, 'unavailable'); assertEquals(un.retryAfterSeconds, 30); }
  const au = await mkRelay(fake(() => relayOk(403)).fetchImpl).postDps('GZ');
  assert(!au.ok);
  if (!au.ok) assertEquals(au.kind, 'auth');
  const gw = await mkRelay(fake(() => relayOk(502, '<html>')).fetchImpl).postDps('GZ');
  assert(!gw.ok);
  if (!gw.ok) { assertEquals(gw.kind, 'uncertain'); assertEquals(gw.codes, [{ code: 'HTTP_502', message: '' }]); }
  const redir = await mkRelay(fake(() => relayOk(302)).fetchImpl).postDps('GZ');
  assert(!redir.ok);
  if (!redir.ok) assertEquals(redir.kind, 'rejected');
});

Deno.test('relay: {error:timeout} -> timeout; {error:network} -> network com netError=detail; too_large -> uncertain', async () => {
  const t = await mkRelay(fake(() => json({ error: 'timeout', detail: 'TimeoutError: upstream timeout' })).fetchImpl).postDps('GZ');
  assert(!t.ok);
  if (!t.ok) { assertEquals(t.kind, 'timeout'); assertEquals(t.status, 0); }
  const n = await mkRelay(fake(() => json({ error: 'network', detail: 'Error: socket hang up' })).fetchImpl).postDps('GZ');
  assert(!n.ok);
  if (!n.ok) {
    assertEquals(n.kind, 'network');
    assertEquals(n.status, 0);
    assertEquals(n.meta, { httpStatus: 0, responseKeys: [], netError: 'Error: socket hang up' });
  }
  const big = await mkRelay(fake(() => json({ error: 'response_too_large' })).fetchImpl).postDps('GZ');
  assert(!big.ok);
  if (!big.ok) { assertEquals(big.kind, 'uncertain'); assertEquals(big.status, 0); }
  // resposta 200 do relé com formato desconhecido: não dá para saber se o governo recebeu -> uncertain
  const odd = await mkRelay(fake(() => new Response('<html>', { status: 200 })).fetchImpl).postDps('GZ');
  assert(!odd.ok);
  if (!odd.ok) assertEquals(odd.kind, 'uncertain');
});

Deno.test('relay: recusas JSON do próprio relé -> client_config RELAY_<status> (nada foi ao governo)', async () => {
  const own: [number, string][] = [[401, 'unauthorized'], [400, 'bad_request'], [413, 'too_large'], [500, 'not_configured'], [405, 'method_not_allowed']];
  for (const [s, code] of own) {
    const r = await mkRelay(fake(() => json({ code }, s)).fetchImpl).postDps('GZ');
    assert(!r.ok);
    if (!r.ok) {
      assertEquals(r.kind, 'client_config');
      assertEquals(r.status, 0);
      assertEquals(r.codes.map((c) => c.code), [`RELAY_${s}`]);
      assertEquals(r.meta, { httpStatus: 0, responseKeys: [] });
    }
  }
});

Deno.test('relay: falha ao alcançar o relé -> network/timeout com netError saneado', async () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----';
  const n = await mkRelay((() => Promise.reject(new TypeError(`conn refused ${pem}`))) as typeof fetch).postDps('GZ');
  assert(!n.ok);
  if (!n.ok) {
    assertEquals(n.kind, 'network');
    const ne = n.meta?.netError ?? '';
    assert(ne.startsWith('TypeError: conn refused'), ne);
    assert(!ne.includes('BEGIN') && !ne.includes('MIIEvQ'), ne);
  }
  for (const name of ['AbortError', 'TimeoutError']) {
    const t = await mkRelay((() => Promise.reject(new DOMException('t', name))) as typeof fetch).postDps('GZ');
    assert(!t.ok);
    if (!t.ok) assertEquals(t.kind, 'timeout');
  }
});

Deno.test('relay: netError vindo do relé é re-saneado', async () => {
  const detail = `Error: x -----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE----- ${'B'.repeat(60)} ${'y'.repeat(400)}`;
  const r = await mkRelay(fake(() => json({ error: 'network', detail })).fetchImpl).postDps('GZ');
  const ne = (r as { meta?: { netError?: string } }).meta?.netError ?? '';
  assert(!ne.includes('BEGIN') && !ne.includes('B'.repeat(60)), ne);
  assert(ne.length <= 300);
});

Deno.test('relay: usado quando NFSE_RELAY_URL e NFSE_RELAY_SECRET existem; senão mTLS direto', async () => {
  const prevU = Deno.env.get('NFSE_RELAY_URL');
  const prevS = Deno.env.get('NFSE_RELAY_SECRET');
  try {
    Deno.env.set('NFSE_RELAY_URL', RELAY.url);
    Deno.env.set('NFSE_RELAY_SECRET', RELAY.secret);
    const a = fake(() => relayOk(200, '{}'));
    await createNfseClient({ env: 'test', certPem: 'C', keyPem: 'K', fetchImpl: a.fetchImpl }).getDps('D1');
    assertEquals(a.calls[0].url, RELAY.url);
    assert(new Headers(a.calls[0].init?.headers).has('x-nfse-sig'));

    // só uma das variáveis -> mTLS direto (aqui: fetchImpl chamado direto na Sefin)
    Deno.env.delete('NFSE_RELAY_SECRET');
    const b = fake(() => json({}));
    await createNfseClient({ env: 'test', certPem: 'C', keyPem: 'K', fetchImpl: b.fetchImpl }).getDps('D1');
    assert(b.calls[0].url.startsWith('https://sefin.producaorestrita.nfse.gov.br/'));

    // relay: null desliga explicitamente, mesmo com as variáveis
    Deno.env.set('NFSE_RELAY_SECRET', RELAY.secret);
    let created = false;
    const c = createNfseClient({
      env: 'test', certPem: 'C', keyPem: 'K', relay: null,
      createHttpClientImpl: () => { created = true; throw new Error('x'); },
    });
    const rc = await c.getDps('D1');
    assert(created);
    assert(!rc.ok && rc.kind === 'client_config');

    // com relé, o cliente mTLS do Deno nunca é criado
    let created2 = false;
    const d = fake(() => relayOk(200, '{}'));
    await createNfseClient({
      env: 'test', certPem: 'C', keyPem: 'K', fetchImpl: d.fetchImpl,
      createHttpClientImpl: () => { created2 = true; return { close() {} }; },
    }).getDps('D1');
    assertEquals(created2, false);
  } finally {
    if (prevU === undefined) Deno.env.delete('NFSE_RELAY_URL'); else Deno.env.set('NFSE_RELAY_URL', prevU);
    if (prevS === undefined) Deno.env.delete('NFSE_RELAY_SECRET'); else Deno.env.set('NFSE_RELAY_SECRET', prevS);
  }
});

Deno.test('relay: nenhum console.* recebe corpo, PEM, segredo ou cabeçalhos', async () => {
  const names = ['log', 'error', 'warn', 'info', 'debug'] as const;
  const seen: string[] = [];
  const orig = names.map((n) => console[n]);
  names.forEach((n) => { console[n] = (...a: unknown[]) => { seen.push(a.map(String).join(' ')); }; });
  try {
    await mkRelay(fake(() => relayOk(201, '{"chaveAcesso":"SEGREDO_RESP"}')).fetchImpl).postDps('dpsXmlGZipB64-SECRET');
    await mkRelay(fake(() => json({ error: 'network', detail: 'SEGREDO_RESP' })).fetchImpl).postDps('GZ');
    await mkRelay(fake(() => json({ code: 'unauthorized' }, 401)).fetchImpl).postDps('GZ');
    await mkRelay((() => Promise.reject(new TypeError('x'))) as typeof fetch).postDps('GZ');
  } finally {
    names.forEach((n, i) => { console[n] = orig[i]; });
  }
  const all = seen.join('\n');
  for (const s of ['dpsXmlGZipB64', 'SECRET', 'SEGREDO_RESP', 'CERT-PEM', 'KEY-PEM', 'x-nfse-sig']) assert(!all.includes(s), s);
});

Deno.test('relay: status != 200 que não é recusa do relé (500/502/504 da plataforma, HTML, code desconhecido) -> uncertain', async () => {
  const cases: (() => Response)[] = [
    () => new Response('An error occurred', { status: 500 }),
    () => new Response('<html>Bad Gateway</html>', { status: 502 }),
    () => new Response('FUNCTION_INVOCATION_TIMEOUT', { status: 504 }),
    () => json({ code: 'x' }, 500),
    () => json({ code: 'unauthorized' }, 502),
  ];
  for (const mk of cases) {
    const r = await mkRelay(fake(mk).fetchImpl).postDps('GZ');
    assert(!r.ok);
    if (!r.ok) assertEquals(r.kind, 'uncertain');
  }
});

const CH = '5002704'.padEnd(50, '1');

Deno.test('getNfse 200 devolve o XML e a chave; URL /nfse/{chave}', async () => {
  const { calls, fetchImpl } = fake(() => json({ chaveAcesso: CH, nfseXmlGZipB64: 'GZ', tipoAmbiente: 2 }));
  const r = await mk(fetchImpl).getNfse(CH);
  assert(r.ok);
  if (r.ok) {
    assertEquals(r.data.nfseXmlGZipB64, 'GZ');
    assertEquals(r.data.chaveAcesso, CH);
  }
  assertEquals(calls[0].url, `https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse/${CH}`);
  assertEquals(calls[0].init?.method, 'GET');
});

Deno.test('getCancelEvent: 200 registrado, 404 não registrado (não é erro), 500 incerto', async () => {
  const a = fake(() => json({ chaveAcesso: CH }));
  const r200 = await mk(a.fetchImpl).getCancelEvent(CH);
  assert(r200.ok && r200.data.registered === true);
  assert(a.calls[0].url.endsWith(`/nfse/${CH}/eventos/101101/1`));
  assertEquals(a.calls[0].init?.method, 'GET');

  const b = fake(() => json({ dataHoraProcessamento: 'x', tipoAmbiente: 2, versaoAplicativo: 'v' }, 404));
  const r404 = await mk(b.fetchImpl).getCancelEvent(CH);
  assert(r404.ok && r404.status === 404 && r404.data.registered === false);

  const c = fake(() => json({}, 500));
  const r500 = await mk(c.fetchImpl).getCancelEvent(CH);
  assert(!r500.ok && r500.kind === 'uncertain');
});

Deno.test('getCancelEvent: outras falhas continuam falhas (403 auth, 400 rejected)', async () => {
  const a = await mk(fake(() => json({}, 403)).fetchImpl).getCancelEvent(CH);
  assert(!a.ok && a.kind === 'auth');
  const b = await mk(fake(() => json({ erro: [{ codigo: 'E1', descricao: 'x' }] }, 400)).fetchImpl).getCancelEvent(CH);
  assert(!b.ok && b.kind === 'rejected');
});

Deno.test('getCancelEvent e getNfse passam pelo relé quando configurado', async () => {
  const a = fake(() => relayOk(404, JSON.stringify({ tipoAmbiente: 2 })));
  const r = await mkRelay(a.fetchImpl).getCancelEvent(CH);
  assert(r.ok && r.data.registered === false);
  assertEquals(a.calls[0].url, RELAY.url);
  const sent = JSON.parse(String(a.calls[0].init?.body));
  assertEquals(sent.method, 'GET');
  assert(String(sent.url).endsWith(`/nfse/${CH}/eventos/101101/1`));

  const b = fake(() => relayOk(200, JSON.stringify({ chaveAcesso: CH, nfseXmlGZipB64: 'GZ' })));
  const n = await mkRelay(b.fetchImpl).getNfse(CH);
  assert(n.ok && n.data.nfseXmlGZipB64 === 'GZ');
  assertEquals(b.calls[0].url, RELAY.url);
  assert(String(JSON.parse(String(b.calls[0].init?.body)).url).endsWith(`/nfse/${CH}`));
});
