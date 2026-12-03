import { assert, assertEquals, assertFalse, assertNotEquals } from "@std/assert";
import { createLogger } from "../logger.ts";
import type { ApiResult, NfseClient } from "./client.ts";
import { DHEMI_SKEW_MS, dhEmiFor, type DocRow, sendReservedDps } from "./emitCore.ts";
import type { IssuerContext } from "./issuerContext.ts";
import { packXml, unpackXml } from "./pack.ts";
import { parsePfx } from "./pfx.ts";
import { capture, FakeSupabase } from "./testing/fakeSupabase.ts";
import { makeTestCert } from "./testing/fixtures.ts";

const CLINIC = "11111111-1111-4111-8111-111111111111";
const ISSUER = "33333333-3333-4333-8333-333333333333";
const DOC = "99999999-9999-4999-8999-999999999999";
const DPS_ID = "DPS" + "5002704" + "2" + "12345678000195" + "00001" + "7".padStart(15, "0");
const CHAVE = "5002704" + "2".repeat(43);
const T0 = new Date("2026-12-02T12:00:00Z");
const NFSE_XML = `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${CHAVE}"><nNFSe>77</nNFSe></infNFSe></NFSe>`;

const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);

const issuerRow = {
  id: ISSUER, clinic_id: CLINIC, status: "test_ok", document: "12345678000195", document_type: "cnpj",
  person_kind: "pj" as const, holder_cpf: null, city_ibge_code: "5002704", municipal_registration: "12345",
  tax_regime: "simples", special_regime: "0", service_code: "041201",
};
const ctx: IssuerContext = { issuer: issuerRow, keyPem, chainPem: certPem, leafPem: certPem };

function seed(extra: Partial<DocRow> = {}): { db: FakeSupabase; doc: DocRow } {
  const db = new FakeSupabase();
  db.tables.nfse_issuers = [{ ...issuerRow }];
  const doc: DocRow = {
    id: DOC, clinic_id: CLINIC, issuer_id: ISSUER, environment: "test", dps_id: DPS_ID, dps_number: 7,
    competence: "2026-11-01", taker_document_type: "cpf", taker_document: "12345678909", taker_name: "Fulano",
    service_description: "Restauração", service_value: 250, attempt_count: 0, queued_since: null, ...extra,
  };
  db.tables.nfse_documents = [{ ...doc, status: "processing" }];
  return { db, doc };
}

type Calls = { post: string[]; head: number; getDps: number; getNfse: number };
function client(o: {
  post?: () => ApiResult<{ chaveAcesso?: string; nfseXmlGZipB64?: string }>;
  head?: () => ApiResult<{ exists: boolean }>;
  getDps?: () => ApiResult<{ chaveAcesso: string }>;
  gz?: string;
}): { c: NfseClient; calls: Calls } {
  const calls: Calls = { post: [], head: 0, getDps: 0, getNfse: 0 };
  const c = {
    postDps: (gz: string) => {
      calls.post.push(gz);
      return Promise.resolve(o.post ? o.post() : { ok: false, status: 0, kind: "timeout", codes: [] });
    },
    headDps: () => {
      calls.head++;
      return Promise.resolve(o.head ? o.head() : { ok: true, status: 404, data: { exists: false } });
    },
    getDps: () => {
      calls.getDps++;
      return Promise.resolve(o.getDps ? o.getDps() : { ok: true, status: 200, data: { chaveAcesso: CHAVE } });
    },
    getNfse: () => {
      calls.getNfse++;
      return Promise.resolve({ ok: true, status: 200, data: { nfseXmlGZipB64: o.gz } });
    },
  } as unknown as NfseClient;
  return { c, calls };
}

const deps = (db: FakeSupabase, c: NfseClient, at = T0) => ({
  supabase: db,
  client: c,
  clock: () => at,
  log: createLogger("emitCore_test"),
});
const row = (db: FakeSupabase) => db.tables.nfse_documents[0];

Deno.test("checkFirst com HEAD exists → issued sem POST (GET /dps + getNfse, XML no bucket)", async () => {
  const { db, doc } = seed({ attempt_count: 2 });
  const { c, calls } = client({ head: () => ({ ok: true, status: 200, data: { exists: true } }), gz: await packXml(NFSE_XML) });
  const r = await sendReservedDps(deps(db, c), ctx, doc, { checkFirst: true });
  assertEquals(r, { status: "issued", documentId: DOC, accessKey: CHAVE });
  assertEquals(calls.post.length, 0);
  assertEquals(calls.head, 1);
  assertEquals(calls.getDps, 1);
  assertEquals(calls.getNfse, 1);
  assertEquals(row(db).status, "issued");
  assertEquals(row(db).access_key, CHAVE);
  assertEquals(row(db).invoice_number, "77");
  const path = `${CLINIC}/nfse-emitidas/test/${DPS_ID}.xml`;
  assertEquals(row(db).xml_url, path);
  assertEquals(db.objects.get(`nfse-documents/${path}`)?.body, NFSE_XML);
});

Deno.test("checkFirst com HEAD incerto → pending_check, nunca reenvia no escuro", async () => {
  const { db, doc } = seed();
  const { c, calls } = client({ head: () => ({ ok: false, status: 0, kind: "timeout", codes: [] }) });
  const r = await sendReservedDps(deps(db, c), ctx, doc, { checkFirst: true });
  assertEquals(r.status, "pending_check");
  assertEquals(calls.post.length, 0);
  assertEquals(row(db).status, "pending_check");
});

Deno.test("recusa por DPS duplicada → GET /dps → issued (nunca rejected)", async () => {
  const { db, doc } = seed();
  const { c, calls } = client({
    post: () => ({ ok: false, status: 400, kind: "rejected", codes: [{ code: "E0014", message: "DPS já existe" }] }),
    gz: await packXml(NFSE_XML),
  });
  const r = await sendReservedDps(deps(db, c), ctx, doc, { checkFirst: false });
  assertEquals(r.status, "issued");
  assertEquals(r.accessKey, CHAVE);
  assertEquals(calls.post.length, 1);
  assertEquals(calls.getDps, 1);
  assertEquals(row(db).status, "issued");
  assertFalse(db.updates.some((u) => u.patch.status === "rejected"));
  assertFalse([...db.objects.keys()].some((k) => k.includes("/rejected/")));
});

Deno.test("recusa por DPS duplicada e GET /dps falha → pending_check", async () => {
  const { db, doc } = seed();
  const { c } = client({
    post: () => ({ ok: false, status: 400, kind: "rejected", codes: [{ code: "E0014", message: "" }] }),
    getDps: () => ({ ok: false, status: 0, kind: "network", codes: [] }),
  });
  const r = await sendReservedDps(deps(db, c), ctx, doc, { checkFirst: false });
  assertEquals(r.status, "pending_check");
  assertEquals(row(db).status, "pending_check");
});

Deno.test("reenvio usa o mesmo dps_id e dhEmi novo; fila mantém queued_since e o ritmo sobe", async () => {
  const { db, doc } = seed();
  const { c, calls } = client({ post: () => ({ ok: false, status: 503, kind: "unavailable", codes: [] }) });
  const r1 = await sendReservedDps(deps(db, c), ctx, doc, { checkFirst: false });
  assertEquals(r1.status, "queued");
  assertEquals(r1.nextAttemptAt, new Date(T0.getTime() + 5 * 60_000).toISOString());
  assertEquals(row(db).queued_since, T0.toISOString());
  assertEquals(row(db).attempt_count, 1);

  // job: claim incrementou attempt_count; reenvio 10 min depois
  const later = new Date(T0.getTime() + 10 * 60_000);
  const doc2: DocRow = { ...doc, attempt_count: 2, queued_since: row(db).queued_since as string };
  const r2 = await sendReservedDps(deps(db, c, later), ctx, doc2, { checkFirst: true });
  assertEquals(r2.status, "queued");
  assertEquals(r2.nextAttemptAt, new Date(later.getTime() + 15 * 60_000).toISOString());
  assertEquals(row(db).queued_since, T0.toISOString());
  assertEquals(calls.head, 1);

  const [x1, x2] = [await unpackXml(calls.post[0]), await unpackXml(calls.post[1])];
  const id = (x: string) => x.match(/Id="(DPS\d+)"/)![1];
  const dh = (x: string) => x.match(/<dhEmi>([^<]+)<\/dhEmi>/)![1];
  assertEquals(id(x1), DPS_ID);
  assertEquals(id(x2), DPS_ID);
  assertNotEquals(dh(x1), dh(x2));
  assertEquals(x1.match(/<dCompet>([^<]+)</)![1], "2026-11-01");
  assertEquals(x2.match(/<dCompet>([^<]+)</)![1], "2026-11-01");
});

Deno.test("Id da DPS diferente do emissor atual → não envia e não mexe na linha", async () => {
  const { db, doc } = seed({ dps_id: DPS_ID.replace(/7$/, "8") });
  const { c, calls } = client({});
  let err: unknown;
  try {
    await sendReservedDps(deps(db, c), ctx, doc, { checkFirst: false });
  } catch (e) {
    err = e;
  }
  assert(err instanceof Error && err.message === "dps_id_mismatch");
  assertEquals(calls.post.length, 0);
  assertEquals(row(db).status, "processing");
  assertEquals(db.updates.length, 0);
});

Deno.test("logs do núcleo não contêm CPF do tomador nem DPS compactado", async () => {
  const outs: string[] = [];
  for (
    const post of [
      () => ({ ok: false, status: 400, kind: "rejected", codes: [{ code: "E1", message: "12345678909" }] }),
      () => ({ ok: false, status: 0, kind: "client_config", codes: [] }),
    ] as (() => ApiResult<never>)[]
  ) {
    const { db, doc } = seed();
    db.failUpload = true;
    const { c } = client({ post });
    outs.push((await capture(() => sendReservedDps(deps(db, c), ctx, doc, { checkFirst: false }))).out);
  }
  const all = outs.join("\n");
  for (const s of ["12345678909", "H4sI", "<DPS", "Fulano"]) assertFalse(all.includes(s), s);
});

Deno.test("sendReservedDps em teste com dest_* preenchido → XML sem <dest>", async () => {
  const { db, doc } = seed({ dest_document: "11144477735", dest_name: "Pedro Filho" });
  const { c, calls } = client({ post: () => ({ ok: false, status: 503, kind: "unavailable", codes: [] }) });
  await sendReservedDps(deps(db, c), ctx, doc, { checkFirst: false });
  const xml = await unpackXml(calls.post[0]);
  assertFalse(xml.includes("<dest>"));
  assertFalse(xml.includes("11144477735"));
  assertFalse(xml.includes("Pedro"));
  assert(xml.includes("<indDest>0</indDest>"));
});

// E0008 (produção, desde 30/11/2026): servidores do governo com relógio atrasado recusam dhEmi "no futuro".
Deno.test("dhEmi vai 2 minutos antes do envio (folga para relógio atrasado do governo)", () => {
  assertEquals(DHEMI_SKEW_MS, 120_000);
  const now = new Date("2026-12-03T20:30:00Z"); // 17:30 em Brasília
  assertEquals(dhEmiFor(now, "2026-12-03").toISOString(), "2026-12-03T20:28:00.000Z");
});

Deno.test("dhEmi nunca cai antes da meia-noite (Brasília) do dia da competência", () => {
  const justAfterMidnight = new Date("2026-12-04T03:00:40Z"); // 00:00:40 de 04/12 em Brasília
  assertEquals(dhEmiFor(justAfterMidnight, "2026-12-04").toISOString(), "2026-12-04T03:00:00.000Z");
  // competência de dia anterior: a folga cheia vale
  assertEquals(dhEmiFor(justAfterMidnight, "2026-12-03").toISOString(), "2026-12-04T02:58:40.000Z");
});
