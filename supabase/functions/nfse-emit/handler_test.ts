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
  const makeClient = (o: { env: "test"; certPem: string; keyPem: string }) => {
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

Deno.test("unavailable (503/429): pending_check, nunca rejected, uma única reserva; 503 com retryAfterSeconds", async () => {
  for (const status of [503, 429]) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), fail("unavailable", status, { retryAfterSeconds: 30 }));
    assertEquals(r.status, 503);
    const doc = onlyDoc(db);
    assertEquals(r.body, { code: "government_unavailable", document_id: doc.id, status: "pending_check", retryAfterSeconds: 30 });
    assertEquals(doc.status, "pending_check");
    assertFalse(db.updates.some((u) => u.table === "nfse_documents" && u.patch.status === "rejected"));
    assertEquals(doc.rejection_code ?? null, null);
    assertEquals(doc.rejection_message ?? null, null);
    assertEquals(doc.last_attempt_at, NOW.toISOString());
    assertEquals(db.rpcCalls.filter((c) => c.fn === "nfse_reserve_dps").length, 1);
    assertEquals(issuer(db).status, "verified");
  }
});

Deno.test("unavailable sem Retry-After: campo omitido", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("unavailable", 503));
  assertEquals(r.body, { code: "government_unavailable", document_id: onlyDoc(db).id, status: "pending_check" });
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
