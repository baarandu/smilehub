import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encryptCredential } from "../_shared/nfse/crypto.ts";
import { parsePfx } from "../_shared/nfse/pfx.ts";
import { unpackXml } from "../_shared/nfse/pack.ts";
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
const DOC = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OTHER_DOC = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const KEY = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
const CHAVE = "5002704" + "2".repeat(43);
const NOW = new Date("2026-12-01T13:00:00Z");
const JUST = "Nota de teste emitida\u0001 com valor errado";

const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);

async function seed(doc: Record<string, unknown> = {}) {
  const db = new FakeSupabase();
  db.users.set("tok-admin", { id: ADMIN });
  db.users.set("tok-sec", { id: SECRETARY });
  db.tables.clinic_users = [
    { user_id: ADMIN, clinic_id: CLINIC, role: "admin", roles: ["owner"] },
    { user_id: SECRETARY, clinic_id: CLINIC, role: "secretary", roles: null },
    { user_id: ADMIN, clinic_id: OTHER_CLINIC, role: "secretary", roles: ["secretary"] },
  ];
  const base = { document: "12345678000195", document_type: "cnpj", person_kind: "pj", city_ibge_code: "5002704" };
  db.tables.nfse_issuers = [
    { id: ISSUER, clinic_id: CLINIC, status: "test_ok", ...base },
    { id: OTHER_ISSUER, clinic_id: OTHER_CLINIC, status: "test_ok", ...base },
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
  db.tables.nfse_documents = [
    { id: DOC, clinic_id: CLINIC, issuer_id: ISSUER, environment: "test", status: "issued", access_key: CHAVE, ...doc },
    { id: OTHER_DOC, clinic_id: OTHER_CLINIC, issuer_id: OTHER_ISSUER, environment: "test", status: "issued", access_key: CHAVE },
  ];
  db.tables.audit_logs = [];
  return db;
}

function req(opts: { token?: string; body?: unknown; raw?: string; method?: string } = {}): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
  return new Request("http://localhost/nfse-cancel", {
    method: opts.method ?? "POST",
    headers,
    body: opts.method === "GET" ? undefined : opts.raw ?? JSON.stringify(opts.body ?? { document_id: DOC, justificativa: JUST }),
  });
}

type Seen = { calls: number; chave?: string; gz?: string; env?: string; certPem?: string };
async function run(db: FakeSupabase, r: Request, result: ApiResult<unknown> = { ok: true, status: 201, data: {} }) {
  const seen: Seen = { calls: 0 };
  const makeClient = (o: { env: "test"; certPem: string; keyPem: string }) => {
    seen.env = o.env;
    seen.certPem = o.certPem;
    return {
      postEvento: (chave: string, gz: string) => {
        seen.calls++;
        seen.chave = chave;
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

const doc = (db: FakeSupabase) => db.tables.nfse_documents.find((d) => d.id === DOC)!;
const fail = (kind: "rejected" | "timeout" | "network" | "auth" | "unavailable" | "uncertain", status: number, extra: Record<string, unknown> = {}) =>
  ({ ok: false, status, kind, codes: [], ...extra }) as ApiResult<never>;

Deno.test("cancelamento feliz: canceled, canceled_at, motivo sanitizado; evento válido no XSD e xmlsec", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 200);
  assertEquals(r.body, { document_id: DOC, status: "canceled" });
  assertEquals(doc(db).status, "canceled");
  assertEquals(doc(db).canceled_at, NOW.toISOString());
  assertEquals(doc(db).cancellation_reason, "Nota de teste emitida com valor errado");
  assertEquals(r.seen.env, "test");
  assertEquals(r.seen.chave, CHAVE);
  const xml = await unpackXml(r.seen.gz!);
  assertFalse(xml.includes("\u0001"));
  assertStringIncludes(xml, `<chNFSe>${CHAVE}</chNFSe>`);
  assertStringIncludes(xml, "<CNPJAutor>12345678000195</CNPJAutor>");
  assertStringIncludes(xml, "<tpAmb>2</tpAmb>");
  const x = await validateXsd(xml, "pedRegEvento");
  assert(x.ok, x.stderr);
  const s = await verifyXmlsec(xml, fx.certPemPath, "infPedReg");
  assert(s.ok, s.stderr);
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_TEST_CANCEL")!;
  assertEquals((a.new_data as Record<string, unknown>).outcome, "canceled");
  assertFalse(r.out.includes("PRIVATE") || r.out.includes("<pedRegEvento"));
});

Deno.test("nota production: 400 production_disabled, cliente nunca chamado", async () => {
  const db = await seed({ environment: "production" });
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "production_disabled" });
  assertEquals(r.seen.calls, 0);
  assertEquals(doc(db).status, "issued");
});

Deno.test("nota não issued ou sem chave: 400 not_cancelable", async () => {
  for (const patch of [{ status: "canceled" }, { status: "pending_check" }, { status: "rejected" }, { access_key: null }]) {
    const db = await seed(patch);
    const r = await run(db, req({ token: "tok-admin" }));
    assertEquals(r.status, 400, JSON.stringify(patch));
    assertEquals(r.body, { code: "not_cancelable" });
    assertEquals(r.seen.calls, 0);
  }
});

Deno.test("justificativa curta: 400 invalid_justificativa", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin", body: { document_id: DOC, justificativa: "curta" } }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "invalid_justificativa" });
  assertEquals(r.seen.calls, 0);
});

Deno.test("rejected: 400 cancel_rejected com codes, nota intacta", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("rejected", 400, { codes: [{ code: "E0840", message: "x" }] }));
  assertEquals(r.status, 400);
  assertEquals(r.body.code, "cancel_rejected");
  assertEquals((r.body.codes as { code: string }[])[0].code, "E0840");
  assertEquals(doc(db).status, "issued");
});

Deno.test("auth: 400 certificate_rejected, nota intacta", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("auth", 401));
  assertEquals(r.status, 400);
  assertEquals(r.body.code, "certificate_rejected");
  assertEquals(doc(db).status, "issued");
});

for (const kind of ["timeout", "network", "uncertain", "unavailable"] as const) {
  Deno.test(`${kind}: nunca cancela sem confirmação — issued, canceled_at nulo, 503 cancel_unconfirmed`, async () => {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), fail(kind, kind === "uncertain" ? 502 : kind === "unavailable" ? 503 : 0, { retryAfterSeconds: 10 }));
    assertEquals(r.status, 503);
    assertEquals(r.body, {
      code: "cancel_unconfirmed",
      document_id: DOC,
      message: "Cancelamento em verificação — o governo não confirmou. Tente novamente mais tarde.",
      retryAfterSeconds: 10,
    });
    assertEquals(doc(db).status, "issued");
    assertEquals(doc(db).canceled_at ?? null, null);
    assertEquals(doc(db).cancellation_reason ?? null, null);
    assertFalse(db.updates.some((u) => u.table === "nfse_documents"));
  });
}

Deno.test("cancel_unconfirmed sem Retry-After: campo omitido", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("timeout", 0));
  assertEquals(Object.keys(r.body).sort(), ["code", "document_id", "message"]);
});

Deno.test("não-admin, nota de outra clínica e inexistente: mesmo 403", async () => {
  const db = await seed();
  const a = await run(db, req({ token: "tok-sec" }));
  const b = await run(db, req({ token: "tok-admin", body: { document_id: OTHER_DOC, justificativa: JUST } }));
  const c = await run(db, req({ token: "tok-admin", body: { document_id: "99999999-9999-4999-8999-999999999999", justificativa: JUST } }));
  assertEquals(a.status, 403);
  assertEquals(a.text, b.text);
  assertEquals(a.text, c.text);
  assertEquals(a.seen.calls + b.seen.calls + c.seen.calls, 0);
});

Deno.test("nota sem emissor (manual) também é 403", async () => {
  const db = await seed({ issuer_id: null });
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 403);
});

Deno.test("401 sem token, 405 GET, 400 corpo ruim", async () => {
  const db = await seed();
  assertEquals((await run(db, req({}))).status, 401);
  assertEquals((await run(db, req({ method: "GET" }))).status, 405);
  assertEquals((await run(db, req({ token: "tok-admin", raw: "x" }))).status, 400);
  assertEquals((await run(db, req({ token: "tok-admin", body: { justificativa: JUST } }))).status, 400);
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

Deno.test("clínica sem o recurso NFS-e: mesmo 403 de nota alheia, nota intacta, credencial nunca lida", async () => {
  const db = await seed();
  const alheia = await run(db, req({ token: "tok-admin", body: { document_id: OTHER_DOC, justificativa: JUST } }));
  db.tables.clinic_features = [{ clinic_id: OTHER_CLINIC, feature: "nfse" }];
  const tables = trackTables(db);
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 403);
  assertEquals(r.text, alheia.text);
  assertEquals(r.seen.calls, 0);
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).canceled_at, undefined);
  assertEquals(db.updates.length, 0);
  assertEquals(db.tables.audit_logs.length, 0);
  assert(!tables.includes("nfse_issuer_credentials"));
});

Deno.test("cadeia no certificado: evento assinado com UM X509Certificate (titular) e mTLS com a cadeia completa", async () => {
  const fc = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195", withCa: true });
  const p = parsePfx(fc.pfx, fc.password);
  const chain = [p.certPem, ...p.chainPem].join("\n");
  const db = await seed();
  const k = await encryptCredential(p.keyPem, ISSUER, "key", KEY);
  const c = await encryptCredential(chain, ISSUER, "chain", KEY);
  Object.assign(db.tables.nfse_issuer_credentials[0], {
    key_ciphertext: k.ciphertext, key_iv: k.iv, cert_chain_ciphertext: c.ciphertext, chain_iv: c.iv,
  });
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 200);
  assertEquals(r.seen.certPem, chain);
  const xml = await unpackXml(r.seen.gz!);
  assertEquals(xml.match(/<X509Certificate>/g)?.length, 1);
  const s = await verifyXmlsec(xml, fc.certPemPath, "infPedReg");
  assert(s.ok, s.stderr);
});

Deno.test("client_config (falha local do mTLS): 500 client_config, nota intacta, log com stage", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), {
    ok: false, status: 0, kind: "client_config", codes: [{ code: "CLIENT_CONFIG", message: "" }],
    meta: { httpStatus: 0, responseKeys: [] },
  });
  assertEquals(r.status, 500);
  assertEquals(r.body, { code: "client_config" });
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).canceled_at ?? null, null);
  assert(r.out.includes("client_config"));
});

Deno.test("auditoria: http_status e nomes das chaves da resposta, nunca valores", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), {
    ok: true, status: 201, data: { eventoXmlGZipB64: "VALOR-SECRETO" },
    meta: { httpStatus: 201, responseKeys: ["eventoXmlGZipB64"] },
  });
  assertEquals(r.status, 200);
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_TEST_CANCEL")!;
  const d = a.new_data as Record<string, unknown>;
  assertEquals(d.http_status, 201);
  assertEquals(d.response_keys, ["eventoXmlGZipB64"]);
  assertFalse(JSON.stringify(a).includes("VALOR-SECRETO"));
});

Deno.test("certificado vencido: 400 expired, governo nunca chamado, nota intacta", async () => {
  const db = await seed();
  db.tables.nfse_issuers[0].cert_valid_until = new Date(NOW.getTime() - 60_000).toISOString();
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "expired" });
  assertEquals(r.seen.calls, 0);
  assertEquals(doc(db).status, "issued");
});

Deno.test("não confirmado com texto do governo: auditoria guarda gov_detail (≤ 300), nota intacta", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("uncertain", 500, {
    codes: [{ code: "HTTP_500", message: "" }, { code: "E0999", message: "Falha ao processar o evento" }],
  }));
  assertEquals(r.status, 503);
  assertEquals(doc(db).status, "issued");
  await new Promise((res) => setTimeout(res, 0));
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_TEST_CANCEL");
  assertEquals((a?.new_data as Record<string, unknown>)?.gov_detail, "E0999: Falha ao processar o evento");
});
