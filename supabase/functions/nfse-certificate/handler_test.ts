import { assert, assertEquals } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { decryptCredential } from "../_shared/nfse/crypto.ts";
import { parsePfx } from "../_shared/nfse/pfx.ts";
import { makeTestCert } from "../_shared/nfse/testing/fixtures.ts";
import { handler } from "./handler.ts";

// ---------------------------------------------------------------------------
// Supabase falso em memória: só o subconjunto do query builder usado pelo handler
// (select/eq/gte/maybeSingle, insert, upsert, update) + auth.getUser.
// ---------------------------------------------------------------------------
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
const CNPJ = "12345678000195";
const NOW = new Date();
const KEY = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));

function seed(status = "draft") {
  const db = new FakeSupabase();
  db.users.set("tok-admin", { id: ADMIN });
  db.users.set("tok-sec", { id: SECRETARY });
  db.tables.clinic_users = [
    { user_id: ADMIN, clinic_id: CLINIC, role: "admin", roles: ["owner", "dentist"] },
    { user_id: SECRETARY, clinic_id: CLINIC, role: "secretary", roles: null },
    { user_id: ADMIN, clinic_id: OTHER_CLINIC, role: "secretary", roles: ["secretary"] },
  ];
  db.tables.nfse_issuers = [
    { id: ISSUER, clinic_id: CLINIC, document: CNPJ, document_type: "cnpj", person_kind: "pj", holder_cpf: null, status },
    {
      id: OTHER_ISSUER,
      clinic_id: OTHER_CLINIC,
      document: CNPJ,
      document_type: "cnpj",
      person_kind: "pj",
      holder_cpf: null,
      status: "draft",
    },
  ];
  db.tables.clinic_features = [
    { clinic_id: CLINIC, feature: "nfse" },
    { clinic_id: OTHER_CLINIC, feature: "nfse" },
  ];
  db.tables.nfse_issuer_credentials = [];
  db.tables.nfse_cert_attempts = [];
  db.tables.audit_logs = [];
  return db;
}

function req(
  opts: { token?: string; issuer?: string; file?: Uint8Array; name?: string; password?: string },
): Request {
  const fd = new FormData();
  if (opts.issuer !== undefined) fd.set("issuer_id", opts.issuer);
  if (opts.file) fd.set("file", new File([new Uint8Array(opts.file)], opts.name ?? "cert.pfx"));
  if (opts.password !== undefined) fd.set("password", opts.password);
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  return new Request("http://localhost/nfse-certificate", { method: "POST", body: fd, headers });
}

// Captura console.* para garantir que nada sensível vai para os logs.
async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, debug: console.debug, info: console.info };
  const grab = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  Object.assign(console, { log: grab, warn: grab, error: grab, debug: grab, info: grab });
  try {
    const result = await fn();
    return { result, out: lines.join("\n") };
  } finally {
    Object.assign(console, orig);
  }
}

async function run(db: FakeSupabase, r: Request, now = NOW, keyB64 = KEY) {
  const { result: res, out } = await capture<Response>(() => handler(r, { supabase: db, now: () => now, keyB64 }));
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 0)); // deixa o audit fire-and-forget gravar
  return { status: res.status, body: JSON.parse(text), text, out };
}

const validCert = await makeTestCert({ cn: "CLINICA TESTE LTDA", cnpj: CNPJ });

// ---------------------------------------------------------------------------

Deno.test("sucesso: grava credencial cifrada que decifra para o PEM original", async () => {
  const db = seed();
  const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
  assertEquals(r.status, 200);
  assertEquals(r.body.cert_document, CNPJ);
  assertEquals(r.body.cert_document_type, "cnpj");
  assert(String(r.body.cert_subject).includes("CLINICA TESTE LTDA"));
  assertEquals(typeof r.body.cert_valid_until, "string");

  const bundle = parsePfx(validCert.pfx, validCert.password);
  const cred = db.tables.nfse_issuer_credentials;
  assertEquals(cred.length, 1);
  const c = cred[0];
  assertEquals(c.issuer_id, ISSUER);
  assertEquals(c.key_version, 1);
  assertEquals(c.updated_by, ADMIN);
  assert(!String(c.key_ciphertext).includes("BEGIN"));
  const key = await decryptCredential(c.key_ciphertext as string, c.key_iv as string, ISSUER, "key", KEY);
  assertEquals(key, bundle.keyPem);
  const chain = await decryptCredential(
    c.cert_chain_ciphertext as string,
    c.chain_iv as string,
    ISSUER,
    "chain",
    KEY,
  );
  assertEquals(chain, [bundle.certPem, ...bundle.chainPem].join("\n"));

  const issuer = db.tables.nfse_issuers.find((i) => i.id === ISSUER)!;
  assertEquals(issuer.cert_document, CNPJ);
  assertEquals(issuer.cert_document_type, "cnpj");
  assertEquals(issuer.cert_uploaded_by, ADMIN);
  assertEquals(issuer.cert_uploaded_at, NOW.toISOString());
  assertEquals(issuer.cert_valid_until, bundle.validUntil.toISOString());
  assertEquals(issuer.status, "draft");

  const audit = db.tables.audit_logs;
  assertEquals(audit.length, 1);
  assertEquals(audit[0].action, "NFSE_CERT_UPLOAD");
  assertEquals(audit[0].record_id, ISSUER);
});

Deno.test("sucesso reenvio: upsert mantém uma linha de credencial", async () => {
  const db = seed();
  for (let i = 0; i < 2; i++) {
    const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
    assertEquals(r.status, 200);
  }
  assertEquals(db.tables.nfse_issuer_credentials.length, 1);
});

Deno.test("status inactive vira draft; outros status são mantidos", async () => {
  const db = seed("inactive");
  await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
  assertEquals(db.tables.nfse_issuers.find((i) => i.id === ISSUER)!.status, "draft");

  const db2 = seed("production");
  await run(db2, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
  assertEquals(db2.tables.nfse_issuers.find((i) => i.id === ISSUER)!.status, "production");
});

Deno.test("secretária → 403 e nada gravado", async () => {
  const db = seed();
  const r = await run(db, req({ token: "tok-sec", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
  assertEquals(r.status, 403);
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);
});

Deno.test("emissor de outra clínica (onde não é admin) ou inexistente → 403 igual", async () => {
  const db = seed();
  const a = await run(db, req({ token: "tok-admin", issuer: OTHER_ISSUER, file: validCert.pfx, password: validCert.password }));
  const b = await run(
    db,
    req({ token: "tok-admin", issuer: "55555555-5555-4555-8555-555555555555", file: validCert.pfx, password: "x" }),
  );
  assertEquals(a.status, 403);
  assertEquals(b.status, 403);
  assertEquals(a.text, b.text);
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);
});

Deno.test("sem token / token inválido → 401", async () => {
  const db = seed();
  assertEquals((await run(db, req({ issuer: ISSUER, file: validCert.pfx, password: "x" }))).status, 401);
  assertEquals((await run(db, req({ token: "nope", issuer: ISSUER, file: validCert.pfx, password: "x" }))).status, 401);
});

Deno.test("CNPJ diferente → 400 document_mismatch e nada gravado", async () => {
  const db = seed();
  const other = await makeTestCert({ cn: "OUTRA LTDA", cnpj: "99999999000191" });
  const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: other.pfx, password: other.password }));
  assertEquals(r.status, 400);
  assertEquals(r.body.code, "document_mismatch");
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);
  assertEquals(db.tables.nfse_issuers.find((i) => i.id === ISSUER)!.cert_document, undefined);
  assertEquals(db.tables.nfse_cert_attempts.length, 0);
});

Deno.test("certificado vencido → 400 expired; sem clientAuth → 400 no_client_auth", async () => {
  const db = seed();
  const expired = await makeTestCert({
    cn: "X",
    cnpj: CNPJ,
    notBefore: new Date(NOW.getTime() - 400 * 86400_000),
    validDays: 30,
  });
  const a = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: expired.pfx, password: expired.password }));
  assertEquals(a.status, 400);
  assertEquals(a.body.code, "expired");
  const noAuth = await makeTestCert({ cn: "X", cnpj: CNPJ, clientAuth: false });
  const b = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: noAuth.pfx, password: noAuth.password }));
  assertEquals(b.status, 400);
  assertEquals(b.body.code, "no_client_auth");
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);
});

Deno.test("senha errada grava tentativa; 6ª em 15 min → 429 (mesmo com a senha certa)", async () => {
  const db = seed();
  for (let i = 0; i < 5; i++) {
    const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: `errada${i}` }));
    assertEquals(r.status, 400);
    assertEquals(r.body.code, "wrong_password");
  }
  assertEquals(db.tables.nfse_cert_attempts.length, 5);
  const sixth = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: "errada5" }));
  assertEquals(sixth.status, 429);
  assertEquals(sixth.body.code, "too_many_attempts");
  const right = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
  assertEquals(right.status, 429);
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);

  // 16 min depois a janela expirou
  const later = new Date(NOW.getTime() + 16 * 60_000);
  const ok = await run(
    db,
    req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }),
    later,
  );
  assertEquals(ok.status, 200);
});

Deno.test("arquivo de 60 KB → 400 bad_file sem contar tentativa", async () => {
  const db = seed();
  const big = new Uint8Array(60 * 1024);
  const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: big, password: "x" }));
  assertEquals(r.status, 400);
  assertEquals(r.body.code, "bad_file");
  assertEquals(db.tables.nfse_cert_attempts.length, 0);
});

Deno.test("arquivo malformado ou extensão errada → 400 bad_file sem contar tentativa", async () => {
  const db = seed();
  const junk = await run(
    db,
    req({ token: "tok-admin", issuer: ISSUER, file: new TextEncoder().encode("lixo"), password: "x" }),
  );
  assertEquals(junk.body.code, "bad_file");
  const ext = await run(
    db,
    req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, name: "cert.pem", password: validCert.password }),
  );
  assertEquals(ext.status, 400);
  assertEquals(ext.body.code, "bad_file");
  const p12 = await run(
    db,
    req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, name: "CERT.P12", password: validCert.password }),
  );
  assertEquals(p12.status, 200);
  assertEquals(db.tables.nfse_cert_attempts.length, 0);
});

Deno.test("NFSE_CERT_KEY ausente → 500 genérico sem gravar", async () => {
  const db = seed();
  const r = await run(
    db,
    req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }),
    NOW,
    "",
  );
  assertEquals(r.status, 500);
  assertEquals(Object.keys(r.body), ["code"]);
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);
});

Deno.test("respostas e logs nunca contêm PEM nem a senha", async () => {
  const db = seed();
  const cases = [
    req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }),
    req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: "senhaerrada-xyz" }),
    req({ token: "tok-sec", issuer: ISSUER, file: validCert.pfx, password: validCert.password }),
  ];
  db.failOn = null;
  for (const c of cases) {
    const r = await run(db, c);
    for (const s of [r.text, r.out]) {
      assert(!s.includes("BEGIN"), s);
      assert(!s.includes(validCert.password), s);
      assert(!s.includes("senhaerrada-xyz"), s);
    }
  }
  // falha de banco: 500 genérico, sem mensagem da exceção
  db.failOn = "nfse_issuer_credentials";
  db.tables.nfse_cert_attempts = [];
  const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
  assertEquals(r.status, 500);
  assert(!r.text.includes("boom"));
  assert(!r.out.includes("BEGIN"));
  const auditDump = JSON.stringify(db.tables.audit_logs);
  assert(!auditDump.includes("BEGIN"));
  assert(!auditDump.includes(validCert.password));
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

Deno.test("clínica sem o recurso NFS-e: admin recebe o mesmo 403 de emissor alheio; nada lido de tentativas nem gravado", async () => {
  const db = seed();
  const alheio = await run(db, req({ token: "tok-admin", issuer: OTHER_ISSUER, file: validCert.pfx, password: validCert.password }));
  db.tables.clinic_features = [
    { clinic_id: CLINIC, feature: "outro" },
    { clinic_id: OTHER_CLINIC, feature: "nfse" },
  ];
  const tables = trackTables(db);
  const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: validCert.pfx, password: validCert.password }));
  assertEquals(r.status, 403);
  assertEquals(r.text, alheio.text);
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);
  assertEquals(db.tables.nfse_cert_attempts.length, 0);
  assertEquals(db.tables.audit_logs.length, 0);
  assertEquals(db.tables.nfse_issuers.find((i) => i.id === ISSUER)!.cert_uploaded_at, undefined);
  assert(!tables.includes("nfse_cert_attempts"));
  assert(!tables.includes("nfse_issuer_credentials"));
});

Deno.test("pfx cuja chave não corresponde a nenhum certificado: 400 bad_file, sem tentativa de senha, nada gravado", async () => {
  const db = seed();
  const alien = await makeTestCert({ cn: "CLINICA TESTE LTDA", cnpj: CNPJ, foreignKey: true });
  const r = await run(db, req({ token: "tok-admin", issuer: ISSUER, file: alien.pfx, password: alien.password }));
  assertEquals(r.status, 400);
  assertEquals(r.body, { code: "bad_file" });
  assertEquals(db.tables.nfse_cert_attempts.length, 0);
  assertEquals(db.tables.nfse_issuer_credentials.length, 0);
});
