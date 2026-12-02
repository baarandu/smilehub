// Cancela NFS-e emitida pelo app (evento e101101), retira nota da fila e registra cancelamento feito no portal.
// Lógica com dependências injetáveis; index.ts só liga serve + CORS.
// Uma nota NUNCA vira canceled sem confirmação do governo (evento aceito ou GET do evento = 200).
// Nunca devolve nem loga XML, PEM, CPF/CNPJ, corpo de resposta ou mensagem de exceção.
import { createLogger } from "../_shared/logger.ts";
import { displayMessage, friendlyMessage } from "../_shared/nfse/errors.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { auditMeta, certExpired } from "../_shared/nfse/guards.ts";
import { buildCancelEventXml, EventoInputError, validJustificativa } from "../_shared/nfse/evento.ts";
import { signXml } from "../_shared/nfse/sign.ts";
import { packXml } from "../_shared/nfse/pack.ts";
import {
  CANCEL_ROLES,
  IssuerAccessError,
  loadIssuerContextForMember,
  loadIssuerForMember,
  NoCertificateError,
} from "../_shared/nfse/issuerContext.ts";
import type { IssuerContext } from "../_shared/nfse/issuerContext.ts";
import { resolveEnvironment } from "../_shared/nfse/paymentContext.ts";

export type Deps = {
  // deno-lint-ignore no-explicit-any
  supabase: any; // client service role
  keyB64: string;
  makeClient: (o: { env: "test" | "production"; certPem: string; keyPem: string }) => NfseClient;
  now?: () => Date;
};

const FN = "nfse-cancel";

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const internal = () => json(500, { code: "internal_error" });
const forbidden = () => json(403, { code: "forbidden" });

/** Janela em que uma nota queued reivindicada pode ter um POST em andamento (= ORPHAN_AFTER do nfse-recover). */
const IN_FLIGHT_SECONDS = 120;
const ACTIONS = ["cancel", "withdraw", "confirm_portal_cancel"];

type DocRow = {
  id: string;
  clinic_id: string;
  issuer_id: string | null;
  environment: "test" | "production";
  status: string;
  access_key: string | null;
  cancel_requested_at: string | null;
  cancel_justificativa: string | null;
};

type Ctx = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  deps: Deps;
  log: ReturnType<typeof createLogger>;
  clock: () => Date;
  userId: string;
  doc: DocRow;
};

export async function handler(req: Request, deps: Deps): Promise<Response> {
  const log = createLogger(FN, req);
  const { supabase } = deps;
  const clock = deps.now ?? (() => new Date());

  if (req.method !== "POST") return json(405, { code: "method_not_allowed" });

  try {
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) return json(401, { code: "unauthorized" });
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) return json(401, { code: "unauthorized" });

    if (!deps.keyB64) {
      log.error("NFSE_CERT_KEY ausente");
      return internal();
    }

    let raw: Record<string, unknown>;
    try {
      raw = await req.json();
    } catch {
      return json(400, { code: "bad_request" });
    }
    const action = raw?.action === undefined ? "cancel" : raw.action;
    if (typeof action !== "string" || !ACTIONS.includes(action)) return json(400, { code: "bad_request" });
    const documentId = raw?.document_id;
    if (typeof documentId !== "string" || !documentId) return json(400, { code: "bad_request" });
    if (action === "cancel" && typeof raw.justificativa !== "string") return json(400, { code: "bad_request" });
    const motivo = raw.motivo === undefined ? "9" : raw.motivo;
    if (motivo !== "1" && motivo !== "2" && motivo !== "9") return json(400, { code: "bad_request" });

    const { data: doc, error: docError } = await supabase
      .from("nfse_documents")
      .select("id, clinic_id, issuer_id, environment, status, access_key, cancel_requested_at, cancel_justificativa")
      .eq("id", documentId)
      .maybeSingle();
    if (docError) throw new Error("document_load_failed");
    // Inexistente, alheio, sem papel (admin|manager) ou clínica sem o recurso "nfse": mesmo 403.
    if (!doc) return forbidden();

    const c: Ctx = { supabase, deps, log, clock, userId: user.id, doc: doc as DocRow };
    if (action === "withdraw") return await handleWithdraw(c);
    return await handleGovernment(c, action as "cancel" | "confirm_portal_cancel", raw, motivo);
  } catch (e) {
    const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
    log.error("falha no cancelamento de nota", { stage });
    return internal();
  }
}

// Retirada: só queued → withdrawn, atômica; nenhuma chamada ao governo.
async function handleWithdraw(c: Ctx): Promise<Response> {
  const { supabase, doc, log, clock } = c;
  let issuer;
  try {
    issuer = await loadIssuerForMember(supabase, doc.clinic_id, c.userId, CANCEL_ROLES);
  } catch (e) {
    if (e instanceof IssuerAccessError) return forbidden();
    throw new Error("context_failed");
  }
  if (!doc.issuer_id) return json(400, { code: "not_app_note" });
  if (doc.issuer_id !== issuer.id) return forbidden();
  if (doc.status !== "queued") return json(409, { code: "not_withdrawable" });

  // Uma queued reivindicada há menos de 120 s pode ter um POST em andamento: o UPDATE só acerta a parada.
  const cutoff = new Date(clock().getTime() - IN_FLIGHT_SECONDS * 1000).toISOString();
  const { data: hit, error } = await supabase
    .from("nfse_documents")
    .update({ status: "withdrawn", rejection_message: "Retirada antes do envio" })
    .eq("id", doc.id)
    .eq("status", "queued")
    .or(`last_attempt_at.is.null,last_attempt_at.lt.${cutoff}`)
    .select("id");
  if (error) throw new Error("withdraw_update_failed");
  if (!Array.isArray(hit) || hit.length === 0) {
    const { data: now, error: e2 } = await supabase.from("nfse_documents").select("status").eq("id", doc.id).maybeSingle();
    if (e2) throw new Error("document_load_failed");
    return json(409, { code: now?.status === "queued" ? "not_withdrawable_in_flight" : "not_withdrawable" });
  }
  log.audit(supabase, {
    action: "NFSE_WITHDRAW",
    table_name: "nfse_documents",
    record_id: doc.id,
    user_id: c.userId,
    clinic_id: doc.clinic_id,
    details: { issuer_id: issuer.id, document_id: doc.id, outcome: "withdrawn" },
  });
  return json(200, { document_id: doc.id, status: "withdrawn" });
}

async function handleGovernment(
  c: Ctx,
  action: "cancel" | "confirm_portal_cancel",
  raw: Record<string, unknown>,
  motivo: "1" | "2" | "9",
): Promise<Response> {
  const { supabase, doc, log, clock, deps } = c;
  let ctx: IssuerContext;
  try {
    ctx = await loadIssuerContextForMember(supabase, doc.clinic_id, c.userId, deps.keyB64, CANCEL_ROLES);
  } catch (e) {
    if (e instanceof IssuerAccessError) return forbidden();
    if (e instanceof NoCertificateError) return json(400, { code: "no_certificate" });
    throw new Error("context_failed");
  }
  const { issuer, chainPem, leafPem, keyPem } = ctx;
  if (!doc.issuer_id) return json(400, { code: "not_app_note" });
  if (doc.issuer_id !== issuer.id) return forbidden();

  // Produção só com a chave global ligada E o emissor em production; senão a nota de produção fica travada.
  const environment = await resolveEnvironment(supabase, issuer);
  if (doc.environment === "production" && environment !== "production") return json(400, { code: "production_locked" });
  if (doc.status !== "issued" || typeof doc.access_key !== "string" || !doc.access_key) {
    return json(400, { code: "not_cancelable" });
  }

  const audit = (act: string, outcome: string, r: ApiResult<unknown>) =>
    log.audit(supabase, {
      action: act,
      table_name: "nfse_documents",
      record_id: doc.id,
      user_id: c.userId,
      clinic_id: issuer.clinic_id,
      details: { issuer_id: issuer.id, document_id: doc.id, outcome, ...auditMeta(r) },
    });
  const auditAction = doc.environment === "production" ? "NFSE_CANCEL" : "NFSE_TEST_CANCEL";

  // Marca canceled só se a nota ainda estiver issued (corrida entre dois cancelamentos / com o job).
  // soft: o governo JÁ confirmou e cancel_requested_at está gravado; se o banco falhar, responde 202 (o job
  // reconcilia pelo GET do evento) em vez de 500.
  const unconfirmed = (extra: Record<string, unknown> = {}) =>
    json(202, {
      code: "cancel_unconfirmed",
      document_id: doc.id,
      message: "Cancelamento em verificação — o governo não confirmou. Tente novamente mais tarde.",
      ...extra,
    });
  const markCanceled = async (
    reason: string | null,
    extra: Record<string, unknown> = {},
    soft = false,
  ): Promise<Response> => {
    const { data: hit, error } = await supabase
      .from("nfse_documents")
      .update({ status: "canceled", canceled_at: clock().toISOString(), cancellation_reason: reason, ...extra })
      .eq("id", doc.id)
      .eq("status", "issued")
      .select("id");
    if (error) {
      log.error("cancelamento confirmado no governo mas não no banco", { document_id: doc.id, stage: "cancel_update_failed" });
      if (soft) return unconfirmed();
      throw new Error("cancel_update_failed");
    }
    if (!Array.isArray(hit) || hit.length === 0) {
      // Outro processo mexeu na nota: só é sucesso se ele a deixou cancelada.
      const { data: now, error: e2 } = await supabase.from("nfse_documents").select("status").eq("id", doc.id).maybeSingle();
      if (e2 || now?.status !== "canceled") {
        log.error("cancelamento confirmado no governo mas não no banco", { document_id: doc.id, stage: "cancel_update_failed" });
        if (soft) return unconfirmed();
        throw new Error("cancel_update_failed");
      }
    }
    return json(200, { document_id: doc.id, status: "canceled" });
  };

  if (action === "confirm_portal_cancel") {
    if (certExpired(issuer, clock())) return json(400, { code: "expired" });
    const client = deps.makeClient({ env: doc.environment, certPem: chainPem, keyPem });
    const r = await client.getCancelEvent(doc.access_key);
    if (!r.ok) {
      audit(auditAction, "portal_check_failed", r);
      if (r.kind === "client_config") return json(500, { code: "client_config" });
      if (r.kind === "auth") return json(400, { code: "certificate_rejected", message: friendlyMessage("E1200") });
      return json(503, { code: "cancel_check_failed", document_id: doc.id });
    }
    if (r.data.registered !== true) {
      audit(auditAction, "portal_not_registered", r);
      return json(409, { code: "cancel_not_found" });
    }
    audit(auditAction, "portal_cancel_confirmed", r);
    return await markCanceled(doc.cancel_justificativa ?? "Cancelada no portal nacional", {
      cancel_checked_at: clock().toISOString(),
    });
  }

  // action === "cancel"
  let justificativa: string;
  try {
    justificativa = validJustificativa(raw.justificativa as string);
  } catch {
    return json(400, { code: "invalid_justificativa" });
  }

  // Certificado vencido: nem monta o evento nem chama o governo.
  if (certExpired(issuer, clock())) return json(400, { code: "expired" });

  let packed: string;
  try {
    const xml = buildCancelEventXml({
      chaveAcesso: doc.access_key,
      cnpjOrCpf: { type: issuer.document_type as "cnpj" | "cpf", value: issuer.document },
      environment: doc.environment,
      seq: 1,
      motivo,
      justificativa,
      at: clock(),
    });
    // Assinatura só com o certificado do titular; a cadeia vai apenas no mTLS.
    packed = await packXml(signXml(xml, "infPedReg", keyPem, leafPem));
  } catch (e) {
    if (e instanceof EventoInputError) return json(400, { code: "not_cancelable" });
    throw new Error("build_failed");
  }

  // O pedido é gravado ANTES do envio: se o governo confirmar e o banco falhar (ou a função cair), o job
  // (nfse-recover) reconcilia pelo GET do evento. Falha ao gravar → nada é enviado.
  const prevRequestedAt = doc.cancel_requested_at ?? null;
  const prevJustificativa = doc.cancel_justificativa ?? null;
  const { data: marked, error: preError } = await supabase
    .from("nfse_documents")
    .update({ cancel_requested_at: prevRequestedAt ?? clock().toISOString(), cancel_justificativa: justificativa })
    .eq("id", doc.id)
    .eq("status", "issued")
    .select("id");
  if (preError) throw new Error("cancel_request_update_failed");
  if (!Array.isArray(marked) || marked.length === 0) return json(400, { code: "not_cancelable" });
  // Recusa definitiva (nada será reconciliado): volta ao que havia antes (NULL numa nota sem tentativa anterior).
  const clearRequest = async () => {
    const { error } = await supabase
      .from("nfse_documents")
      .update({ cancel_requested_at: prevRequestedAt, cancel_justificativa: prevJustificativa })
      .eq("id", doc.id)
      .eq("status", "issued");
    if (error) log.error("falha ao limpar pedido de cancelamento", { document_id: doc.id, stage: "cancel_request_clear_failed" });
  };

  const client = deps.makeClient({ env: doc.environment, certPem: chainPem, keyPem });
  const r = await client.postEvento(doc.access_key, packed);

  if (!r.ok && r.kind === "client_config") {
    // Falha LOCAL ao montar o mTLS: nada foi enviado; a nota continua como está.
    audit(auditAction, "client_config", r);
    log.error("falha no cancelamento", { stage: "client_config", document_id: doc.id });
    await clearRequest();
    return json(500, { code: "client_config" });
  }

  if (r.ok) {
    audit(auditAction, "canceled", r);
    return await markCanceled(justificativa, {}, true);
  }

  if (r.kind === "auth") {
    audit(auditAction, "certificate_rejected", r);
    await clearRequest();
    return json(400, { code: "certificate_rejected", message: friendlyMessage("E1200") });
  }
  if (r.kind === "rejected") {
    audit(auditAction, "rejected", r);
    await clearRequest();
    return json(400, {
      code: "cancel_rejected",
      codes: r.codes.map((x) => ({ code: x.code, message: displayMessage(x) })),
    });
  }
  // unavailable | timeout | network | uncertain: o governo não confirmou. A nota NUNCA vira canceled sem
  // confirmação: continua issued, com o pedido registrado para o job reconciliar (GET do evento).
  // Texto do governo (se veio) só na auditoria, para diagnóstico; não muda a decisão.
  const govCode = r.codes.find((x) => !x.code.startsWith("HTTP_"));
  log.audit(supabase, {
    action: auditAction,
    table_name: "nfse_documents",
    record_id: doc.id,
    user_id: c.userId,
    clinic_id: issuer.clinic_id,
    details: {
      issuer_id: issuer.id,
      document_id: doc.id,
      outcome: "unconfirmed",
      ...auditMeta(r),
      ...(govCode ? { gov_detail: displayMessage(govCode).slice(0, 300) } : {}),
    },
  });
  return unconfirmed(r.retryAfterSeconds !== undefined ? { retryAfterSeconds: r.retryAfterSeconds } : {});
}
