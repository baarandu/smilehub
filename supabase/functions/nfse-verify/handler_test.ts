import { assert, assertEquals } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encryptCredential } from "../_shared/nfse/crypto.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { handler } from "./handler.ts";

type Row = Record<string, unknown>;

class FakeQuery {
  private filters: ((r: Row) => boolean)[] = [];
  private op: "select" | "insert" | "upsert" | "update" = "select";
  private payload: Row | Row[] | null = null;
  private onConflict = "id";
  private countHead = false;
  private single = false;

  constructor(private db: FakeSupabase, private table: string) {}

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (opts?.count) this.countHead = true;
    return this;
  }
  insert(row: Row | Row[]) {
    this.op = "insert";
    this.payload = row;
    return this;
  }
  upsert(row: Row, opts?: { onConflict?: string }) {
    this.op = "upsert";
    this.payload = row;
    this.onConflict = opts?.onConflict ?? "id";
    return this;
  }
  update(patch: Row) {
    this.op = "update";
    this.payload = patch;
    return this;
  }
  eq(col: string, val: unknown) {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  gte(col: string, val: string) {
    this.filters.push((r) => String(r[col]) >= val);
    return this;
  }
  maybeSingle() {
    this.single = true;
    return this;
  }

  private rows(): Row[] {
    return (this.db.tables[this.table] ??= []);
  }

  private exec(): { data: unknown; error: unknown; count?: number } {
    const rows = this.rows();
    if (this.db.failOn === this.table) return { data: null, error: { message: "boom" } };
    switch (this.op) {
      case "insert": {
        const list = Array.isArray(this.payload) ? this.payload : [this.payload!];
        rows.push(...list.map((r) => ({ ...r })));
        return { data: null, error: null };
      }
      case "upsert": {
        const p = this.payload as Row;
        const i = rows.findIndex((r) => r[this.onConflict] === p[this.onConflict]);
        if (i >= 0) rows[i] = { ...rows[i], ...p };
        else rows.push({ ...p });
        return { data: null, error: null };
      }
      case "update": {
        for (const r of rows.filter((r) => this.filters.every((f) => f(r)))) Object.assign(r, this.payload);
        return { data: null, error: null };
      }
      default: {
        const found = rows.filter((r) => this.filters.every((f) => f(r)));
        if (this.countHead) return { data: null, error: null, count: found.length };
        if (this.single) return { data: found[0] ? { ...found[0] } : null, error: null };
        return { data: found.map((r) => ({ ...r })), error: null };
      }
    }
  }

  then<T1, T2>(res?: (v: { data: unknown; error: unknown; count?: number }) => T1, rej?: (e: unknown) => T2) {
    return Promise.resolve().then(() => this.exec()).then(res, rej);
  }
}

class FakeSupabase {
  tables: Record<string, Row[]> = {};
  failOn: string | null = null;
  users = new Map<string, { id: string }>();
  auth = {
    getUser: (token: string) => {
      const user = this.users.get(token);
      return Promise.resolve(
        user ? { data: { user }, error: null } : { data: { user: null }, error: { message: "invalid" } },
      );
    },
  };
  from(table: string) {
    return new FakeQuery(this, table);
  }
}

// ---------------------------------------------------------------------------
const CLINIC = "11111111-1111-4111-8111-111111111111";
const OTHER_CLINIC = "22222222-2222-4222-8222-222222222222";
const ISSUER = "33333333-3333-4333-8333-333333333333";
const OTHER_ISSUER = "44444444-4444-4444-8444-444444444444";
const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECRETARY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KEY = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
const CERT = "-----BEGIN CERTIFICATE-----\nLEAFSECRET\n-----END CERTIFICATE-----";
const PRIV = "-----BEGIN PRIVATE KEY-----\nPRIVSECRET\n-----END PRIVATE KEY-----";

async function seed(status = "draft", withCred = true) {
  const db = new FakeSupabase();
  db.users.set("tok-admin", { id: ADMIN });
  db.users.set("tok-sec", { id: SECRETARY });
  db.tables.clinic_users = [
    { user_id: ADMIN, clinic_id: CLINIC, role: "admin", roles: ["owner", "dentist"] },
    { user_id: SECRETARY, clinic_id: CLINIC, role: "secretary", roles: null },
    { user_id: ADMIN, clinic_id: OTHER_CLINIC, role: "secretary", roles: ["secretary"] },
  ];
  const base = { document: "12345678000195", document_type: "cnpj", city_ibge_code: "5002704" };
  db.tables.nfse_issuers = [
    { id: ISSUER, clinic_id: CLINIC, status, ...base },
    { id: OTHER_ISSUER, clinic_id: OTHER_CLINIC, status: "draft", ...base },
  ];
  db.tables.clinic_features = [
    { clinic_id: CLINIC, feature: "nfse" },
    { clinic_id: OTHER_CLINIC, feature: "nfse" },
  ];
  db.tables.nfse_issuer_credentials = [];
  if (withCred) {
    const k = await encryptCredential(PRIV, ISSUER, "key", KEY);
    const c = await encryptCredential(CERT, ISSUER, "chain", KEY);
    db.tables.nfse_issuer_credentials.push({
      issuer_id: ISSUER,
      key_ciphertext: k.ciphertext,
      key_iv: k.iv,
      cert_chain_ciphertext: c.ciphertext,
      chain_iv: c.iv,
    });
  }
  db.tables.audit_logs = [];
  return db;
}

function req(opts: { token?: string; body?: unknown; raw?: string; method?: string }): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  return new Request("http://localhost/nfse-verify", {
    method: opts.method ?? "POST",
    headers,
    body: opts.raw ?? JSON.stringify(opts.body ?? { issuer_id: ISSUER }),
  });
}

async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, debug: console.debug, info: console.info };
  const grab = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  Object.assign(console, { log: grab, warn: grab, error: grab, debug: grab, info: grab });
  try {
    return { result: await fn(), out: lines.join("\n") };
  } finally {
    Object.assign(console, orig);
  }
}

type Seen = { env?: string; certPem?: string; keyPem?: string; ibge?: string; probeId?: string; calls: number };
function fakeClient(result: ApiResult<unknown>, seen: Seen = { calls: 0 }) {
  return {
    seen,
    makeClient: (o: { env: "test"; certPem: string; keyPem: string }) => {
      seen.env = o.env;
      seen.certPem = o.certPem;
      seen.keyPem = o.keyPem;
      return {
        headDps: (id: string) => {
          seen.calls++;
          seen.ibge = id.slice(3, 10);
          seen.probeId = id;
          return Promise.resolve(result);
        },
      } as unknown as NfseClient;
    },
  };
}

async function run(db: FakeSupabase, r: Request, result: ApiResult<unknown> = { ok: true, status: 200, data: {} }, keyB64 = KEY) {
  const fc = fakeClient(result);
  const { result: res, out } = await capture<Response>(() =>
    handler(r, { supabase: db, keyB64, makeClient: fc.makeClient })
  );
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 0));
  return { status: res.status, body: JSON.parse(text), text, out, seen: fc.seen };
}

const issuerStatus = (db: FakeSupabase) => db.tables.nfse_issuers.find((i) => i.id === ISSUER)!.status;
const fail = (kind: "rejected" | "timeout" | "network" | "auth" | "unavailable" | "uncertain", status: number, extra: Record<string, unknown> = {}): ApiResult<unknown> =>
  ({ ok: false, status, kind, codes: [], ...extra });

Deno.test("convênio ok: 200, draft vira verified, usa env test, ibge e PEMs decifrados", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 200);
  assertEquals(r.body, { convenio: true });
  assertEquals(issuerStatus(db), "verified");
  assertEquals(r.seen.env, "test");
  assertEquals(r.seen.ibge, "5002704");
  assertEquals(r.seen.certPem, CERT);
  assertEquals(r.seen.keyPem, PRIV);
  assert(!r.text.includes("SECRET") && !r.out.includes("SECRET"));
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_VERIFY");
  assert(a);
  assertEquals(a.record_id, ISSUER);
});

Deno.test("convênio ok não altera status diferente de draft", async () => {
  const db = await seed("active");
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 200);
  assertEquals(issuerStatus(db), "active");
});

Deno.test("sonda na Sefin: id de DPS válido no formato (45 chars) do município e documento do emissor", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.seen.probeId?.length, 45);
  assert(r.seen.probeId?.startsWith("DPS5002704"));
});

Deno.test("Sefin responde 4xx (ex.: DPS inexistente 400/404): alcançável com certificado → verified", async () => {
  for (const st of [400, 404]) {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), fail("rejected", st));
    assertEquals(r.status, 200);
    assertEquals(r.body.convenio, true);
    assertEquals(issuerStatus(db), "verified");
  }
});

Deno.test("kind auth: 400 certificate_rejected com mensagem amigável", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("auth", 403));
  assertEquals(r.status, 400);
  assertEquals(r.body.code, "certificate_rejected");
  assert(String(r.body.message).includes("certificado"));
  assertEquals(issuerStatus(db), "draft");
});

Deno.test("rejected 5xx com códigos: 400 verify_rejected com codes traduzidos", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("rejected", 500, { codes: [{ code: "E1282", message: "x" }] }));
  assertEquals(r.status, 400);
  assertEquals(r.body.code, "verify_rejected");
  assertEquals((r.body.codes as { code: string }[])[0].code, "E1282");
  assert(String((r.body.codes as { message: string }[])[0].message).includes("emitente"));
});

for (const kind of ["unavailable", "uncertain", "timeout", "network"] as const) {
  Deno.test(`kind ${kind}: 503 government_unavailable com retryAfterSeconds`, async () => {
    const db = await seed();
    const r = await run(db, req({ token: "tok-admin" }), fail(kind, 503, { retryAfterSeconds: 30 }));
    assertEquals(r.status, 503);
    assertEquals(r.body, { code: "government_unavailable", retryAfterSeconds: 30 });
    assertEquals(issuerStatus(db), "draft");
  });
}

Deno.test("sem retryAfterSeconds: campo omitido", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), fail("timeout", 0));
  assertEquals(r.body, { code: "government_unavailable" });
});

Deno.test("não-admin: 403 e cliente nunca chamado", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-sec" }));
  assertEquals(r.status, 403);
  assertEquals(r.body, { code: "forbidden" });
  assertEquals(r.seen.calls, 0);
});

Deno.test("emissor de outra clínica e inexistente: mesmo 403", async () => {
  const db = await seed();
  const a = await run(db, req({ token: "tok-admin", body: { issuer_id: OTHER_ISSUER } }));
  const b = await run(db, req({ token: "tok-admin", body: { issuer_id: "99999999-9999-4999-8999-999999999999" } }));
  assertEquals(a.status, 403);
  assertEquals(a.text, b.text);
});

Deno.test("sem credencial: 400 no_certificate", async () => {
  const db = await seed("draft", false);
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "no_certificate" });
});

Deno.test("falha ao decifrar: 500 genérico sem vazar", async () => {
  const db = await seed();
  const other = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
  const r = await run(db, req({ token: "tok-admin" }), { ok: true, status: 200, data: {} }, other);
  assertEquals(r.status, 500);
  assertEquals(r.body, { code: "internal_error" });
  assert(!r.out.includes("decifrar"));
});

Deno.test("sem cidade: 400 city_missing", async () => {
  const db = await seed();
  db.tables.nfse_issuers[0].city_ibge_code = null;
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "city_missing" });
});

Deno.test("401 sem token/inválido, 405 GET, 400 corpo ruim", async () => {
  const db = await seed();
  assertEquals((await run(db, req({}))).status, 401);
  assertEquals((await run(db, req({ token: "nope" }))).status, 401);
  assertEquals((await run(db, new Request("http://localhost/nfse-verify", { method: "GET" }))).status, 405);
  assertEquals((await run(db, req({ token: "tok-admin", raw: "not json" }))).status, 400);
  assertEquals((await run(db, req({ token: "tok-admin", body: {} }))).status, 400);
});

Deno.test("loadIssuerForAdmin: admin ok; alheio, inexistente e não-admin lançam IssuerAccessError", async () => {
  const { loadIssuerForAdmin, IssuerAccessError } = await import("../_shared/nfse/issuerContext.ts");
  const db = await seed();
  assertEquals((await loadIssuerForAdmin(db, ISSUER, ADMIN)).id, ISSUER);
  for (const [id, u] of [[OTHER_ISSUER, ADMIN], ["nope", ADMIN], [ISSUER, SECRETARY]]) {
    let err: unknown;
    try {
      await loadIssuerForAdmin(db, id, u);
    } catch (e) {
      err = e;
    }
    assert(err instanceof IssuerAccessError);
  }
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

Deno.test("clínica sem o recurso NFS-e: mesmo 403 de emissor alheio, credencial nunca lida, cliente nunca chamado", async () => {
  const db = await seed();
  const alheio = await run(db, req({ token: "tok-admin", body: { issuer_id: OTHER_ISSUER } }));
  db.tables.clinic_features = [{ clinic_id: OTHER_CLINIC, feature: "nfse" }];
  const tables = trackTables(db);
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 403);
  assertEquals(r.text, alheio.text);
  assertEquals(r.seen.calls, 0);
  assertEquals(issuerStatus(db), "draft");
  assertEquals(db.tables.audit_logs.length, 0);
  assert(!tables.includes("nfse_issuer_credentials"));
});

Deno.test("loadIssuerForAdmin: sem flag nfse ou erro ao ler a flag → IssuerAccessError (falha fechada)", async () => {
  const { loadIssuerForAdmin, IssuerAccessError } = await import("../_shared/nfse/issuerContext.ts");
  for (const setup of [
    (db: FakeSupabase) => (db.tables.clinic_features = []),
    (db: FakeSupabase) => (db.tables.clinic_features = [{ clinic_id: CLINIC, feature: "nfse_x" }]),
    (db: FakeSupabase) => (db.failOn = "clinic_features"),
  ]) {
    const db = await seed();
    setup(db);
    let err: unknown;
    try {
      await loadIssuerForAdmin(db, ISSUER, ADMIN);
    } catch (e) {
      err = e;
    }
    assert(err instanceof IssuerAccessError);
  }
});

const CA = "-----BEGIN CERTIFICATE-----\nCASECRET\n-----END CERTIFICATE-----";
async function withChain(db: FakeSupabase) {
  const c = await encryptCredential(`${CERT}\n${CA}`, ISSUER, "chain", KEY);
  Object.assign(db.tables.nfse_issuer_credentials[0], { cert_chain_ciphertext: c.ciphertext, chain_iv: c.iv });
}

Deno.test("cadeia gravada: o cliente mTLS recebe titular + cadeia completa", async () => {
  const db = await seed();
  await withChain(db);
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 200);
  assertEquals(r.seen.certPem, `${CERT}\n${CA}`);
});

Deno.test("loadIssuerContext: leafPem = só o titular; chainPem = titular + cadeia", async () => {
  const { loadIssuerContext } = await import("../_shared/nfse/issuerContext.ts");
  const db = await seed();
  await withChain(db);
  const ctx = await loadIssuerContext(db, ISSUER, ADMIN, KEY);
  assertEquals(ctx.leafPem, CERT);
  assertEquals(ctx.chainPem, `${CERT}\n${CA}`);
  assertEquals(ctx.keyPem, PRIV);
});

Deno.test("client_config (falha local do mTLS): 500 client_config, log com stage, status intacto", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), {
    ok: false, status: 0, kind: "client_config", codes: [{ code: "CLIENT_CONFIG", message: "" }],
    meta: { httpStatus: 0, responseKeys: [] },
  });
  assertEquals(r.status, 500);
  assertEquals(r.body, { code: "client_config" });
  assert(r.out.includes("client_config"));
  assertEquals(issuerStatus(db), "draft");
});

Deno.test("auditoria: http_status e só os NOMES das chaves da resposta, nunca valores", async () => {
  const db = await seed();
  const r = await run(db, req({ token: "tok-admin" }), {
    ok: true, status: 200, data: { codigoMunicipio: "VALOR-SECRETO-1", aderido: "VALOR-SECRETO-2" },
    meta: { httpStatus: 200, responseKeys: ["codigoMunicipio", "aderido"] },
  });
  assertEquals(r.status, 200);
  const a = db.tables.audit_logs.find((x) => x.action === "NFSE_VERIFY")!;
  const details = a.new_data as Record<string, unknown>;
  assertEquals(details.http_status, 200);
  assertEquals(details.response_keys, ["codigoMunicipio", "aderido"]);
  assert(!JSON.stringify(a).includes("VALOR-SECRETO"));
  // falha também audita o status
  const db2 = await seed();
  await run(db2, req({ token: "tok-admin" }), fail("rejected", 400, { meta: { httpStatus: 400, responseKeys: ["erros"] } }));
  const b = db2.tables.audit_logs.find((x) => x.action === "NFSE_VERIFY")!.new_data as Record<string, unknown>;
  assertEquals(b.http_status, 400);
  assertEquals(b.response_keys, ["erros"]);
});

Deno.test("certificado vencido (cert_valid_until no passado): 400 expired, governo nunca chamado", async () => {
  const db = await seed();
  db.tables.nfse_issuers[0].cert_valid_until = new Date(Date.now() - 60_000).toISOString();
  const r = await run(db, req({ token: "tok-admin" }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "expired" });
  assertEquals(r.seen.calls, 0);
  assertEquals(issuerStatus(db), "draft");
  // ainda válido: segue normal
  const db2 = await seed();
  db2.tables.nfse_issuers[0].cert_valid_until = new Date(Date.now() + 86_400_000).toISOString();
  assertEquals((await run(db2, req({ token: "tok-admin" }))).status, 200);
});
