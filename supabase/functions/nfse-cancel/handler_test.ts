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
const ASSISTANT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DENTIST_ONLY = "d0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0";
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
  db.users.set("tok-asst", { id: ASSISTANT });
  db.users.set("tok-dent", { id: DENTIST_ONLY });
  db.tables.clinic_users = [
    { user_id: ADMIN, clinic_id: CLINIC, role: "admin", roles: ["owner"] },
    { user_id: SECRETARY, clinic_id: CLINIC, role: "secretary", roles: null },
    { user_id: ASSISTANT, clinic_id: CLINIC, role: "assistant", roles: null },
    { user_id: DENTIST_ONLY, clinic_id: CLINIC, role: "dentist", roles: ["dentist"] },
    { user_id: ADMIN, clinic_id: OTHER_CLINIC, role: "secretary", roles: ["secretary"] },
  ];
  const base = { document: "12345678000195", document_type: "cnpj", person_kind: "pj", city_ibge_code: "5002704" };
  db.tables.nfse_issuers = [
    { id: ISSUER, clinic_id: CLINIC, kind: "account", status: "test_ok", ...base },
    { id: OTHER_ISSUER, clinic_id: OTHER_CLINIC, kind: "account", status: "test_ok", ...base },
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

type Seen = { calls: number; eventCalls: number; chave?: string; gz?: string; env?: string; certPem?: string; clients: number };
async function run(
  db: FakeSupabase,
  r: Request,
  result: ApiResult<unknown> = { ok: true, status: 201, data: {} },
  eventResult: ApiResult<{ registered: boolean }> = { ok: true, status: 200, data: { registered: true } },
) {
  const seen: Seen = { calls: 0, eventCalls: 0, clients: 0 };
  const makeClient = (o: { env: "test" | "production"; certPem: string; keyPem: string }) => {
    seen.clients++;
    seen.env = o.env;
    seen.certPem = o.certPem;
    return {
      getCancelEvent: (chave: string) => {
        seen.eventCalls++;
        seen.chave = chave;
        return Promise.resolve(eventResult);
      },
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

Deno.test("nota production com chave desligada: 400 production_locked, cliente nunca chamado", async () => {
  const db = await seed({ environment: "production" });
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "production_locked" });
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
  Deno.test(`${kind}: nunca cancela sem confirmação — issued, canceled_at nulo, cancel_requested_at gravado, 202 cancel_unconfirmed`, async () => {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), fail(kind, kind === "uncertain" ? 502 : kind === "unavailable" ? 503 : 0, { retryAfterSeconds: 10 }));
    assertEquals(r.status, 202);
    assertEquals(r.body, {
      code: "cancel_unconfirmed",
      document_id: DOC,
      message: "Cancelamento em verificação — o governo não confirmou. Tente novamente mais tarde.",
      retryAfterSeconds: 10,
    });
    assertEquals(doc(db).status, "issued");
    assertEquals(doc(db).canceled_at ?? null, null);
    assertEquals(doc(db).cancellation_reason ?? null, null);
    assertEquals(doc(db).cancel_requested_at, NOW.toISOString());
    assertEquals(doc(db).cancel_justificativa, "Nota de teste emitida com valor errado");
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

Deno.test("nota manual (issuer_id null) → 400 not_app_note, nada chamado nem alterado", async () => {
  const db = await seed({ issuer_id: null });
  for (const body of [{ action: "cancel", document_id: DOC, justificativa: JUST }, { action: "withdraw", document_id: DOC }, { action: "confirm_portal_cancel", document_id: DOC }]) {
    const r = await run(db, req({ token: "tok-admin", body }));
    assertEquals(r.status, 400, body.action);
    assertEquals(r.body, { code: "not_app_note" });
    assertEquals(r.seen.calls + r.seen.eventCalls, 0);
  }
  assertEquals(db.updates.length, 0);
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
  assertEquals(r.status, 202);
  assertEquals(doc(db).status, "issued");
  await new Promise((res) => setTimeout(res, 0));
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_TEST_CANCEL");
  assertEquals((a?.new_data as Record<string, unknown>)?.gov_detail, "E0999: Falha ao processar o evento");
});

// ---- Fase 2: cancel (500 erro[]), withdraw, confirm_portal_cancel, papéis ----
const act = (action: string, extra: Record<string, unknown> = {}) => ({ action, document_id: DOC, ...extra });

Deno.test("cancel com 500 erro[] → issued + cancel_requested_at, 202 cancel_unconfirmed", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin", body: act("cancel", { justificativa: JUST }) }), fail("uncertain", 500, { codes: [{ code: "HTTP_500", message: "" }] }));
  assertEquals(r.status, 202);
  assertEquals(r.body.code, "cancel_unconfirmed");
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).canceled_at ?? null, null);
  assertEquals(doc(db).cancel_requested_at, NOW.toISOString());
});

Deno.test("cancel: nota que deixou de ser issued antes da leitura → not_cancelable, nunca sobrescreve", async () => {
  const db = await seed();
  const orig = db.from.bind(db);
  // deno-lint-ignore no-explicit-any
  (db as any).from = (t: string) => {
    if (t === "nfse_documents") doc(db).status = "superseded_by_race";
    return orig(t);
  };
  // a leitura inicial já vê o status trocado → not_cancelable, nenhuma chamada ao governo
  const r = await run(db, req({ token: "tok-admin", body: act("cancel", { justificativa: JUST }) }));
  assertEquals(r.status, 400);
  assertEquals(r.seen.calls, 0);
  assertEquals(doc(db).status, "superseded_by_race");
});

Deno.test("withdraw de queued parada há 10 min → withdrawn", async () => {
  const db = await seed({ status: "queued", access_key: null, last_attempt_at: new Date(NOW.getTime() - 600_000).toISOString() });
  const r = await run(db, req({ token: "tok-admin", body: act("withdraw") }));
  assertEquals(r.status, 200);
  assertEquals(r.body, { document_id: DOC, status: "withdrawn" });
  assertEquals(doc(db).status, "withdrawn");
  assertEquals(doc(db).rejection_message, "Retirada antes do envio");
  assertEquals(r.seen.clients + r.seen.calls + r.seen.eventCalls, 0);
});

Deno.test("withdraw de queued nunca tentada (last_attempt_at nulo) → withdrawn, nenhuma chamada ao cliente", async () => {
  const db = await seed({ status: "queued", access_key: null });
  const r = await run(db, req({ token: "tok-admin", body: act("withdraw") }));
  assertEquals(r.status, 200);
  assertEquals(doc(db).status, "withdrawn");
  assertEquals(r.seen.clients + r.seen.calls + r.seen.eventCalls, 0);
});

Deno.test("withdraw de queued reivindicada há 30 s → 409 not_withdrawable_in_flight", async () => {
  const db = await seed({ status: "queued", access_key: null, last_attempt_at: new Date(NOW.getTime() - 30_000).toISOString() });
  const r = await run(db, req({ token: "tok-admin", body: act("withdraw") }));
  assertEquals(r.status, 409);
  assertEquals(r.body, { code: "not_withdrawable_in_flight" });
  assertEquals(doc(db).status, "queued");
});

Deno.test("withdraw de pending_check/processing/issued → 409 not_withdrawable", async () => {
  for (const status of ["pending_check", "processing", "issued"]) {
    const db = await seed({ status, last_attempt_at: new Date(NOW.getTime() - 600_000).toISOString() });
    const r = await run(db, req({ token: "tok-admin", body: act("withdraw") }));
    assertEquals(r.status, 409, status);
    assertEquals(r.body, { code: "not_withdrawable" });
    assertEquals(doc(db).status, status);
    assertEquals(r.seen.clients, 0);
  }
});

Deno.test("withdraw: atualização condicional (status e janela de 120 s no UPDATE)", async () => {
  const db = await seed({ status: "queued", access_key: null, last_attempt_at: new Date(NOW.getTime() - 600_000).toISOString() });
  // alguém reivindica a nota entre a leitura e o update: o UPDATE não pode acertar nenhuma linha
  const orig = db.from.bind(db);
  let reads = 0;
  // deno-lint-ignore no-explicit-any
  (db as any).from = (t: string) => {
    const q = orig(t) as unknown as { maybeSingle: () => unknown };
    if (t === "nfse_documents") {
      const m = q.maybeSingle.bind(q);
      q.maybeSingle = () => {
        reads++;
        const res = m();
        if (reads === 1) {
          return Promise.resolve(res).then((v) => {
            doc(db).last_attempt_at = NOW.toISOString();
            return v;
          });
        }
        return res;
      };
    }
    return q;
  };
  const r = await run(db, req({ token: "tok-admin", body: act("withdraw") }));
  assertEquals(r.status, 409);
  assertEquals(r.body, { code: "not_withdrawable_in_flight" });
  assertEquals(doc(db).status, "queued");
});

Deno.test("confirm_portal_cancel com evento 404 → 409 cancel_not_found, status issued", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin", body: act("confirm_portal_cancel") }), undefined, { ok: true, status: 404, data: { registered: false } });
  assertEquals(r.status, 409);
  assertEquals(r.body, { code: "cancel_not_found" });
  assertEquals(doc(db).status, "issued");
  assertEquals(db.updates.length, 0);
  assertEquals(r.seen.eventCalls, 1);
  assertEquals(r.seen.calls, 0);
});

Deno.test("confirm_portal_cancel com evento 200 → canceled", async () => {
  const db = await seed({ cancel_justificativa: "Nota emitida com valor errado" });
  const r = await run(db, req({ token: "tok-admin", body: act("confirm_portal_cancel") }));
  assertEquals(r.status, 200);
  assertEquals(r.body, { document_id: DOC, status: "canceled" });
  assertEquals(doc(db).status, "canceled");
  assertEquals(doc(db).canceled_at, NOW.toISOString());
  assertEquals(doc(db).cancellation_reason, "Nota emitida com valor errado");
  assertEquals(r.seen.calls, 0);
});

Deno.test("confirm_portal_cancel com timeout/5xx/rede → 503, nota issued, nada muda", async () => {
  for (const kind of ["timeout", "network", "uncertain", "unavailable"] as const) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin", body: act("confirm_portal_cancel") }), undefined, fail(kind, 500));
    assertEquals(r.status, 503, kind);
    assertEquals(r.body.code, "cancel_check_failed");
    assertEquals(doc(db).status, "issued");
    assertEquals(db.updates.length, 0);
  }
});

Deno.test("confirm_portal_cancel de nota que não está issued → 400 not_cancelable; production travada → 400 production_locked", async () => {
  const a = await seed({ status: "queued", access_key: null });
  assertEquals((await run(a, req({ token: "tok-admin", body: act("confirm_portal_cancel") }))).body, { code: "not_cancelable" });
  const b = await seed({ environment: "production" });
  const r = await run(b, req({ token: "tok-admin", body: act("confirm_portal_cancel") }));
  assertEquals(r.body, { code: "production_locked" });
  assertEquals(r.seen.eventCalls, 0);
});

// 03/12/2026: a secretária (assistant) é quem cancela notas na clínica → pode cancelar/retirar/confirmar.
Deno.test("assistant (secretária) pode retirar da fila e pedir cancelamento", async () => {
  const q = await seed({ status: "queued" });
  const w = await run(q, req({ token: "tok-asst", body: act("withdraw") }));
  assertEquals(w.status, 200, w.text);
  const i = await seed();
  const c = await run(i, req({ token: "tok-asst", body: act("cancel", { justificativa: JUST }) }));
  assertEquals(c.status, 200, c.text);
  assertEquals(c.seen.calls, 1); // pedido de cancelamento enviado ao governo
});

Deno.test("dentista-só → 403 em cancel/withdraw/confirm, idêntico ao 403 de nota alheia", async () => {
  const db = await seed({ status: "queued" });
  const alheia = await run(db, req({ token: "tok-admin", body: { action: "withdraw", document_id: OTHER_DOC } }));
  for (const body of [act("cancel", { justificativa: JUST }), act("withdraw"), act("confirm_portal_cancel")]) {
    const r = await run(db, req({ token: "tok-dent", body }));
    assertEquals(r.status, 403, String(body.action));
    assertEquals(r.text, alheia.text);
    assertEquals(r.seen.clients + r.seen.calls + r.seen.eventCalls, 0);
  }
  assertEquals(db.updates.length, 0);
});

Deno.test("action desconhecida → 400 bad_request", async () => {
  const db = await seed();
  assertEquals((await run(db, req({ token: "tok-admin", body: act("explode") }))).status, 400);
});

Deno.test("logs de withdraw/confirm sem CPF, XML ou corpos", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin", body: act("confirm_portal_cancel") }), undefined, fail("uncertain", 500, { codes: [{ code: "E1", message: "12345678901 <xml>" }] }));
  assertFalse(r.out.includes("12345678901") || r.out.includes("<xml"));
});

// ---- Fix round 1: pedido gravado antes do envio ----
type Chain = { eq: () => Chain; select: () => Chain; then: (res: (v: unknown) => unknown) => Promise<unknown> };
// Faz o UPDATE que grava status canceled falhar (erro) ou não acertar linha; os demais seguem normais.
function breakCanceledUpdate(db: FakeSupabase, mode: "error" | "zero" | "zero_but_canceled") {
  const orig = db.from.bind(db);
  // deno-lint-ignore no-explicit-any
  (db as any).from = (t: string) => {
    // deno-lint-ignore no-explicit-any
    const q = orig(t) as any;
    const u = q.update.bind(q);
    q.update = (patch: Record<string, unknown>) => {
      if (t !== "nfse_documents" || patch.status !== "canceled") return u(patch);
      if (mode === "zero_but_canceled") doc(db).status = "canceled";
      const result = mode === "error" ? { data: null, error: { message: "boom" } } : { data: [], error: null };
      const ch: Chain = { eq: () => ch, select: () => ch, then: (res) => Promise.resolve(result).then(res) };
      return ch;
    };
    return q;
  };
}

Deno.test("evento aceito mas update falha → 202, cancel_requested_at preenchido, status issued", async () => {
  const db = await seed();
  breakCanceledUpdate(db, "error");
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 202);
  assertEquals(r.body.code, "cancel_unconfirmed");
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).cancel_requested_at, NOW.toISOString());
  assertEquals(r.seen.calls, 1);
});

Deno.test("evento aceito, update acerta 0 linhas e a nota não está canceled → 202, cancel_requested_at preenchido", async () => {
  const db = await seed();
  breakCanceledUpdate(db, "zero");
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 202);
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).cancel_requested_at, NOW.toISOString());
});

Deno.test("evento aceito, update acerta 0 linhas mas outro processo já cancelou → 200 canceled", async () => {
  const db = await seed();
  breakCanceledUpdate(db, "zero_but_canceled");
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 200);
  assertEquals(r.body, { document_id: DOC, status: "canceled" });
});

Deno.test("confirm_portal_cancel: update falha ou 0 linhas sem a nota canceled → 500, status issued", async () => {
  for (const mode of ["error", "zero"] as const) {
    const db = await seed();
    breakCanceledUpdate(db, mode);
    const r = await run(db, req({ token: "tok-admin", body: act("confirm_portal_cancel") }));
    assertEquals(r.status, 500, mode);
    assertEquals(doc(db).status, "issued");
  }
});

Deno.test("confirm_portal_cancel: 0 linhas mas outro processo já cancelou → 200", async () => {
  const db = await seed();
  breakCanceledUpdate(db, "zero_but_canceled");
  const r = await run(db, req({ token: "tok-admin", body: act("confirm_portal_cancel") }));
  assertEquals(r.status, 200);
});

Deno.test("evento recusado (rejected/auth/client_config) → cancel_requested_at volta a NULL", async () => {
  for (const res of [fail("rejected", 400, { codes: [{ code: "E0840", message: "x" }] }), fail("auth", 401)]) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), res);
    assertEquals(r.status, 400);
    assertEquals(doc(db).status, "issued");
    assertEquals(doc(db).cancel_requested_at ?? null, null);
    assertEquals(doc(db).cancel_justificativa ?? null, null);
  }
  const db = await seed();
  await run(db, req({ token: "tok-admin" }), {
    ok: false, status: 0, kind: "client_config", codes: [{ code: "CLIENT_CONFIG", message: "" }], meta: { httpStatus: 0, responseKeys: [] },
  });
  assertEquals(doc(db).cancel_requested_at ?? null, null);
});

Deno.test("recusa depois de tentativa incerta anterior preserva o pedido anterior", async () => {
  const before = "2026-12-01T12:00:00.000Z";
  const db = await seed({ cancel_requested_at: before, cancel_justificativa: "Primeira tentativa incerta" });
  await run(db, req({ token: "tok-admin" }), fail("rejected", 400, { codes: [{ code: "E0840", message: "x" }] }));
  assertEquals(doc(db).cancel_requested_at, before);
  assertEquals(doc(db).cancel_justificativa, "Primeira tentativa incerta");
});

Deno.test("falha ao gravar cancel_requested_at antes do envio → 500 sem chamar o governo", async () => {
  const db = await seed();
  db.failOn = "nfse_documents:update";
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 500);
  assertEquals(r.seen.calls, 0);
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).cancel_requested_at ?? null, null);
});
