import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encryptCredential } from "../_shared/nfse/crypto.ts";
import { parsePfx } from "../_shared/nfse/pfx.ts";
import { packXml, unpackXml } from "../_shared/nfse/pack.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { makeTestCert } from "../_shared/nfse/testing/fixtures.ts";
import { validateXsd } from "../_shared/nfse/testing/xsd.ts";
import { verifyXmlsec } from "../_shared/nfse/testing/xmlsec.ts";
import { capture, FakeSupabase } from "../_shared/nfse/testing/fakeSupabase.ts";
import { handler } from "./handler.ts";

const CLINIC = "11111111-1111-4111-8111-111111111111";
const OTHER_CLINIC = "22222222-2222-4222-8222-222222222222";
const ISSUER = "33333333-3333-4333-8333-333333333333";
const OTHER_ISSUER = "44444444-4444-4444-8444-444444444444";
const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECRETARY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KEY = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
const CHAVE = "5002704" + "2".repeat(43);
const NOW = new Date("2026-12-02T01:30:00Z"); // 01/12 22:30 em Brasília

const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);

async function seed(status = "verified", extra: Record<string, unknown> = {}) {
  const db = new FakeSupabase();
  db.users.set("tok-admin", { id: ADMIN });
  db.users.set("tok-sec", { id: SECRETARY });
  db.tables.clinic_users = [
    { user_id: ADMIN, clinic_id: CLINIC, role: "admin", roles: ["owner"] },
    { user_id: SECRETARY, clinic_id: CLINIC, role: "secretary", roles: null },
    { user_id: ADMIN, clinic_id: OTHER_CLINIC, role: "secretary", roles: ["secretary"] },
  ];
  const base = {
    document: "12345678000195",
    document_type: "cnpj",
    person_kind: "pj",
    city_ibge_code: "5002704",
    municipal_registration: "12345",
    tax_regime: "simples",
    special_regime: "0",
    service_code: "041201",
    kind: "account",
  };
  db.tables.nfse_issuers = [
    { id: ISSUER, clinic_id: CLINIC, status, ...base, ...extra },
    { id: OTHER_ISSUER, clinic_id: OTHER_CLINIC, status: "verified", ...base },
  ];
  db.tables.clinic_features = [
    { clinic_id: CLINIC, feature: "nfse" },
    { clinic_id: OTHER_CLINIC, feature: "nfse" },
  ];
  const k = await encryptCredential(keyPem, ISSUER, "key", KEY);
  const c = await encryptCredential(certPem, ISSUER, "chain", KEY);
  db.tables.nfse_issuer_credentials = [{
    issuer_id: ISSUER,
    key_ciphertext: k.ciphertext,
    key_iv: k.iv,
    cert_chain_ciphertext: c.ciphertext,
    chain_iv: c.iv,
  }];
  db.tables.nfse_documents = [];
  db.tables.audit_logs = [];
  return db;
}

const BODY = {
  issuer_id: ISSUER,
  environment: "test",
  taker: { cpf: "123.456.789-09", name: "Maria da Silva" },
  description: "Limpeza\u0001 e profilaxia",
  amount: 150.5,
  competence: "2026-11-20",
};

function req(opts: { token?: string; body?: unknown; raw?: string; method?: string } = {}): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
  return new Request("http://localhost/nfse-emit", {
    method: opts.method ?? "POST",
    headers,
    body: opts.method === "GET" ? undefined : opts.raw ?? JSON.stringify(opts.body ?? BODY),
  });
}

type Seen = { calls: number; env?: string; gz?: string; certPem?: string };
async function run(db: FakeSupabase, r: Request, result: ApiResult<{ chaveAcesso?: string; nfseXmlGZipB64?: string }>) {
  const seen: Seen = { calls: 0 };
  const makeClient = (o: { env: "test" | "production"; certPem: string; keyPem: string }) => {
    seen.env = o.env;
    seen.certPem = o.certPem;
    return {
      postDps: (gz: string) => {
        seen.calls++;
        seen.gz = gz;
        return Promise.resolve(result);
      },
    } as unknown as NfseClient;
  };
  const { result: res, out } = await capture(() => handler(r, { supabase: db, keyB64: KEY, makeClient, now: () => NOW }));
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 0));
  return { status: res.status, body: JSON.parse(text), text, out, seen };
}

const NFSE_XML = `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01">` +
  `<infNFSe Id="NFS${CHAVE}"><nNFSe>42</nNFSe></infNFSe></NFSe>`;
const ok = async (): Promise<ApiResult<{ chaveAcesso?: string; nfseXmlGZipB64?: string }>> => ({
  ok: true,
  status: 201,
  data: { chaveAcesso: CHAVE, nfseXmlGZipB64: await packXml(NFSE_XML) },
});
const fail = (kind: "rejected" | "timeout" | "network" | "auth" | "unavailable" | "uncertain", status: number, extra: Record<string, unknown> = {}) =>
  ({ ok: false, status, kind, codes: [], ...extra }) as ApiResult<never>;

const issuer = (db: FakeSupabase) => db.tables.nfse_issuers.find((i) => i.id === ISSUER)!;
const onlyDoc = (db: FakeSupabase) => {
  assertEquals(db.tables.nfse_documents.length, 1);
  return db.tables.nfse_documents[0];
};

Deno.test("emissão feliz: issued com chave, número do governo, XML no bucket, emissor test_ok", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  assertEquals(r.status, 200);
  const doc = onlyDoc(db);
  assertEquals(r.body, { document_id: doc.id, status: "issued", access_key: CHAVE });
  assertEquals(doc.status, "issued");
  assertEquals(doc.access_key, CHAVE);
  assertEquals(doc.invoice_number, "42");
  assertEquals(doc.service_value, 150.5);
  assertEquals(doc.service_description, "Limpeza e profilaxia");
  assertEquals(doc.taker_name, "Maria da Silva");
  assertEquals(doc.taker_document, "12345678909");
  assertEquals(doc.issue_date, "2026-12-01"); // hoje em Brasília, não em UTC
  assertEquals(doc.reference_month, "2026-11-01");
  assertEquals(doc.issued_externally, false);
  assertEquals(doc.environment, "test");
  assertEquals(doc.last_attempt_at, NOW.toISOString());
  const path = `${CLINIC}/nfse-emitidas/test/${doc.dps_id}.xml`;
  assertEquals(doc.xml_url, path);
  assertEquals(db.objects.get(`nfse-documents/${path}`)?.body, NFSE_XML);
  assertEquals(issuer(db).status, "test_ok");
  assertEquals(r.seen.env, "test");
  // reserva via rpc com série '1' e sem pagamento
  assertEquals(db.rpcCalls[0].args, {
    p_issuer_id: ISSUER,
    p_environment: "test",
    p_financial_transaction_id: null,
    p_city_ibge: "5002704",
    p_doc_type: "cnpj",
    p_doc: "12345678000195",
    p_series: "1",
  });
  // processing preenchido antes da chamada: a primeira atualização já traz valor/tomador
  const first = db.updates.find((u) => u.table === "nfse_documents")!.patch;
  assertEquals(first.service_value, 150.5);
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_TEST_EMIT")!;
  assertEquals((a.new_data as Record<string, unknown>).outcome, "issued");
  assertFalse(JSON.stringify(a).includes("<"));
  assertFalse(r.out.includes("PRIVATE") || r.out.includes("<DPS") || r.out.includes("CERTIFICATE"));
});

Deno.test("DPS enviada: assinada, válida no XSD, xmlsec ok e descrição sanitizada (sem \\u0001)", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  const xml = await unpackXml(r.seen.gz!);
  assertFalse(xml.includes("\u0001"));
  assertStringIncludes(xml, "<xDescServ>Limpeza e profilaxia</xDescServ>");
  assertStringIncludes(xml, "<opSimpNac>3</opSimpNac>");
  assertStringIncludes(xml, "<IM>12345</IM>");
  assertStringIncludes(xml, "<dCompet>2026-11-20</dCompet>");
  assertStringIncludes(xml, `Id="${onlyDoc(db).dps_id}"`);
  const x = await validateXsd(xml);
  assert(x.ok, x.stderr);
  const s = await verifyXmlsec(xml, fx.certPemPath);
  assert(s.ok, s.stderr);
});

Deno.test("emissor test_ok continua test_ok; sem XML na resposta: issued sem xml_url, número = dps_id", async () => {
  const db = await seed("test_ok");
  const r = await run(db, req({ token: "tok-admin" }), { ok: true, status: 201, data: { chaveAcesso: CHAVE } });
  assertEquals(r.status, 200);
  const doc = onlyDoc(db);
  assertEquals(doc.status, "issued");
  assertEquals(doc.invoice_number, doc.dps_id);
  assertEquals(doc.xml_url ?? null, null);
  assertEquals(issuer(db).status, "test_ok");
});

Deno.test("2xx sem chaveAcesso: pending_check (nunca issued sem chave), 202, XML guardado, emissor não promovido", async () => {
  for (const data of [{ nfseXmlGZipB64: await packXml(NFSE_XML) }, { chaveAcesso: "" }, {}]) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), { ok: true, status: 201, data });
    assertEquals(r.status, 202);
    const doc = onlyDoc(db);
    assertEquals(r.body, { document_id: doc.id, status: "pending_check" });
    assertEquals(doc.status, "pending_check");
    assertFalse(db.updates.some((u) => u.table === "nfse_documents" && u.patch.status === "issued"));
    assertEquals(doc.access_key ?? null, null);
    assertEquals(doc.rejection_code ?? null, null);
    assertEquals(doc.rejection_message ?? null, null);
    assertEquals(doc.invoice_number, doc.dps_id);
    assertEquals(db.rpcCalls.filter((c) => c.fn === "nfse_reserve_dps").length, 1);
    assertEquals(issuer(db).status, "verified");
    const path = `${CLINIC}/nfse-emitidas/test/${doc.dps_id}.xml`;
    if ("nfseXmlGZipB64" in data) {
      assertEquals(db.objects.get(`nfse-documents/${path}`)?.body, NFSE_XML);
      assertEquals(doc.xml_url, path);
    } else {
      assertEquals(db.objects.size, 0);
    }
  }
});

Deno.test("rejeição: rejected com código, DPS não assinada no bucket, emissor continua verified", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("rejected", 400, { codes: [{ code: "E0129", message: "x" }, { code: "E9999", message: "y" }] }));
  assertEquals(r.status, 200);
  const doc = onlyDoc(db);
  assertEquals(r.body.status, "rejected");
  assertEquals(r.body.document_id, doc.id);
  assertEquals((r.body.codes as { code: string }[]).map((c) => c.code), ["E0129", "E9999"]);
  assertEquals(doc.status, "rejected");
  assertEquals(doc.rejection_code, "E0129");
  assertStringIncludes(String(doc.rejection_message), "DPS");
  const stored = db.objects.get(`nfse-documents/${CLINIC}/nfse-emitidas/test/rejected/${doc.dps_id}.xml`)!.body;
  assertStringIncludes(stored, "<infDPS");
  assertFalse(stored.includes("Signature"));
  assertEquals(issuer(db).status, "verified");
});

Deno.test("timeout/network/uncertain: pending_check, 202, emissor intacto", async () => {
  for (const kind of ["timeout", "network", "uncertain"] as const) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), fail(kind, kind === "uncertain" ? 502 : 0));
    assertEquals(r.status, 202);
    const doc = onlyDoc(db);
    assertEquals(r.body, { document_id: doc.id, status: "pending_check" });
    assertEquals(doc.status, "pending_check");
    assertEquals(doc.last_attempt_at, NOW.toISOString());
    assertEquals(db.rpcCalls.length, 1);
    assertEquals(issuer(db).status, "verified");
  }
});

Deno.test("auth: rejected CERT_REJECTED e 400 certificate_rejected", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("auth", 403));
  assertEquals(r.status, 400);
  assertEquals(r.body.code, "certificate_rejected");
  assertEquals(onlyDoc(db).status, "rejected");
  assertEquals(onlyDoc(db).rejection_code, "CERT_REJECTED");
});

Deno.test("unavailable (503/429) na nota de teste: queued (fase 2), nunca rejected, uma única reserva", async () => {
  for (const status of [503, 429]) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), fail("unavailable", status, { retryAfterSeconds: 30 }));
    assertEquals(r.status, 202);
    const doc = onlyDoc(db);
    const next = new Date(NOW.getTime() + 5 * 60_000).toISOString(); // 5 min > Retry-After de 30 s
    assertEquals(r.body, { document_id: doc.id, status: "queued", next_attempt_at: next });
    assertEquals(doc.status, "queued");
    assertEquals(doc.next_attempt_at, next);
    assertEquals(doc.queued_since, NOW.toISOString());
    assertFalse(db.updates.some((u) => u.table === "nfse_documents" && u.patch.status === "rejected"));
    assertEquals(doc.rejection_code ?? null, null);
    assertEquals(doc.rejection_message ?? null, null);
    assertEquals(doc.last_attempt_at, NOW.toISOString());
    assertEquals(db.rpcCalls.filter((c) => c.fn === "nfse_reserve_dps").length, 1);
    assertEquals(issuer(db).status, "verified");
  }
});

Deno.test("unavailable com Retry-After maior que o ritmo: prevalece o Retry-After", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("unavailable", 503, { retryAfterSeconds: 900 }));
  assertEquals(r.body.next_attempt_at, new Date(NOW.getTime() + 900_000).toISOString());
});

Deno.test("environment production: 400 production_disabled sem tocar no banco nem no cliente", async () => {
  const db = await seed("production");
  const r = await run(db, req({ token: "tok-admin", body: { ...BODY, environment: "production" } }), await ok());
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "production_disabled" });
  assertEquals(db.rpcCalls.length, 0);
  assertEquals(db.tables.nfse_documents.length, 0);
  assertEquals(r.seen.calls, 0);
});

Deno.test("emissor draft: 400 not_verified, nada reservado", async () => {
  const db = await seed("draft");
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "not_verified" });
  assertEquals(db.rpcCalls.length, 0);
});

Deno.test("dados do emissor inválidos para a DPS: reserva marcada rejected INVALID_INPUT, 400 invalid_input", async () => {
  // Caminho defensivo: o nfse_reserve_dps real valida as mesmas regras que dpsId(); o fake não valida a
  // série, o que permite exercitar o DpsInputError depois da reserva.
  const db = await seed("verified", { dps_series: "123456" });
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "invalid_input" });
  assertEquals(onlyDoc(db).status, "rejected");
  assertEquals(onlyDoc(db).rejection_code, "INVALID_INPUT");
  assertEquals(r.seen.calls, 0);
});

Deno.test("corpo inválido: 400 invalid_input sem reservar", async () => {
  const bad = [
    { ...BODY, taker: { cpf: "123", name: "X" } },
    { ...BODY, taker: { cpf: "12345678909", name: "  " } },
    { ...BODY, description: "\u0001" },
    { ...BODY, amount: 0 },
    { ...BODY, amount: "10" },
    { ...BODY, competence: "2026-13-01" },
    { ...BODY, competence: "2026-11" },
  ];
  for (const b of bad) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin", body: b }), await ok());
    assertEquals(r.status, 400, JSON.stringify(b));
    assertEquals(r.body, { code: "invalid_input" });
    assertEquals(db.rpcCalls.length, 0);
  }
});

Deno.test("não-admin e emissor alheio: mesmo 403, nada reservado", async () => {
  const db = await seed();
  const a = await run(db, req({ token: "tok-sec" }), await ok());
  const b = await run(db, req({ token: "tok-admin", body: { ...BODY, issuer_id: OTHER_ISSUER } }), await ok());
  assertEquals(a.status, 403);
  assertEquals(a.text, b.text);
  assertEquals(db.rpcCalls.length, 0);
});

Deno.test("401 sem token, 405 GET, 400 corpo ruim", async () => {
  const db = await seed();
  assertEquals((await run(db, req({}), await ok())).status, 401);
  assertEquals((await run(db, req({ token: "nope" }), await ok())).status, 401);
  assertEquals((await run(db, req({ method: "GET" }), await ok())).status, 405);
  assertEquals((await run(db, req({ token: "tok-admin", raw: "not json" }), await ok())).status, 400);
  assertEquals((await run(db, req({ token: "tok-admin", body: { environment: "test" } }), await ok())).status, 400);
});

Deno.test("falha no upload do XML não desfaz a emissão (issued sem xml_url)", async () => {
  const db = await seed();
  db.failUpload = true;
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  assertEquals(r.status, 200);
  assertEquals(onlyDoc(db).status, "issued");
  assertEquals(onlyDoc(db).access_key, CHAVE);
  assertEquals(onlyDoc(db).xml_url ?? null, null);
});

// Registra as tabelas acessadas (para provar que nada além do necessário foi lido/escrito).
function trackTables(db: { from: (t: string) => unknown }): string[] {
  const seen: string[] = [];
  const orig = db.from.bind(db);
  db.from = (t: string) => {
    seen.push(t);
    return orig(t);
  };
  return seen;
}

Deno.test("clínica sem o recurso NFS-e: mesmo 403 de emissor alheio, nada reservado, credencial nunca lida", async () => {
  const db = await seed();
  const alheio = await run(db, req({ token: "tok-admin", body: { ...BODY, issuer_id: OTHER_ISSUER } }), await ok());
  db.tables.clinic_features = [{ clinic_id: OTHER_CLINIC, feature: "nfse" }];
  const tables = trackTables(db);
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  assertEquals(r.status, 403);
  assertEquals(r.text, alheio.text);
  assertEquals(db.rpcCalls.length, 0);
  assertEquals(r.seen.calls, 0);
  assertEquals(db.tables.nfse_documents.length, 0);
  assertEquals(db.tables.audit_logs.length, 0);
  assertEquals(db.updates.length, 0);
  assertEquals(db.objects.size, 0);
  assert(!tables.includes("nfse_issuer_credentials"));
});

Deno.test("cadeia no certificado: DPS assinada com UM X509Certificate (titular) e mTLS com a cadeia completa", async () => {
  const fc = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195", withCa: true });
  const p = parsePfx(fc.pfx, fc.password);
  const chain = [p.certPem, ...p.chainPem].join("\n");
  const db = await seed();
  const k = await encryptCredential(p.keyPem, ISSUER, "key", KEY);
  const c = await encryptCredential(chain, ISSUER, "chain", KEY);
  Object.assign(db.tables.nfse_issuer_credentials[0], {
    key_ciphertext: k.ciphertext, key_iv: k.iv, cert_chain_ciphertext: c.ciphertext, chain_iv: c.iv,
  });
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  assertEquals(r.status, 200);
  assertEquals(r.seen.certPem, chain);
  const xml = await unpackXml(r.seen.gz!);
  assertEquals(xml.match(/<X509Certificate>/g)?.length, 1);
  const s = await verifyXmlsec(xml, fc.certPemPath);
  assert(s.ok, s.stderr);
});

Deno.test("client_config (falha local do mTLS): reserva fecha rejected CLIENT_CONFIG, 500 client_config, nunca pending_check", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), {
    ok: false, status: 0, kind: "client_config", codes: [{ code: "CLIENT_CONFIG", message: "" }],
    meta: { httpStatus: 0, responseKeys: [] },
  });
  assertEquals(r.status, 500);
  const doc = onlyDoc(db);
  assertEquals(r.body, { code: "client_config", document_id: doc.id });
  assertEquals(doc.status, "rejected");
  assertEquals(doc.rejection_code, "CLIENT_CONFIG");
  assertFalse(db.updates.some((u) => u.table === "nfse_documents" && u.patch.status === "pending_check"));
  assertEquals(db.rpcCalls.filter((c) => c.fn === "nfse_reserve_dps").length, 1);
  assert(r.out.includes("client_config"));
  assertEquals(issuer(db).status, "verified");
});

Deno.test("auditoria: http_status e nomes das chaves da resposta, nunca valores (chave/XML)", async () => {
  const db = await seed();
  const res = await ok();
  if (res.ok) res.meta = { httpStatus: 201, responseKeys: ["chaveAcesso", "nfseXmlGZipB64"] };
  const r = await run(db, req({ token: "tok-admin" }), res);
  assertEquals(r.status, 200);
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_TEST_EMIT")!;
  const d = a.new_data as Record<string, unknown>;
  assertEquals(d.http_status, 201);
  assertEquals(d.response_keys, ["chaveAcesso", "nfseXmlGZipB64"]);
  assertFalse(JSON.stringify(a).includes(CHAVE));
  assertFalse(JSON.stringify(a).includes("H4sI")); // gzip base64
  // sem meta (fake antigo): cai no status
  const db2 = await seed();
  await run(db2, req({ token: "tok-admin" }), fail("rejected", 400, { codes: [{ code: "E0129", message: "x" }] }));
  const d2 = db2.tables.audit_logs.find((x) => x.action === "NFSE_TEST_EMIT")!.new_data as Record<string, unknown>;
  assertEquals(d2.http_status, 400);
  assertEquals(d2.response_keys, []);
});

Deno.test("certificado vencido: 400 expired ANTES de reservar número; governo nunca chamado", async () => {
  const db = await seed("verified", { cert_valid_until: new Date(NOW.getTime() - 60_000).toISOString() });
  const r = await run(db, req({ token: "tok-admin" }), await ok());
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "expired" });
  assertEquals(db.rpcCalls.length, 0);
  assertEquals(db.tables.nfse_documents.length, 0);
  assertEquals(r.seen.calls, 0);
  const ok2 = await seed("verified", { cert_valid_until: new Date(NOW.getTime() + 86_400_000).toISOString() });
  assertEquals((await run(ok2, req({ token: "tok-admin" }), await ok())).status, 200);
});

// ======================================================================
// Fase 2: emissão por pagamento (prévia + emissão)
// ======================================================================
const ASSISTANT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DENTIST = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const VIEWER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const FT = "55555555-5555-4555-8555-555555555555";
const FT_OTHER = "66666666-6666-4666-8666-666666666666";
const PATIENT = "77777777-7777-4777-8777-777777777777";
const BUDGET = "88888888-8888-4888-8888-888888888888";
const PAYER_CPF = "52998224725";
const PATIENT_CPF = "11144477735";
const TYPED_CPF = "12345678909";

async function seedPay(opts: { issuer?: Record<string, unknown>; ft?: Record<string, unknown>; status?: string } = {}) {
  const db = await seed(opts.status ?? "verified", { app_emission_start_date: "2026-01-01", ...opts.issuer });
  db.users.set("tok-assist", { id: ASSISTANT });
  db.users.set("tok-dent", { id: DENTIST });
  db.users.set("tok-view", { id: VIEWER });
  db.tables.clinic_users.push(
    { user_id: ASSISTANT, clinic_id: CLINIC, role: "assistant", roles: ["assistant"] },
    { user_id: DENTIST, clinic_id: CLINIC, role: "dentist", roles: ["dentist"] },
    { user_id: VIEWER, clinic_id: CLINIC, role: "viewer", roles: ["viewer"] },
  );
  db.tables.patients = [{ id: PATIENT, clinic_id: CLINIC, name: "Pedro Filho", cpf: PATIENT_CPF }];
  db.tables.financial_transactions = [
    {
      id: FT, clinic_id: CLINIC, type: "income", category: "Tratamento", date: "2026-11-15", amount: 250,
      description: "Restauração - Dente 11", patient_id: PATIENT, related_entity_id: BUDGET, tooth_index: 3,
      payer_is_patient: false, payer_type: "PF", payer_name: "Joana Mãe", payer_cpf_decrypted: PAYER_CPF,
      ...opts.ft,
    },
    {
      id: FT_OTHER, clinic_id: OTHER_CLINIC, type: "income", category: "Tratamento", date: "2026-11-15", amount: 90,
      description: "x", patient_id: null, payer_is_patient: true,
    },
  ];
  return db;
}

/** Simula a produção liberada: chave ligada + emissor em production (com alíquota aproximada). */
async function seedProd(opts: { issuer?: Record<string, unknown>; ft?: Record<string, unknown> } = {}) {
  const db = await seedPay({ status: "production", issuer: { approx_tax_rate: 6, ...opts.issuer }, ft: opts.ft });
  db.productionEnabled = true;
  return db;
}

const EMIT = {
  mode: "emit",
  financial_transaction_id: FT,
  description: "Restauração dente 11",
  competence: "2026-11-01",
  taker: { docType: "cpf", doc: "123.456.789-09", name: "Fulano da Equipe" },
};
const PREVIEW = { mode: "preview", financial_transaction_id: FT };

type Fake = {
  posts: string[];
  heads: number;
  env?: string;
  post: () => Promise<ApiResult<{ chaveAcesso?: string; nfseXmlGZipB64?: string }>>;
};
function fakeClient(post: Fake["post"]): Fake {
  return { posts: [], heads: 0, post };
}
async function call(db: FakeSupabase, body: unknown, token: string, f: Fake) {
  const makeClient = (o: { env: "test" | "production"; certPem: string; keyPem: string }) => {
    f.env = o.env;
    return {
      postDps: async (gz: string) => {
        f.posts.push(gz);
        return await f.post();
      },
      headDps: () => {
        f.heads++;
        return Promise.resolve({ ok: true, status: 404, data: { exists: false } });
      },
    } as unknown as NfseClient;
  };
  const { result: res, out } = await capture(() =>
    handler(req({ token, body }), { supabase: db, keyB64: KEY, makeClient, now: () => NOW })
  );
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 0));
  return { status: res.status, body: JSON.parse(text), text, out };
}
const reserves = (db: FakeSupabase) => db.rpcCalls.filter((c) => c.fn === "nfse_reserve_dps");
const sentXml = async (f: Fake, i = 0) => await unpackXml(f.posts[i]);

Deno.test("preview não reserva nem envia; em teste não devolve CPF/nome do pagador nem do paciente", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const r = await call(db, { ...PREVIEW, environment: "production", amount: 1 }, "tok-admin", f);
  assertEquals(r.status, 200);
  assertEquals(r.body.environment, "test");
  assertEquals(r.body.taker, null);
  assertEquals(r.body.dest, null);
  assertEquals(r.body.candidate, { docType: "cpf", doc: "", name: "" });
  assertEquals(r.body.taker_required, true);
  assertEquals(r.body.blocks, []);
  assertEquals(r.body.amount, 250);
  assertEquals(r.body.competence_default, "2026-11-15"); // dia exato do pagamento (igual ao portal)
  assertEquals(r.body.existing, undefined);
  for (const secret of [PAYER_CPF, PATIENT_CPF, "Joana", "Pedro"]) assertFalse(r.text.includes(secret), secret);
  assertEquals(reserves(db).length, 0);
  assertEquals(f.posts.length, 0);
  assertEquals(db.tables.nfse_documents.length, 0);
  assertEquals(db.updates.length, 0);
});

Deno.test("preview em produção: tomador = pagador (candidato p/ edição), fonte e bloqueios", async () => {
  const db = await seedProd();
  const r = await call(db, PREVIEW, "tok-assist", fakeClient(ok));
  assertEquals(r.status, 200);
  assertEquals(r.body.environment, "production");
  assertEquals(r.body.source, "payer");
  assertEquals(r.body.taker, { docType: "cpf", doc: PAYER_CPF, name: "Joana Mãe" });
  assertEquals(r.body.candidate, { docType: "cpf", doc: PAYER_CPF, name: "Joana Mãe" });
  assertEquals(r.body.problems, []);
  assertEquals(r.body.taker_required, false);
  assertEquals(reserves(db).length, 0);
});

Deno.test("preview com nota ativa: existing com document_id e status; bloqueio active_note", async () => {
  const db = await seedPay();
  const f = fakeClient(() => Promise.resolve(fail("unavailable", 503)));
  const e = await call(db, EMIT, "tok-admin", f);
  assertEquals(e.status, 202);
  const r = await call(db, PREVIEW, "tok-admin", f);
  assertEquals(r.body.blocks, ["active_note"]);
  assertEquals(r.body.existing, { document_id: e.body.document_id, status: "queued" });
});

// Regra antiga (R12): a marcação por orçamento+dente cobre o pagamento anterior ao corte.
// Revisão final (I3): o teste ignora o corte, mas a marcação externa continua bloqueando.
Deno.test("teste: marcação externa continua bloqueando (orçamento+dente, antes do corte) → 400 external_note, nenhuma linha nova", async () => {
  const db = await seedPay({ issuer: { app_emission_start_date: "2026-12-01" } });
  db.tables.nfse_documents.push({
    id: crypto.randomUUID(), clinic_id: CLINIC, budget_id: BUDGET, tooth_index: 3, status: "issued",
    environment: "production", issued_externally: true, invoice_number: "EXT-1",
  });
  const f = fakeClient(ok);
  const p = await call(db, PREVIEW, "tok-admin", f);
  assertEquals(p.body.blocks, ["external_note"]);
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "external_note" });
  assertEquals(db.tables.nfse_documents.length, 1);
  assertEquals(reserves(db).length, 0);
  assertEquals(f.posts.length, 0);
});

Deno.test("produção: pagamento antes do corte → 400 before_cutoff; sem data de corte → 400 cutoff_not_set", async () => {
  for (const [cut, code] of [["2026-12-01", "before_cutoff"], [null, "cutoff_not_set"]] as const) {
    const db = await seedProd({ issuer: { app_emission_start_date: cut } });
    const f = fakeClient(ok);
    const p = await call(db, PREVIEW, "tok-admin", f);
    assertEquals(p.body.environment, "production");
    assertEquals(p.body.blocks, [code]);
    const r = await call(db, EMIT, "tok-admin", f);
    assertEquals(r.status, 400);
    assertEquals(r.body, { code });
    assertEquals(reserves(db).length, 0);
    assertEquals(db.tables.nfse_documents.length, 0);
  }
});

// Revisão final (I3, decisão de 02/12/2026): em teste a data de corte não vale.
Deno.test("teste: pagamento antes do corte/sem corte → prévia sem bloqueio e emite; produção continua recusando", async () => {
  for (const cut of ["2026-12-01", null]) {
    const db = await seedPay({ issuer: { app_emission_start_date: cut } });
    const f = fakeClient(ok);
    const p = await call(db, PREVIEW, "tok-admin", f);
    assertEquals(p.body.environment, "test");
    assertEquals(p.body.blocks, []);
    const r = await call(db, EMIT, "tok-admin", f);
    assertEquals(r.status, 200, String(cut));
    assertEquals(r.body.status, "issued");
    assertEquals(reserves(db).length, 1);
    assertEquals(reserves(db)[0].args.p_environment, "test");
    assertEquals(f.posts.length, 1);
    // a exceção do teste não vaza: o mesmo pagamento em produção continua recusado
    const prod = await seedProd({ issuer: { app_emission_start_date: cut } });
    const fp = fakeClient(ok);
    const rp = await call(prod, EMIT, "tok-admin", fp);
    assertEquals(rp.status, 400);
    assertEquals(rp.body, { code: cut ? "before_cutoff" : "cutoff_not_set" });
    assertEquals(reserves(prod).length, 0);
    assertEquals(fp.posts.length, 0);
  }
});

// Revisão final (I2): parcela do corte em diante num dente com marcação antiga (sem pagamento):
// aviso legacy_tooth_mark e confirmação explícita obrigatória (spec §10b).
const LEGACY_MARK = {
  clinic_id: CLINIC, budget_id: BUDGET, tooth_index: 3, status: "issued",
  environment: "production", issued_externally: true, invoice_number: "EXT-OLD", financial_transaction_id: null,
};

Deno.test("marcação antiga no dente + pagamento depois do corte → prévia sem bloqueio, com aviso legacy_tooth_mark", async () => {
  const db = await seedPay();
  db.tables.nfse_documents.push({ id: crypto.randomUUID(), ...LEGACY_MARK });
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.status, 200);
  assertEquals(p.body.blocks, []);
  assertEquals(p.body.warnings, ["legacy_tooth_mark"]);
  // sem marcação: sem aviso
  const clean = await seedPay();
  const q = await call(clean, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(q.body.warnings, []);
});

Deno.test("emit sem confirm_legacy_mark com aviso → 409 legacy_mark_confirmation_required e nada reservado", async () => {
  for (const confirm of [undefined, false]) {
    const db = await seedPay();
    db.tables.nfse_documents.push({ id: crypto.randomUUID(), ...LEGACY_MARK });
    const f = fakeClient(ok);
    const body = confirm === undefined ? EMIT : { ...EMIT, confirm_legacy_mark: confirm };
    const r = await call(db, body, "tok-admin", f);
    assertEquals(r.status, 409);
    assertEquals(r.body, { code: "legacy_mark_confirmation_required" });
    assertEquals(reserves(db).length, 0);
    assertEquals(f.posts.length, 0);
    assertEquals(db.tables.nfse_documents.length, 1); // só a marcação antiga
  }
});

Deno.test("emit com confirm_legacy_mark: true → segue e emite; confirmação fica na auditoria", async () => {
  const db = await seedPay();
  db.tables.nfse_documents.push({ id: crypto.randomUUID(), ...LEGACY_MARK });
  const f = fakeClient(ok);
  const r = await call(db, { ...EMIT, confirm_legacy_mark: true }, "tok-admin", f);
  assertEquals(r.status, 200);
  assertEquals(r.body.status, "issued");
  assertEquals(reserves(db).length, 1);
  assertEquals(f.posts.length, 1);
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_EMIT")!;
  assertEquals((a.new_data as Record<string, unknown>).legacy_mark_confirmed, true);
});

Deno.test("confirm_legacy_mark sem aviso é inofensivo; não-booleano → 400 invalid_input", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const r = await call(db, { ...EMIT, confirm_legacy_mark: true }, "tok-admin", f);
  assertEquals(r.status, 200);
  const bad = await seedPay();
  const b = await call(bad, { ...EMIT, confirm_legacy_mark: "sim" }, "tok-admin", fakeClient(ok));
  assertEquals(b.status, 400);
  assertEquals(b.body, { code: "invalid_input" });
  assertEquals(reserves(bad).length, 0);
});

Deno.test("despesa → 400 not_income, nada reservado", async () => {
  const db = await seedPay({ ft: { type: "expense" } });
  const r = await call(db, EMIT, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "not_income" });
  assertEquals(reserves(db).length, 0);
});

// Task 7d (decisão de 02/12/2026): receita de valor zero nunca vira nota; o banco
// devolve o bloqueio invalid_amount e a reserva recusa com NFSE_INVALID_AMOUNT.
Deno.test("receita de R$ 0 → prévia com bloqueio invalid_amount; emitir → 400 invalid_amount, nada reservado", async () => {
  for (const amount of [0, -5]) {
    const db = await seedPay({ ft: { amount } });
    const f = fakeClient(ok);
    const p = await call(db, PREVIEW, "tok-admin", f);
    assertEquals(p.status, 200);
    assertEquals(p.body.blocks, ["invalid_amount"]);
    const r = await call(db, EMIT, "tok-admin", f);
    assertEquals(r.status, 400);
    assertEquals(r.body, { code: "invalid_amount" });
    assertEquals(reserves(db).length, 0);
    assertEquals(f.posts.length, 0);
    assertEquals(db.tables.nfse_documents.length, 0);
  }
});

Deno.test("reserva recusa NFSE_INVALID_AMOUNT (valor zerado entre a leitura e a reserva) → 400 invalid_amount", async () => {
  const db = await seedPay();
  const rpc = db.rpc.bind(db);
  db.rpc = (fn: string, args: Record<string, unknown> = {}) => {
    if (fn === "nfse_reserve_dps") db.tables.financial_transactions[0].amount = 0;
    return rpc(fn, args);
  };
  const f = fakeClient(ok);
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "invalid_amount" });
  assertEquals(reserves(db).length, 1);
  assertEquals(f.posts.length, 0);
  assertEquals(db.tables.nfse_documents.length, 0);
});

// Task 7c (decisão de 02/12/2026): a nota do crédito do paciente sai no DEPÓSITO,
// a partir da data de corte; antes dela o depósito é bloqueado como qualquer receita.
Deno.test("depósito de crédito do paciente a partir do corte → prévia sem bloqueio e emite", async () => {
  const ft = { category: "Crédito do Paciente", related_entity_id: null, tooth_index: null };
  const db = await seedPay({ ft });
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.status, 200);
  assertEquals(p.body.blocks, []);
  const f = fakeClient(ok);
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 200);
  assertEquals(r.body.status, "issued");
  assertEquals(reserves(db).length, 1);
  assertEquals(f.posts.length, 1);
});

Deno.test("produção: depósito de crédito do paciente antes do corte → 400 before_cutoff, nada reservado", async () => {
  const ft = { category: "Crédito do Paciente", related_entity_id: null, tooth_index: null };
  const db = await seedProd({ ft, issuer: { app_emission_start_date: "2026-12-01" } });
  const r = await call(db, EMIT, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "before_cutoff" });
  assertEquals(reserves(db).length, 0);
});

Deno.test("tomador sem documento → 400 taker_document_missing antes de reservar (teste e produção)", async () => {
  const db = await seedPay();
  const r = await call(db, { ...EMIT, taker: { docType: "cpf", doc: "", name: "Fulano" } }, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "taker_document_missing" });
  assertEquals(reserves(db).length, 0);
  const prod = await seedProd({ ft: { payer_cpf_decrypted: null } });
  const { taker: _t, ...noTaker } = EMIT;
  const p = await call(prod, noTaker, "tok-admin", fakeClient(ok));
  assertEquals(p.status, 400);
  assertEquals(p.body, { code: "taker_document_missing" });
  assertEquals(reserves(prod).length, 0);
});

Deno.test("teste sem taker → 400 taker_override_required_in_test", async () => {
  const db = await seedPay();
  const { taker: _t, ...noTaker } = EMIT;
  const r = await call(db, noTaker, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "taker_override_required_in_test" });
  assertEquals(reserves(db).length, 0);
  assertEquals(db.tables.nfse_documents.length, 0);
});

Deno.test("teste com taker digitado → usa o digitado (nunca o pagador nem o paciente)", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 200);
  const xml = await sentXml(f);
  assertStringIncludes(xml, `<toma><CPF>${TYPED_CPF}</CPF><xNome>Fulano da Equipe</xNome></toma>`);
  assertFalse(xml.includes(PAYER_CPF));
  assertFalse(xml.includes(PATIENT_CPF));
  assertStringIncludes(xml, "<tpAmb>2</tpAmb>");
  const doc = onlyDoc(db);
  assertEquals(doc.taker_document, TYPED_CPF);
  assertEquals(doc.taker_document_type, "cpf");
  assertEquals(doc.taker_name, "Fulano da Equipe");
});

Deno.test("produção (chave ligada simulada) sem taker → usa pagador automaticamente", async () => {
  const db = await seedProd();
  const f = fakeClient(ok);
  const { taker: _t, ...noTaker } = EMIT;
  const r = await call(db, noTaker, "tok-admin", f);
  assertEquals(r.status, 200);
  assertEquals(f.env, "production");
  assertEquals(reserves(db)[0].args.p_environment, "production");
  const xml = await sentXml(f);
  assertStringIncludes(xml, "<tpAmb>1</tpAmb>");
  assertStringIncludes(xml, `<toma><CPF>${PAYER_CPF}</CPF><xNome>Joana Mãe</xNome></toma>`);
  assertEquals(onlyDoc(db).environment, "production");
  assertEquals(onlyDoc(db).taker_document, PAYER_CPF);
});

Deno.test("produção com override → usa o override", async () => {
  const db = await seedProd();
  const f = fakeClient(ok);
  const r = await call(db, { ...EMIT, taker: { docType: "cnpj", doc: "11.222.333/0001-81", name: "Empresa X" } }, "tok-admin", f);
  assertEquals(r.status, 200);
  const xml = await sentXml(f);
  assertStringIncludes(xml, "<toma><CNPJ>11222333000181</CNPJ><xNome>Empresa X</xNome></toma>");
  assertFalse(xml.includes(PAYER_CPF));
  assertEquals(onlyDoc(db).taker_document_type, "cnpj");
});

Deno.test("dois emits simultâneos no mesmo pagamento → um postDps, mesmo document_id", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const [a, b] = await Promise.all([call(db, EMIT, "tok-admin", f), call(db, EMIT, "tok-assist", f)]);
  assertEquals(f.posts.length, 1);
  assertEquals(a.body.document_id, b.body.document_id);
  assertEquals(db.tables.nfse_documents.length, 1);
  const existing = [a, b].find((x) => x.body.existing === true)!;
  assertEquals(existing.status, 200);
});

Deno.test("emit com nota ativa → 200 existing:true sem reenviar", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const first = await call(db, EMIT, "tok-admin", f);
  const again = await call(db, EMIT, "tok-admin", f);
  assertEquals(again.status, 200);
  assertEquals(again.body, { document_id: first.body.document_id, status: "issued", existing: true });
  assertEquals(f.posts.length, 1);
});

Deno.test("503 → queued com next_attempt_at = now+5min e queued_since (202)", async () => {
  const db = await seedPay();
  const r = await call(db, EMIT, "tok-admin", fakeClient(() => Promise.resolve(fail("unavailable", 503))));
  assertEquals(r.status, 202);
  const doc = onlyDoc(db);
  const next = new Date(NOW.getTime() + 5 * 60_000).toISOString();
  assertEquals(r.body, { document_id: doc.id, status: "queued", next_attempt_at: next });
  assertEquals(doc.status, "queued");
  assertEquals(doc.next_attempt_at, next);
  assertEquals(doc.queued_since, NOW.toISOString());
  assertEquals(doc.attempt_count, 1);
  assertEquals(doc.rejection_code ?? null, null);
});

Deno.test("timeout → pending_check, sequência não avança; 502 → pending_check", async () => {
  for (const res of [fail("timeout", 0), fail("uncertain", 502)]) {
    const db = await seedPay();
    const r = await call(db, EMIT, "tok-admin", fakeClient(() => Promise.resolve(res)));
    assertEquals(r.status, 202);
    const doc = onlyDoc(db);
    assertEquals(r.body, { document_id: doc.id, status: "pending_check" });
    assertEquals(doc.status, "pending_check");
    assertEquals(doc.dps_number, 1);
    assertEquals(reserves(db).length, 1);
  }
});

Deno.test("rejeição → 200 rejected com códigos; auth → 400 certificate_rejected; client_config → 500", async () => {
  const db = await seedPay();
  const r = await call(db, EMIT, "tok-admin", fakeClient(() =>
    Promise.resolve(fail("rejected", 400, { codes: [{ code: "E0129", message: "x" }] }))));
  assertEquals(r.status, 200);
  assertEquals(r.body.status, "rejected");
  assertEquals(r.body.codes[0].code, "E0129");
  const db2 = await seedPay();
  const a = await call(db2, EMIT, "tok-admin", fakeClient(() => Promise.resolve(fail("auth", 403))));
  assertEquals(a.status, 400);
  assertEquals(a.body.code, "certificate_rejected");
  const db3 = await seedPay();
  const c = await call(db3, EMIT, "tok-admin", fakeClient(() =>
    Promise.resolve({ ok: false, status: 0, kind: "client_config", codes: [] } as ApiResult<never>)));
  assertEquals(c.status, 500);
  assertEquals(c.body.code, "client_config");
});

Deno.test("ambiente: mesmo com issuer.status='production', chave desligada → environment 'test' e <tpAmb>2", async () => {
  const db = await seedPay({ status: "production" });
  const f = fakeClient(ok);
  const p = await call(db, PREVIEW, "tok-admin", f);
  assertEquals(p.body.environment, "test");
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 200);
  assertEquals(f.env, "test");
  assertStringIncludes(await sentXml(f), "<tpAmb>2</tpAmb>");
  assertEquals(onlyDoc(db).environment, "test");
  assertEquals(reserves(db)[0].args.p_environment, "test");
});

Deno.test("body com environment:'production' é ignorado", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const r = await call(db, { ...EMIT, environment: "production" }, "tok-admin", f);
  assertEquals(r.status, 200);
  assertEquals(reserves(db)[0].args.p_environment, "test");
  assertStringIncludes(await sentXml(f), "<tpAmb>2</tpAmb>");
});

Deno.test("setting send_patient_as_dest=false com pagador ≠ paciente → XML enviado sem <dest> e indDest 0", async () => {
  const db = await seedPay({ issuer: { send_patient_as_dest: false } });
  const f = fakeClient(ok);
  await call(db, EMIT, "tok-admin", f);
  const xml = await sentXml(f);
  assertStringIncludes(xml, "<indDest>0</indDest>");
  assertFalse(xml.includes("<dest>"));
  assertEquals(onlyDoc(db).dest_document ?? null, null);
});

Deno.test("teste com send_patient_as_dest=true e pagador≠paciente → XML sem <dest>", async () => {
  const db = await seedPay({ issuer: { send_patient_as_dest: true } });
  const f = fakeClient(ok);
  const p = await call(db, PREVIEW, "tok-admin", f);
  assertEquals(p.body.dest, null);
  await call(db, EMIT, "tok-admin", f);
  const xml = await sentXml(f);
  assertStringIncludes(xml, "<indDest>0</indDest>");
  assertFalse(xml.includes("<dest>"));
  assertFalse(xml.includes(PATIENT_CPF));
  assertEquals(onlyDoc(db).dest_document ?? null, null);
});

Deno.test("produção com send_patient_as_dest=true e pagador≠paciente → 400 antes de reservar (dest ainda não suportado)", async () => {
  const db = await seedProd({ issuer: { send_patient_as_dest: true } });
  const { taker: _t, ...noTaker } = EMIT;
  const r = await call(db, noTaker, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "dest_unsupported_in_production" });
  assertEquals(reserves(db).length, 0);
});

Deno.test("valor vem do pagamento: body.amount é ignorado", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const r = await call(db, { ...EMIT, amount: 1 }, "tok-admin", f);
  assertEquals(r.status, 200);
  const doc = onlyDoc(db);
  assertEquals(doc.service_value, 250);
  assertStringIncludes(await sentXml(f), "<vServ>250.00</vServ>");
});

Deno.test("nota do pagamento: competência, mês de referência, sem budget_id/tooth_index (R4), descrição sanitizada", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  await call(db, { ...EMIT, description: "Restauração\u0001 dente 11" }, "tok-admin", f);
  const doc = onlyDoc(db);
  assertEquals(doc.financial_transaction_id, FT);
  assertEquals(doc.competence, "2026-11-01");
  assertEquals(doc.reference_month, "2026-11-01");
  assertEquals(doc.service_description, "Serviços odontológicos"); // em teste: nunca a do body/pagamento
  assertEquals(doc.patient_id, PATIENT);
  assertFalse("budget_id" in doc);
  assertFalse("tooth_index" in doc);
  assertEquals(reserves(db)[0].args.p_competence, "2026-11-01");
  const xml = await sentXml(f);
  assertStringIncludes(xml, "<dCompet>2026-11-01</dCompet>");
  const x = await validateXsd(xml);
  assert(x.ok, x.stderr);
});

Deno.test("competência futura → 400 future_competence; inválida → 400 invalid_input", async () => {
  const db = await seedPay();
  const r = await call(db, { ...EMIT, competence: "2026-12-05" }, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "future_competence" });
  const bad = await call(db, { ...EMIT, competence: "2026-13-01" }, "tok-admin", fakeClient(ok));
  assertEquals(bad.body, { code: "invalid_input" });
  const noDesc = await call(db, { ...EMIT, description: "  " }, "tok-admin", fakeClient(ok));
  assertEquals(noDesc.body, { code: "invalid_input" });
  assertEquals(reserves(db).length, 0);
});

Deno.test("secretária (assistant) emite; dentist-só e viewer → 403; outra clínica → 403", async () => {
  const db = await seedPay();
  const f = fakeClient(ok);
  const a = await call(db, EMIT, "tok-assist", f);
  assertEquals(a.status, 200);
  const db2 = await seedPay();
  const d = await call(db2, EMIT, "tok-dent", f);
  const v = await call(db2, PREVIEW, "tok-view", f);
  const o = await call(db2, { ...EMIT, financial_transaction_id: FT_OTHER }, "tok-admin", f);
  const missing = await call(db2, { ...PREVIEW, financial_transaction_id: crypto.randomUUID() }, "tok-admin", f);
  for (const x of [d, v, o, missing]) {
    assertEquals(x.status, 403);
    assertEquals(x.text, d.text);
  }
  assertEquals(reserves(db2).length, 0);
  assertEquals(db2.tables.nfse_documents.length, 0);
});

Deno.test("clínica sem o recurso NFS-e → 403 na prévia e na emissão", async () => {
  const db = await seedPay();
  db.tables.clinic_features = [];
  const f = fakeClient(ok);
  assertEquals((await call(db, PREVIEW, "tok-admin", f)).status, 403);
  assertEquals((await call(db, EMIT, "tok-admin", f)).status, 403);
  assertEquals(reserves(db).length, 0);
});

Deno.test("modo desconhecido → 400 bad_request", async () => {
  const db = await seedPay();
  const r = await call(db, { ...EMIT, mode: "whatever" }, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "bad_request" });
});

Deno.test("logs não contêm CPF do tomador/pagador/paciente nem o DPS compactado", async () => {
  const outs: string[] = [];
  for (const res of [await ok(), fail("unavailable", 503), fail("timeout", 0), fail("rejected", 400, { codes: [{ code: "E1", message: PAYER_CPF }] })]) {
    const db = await seedPay();
    const f = fakeClient(() => Promise.resolve(res));
    outs.push((await call(db, EMIT, "tok-admin", f)).out);
    const prod = await seedProd();
    const { taker: _t, ...noTaker } = EMIT;
    outs.push((await call(prod, noTaker, "tok-admin", fakeClient(() => Promise.resolve(res)))).out);
    db.failOn = "nfse_documents:update";
    outs.push((await call(db, { ...EMIT, financial_transaction_id: FT }, "tok-admin", fakeClient(() => Promise.resolve(res)))).out);
  }
  const all = outs.join("\n");
  for (const s of [PAYER_CPF, PATIENT_CPF, TYPED_CPF, "H4sI", "dpsXmlGZipB64", "<DPS", "Joana"]) {
    assertFalse(all.includes(s), s);
  }
});

Deno.test("preview em teste não usa a descrição do pagamento (que contém nome do paciente)", async () => {
  for (const issuerExtra of [{}, { default_description: "Tratamento odontológico" }]) {
    const db = await seedPay({ issuer: issuerExtra, ft: { description: "Manutenção ortodôntica - Maria da Silva" } });
    const r = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
    assertEquals(r.status, 200);
    assertFalse(String(r.body.description_default).includes("Maria"));
    assertFalse(r.text.includes("Maria"));
    assertEquals(
      r.body.description_default,
      "default_description" in issuerExtra ? "Tratamento odontológico" : "Serviços odontológicos",
    );
  }
});

Deno.test("emit em teste ignora description do body e usa a do emissor", async () => {
  for (const [issuerExtra, expected] of [[{}, "Serviços odontológicos"], [{ default_description: "Tratamento odontológico" }, "Tratamento odontológico"]] as const) {
    const db = await seedPay({ issuer: issuerExtra, ft: { description: "Manutenção ortodôntica - Maria da Silva" } });
    const f = fakeClient(ok);
    const r = await call(db, { ...EMIT, description: "Manutenção ortodôntica - Maria da Silva" }, "tok-admin", f);
    assertEquals(r.status, 200);
    const xml = await sentXml(f);
    assertStringIncludes(xml, `<xDescServ>${expected}</xDescServ>`);
    assertFalse(xml.includes("Maria"));
    assertEquals(onlyDoc(db).service_description, expected);
  }
  // em teste a descrição do body nem é exigida
  const db = await seedPay();
  const { description: _d, ...noDesc } = EMIT;
  assertEquals((await call(db, noDesc, "tok-admin", fakeClient(ok))).status, 200);
});

Deno.test("produção: description_default vem do pagamento; a editada no body é usada", async () => {
  const db = await seedProd({ ft: { description: "Manutenção ortodôntica - Maria da Silva" } });
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.body.description_default, "Manutenção ortodôntica - Maria da Silva");
  const f = fakeClient(ok);
  const { taker: _t, ...noTaker } = EMIT;
  await call(db, { ...noTaker, description: "Restauração\u0001 dente 11" }, "tok-admin", f);
  assertStringIncludes(await sentXml(f), "<xDescServ>Restauração dente 11</xDescServ>");
  assertEquals(onlyDoc(db).service_description, "Restauração dente 11");
  const db2 = await seedProd();
  const { description: _d, ...noDesc } = noTaker;
  assertEquals((await call(db2, noDesc, "tok-admin", fakeClient(ok))).body, { code: "invalid_input" });
});

Deno.test("pagamento lançado com data futura: preview sugere a data, emissão recusa (future_competence) sem gastar número", async () => {
  const db = await seedPay({ ft: { date: "2026-12-05" } }); // NOW = 01/12 22:30 em Brasília
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.body.competence_default, "2026-12-05");
  const f = fakeClient(ok);
  const r = await call(db, { ...EMIT, competence: "2026-12-05" }, "tok-admin", f);
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "future_competence" });
  assertEquals(reserves(db).length, 0);
  assertEquals(f.posts.length, 0);
});

Deno.test("competência = dia do pagamento de hoje é aceita (limite: não posterior à emissão)", async () => {
  const db = await seedPay({ ft: { date: "2026-12-01" } });
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.body.competence_default, "2026-12-01");
  const r = await call(db, { ...EMIT, competence: "2026-12-01" }, "tok-admin", fakeClient(ok));
  assertEquals(r.status, 200);
  assertEquals(reserves(db).length, 1);
});

// Leiaute de produção reversível: chave production_layout_v2 em nfse_runtime_flags (ausente/false = leiaute antigo).
const layoutV2 = (db: FakeSupabase, enabled: boolean) => {
  db.tables.nfse_runtime_flags = [
    ...(db.tables.nfse_runtime_flags ?? []).filter((r) => r.key !== "production_layout_v2"),
    { key: "production_layout_v2", enabled },
  ];
};

Deno.test("produção, chave desligada (ausente ou false): XML sem finNFSe/indDest; prévia diz dest_supported=false", async () => {
  for (const set of [undefined, false]) {
    const db = await seedProd();
    if (set !== undefined) layoutV2(db, set);
    const f = fakeClient(ok);
    const p = await call(db, PREVIEW, "tok-admin", f);
    assertEquals(p.body.dest_supported, false);
    const r = await call(db, EMIT, "tok-admin", f);
    assertEquals(r.status, 200);
    const xml = await sentXml(f);
    assertStringIncludes(xml, "<tpAmb>1</tpAmb>");
    assertFalse(xml.includes("finNFSe"));
    assertFalse(xml.includes("indDest"));
  }
});

Deno.test("produção, chave ligada: XML no leiaute novo (finNFSe, indDest) e dest_supported=true", async () => {
  const db = await seedProd();
  layoutV2(db, true);
  const f = fakeClient(ok);
  const p = await call(db, PREVIEW, "tok-admin", f);
  assertEquals(p.body.dest_supported, true);
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 200);
  const xml = await sentXml(f);
  assertStringIncludes(xml, "<tpAmb>1</tpAmb>");
  assertStringIncludes(xml, "<finNFSe>0</finNFSe>");
  assertStringIncludes(xml, "<indDest>0</indDest>");
});

Deno.test("produção, chave ligada + destinatário ativo e pagador ≠ paciente: emite com <dest> do paciente", async () => {
  const db = await seedProd({ issuer: { send_patient_as_dest: true } });
  layoutV2(db, true);
  const f = fakeClient(ok);
  const { taker: _t, ...noTaker } = EMIT;
  const r = await call(db, noTaker, "tok-admin", f);
  assertEquals(r.status, 200);
  const xml = await sentXml(f);
  assertStringIncludes(xml, `<indDest>1</indDest><dest><CPF>${PATIENT_CPF}</CPF>`);
  assertEquals(onlyDoc(db).dest_document, PATIENT_CPF);
});

Deno.test("teste: a chave não muda nada (teste já usa o leiaute novo e nunca envia dest)", async () => {
  const db = await seedPay({ issuer: { send_patient_as_dest: true } });
  layoutV2(db, true);
  const f = fakeClient(ok);
  const p = await call(db, PREVIEW, "tok-admin", f);
  assertEquals(p.body.dest, null);
  await call(db, EMIT, "tok-admin", f);
  const xml = await sentXml(f);
  assertStringIncludes(xml, "<tpAmb>2</tpAmb>");
  assertStringIncludes(xml, "<indDest>0</indDest>");
  assertFalse(xml.includes(PATIENT_CPF));
});

Deno.test("falha ao ler a chave → leiaute antigo (nunca liga sozinho)", async () => {
  const db = await seedProd();
  layoutV2(db, true);
  db.failOn = "nfse_runtime_flags";
  const f = fakeClient(ok);
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 200);
  assertFalse((await sentXml(f)).includes("finNFSe"));
});

// Descrição de produção com o dentista do pagamento (03/12/2026).
const DENTIST_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const withDentist = (db: FakeSupabase, gender: string | null, name = "Bárbara Queiroz") => {
  db.tables.financial_transactions[0].dentist_id = DENTIST_ID;
  db.tables.profiles = [{ id: DENTIST_ID, full_name: name, gender }];
};

Deno.test("produção: prévia descreve com o dentista do pagamento (Dra. pelo gênero) e não avisa falta de dentista", async () => {
  const db = await seedProd();
  withDentist(db, "female");
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.body.description_default, "Atendimento odontológico realizado por Dra. Bárbara Queiroz");
  assertEquals(p.body.dentist_missing, false);
});

Deno.test("produção: dentista sem gênero no cadastro → só o nome", async () => {
  const db = await seedProd();
  withDentist(db, null, "Alex Souza");
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.body.description_default, "Atendimento odontológico realizado por Alex Souza");
});

Deno.test("produção: pagamento sem dentista → descrição padrão do emissor e dentist_missing=true", async () => {
  const db = await seedProd({ issuer: { default_description: "Serviços odontológicos" } });
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertEquals(p.body.description_default, "Serviços odontológicos");
  assertEquals(p.body.dentist_missing, true);
});

Deno.test("teste: descrição continua a do teste (sem dentista) e sem aviso", async () => {
  const db = await seedPay();
  withDentist(db, "female");
  const p = await call(db, PREVIEW, "tok-admin", fakeClient(ok));
  assertFalse(String(p.body.description_default).includes("Bárbara"));
  assertEquals(p.body.dentist_missing, false);
});

Deno.test("produção: a descrição enviada no XML é a do diálogo (a do dentista, se não for editada)", async () => {
  const db = await seedProd();
  withDentist(db, "female");
  const f = fakeClient(ok);
  const r = await call(db, { ...EMIT, description: "Atendimento odontológico realizado por Dra. Bárbara Queiroz" }, "tok-admin", f);
  assertEquals(r.status, 200);
  assertStringIncludes(await sentXml(f), "<xDescServ>Atendimento odontológico realizado por Dra. Bárbara Queiroz</xDescServ>");
});

Deno.test("E0008: o XML enviado leva dhEmi 2 minutos antes do relógio do servidor (hora de Brasília, -03:00)", async () => {
  const db = await seedProd();
  const f = fakeClient(ok);
  const r = await call(db, EMIT, "tok-admin", f);
  assertEquals(r.status, 200);
  // NOW = 2026-12-02T01:30:00Z = 01/12 22:30 em Brasília → dhEmi 22:28:00-03:00
  assertStringIncludes(await sentXml(f), "<dhEmi>2026-12-01T22:28:00-03:00</dhEmi>");
});
