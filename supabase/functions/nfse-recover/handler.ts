// Recuperação de notas incertas, fila e reconciliação de cancelamento:
//   POST { document_id } + JWT de membro (EMIT_ROLES) → botão "Verificar" de uma nota;
//   POST { batch: true } + header x-nfse-cron (= NFSE_CRON_SECRET) → job periódico (pg_cron).
// Nunca reserva número (só trabalha sobre linhas já reservadas, via nfse_claim_*) e nunca marca
// "canceled" sem o governo confirmar o evento (GET .../eventos/101101/1 = 200).
// Nunca devolve nem loga XML, PEM, CPF/CNPJ, corpo de resposta, mensagem de exceção ou o segredo do cron.
import { createLogger, type StructuredLogger } from "../_shared/logger.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { auditMeta } from "../_shared/nfse/guards.ts";
import {
  EMIT_ROLES,
  IssuerAccessError,
  type IssuerContext,
  loadIssuerContextForMember,
  loadIssuerContextForServer,
  NoCertificateError,
} from "../_shared/nfse/issuerContext.ts";
import { productionLayoutV2, type NfseEnvironment } from "../_shared/nfse/paymentContext.ts";
import { type DocRow, sendReservedDps } from "../_shared/nfse/emitCore.ts";
import { ORPHAN_AFTER_MS, QUEUE_STALE_MS } from "../_shared/nfse/outcome.ts";

export type Deps = {
  // deno-lint-ignore no-explicit-any
  supabase: any; // client service role
  keyB64: string;
  /** NFSE_CRON_SECRET; vazio = lote sempre 401 */
  cronSecret: string;
  makeClient: (o: { env: NfseEnvironment; certPem: string; keyPem: string }) => NfseClient;
  now?: () => Date;
};

const FN = "nfse-recover";
/** = ORPHAN_AFTER_MS (120 s), no formato interval do Postgres */
const ORPHAN_INTERVAL = "2 minutes";
/**
 * Lote pequeno + orçamento de tempo: a claim carimba last_attempt_at de todas as linhas de uma vez e cada
 * uma pode levar 30–40 s (relé). Nenhum item começa depois de BATCH_BUDGET_MS (60 s < ORPHAN_AFTER 120 s),
 * para que outra execução nunca reivindique uma nota ainda em trabalho. As não iniciadas ficam para a próxima.
 */
const BATCH_LIMIT = 5;
const BATCH_BUDGET_MS = 60_000;
const RECOVERABLE = ["processing", "pending_check", "queued"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const internal = () => json(500, { code: "internal_error" });
const forbidden = () => json(403, { code: "forbidden" });
const unauthorized = () => json(401, { code: "unauthorized" });

/** Comparação em tempo constante (independe do tamanho): SHA-256 dos dois lados + XOR. */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0 && expected.length > 0;
}

// deno-lint-ignore no-explicit-any
type Doc = Record<string, any>;

function toDocRow(d: Doc): DocRow {
  return {
    id: d.id,
    clinic_id: d.clinic_id,
    issuer_id: d.issuer_id,
    environment: d.environment,
    dps_id: d.dps_id,
    dps_number: d.dps_number,
    competence: d.competence,
    taker_document_type: d.taker_document_type ?? null,
    taker_document: d.taker_document,
    taker_name: d.taker_name,
    dest_document: d.dest_document ?? null,
    dest_name: d.dest_name ?? null,
    service_description: d.service_description,
    service_value: d.service_value,
    attempt_count: d.attempt_count ?? null,
    queued_since: d.queued_since ?? null,
    status: d.status,
  };
}

type Run = {
  supabase: Deps["supabase"];
  deps: Deps;
  log: StructuredLogger;
  clock: () => Date;
  userId: string | null;
  trigger: "member" | "cron";
};

function auditFor(c: Run, d: Doc) {
  return (outcome: string, r?: ApiResult<unknown>) =>
    c.log.audit(c.supabase, {
      action: "NFSE_RECOVER",
      table_name: "nfse_documents",
      record_id: d.id,
      user_id: c.userId ?? undefined,
      clinic_id: d.clinic_id,
      details: {
        issuer_id: d.issuer_id,
        document_id: d.id,
        environment: d.environment,
        trigger: c.trigger,
        outcome,
        ...(r ? auditMeta(r) : {}),
      },
    });
}

/** Produção só com a chave global ligada (mesma regra da reserva). */
async function productionAllowed(supabase: Deps["supabase"]): Promise<boolean> {
  const { data, error } = await supabase.rpc("nfse_production_enabled");
  return !error && data === true;
}

/**
 * Processa uma linha JÁ reivindicada. Devolve o status em que a linha ficou.
 * issued com cancel_requested_at → reconcilia o cancelamento; processing|pending_check|queued → HEAD e reenvio.
 */
async function processClaimed(c: Run, ctx: IssuerContext, d: Doc): Promise<string> {
  const { supabase, log, clock } = c;
  const audit = auditFor(c, d);
  if (d.environment === "production" && !(await productionAllowed(supabase))) {
    // produção travada: não fala com o governo; a linha fica como está
    audit("production_locked");
    return d.status;
  }
  const client = c.deps.makeClient({ env: d.environment, certPem: ctx.chainPem, keyPem: ctx.keyPem });

  if (d.status === "issued") {
    if (!d.cancel_requested_at || typeof d.access_key !== "string" || !d.access_key) return d.status;
    const r = await client.getCancelEvent(d.access_key);
    // Só 200 com registered:true confirma. 404, timeout, 5xx e falha do relé: continua issued.
    if (r.ok && r.status === 200 && r.data?.registered === true) {
      const { error } = await supabase
        .from("nfse_documents")
        .update({
          status: "canceled",
          canceled_at: clock().toISOString(),
          cancellation_reason: d.cancel_justificativa ?? null,
          cancel_checked_at: clock().toISOString(),
        })
        .eq("id", d.id);
      if (error) {
        log.error("cancelamento confirmado no governo mas não no banco", { document_id: d.id, stage: "cancel_update_failed" });
        throw new Error("cancel_update_failed");
      }
      audit("cancel_confirmed", r);
      return "canceled";
    }
    audit(r.ok ? "cancel_not_registered" : "cancel_check_failed", r);
    return "issued";
  }

  // Leiaute de produção pela chave production_layout_v2 (lida por linha: desligar a chave vale já no próximo envio).
  const layoutV2 = d.environment === "production" && await productionLayoutV2(supabase);
  const res = await sendReservedDps({ supabase, client, clock, log, audit, productionLayoutV2: layoutV2 }, ctx, toDocRow(d), {
    checkFirst: true,
    recover: true,
  });
  switch (res.status) {
    case "client_config":
      return d.status; // nada enviado: status mantido
    case "cert_rejected":
      return "rejected";
    default:
      return res.status;
  }
}

function claimed(data: unknown): Doc[] {
  return Array.isArray(data) ? data as Doc[] : data ? [data as Doc] : [];
}

function stale(status: string, queuedSince: unknown, now: Date): boolean {
  if (status !== "queued" || !queuedSince) return false;
  const t = Date.parse(String(queuedSince));
  return !Number.isNaN(t) && now.getTime() - t > QUEUE_STALE_MS;
}

async function handleMember(c: Run, documentId: string): Promise<Response> {
  const { supabase, clock } = c;
  const { data: doc, error: docError } = await supabase
    .from("nfse_documents")
    .select("*")
    .eq("id", documentId)
    .maybeSingle();
  if (docError) throw new Error("document_load_failed");
  // Inexistente, manual (sem emissor), alheio, sem papel ou clínica sem o recurso "nfse": mesmo 403.
  if (!doc || !doc.issuer_id) return forbidden();

  let ctx: IssuerContext;
  try {
    ctx = await loadIssuerContextForMember(supabase, doc.clinic_id, c.userId!, c.deps.keyB64, EMIT_ROLES);
  } catch (e) {
    if (e instanceof IssuerAccessError) return forbidden();
    if (e instanceof NoCertificateError) return json(400, { code: "no_certificate" });
    throw new Error("context_failed");
  }
  if (ctx.issuer.id !== doc.issuer_id) return forbidden();

  const now = clock();
  const done = (status: string, queuedSince: unknown) =>
    json(200, { status, stale: stale(status, queuedSince, clock()) });

  if (doc.status === "issued" && doc.cancel_requested_at) {
    // Reconciliação do cancelamento (só leitura no governo): no máximo uma consulta por ORPHAN_AFTER.
    const checked = doc.cancel_checked_at ? Date.parse(String(doc.cancel_checked_at)) : NaN;
    if (!Number.isNaN(checked) && now.getTime() - checked < ORPHAN_AFTER_MS) {
      return json(409, { code: "not_due", retry_at: new Date(checked + ORPHAN_AFTER_MS).toISOString() });
    }
    const { error } = await supabase
      .from("nfse_documents")
      .update({ cancel_checked_at: now.toISOString() })
      .eq("id", doc.id)
      .eq("status", "issued");
    if (error) throw new Error("cancel_check_update_failed");
    return done(await processClaimed(c, ctx, doc), null);
  }
  if (!RECOVERABLE.includes(doc.status)) return done(doc.status, null);

  const { data, error } = await supabase.rpc("nfse_claim_document", {
    p_document_id: doc.id,
    p_orphan_after: ORPHAN_INTERVAL,
  });
  if (error) throw new Error("claim_failed");
  const row = claimed(data)[0];
  if (!row) {
    // outra tentativa em andamento (ou fila ainda não venceu)
    const last = doc.last_attempt_at ? Date.parse(String(doc.last_attempt_at)) + ORPHAN_AFTER_MS : 0;
    const next = doc.status === "queued" && doc.next_attempt_at ? Date.parse(String(doc.next_attempt_at)) : 0;
    const at = Math.max(last, next, now.getTime());
    return json(409, { code: "not_due", retry_at: new Date(at).toISOString() });
  }
  const status = await processClaimed(c, ctx, row);
  const { data: after } = await supabase.from("nfse_documents").select("queued_since").eq("id", row.id).maybeSingle();
  return done(status, after?.queued_since ?? row.queued_since);
}

async function handleBatch(c: Run): Promise<Response> {
  const { supabase, log, clock } = c;
  const startedAt = clock().getTime();
  const { data, error } = await supabase.rpc("nfse_claim_due", { p_limit: BATCH_LIMIT, p_orphan_after: ORPHAN_INTERVAL });
  if (error) throw new Error("claim_failed");
  const rows = claimed(data);
  const contexts = new Map<string, Promise<IssuerContext>>();
  const byStatus: Record<string, number> = {};
  let processed = 0;
  for (const row of rows) {
    if (clock().getTime() - startedAt >= BATCH_BUDGET_MS) break;
    processed++;
    let status: string;
    try {
      if (!row.issuer_id) throw new Error("no_issuer");
      let p = contexts.get(row.issuer_id);
      if (!p) {
        p = loadIssuerContextForServer(supabase, row.issuer_id, c.deps.keyB64);
        contexts.set(row.issuer_id, p);
      }
      const ctx = await p;
      if (ctx.issuer.clinic_id !== row.clinic_id) throw new Error("issuer_mismatch");
      status = await processClaimed(c, ctx, row);
    } catch (e) {
      const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
      log.error("falha ao recuperar nota", { stage, document_id: row.id });
      status = "error";
    }
    byStatus[status] = (byStatus[status] ?? 0) + 1;
  }
  const deferred = rows.length - processed;
  if (deferred > 0) log.warn("lote parou pelo orçamento de tempo", { deferred });
  return json(200, { processed, ...(deferred > 0 ? { deferred } : {}), by_status: byStatus });
}

export async function handler(req: Request, deps: Deps): Promise<Response> {
  const log = createLogger(FN, req);
  const { supabase } = deps;
  const clock = deps.now ?? (() => new Date());

  if (req.method !== "POST") return json(405, { code: "method_not_allowed" });

  try {
    let raw: Record<string, unknown>;
    try {
      raw = await req.json();
    } catch {
      return json(400, { code: "bad_request" });
    }
    if (!raw || typeof raw !== "object") return json(400, { code: "bad_request" });

    if (raw.batch === true) {
      // Só o segredo do cron autoriza o lote (JWT de membro não vale). Ausente/errado/não configurado: o mesmo 401.
      if (!(await sameSecret(req.headers.get("x-nfse-cron") ?? "", deps.cronSecret ?? ""))) return unauthorized();
      if (!deps.keyB64) {
        log.error("NFSE_CERT_KEY ausente");
        return internal();
      }
      return await handleBatch({ supabase, deps, log, clock, userId: null, trigger: "cron" });
    }

    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) return unauthorized();
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) return unauthorized();

    if (!deps.keyB64) {
      log.error("NFSE_CERT_KEY ausente");
      return internal();
    }
    const documentId = raw.document_id;
    if (typeof documentId !== "string" || !UUID.test(documentId)) return json(400, { code: "bad_request" });
    return await handleMember({ supabase, deps, log, clock, userId: user.id, trigger: "member" }, documentId);
  } catch (e) {
    const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
    log.error("falha na recuperação", { stage });
    return internal();
  }
}
