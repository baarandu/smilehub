// Cancela NFS-e de TESTE (produção restrita) com o evento e101101.
// Lógica com dependências injetáveis; index.ts só liga serve + CORS.
// Nunca devolve nem loga XML, PEM, corpo de resposta ou mensagem de exceção.
import { createLogger } from "../_shared/logger.ts";
import { displayMessage, friendlyMessage } from "../_shared/nfse/errors.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { auditMeta, certExpired } from "../_shared/nfse/guards.ts";
import { buildCancelEventXml, EventoInputError, validJustificativa } from "../_shared/nfse/evento.ts";
import { signXml } from "../_shared/nfse/sign.ts";
import { packXml } from "../_shared/nfse/pack.ts";
import { IssuerAccessError, loadIssuerContext, NoCertificateError } from "../_shared/nfse/issuerContext.ts";

export type Deps = {
  // deno-lint-ignore no-explicit-any
  supabase: any; // client service role
  keyB64: string;
  makeClient: (o: { env: "test"; certPem: string; keyPem: string }) => NfseClient;
  now?: () => Date;
};

const FN = "nfse-cancel";

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const internal = () => json(500, { code: "internal_error" });
const forbidden = () => json(403, { code: "forbidden" });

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
    const documentId = raw?.document_id;
    if (typeof documentId !== "string" || !documentId || typeof raw.justificativa !== "string") {
      return json(400, { code: "bad_request" });
    }
    const motivo = raw.motivo === undefined ? "9" : raw.motivo;
    if (motivo !== "1" && motivo !== "2" && motivo !== "9") return json(400, { code: "bad_request" });

    const { data: doc, error: docError } = await supabase
      .from("nfse_documents")
      .select("id, clinic_id, issuer_id, environment, status, access_key")
      .eq("id", documentId)
      .maybeSingle();
    if (docError) throw new Error("document_load_failed");
    // Inexistente, manual (sem emissor), alheio, sem papel ou clínica sem o recurso "nfse": mesmo 403.
    // Até aqui só houve leitura da nota; a flag é checada em loadIssuerContext antes de qualquer escrita.
    if (!doc || !doc.issuer_id) return forbidden();

    let ctx;
    try {
      ctx = await loadIssuerContext(supabase, doc.issuer_id, user.id, deps.keyB64);
    } catch (e) {
      if (e instanceof IssuerAccessError) return forbidden();
      if (e instanceof NoCertificateError) return json(400, { code: "no_certificate" });
      throw new Error("context_failed");
    }
    const { issuer, chainPem, leafPem, keyPem } = ctx;
    if (issuer.clinic_id !== doc.clinic_id) return forbidden();

    if (doc.environment !== "test") return json(400, { code: "production_disabled" });
    if (doc.status !== "issued" || typeof doc.access_key !== "string" || !doc.access_key) {
      return json(400, { code: "not_cancelable" });
    }

    let justificativa: string;
    try {
      justificativa = validJustificativa(raw.justificativa);
    } catch {
      return json(400, { code: "invalid_justificativa" });
    }

    // Certificado vencido: nem monta o evento nem chama o governo.
    if (certExpired(issuer, clock())) return json(400, { code: "expired" });

    const audit = (outcome: string, r: ApiResult<unknown>) =>
      log.audit(supabase, {
        action: "NFSE_TEST_CANCEL",
        table_name: "nfse_documents",
        record_id: doc.id,
        user_id: user.id,
        clinic_id: issuer.clinic_id,
        details: { issuer_id: issuer.id, document_id: doc.id, outcome, ...auditMeta(r) },
      });

    let packed: string;
    try {
      const xml = buildCancelEventXml({
        chaveAcesso: doc.access_key,
        cnpjOrCpf: { type: issuer.document_type as "cnpj" | "cpf", value: issuer.document },
        environment: "test",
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

    const client = deps.makeClient({ env: "test", certPem: chainPem, keyPem });
    const r = await client.postEvento(doc.access_key, packed);

    if (!r.ok && r.kind === "client_config") {
      // Falha LOCAL ao montar o mTLS: nada foi enviado; a nota continua como está.
      audit("client_config", r);
      log.error("falha no cancelamento de teste", { stage: "client_config", document_id: doc.id });
      return json(500, { code: "client_config" });
    }

    if (r.ok) {
      const { error } = await supabase
        .from("nfse_documents")
        .update({ status: "canceled", canceled_at: clock().toISOString(), cancellation_reason: justificativa })
        .eq("id", doc.id);
      if (error) {
        log.error("cancelamento registrado no governo mas não no banco", { document_id: doc.id, stage: "cancel_update_failed" });
        throw new Error("cancel_update_failed");
      }
      audit("canceled", r);
      return json(200, { document_id: doc.id, status: "canceled" });
    }

    if (r.kind === "auth") {
      audit("certificate_rejected", r);
      return json(400, { code: "certificate_rejected", message: friendlyMessage("E1200") });
    }
    if (r.kind === "rejected") {
      audit("rejected", r);
      return json(400, {
        code: "cancel_rejected",
        codes: r.codes.map((c) => ({ code: c.code, message: displayMessage(c) })),
      });
    }
    // unavailable | timeout | network | uncertain: o governo não confirmou. A nota NUNCA vira canceled sem
    // confirmação: continua issued, sem tocar em canceled_at/cancellation_reason. Em timeout/network/uncertain
    // o evento pode ter sido registrado; uma nova tentativa pode voltar rejeitada por evento já existente.
    // Texto do governo (se veio) só na auditoria, para diagnóstico; não muda a decisão (nota segue issued).
    const govCode = !r.ok ? r.codes.find((c) => !c.code.startsWith("HTTP_")) : undefined;
    log.audit(supabase, {
      action: "NFSE_TEST_CANCEL",
      table_name: "nfse_documents",
      record_id: doc.id,
      user_id: user.id,
      clinic_id: issuer.clinic_id,
      details: {
        issuer_id: issuer.id,
        document_id: doc.id,
        outcome: "unconfirmed",
        ...auditMeta(r),
        ...(govCode ? { gov_detail: displayMessage(govCode).slice(0, 300) } : {}),
      },
    });
    const out: Record<string, unknown> = {
      code: "cancel_unconfirmed",
      document_id: doc.id,
      message: "Cancelamento em verificação — o governo não confirmou. Tente novamente mais tarde.",
    };
    if (r.retryAfterSeconds !== undefined) out.retryAfterSeconds = r.retryAfterSeconds;
    return json(503, out);
  } catch (e) {
    const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
    log.error("falha no cancelamento de teste", { stage });
    return internal();
  }
}
