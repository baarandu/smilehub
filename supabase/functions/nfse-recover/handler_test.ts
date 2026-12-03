import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encryptCredential } from "../_shared/nfse/crypto.ts";
import { parsePfx } from "../_shared/nfse/pfx.ts";
import { packXml, unpackXml } from "../_shared/nfse/pack.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { makeTestCert } from "../_shared/nfse/testing/fixtures.ts";
import { capture, FakeSupabase, type Row } from "../_shared/nfse/testing/fakeSupabase.ts";
import { handler } from "./handler.ts";

const CLINIC = "11111111-1111-4111-8111-111111111111";
const OTHER_CLINIC = "22222222-2222-4222-8222-222222222222";
const ISSUER = "33333333-3333-4333-8333-333333333333";
const DOC = "99999999-9999-4999-8999-999999999999";
const DOC2 = "88888888-8888-4888-8888-888888888888";
const DOC3 = "77777777-7777-4777-8777-777777777777";
const FT = "55555555-5555-4555-8555-555555555555";
const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ASSISTANT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DENTIST = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OUTSIDER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const KEY = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
const CRON = "cron-secret-de-teste-0123456789";
const CHAVE = "5002704" + "2".repeat(43);
const NOW = new Date("2026-12-02T12:00:00Z");
const ORPHAN_MS = 120_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const later = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const dpsIdOf = (n: number) => "DPS" + "5002704" + "2" + "12345678000195" + "00001" + String(n).padStart(15, "0");
const NFSE_XML = `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${CHAVE}"><nNFSe>42</nNFSe></infNFSe></NFSe>`;

const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);

const ms = (s: unknown) => (s ? Date.parse(String(s)) : NaN);

/** FakeSupabase + emulação das rpcs nfse_claim_document / nfse_claim_due (mesma condição do SQL). */
class RecoverDb extends FakeSupabase {
  now = NOW;
  private due(d: Row, orphanMs: number): boolean {
    const t = this.now.getTime();
    const orphan = ms(d.last_attempt_at) < t - orphanMs;
    if (["processing", "pending_check"].includes(String(d.status))) return orphan;
    if (d.status === "queued") return orphan && ms(d.next_attempt_at) <= t;
    return false;
  }
  override rpc(fn: string, args: Row = {}) {
    if (fn !== "nfse_claim_document" && fn !== "nfse_claim_due") return super.rpc(fn, args);
    this.rpcCalls.push({ fn, args: { ...args } });
    const orphanMs = ORPHAN_MS;
    const docs = this.tables.nfse_documents ?? [];
    const nowIso = this.now.toISOString();
    if (fn === "nfse_claim_document") {
      const out = docs.filter((d) => d.id === args.p_document_id && this.due(d, orphanMs)).map((d) => {
        d.last_attempt_at = nowIso;
        d.attempt_count = Number(d.attempt_count ?? 0) + 1;
        return { ...d };
      });
      return Promise.resolve({ data: out, error: null });
    }
    const t = this.now.getTime();
    const out = docs
      .filter((d) =>
        this.due(d, orphanMs) ||
        (d.status === "issued" && d.cancel_requested_at &&
          (!d.cancel_checked_at || ms(d.cancel_checked_at) < t - 15 * 60_000))
      )
      .sort((a, b) => ms(a.last_attempt_at) - ms(b.last_attempt_at))
      .slice(0, Number(args.p_limit))
      .map((d) => {
        if (d.status === "issued") d.cancel_checked_at = nowIso;
        else {
          d.last_attempt_at = nowIso;
          d.attempt_count = Number(d.attempt_count ?? 0) + 1;
        }
        return { ...d };
      });
    return Promise.resolve({ data: out, error: null });
  }
}

function docRow(extra: Row = {}): Row {
  return {
    id: DOC,
    clinic_id: CLINIC,
    issuer_id: ISSUER,
    environment: "test",
    status: "pending_check",
    financial_transaction_id: FT,
    dps_id: dpsIdOf(7),
    dps_number: 7,
    invoice_number: dpsIdOf(7),
    competence: "2026-11-01",
    taker_document_type: "cpf",
    taker_document: "12345678909",
    taker_name: "Fulano Tomador",
    service_description: "Serviços odontológicos",
    service_value: 150,
    attempt_count: 1,
    last_attempt_at: ago(10 * 60_000),
    next_attempt_at: null,
    queued_since: null,
    cancel_requested_at: null,
    cancel_justificativa: null,
    cancel_checked_at: null,
    access_key: null,
    ...extra,
  };
}

async function seed(docs: Row[] = [docRow()]) {
  const db = new RecoverDb();
  db.users.set("tok-admin", { id: ADMIN });
  db.users.set("tok-asst", { id: ASSISTANT });
  db.users.set("tok-dent", { id: DENTIST });
  db.users.set("tok-out", { id: OUTSIDER });
  db.tables.clinic_users = [
    { user_id: ADMIN, clinic_id: CLINIC, role: "admin", roles: ["owner"] },
    { user_id: ASSISTANT, clinic_id: CLINIC, role: "assistant", roles: ["assistant"] },
    { user_id: DENTIST, clinic_id: CLINIC, role: "dentist", roles: ["dentist"] },
    { user_id: OUTSIDER, clinic_id: OTHER_CLINIC, role: "admin", roles: ["admin"] },
  ];
  db.tables.nfse_issuers = [{
    id: ISSUER,
    clinic_id: CLINIC,
    status: "test_ok",
    kind: "account",
    document: "12345678000195",
    document_type: "cnpj",
    person_kind: "pj",
    city_ibge_code: "5002704",
    municipal_registration: "12345",
    tax_regime: "simples",
    special_regime: "0",
    service_code: "041201",
  }];
  db.tables.clinic_features = [{ clinic_id: CLINIC, feature: "nfse" }, { clinic_id: OTHER_CLINIC, feature: "nfse" }];
  const k = await encryptCredential(keyPem, ISSUER, "key", KEY);
  const c = await encryptCredential(certPem, ISSUER, "chain", KEY);
  db.tables.nfse_issuer_credentials = [{
    issuer_id: ISSUER,
    key_ciphertext: k.ciphertext,
    key_iv: k.iv,
    cert_chain_ciphertext: c.ciphertext,
    chain_iv: c.iv,
  }];
  db.tables.nfse_documents = docs.map((d) => ({ ...d }));
  db.tables.audit_logs = [];
  return db;
}

type R<T> = ApiResult<T>;
type Mock = {
  head?: () => R<{ exists: boolean }>;
  getDps?: () => R<{ chaveAcesso: string }>;
  post?: () => R<{ chaveAcesso?: string; nfseXmlGZipB64?: string }>;
  cancel?: () => R<{ registered: boolean }>;
  gz?: string;
};
type Calls = { seq: string[]; posts: string[]; makeEnv: string[] };

function makeClientFor(m: Mock, calls: Calls) {
  return (o: { env: "test" | "production" }) => {
    calls.makeEnv.push(o.env);
    return {
      headDps: () => {
        calls.seq.push("head");
        return Promise.resolve(m.head ? m.head() : { ok: true, status: 404, data: { exists: false } });
      },
      getDps: () => {
        calls.seq.push("getDps");
        return Promise.resolve(m.getDps ? m.getDps() : { ok: true, status: 200, data: { chaveAcesso: CHAVE } });
      },
      postDps: (gz: string) => {
        calls.seq.push("post");
        calls.posts.push(gz);
        return Promise.resolve(m.post ? m.post() : { ok: false, status: 0, kind: "timeout", codes: [] });
      },
      getNfse: () => {
        calls.seq.push("getNfse");
        return Promise.resolve({ ok: true, status: 200, data: { nfseXmlGZipB64: m.gz } });
      },
      getCancelEvent: () => {
        calls.seq.push("cancelEvent");
        return Promise.resolve(m.cancel ? m.cancel() : { ok: true, status: 404, data: { registered: false } });
      },
    } as unknown as NfseClient;
  };
}

async function run(
  db: RecoverDb,
  o: { token?: string; body?: unknown; cron?: string; at?: Date; mock?: Mock; cronSecret?: string; clock?: () => Date } = {},
) {
  const at = o.at ?? NOW;
  db.now = at;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (o.token !== undefined) headers.Authorization = `Bearer ${o.token}`;
  if (o.cron !== undefined) headers["x-nfse-cron"] = o.cron;
  const req = new Request("http://localhost/nfse-recover", {
    method: "POST",
    headers,
    body: JSON.stringify(o.body ?? { document_id: DOC }),
  });
  const calls: Calls = { seq: [], posts: [], makeEnv: [] };
  const { result: res, out } = await capture(() =>
    handler(req, {
      supabase: db,
      keyB64: KEY,
      cronSecret: o.cronSecret ?? CRON,
      makeClient: makeClientFor(o.mock ?? {}, calls),
      now: o.clock ?? (() => at),
    })
  );
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 0));
  return { status: res.status, body: JSON.parse(text), text, out, calls };
}

const doc = (db: RecoverDb, id = DOC) => db.tables.nfse_documents.find((d) => d.id === id)!;
const fail = (kind: "timeout" | "network" | "unavailable" | "uncertain" | "client_config" | "auth" | "rejected", status = 0, extra: Row = {}) =>
  ({ ok: false, status, kind, codes: [], ...extra }) as ApiResult<never>;
const reserveCalls = (db: RecoverDb) => db.rpcCalls.filter((c) => c.fn === "nfse_reserve_dps");

Deno.test("pending_check + HEAD existe → issued com chave do GET /dps, sem POST", async () => {
  const db = await seed();
  const r = await run(db, {
    token: "tok-admin",
    mock: { head: () => ({ ok: true, status: 200, data: { exists: true } }), gz: await packXml(NFSE_XML) },
  });
  assertEquals(r.status, 200);
  assertEquals(r.body, { status: "issued", stale: false });
  assertEquals(r.calls.seq, ["head", "getDps", "getNfse"]);
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).access_key, CHAVE);
  assertEquals(doc(db).invoice_number, "42");
  assertEquals(doc(db).attempt_count, 2);
  assertEquals(r.calls.makeEnv, ["test"]);
  assertEquals(db.rpcCalls.find((c) => c.fn === "nfse_claim_document")!.args, {
    p_document_id: DOC,
    p_orphan_after: "2 minutes",
  });
});

Deno.test("pending_check + HEAD 404 → POST com o mesmo dps_id", async () => {
  const db = await seed();
  const r = await run(db, {
    token: "tok-asst",
    mock: { post: () => ({ ok: true, status: 201, data: { chaveAcesso: CHAVE, nfseXmlGZipB64: "" } }) },
  });
  assertEquals(r.status, 200);
  assertEquals(r.body.status, "issued");
  assertEquals(r.calls.seq.slice(0, 2), ["head", "post"]);
  const xml = await unpackXml(r.calls.posts[0]);
  assertEquals(xml.match(/Id="(DPS\d+)"/)![1], dpsIdOf(7));
  assertEquals(xml.match(/<dCompet>([^<]+)</)![1], "2026-11-01");
  assertEquals(doc(db).dps_id, dpsIdOf(7));
  assertEquals(doc(db).status, "issued");
});

Deno.test("queued vencido → HEAD antes do POST", async () => {
  const db = await seed([docRow({
    status: "queued",
    next_attempt_at: ago(60_000),
    queued_since: ago(20 * 60_000),
    last_attempt_at: ago(6 * 60_000),
  })]);
  const r = await run(db, {
    token: "tok-admin",
    mock: { post: () => ({ ok: true, status: 201, data: { chaveAcesso: CHAVE } }) },
  });
  assertEquals(r.status, 200);
  assertEquals(r.calls.seq.slice(0, 2), ["head", "post"]);
  assertEquals(doc(db).status, "issued");
});

Deno.test("queued + 503 de novo → next_attempt_at com 2ª espera (15 min), attempt_count 2", async () => {
  const db = await seed([docRow({
    status: "queued",
    attempt_count: 1,
    next_attempt_at: ago(60_000),
    queued_since: ago(6 * 60_000),
    last_attempt_at: ago(6 * 60_000),
  })]);
  const r = await run(db, { token: "tok-admin", mock: { post: () => fail("unavailable", 503) } });
  assertEquals(r.status, 200);
  assertEquals(r.body, { status: "queued", stale: false });
  assertEquals(doc(db).status, "queued");
  assertEquals(doc(db).attempt_count, 2);
  assertEquals(doc(db).next_attempt_at, later(15 * 60_000));
  assertEquals(doc(db).queued_since, ago(6 * 60_000));
});

Deno.test("queued + HEAD 503 → continua queued com a próxima espera (não vira pending_check, sem POST)", async () => {
  const db = await seed([docRow({
    status: "queued",
    attempt_count: 1,
    next_attempt_at: ago(60_000),
    queued_since: ago(6 * 60_000),
    last_attempt_at: ago(6 * 60_000),
  })]);
  const r = await run(db, { token: "tok-admin", mock: { head: () => fail("unavailable", 503) } });
  assertEquals(r.body, { status: "queued", stale: false });
  assertEquals(r.calls.seq, ["head"]);
  assertEquals(doc(db).status, "queued");
  assertEquals(doc(db).attempt_count, 2);
  assertEquals(doc(db).next_attempt_at, later(15 * 60_000));
});

Deno.test("pending_check + 503 no reenvio → continua pending_check", async () => {
  const db = await seed();
  const r = await run(db, { token: "tok-admin", mock: { post: () => fail("unavailable", 503) } });
  assertEquals(r.status, 200);
  assertEquals(r.body, { status: "pending_check", stale: false });
  assertEquals(r.calls.seq, ["head", "post"]);
  assertEquals(doc(db).status, "pending_check");
  assertEquals(doc(db).queued_since, null);
  assertFalse(db.updates.some((u) => u.patch.status === "queued"));
});

Deno.test("client_config durante a recuperação mantém queued/pending_check", async () => {
  for (
    const [status, mock] of [
      ["pending_check", { post: () => fail("client_config") }],
      ["pending_check", { head: () => fail("client_config") }],
      ["queued", { post: () => fail("client_config") }],
      ["queued", { head: () => fail("client_config") }],
    ] as [string, Mock][]
  ) {
    const extra = status === "queued"
      ? { status, next_attempt_at: ago(60_000), queued_since: ago(30 * 60_000) }
      : { status };
    const db = await seed([docRow(extra)]);
    const r = await run(db, { token: "tok-admin", mock });
    assertEquals(r.status, 200, status);
    assertEquals(r.body.status, status);
    assertEquals(doc(db).status, status);
    assertEquals(doc(db).rejection_code ?? null, null);
    assertEquals(doc(db).attempt_count, 2);
    assertEquals(doc(db).last_attempt_at, NOW.toISOString());
    assertFalse(db.updates.some((u) => u.patch.status === "rejected"));
    const a = db.tables.audit_logs.find((x) => x.action === "NFSE_RECOVER")!;
    assertEquals((a.new_data as Row).outcome, "client_config_kept");
  }
});

Deno.test("segunda chamada dentro de ORPHAN_AFTER → 409 not_due", async () => {
  const db = await seed();
  const first = await run(db, { token: "tok-admin", mock: { head: () => fail("timeout") } });
  assertEquals(first.body.status, "pending_check");
  const at2 = new Date(NOW.getTime() + 30_000);
  const second = await run(db, { token: "tok-admin", at: at2 });
  assertEquals(second.status, 409);
  assertEquals(second.body, { code: "not_due", retry_at: later(ORPHAN_MS) });
  assertEquals(second.calls.seq, []);
  // queued ainda não vencido → retry_at = next_attempt_at
  const db2 = await seed([docRow({ status: "queued", next_attempt_at: later(9 * 60_000), last_attempt_at: ago(60 * 60_000) })]);
  const q = await run(db2, { token: "tok-admin" });
  assertEquals(q.status, 409);
  assertEquals(q.body, { code: "not_due", retry_at: later(9 * 60_000) });
  assertEquals(q.calls.seq, []);
});

Deno.test("cancel_requested_at + evento 404 → continua issued", async () => {
  const db = await seed([docRow({ status: "issued", access_key: CHAVE, cancel_requested_at: ago(3600_000), cancel_justificativa: "Erro na emissão da nota" })]);
  const r = await run(db, { token: "tok-admin" });
  assertEquals(r.status, 200);
  assertEquals(r.body, { status: "issued", stale: false });
  assertEquals(r.calls.seq, ["cancelEvent"]);
  assertEquals(doc(db).status, "issued");
  assertEquals(doc(db).canceled_at ?? null, null);
  assertEquals(doc(db).cancel_checked_at, NOW.toISOString());
});

Deno.test("cancel_requested_at + evento 200 → canceled", async () => {
  const db = await seed([docRow({ status: "issued", access_key: CHAVE, cancel_requested_at: ago(3600_000), cancel_justificativa: "Erro na emissão da nota" })]);
  const r = await run(db, { token: "tok-admin", mock: { cancel: () => ({ ok: true, status: 200, data: { registered: true } }) } });
  assertEquals(r.status, 200);
  assertEquals(r.body, { status: "canceled", stale: false });
  assertEquals(doc(db).status, "canceled");
  assertEquals(doc(db).canceled_at, NOW.toISOString());
  assertEquals(doc(db).cancellation_reason, "Erro na emissão da nota");
});

Deno.test("cancelamento: timeout na consulta → continua issued (e 5xx, relé, registered:false 200)", async () => {
  for (
    const cancel of [
      () => fail("timeout"),
      () => fail("uncertain", 500),
      () => fail("unavailable", 503),
      () => fail("client_config"),
      () => fail("network"),
      () => ({ ok: true, status: 200, data: { registered: false } }),
    ] as (() => R<{ registered: boolean }>)[]
  ) {
    const db = await seed([docRow({ status: "issued", access_key: CHAVE, cancel_requested_at: ago(3600_000) })]);
    const r = await run(db, { token: "tok-admin", mock: { cancel } });
    assertEquals(r.status, 200);
    assertEquals(r.body.status, "issued");
    assertEquals(doc(db).status, "issued");
    assertFalse(db.updates.some((u) => u.patch.status === "canceled"));
  }
});

Deno.test("batch sem header → 401; com header → processa só as linhas devolvidas pelo claim", async () => {
  const docs = [
    docRow({ id: DOC, status: "pending_check" }), // vencida
    docRow({ id: DOC2, status: "pending_check", dps_id: dpsIdOf(8), dps_number: 8, last_attempt_at: ago(30_000) }), // não vencida
    docRow({ id: DOC3, status: "issued", access_key: CHAVE, cancel_requested_at: ago(3600_000), dps_id: dpsIdOf(9), dps_number: 9 }),
  ];
  // sem header, header errado, segredo não configurado: o mesmo 401
  const db0 = await seed(docs);
  const noHeader = await run(db0, { body: { batch: true } });
  const wrong = await run(db0, { body: { batch: true }, cron: CRON + "x" });
  const short = await run(db0, { body: { batch: true }, cron: "x" });
  const unset = await run(db0, { body: { batch: true }, cron: "", cronSecret: "" });
  for (const r of [noHeader, wrong, short, unset]) {
    assertEquals(r.status, 401);
    assertEquals(r.text, noHeader.text);
    assertEquals(r.calls.seq, []);
  }
  // JWT de membro não substitui o segredo do cron
  const asMember = await run(db0, { body: { batch: true }, token: "tok-admin" });
  assertEquals(asMember.status, 401);
  assertEquals(db0.rpcCalls.length, 0);

  const db = await seed(docs);
  const r = await run(db, {
    body: { batch: true },
    cron: CRON,
    mock: { head: () => ({ ok: true, status: 200, data: { exists: true } }) },
  });
  assertEquals(r.status, 200);
  assertEquals(r.body, { processed: 2, by_status: { issued: 2 } });
  assertEquals(db.rpcCalls.find((c) => c.fn === "nfse_claim_due")!.args, { p_limit: 5, p_orphan_after: "2 minutes" });
  assertEquals(doc(db, DOC).status, "issued");
  assertEquals(doc(db, DOC2).status, "pending_check"); // não devolvida pelo claim: intocada
  assertEquals(doc(db, DOC2).attempt_count, 1);
  assertEquals(doc(db, DOC3).status, "issued"); // evento 404: segue issued
  assertEquals(r.calls.seq, ["head", "getDps", "getNfse", "cancelEvent"]);
  assertFalse(r.out.includes(CRON));
});

Deno.test("batch: falha numa linha não interrompe as outras", async () => {
  const db = await seed([
    docRow({ id: DOC, status: "pending_check", issuer_id: "00000000-0000-4000-8000-000000000000", last_attempt_at: ago(20 * 60_000) }),
    docRow({ id: DOC2, status: "pending_check", dps_id: dpsIdOf(8), dps_number: 8 }),
  ]);
  const r = await run(db, { body: { batch: true }, cron: CRON, mock: { post: () => fail("unavailable", 503) } });
  assertEquals(r.status, 200);
  assertEquals(r.body, { processed: 2, by_status: { error: 1, pending_check: 1 } });
  assertEquals(doc(db, DOC).status, "pending_check");
});

Deno.test("queued há 25 h → stale true", async () => {
  const db = await seed([docRow({
    status: "queued",
    attempt_count: 30,
    next_attempt_at: ago(60_000),
    queued_since: ago(25 * 3600_000),
    last_attempt_at: ago(61 * 60_000),
  })]);
  const r = await run(db, { token: "tok-admin", mock: { post: () => fail("unavailable", 503) } });
  assertEquals(r.body, { status: "queued", stale: true });
  assertEquals(doc(db).next_attempt_at, later(60 * 60_000));
  // 23 h → não stale
  const db2 = await seed([docRow({ status: "queued", next_attempt_at: ago(60_000), queued_since: ago(23 * 3600_000) })]);
  const r2 = await run(db2, { token: "tok-admin", mock: { post: () => fail("unavailable", 503) } });
  assertEquals(r2.body, { status: "queued", stale: false });
});

Deno.test("nota de teste sem pagamento (financial_transaction_id NULL) é recuperada", async () => {
  const db = await seed([docRow({ financial_transaction_id: null, status: "queued", next_attempt_at: ago(60_000), queued_since: ago(30 * 60_000) })]);
  const r = await run(db, { token: "tok-admin", mock: { post: () => ({ ok: true, status: 201, data: { chaveAcesso: CHAVE } }) } });
  assertEquals(r.body, { status: "issued", stale: false });
  assertEquals(doc(db).status, "issued");
  const db2 = await seed([docRow({ financial_transaction_id: null })]);
  const b = await run(db2, { body: { batch: true }, cron: CRON, mock: { head: () => ({ ok: true, status: 200, data: { exists: true } }) } });
  assertEquals(b.body, { processed: 1, by_status: { issued: 1 } });
});

Deno.test("nunca chama nfse_reserve_dps", async () => {
  const flows: [Row[], Mock, Record<string, unknown>][] = [
    [[docRow()], { post: () => fail("unavailable", 503) }, {}],
    [[docRow()], { post: () => fail("timeout") }, {}],
    [[docRow()], { post: () => ({ ok: false, status: 400, kind: "rejected", codes: [{ code: "E9", message: "x" }] }) }, {}],
    [[docRow({ status: "queued", next_attempt_at: ago(1) })], { post: () => fail("unavailable", 503) }, {}],
    [[docRow({ status: "processing" })], { post: () => fail("client_config") }, {}],
    [[docRow()], { head: () => ({ ok: true, status: 200, data: { exists: true } }) }, { batch: true }],
  ];
  for (const [docs, mock, body] of flows) {
    const db = await seed(docs);
    const spy: string[] = [];
    const orig = db.rpc.bind(db);
    db.rpc = (fn: string, args?: Row) => {
      spy.push(fn);
      return orig(fn, args);
    };
    const batch = (body as Row).batch === true;
    await run(db, batch ? { body, cron: CRON, mock } : { token: "tok-admin", mock });
    assertFalse(spy.includes("nfse_reserve_dps"), spy.join(","));
    assertEquals(reserveCalls(db).length, 0);
    assert(spy.length > 0);
  }
});

Deno.test("acesso: sem token 401; dentista-só, outra clínica e nota inexistente → 403 idêntico, nada reivindicado", async () => {
  const db = await seed();
  const none = await run(db, {});
  assertEquals(none.status, 401);
  const dent = await run(db, { token: "tok-dent" });
  const out = await run(db, { token: "tok-out" });
  const missing = await run(db, { token: "tok-admin", body: { document_id: DOC2 } });
  for (const r of [dent, out, missing]) {
    assertEquals(r.status, 403);
    assertEquals(r.text, dent.text);
    assertEquals(r.calls.seq, []);
  }
  const bad = await run(db, { token: "tok-admin", body: { document_id: "x" } });
  assertEquals(bad.status, 400);
  assertFalse(db.rpcCalls.some((c) => c.fn.startsWith("nfse_claim")));
  assertEquals(doc(db).attempt_count, 1);
});

Deno.test("nota já resolvida (rejected/issued sem cancelamento) → 200 com o status, sem reivindicar nem chamar o governo", async () => {
  for (const status of ["rejected", "issued", "canceled", "withdrawn"]) {
    const db = await seed([docRow({ status, access_key: status === "issued" ? CHAVE : null })]);
    const r = await run(db, { token: "tok-admin" });
    assertEquals(r.status, 200);
    assertEquals(r.body, { status, stale: false });
    assertEquals(r.calls.seq, []);
    assertFalse(db.rpcCalls.some((c) => c.fn.startsWith("nfse_claim")));
  }
});

Deno.test("logs e auditoria sem CPF do tomador, nome, DPS compactado ou segredo do cron", async () => {
  const db = await seed();
  const r = await run(db, { token: "tok-admin", mock: { post: () => fail("uncertain", 500) } });
  const b = await run(db, { body: { batch: true }, cron: CRON, at: new Date(NOW.getTime() + 10 * 60_000) });
  const all = r.out + b.out + JSON.stringify(db.tables.audit_logs);
  for (const s of ["12345678909", "Fulano", "H4sI", "<DPS", CRON]) assertFalse(all.includes(s), s);
});

for (
  const [name, head] of [
    ["queued + HEAD timeout → continua queued com próxima tentativa", () => fail("timeout")],
    ["queued + HEAD uncertain → continua queued", () => fail("uncertain", 500)],
    ["queued + HEAD network → continua queued", () => fail("network")],
  ] as [string, () => R<{ exists: boolean }>][]
) {
  Deno.test(name, async () => {
    const db = await seed([docRow({
      status: "queued",
      attempt_count: 1,
      next_attempt_at: ago(60_000),
      queued_since: ago(6 * 60_000),
      last_attempt_at: ago(6 * 60_000),
    })]);
    const r = await run(db, { token: "tok-admin", mock: { head } });
    assertEquals(r.body, { status: "queued", stale: false });
    assertEquals(r.calls.seq, ["head"]); // sem POST
    assertEquals(doc(db).status, "queued");
    assertEquals(doc(db).attempt_count, 2);
    assertEquals(doc(db).next_attempt_at, later(15 * 60_000));
    assertEquals(doc(db).queued_since, ago(6 * 60_000));
    assertFalse(db.updates.some((u) => u.patch.status === "pending_check"));
  });
}

Deno.test("batch pede no máximo 5 linhas ao claim", async () => {
  const docs = Array.from({ length: 8 }, (_, i) =>
    docRow({
      id: crypto.randomUUID(),
      dps_id: dpsIdOf(10 + i),
      dps_number: 10 + i,
      last_attempt_at: ago((20 + i) * 60_000),
    }));
  const db = await seed(docs);
  const r = await run(db, { body: { batch: true }, cron: CRON, mock: { head: () => ({ ok: true, status: 200, data: { exists: true } }) } });
  assertEquals(db.rpcCalls.find((c) => c.fn === "nfse_claim_due")!.args.p_limit, 5);
  assertEquals(r.body, { processed: 5, by_status: { issued: 5 } });
  assertEquals(db.tables.nfse_documents.filter((d) => d.status === "pending_check").length, 3);
});

Deno.test("batch respeita orçamento de tempo: para antes de iniciar item após 60 s", async () => {
  const ids = [DOC, DOC2, DOC3];
  const db = await seed(ids.map((id, i) =>
    docRow({ id, dps_id: dpsIdOf(7 + i), dps_number: 7 + i, last_attempt_at: ago((30 - i) * 60_000) })
  ));
  // cada HEAD "demora" 35 s: o 1º item começa em t0, o 2º em t0+35 s, o 3º começaria em t0+70 s → não começa
  let t = NOW.getTime();
  const r = await run(db, {
    body: { batch: true },
    cron: CRON,
    clock: () => new Date(t),
    mock: {
      head: () => {
        t += 35_000;
        return { ok: true, status: 200, data: { exists: true } };
      },
    },
  });
  assertEquals(r.status, 200);
  assertEquals(r.body, { processed: 2, deferred: 1, by_status: { issued: 2 } });
  assertEquals(r.calls.seq.filter((s) => s === "head").length, 2);
  assertEquals(doc(db, DOC).status, "issued");
  assertEquals(doc(db, DOC2).status, "issued");
  // a 3ª foi reivindicada (last_attempt_at carimbado) mas não começou: fica para a próxima execução
  assertEquals(doc(db, DOC3).status, "pending_check");
  assertEquals(doc(db, DOC3).last_attempt_at, NOW.toISOString());
});

Deno.test("reenvio de nota de PRODUÇÃO segue a chave production_layout_v2 (desligada = leiaute antigo; ligada = novo)", async () => {
  for (const enabled of [false, true]) {
    const db = await seed([docRow({ environment: "production" })]);
    db.productionEnabled = true;
    db.tables.nfse_issuers[0].approx_tax_rate = 7.98;
    db.tables.nfse_runtime_flags = [{ key: "production_layout_v2", enabled }];
    const r = await run(db, {
      token: "tok-asst",
      mock: { post: () => ({ ok: true, status: 201, data: { chaveAcesso: CHAVE, nfseXmlGZipB64: "" } }) },
    });
    assertEquals(r.status, 200);
    assertEquals(r.calls.makeEnv, ["production"]);
    const xml = await unpackXml(r.calls.posts[0]);
    assertStringIncludes(xml, "<tpAmb>1</tpAmb>");
    assertEquals(xml.includes("<finNFSe>0</finNFSe>"), enabled);
    assertEquals(xml.includes("<indDest>"), enabled);
  }
});
