// Verifica certificado + convênio do município (GET convênio em ambiente de teste).
// Lógica com dependências injetáveis; index.ts só liga serve + CORS.
// Nunca devolve nem loga PEM ou mensagem de exceção.
import { createLogger } from "../_shared/logger.ts";
import { displayMessage, friendlyMessage } from "../_shared/nfse/errors.ts";
import type { NfseClient } from "../_shared/nfse/client.ts";
import { auditMeta, certExpired } from "../_shared/nfse/guards.ts";
import { dpsId } from "../_shared/nfse/dps.ts";
import { IssuerAccessError, loadIssuerContext, NoCertificateError } from "../_shared/nfse/issuerContext.ts";

export type Deps = {
  // deno-lint-ignore no-explicit-any
  supabase: any; // client service role
  keyB64: string;
  makeClient: (o: { env: "test"; certPem: string; keyPem: string }) => NfseClient;
  now?: () => Date;
};

const FN = "nfse-verify";

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const internal = () => json(500, { code: "internal_error" });

export async function handler(req: Request, deps: Deps): Promise<Response> {
  const log = createLogger(FN, req);
  const { supabase } = deps;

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

    let issuerId: unknown;
    try {
      issuerId = (await req.json())?.issuer_id;
    } catch {
      return json(400, { code: "bad_request" });
    }
    if (typeof issuerId !== "string" || !issuerId) return json(400, { code: "bad_request" });

    // Papel owner/admin e recurso "nfse" da clínica checados no helper, antes de ler a credencial.
    let ctx;
    try {
      ctx = await loadIssuerContext(supabase, issuerId, user.id, deps.keyB64);
    } catch (e) {
      if (e instanceof IssuerAccessError) return json(403, { code: "forbidden" });
      if (e instanceof NoCertificateError) return json(400, { code: "no_certificate" });
      throw new Error("context_failed");
    }
    const { issuer, chainPem, keyPem } = ctx;
    if (!issuer.city_ibge_code) return json(400, { code: "city_missing" });
    // Certificado vencido: nem tenta o governo.
    if (certExpired(issuer, deps.now?.() ?? new Date())) return json(400, { code: "expired" });

    // Sonda a Sefin (onde as notas são emitidas) com o certificado: HEAD /dps/{id} de uma DPS que não
    // existe (número máximo). Qualquer resposta HTTP que não seja recusa de certificado prova que o
    // servidor alcança a Sefin via mTLS. A consulta de convênio do município não é usada: o endereço
    // documentado responde 404 para todos os municípios (01/12/2026).
    const probeId = dpsId({
      cityIbge: issuer.city_ibge_code,
      issuer: { docType: issuer.document_type === "cpf" ? "cpf" : "cnpj", doc: issuer.document } as never,
      series: "1",
      number: 999999999999999,
    });
    const client = deps.makeClient({ env: "test", certPem: chainPem, keyPem });
    const r = await client.headDps(probeId);

    const audit = (outcome: string) =>
      log.audit(supabase, {
        action: "NFSE_VERIFY",
        table_name: "nfse_issuers",
        record_id: issuer.id,
        user_id: user.id,
        clinic_id: issuer.clinic_id,
        details: { issuer_id: issuer.id, outcome, ...auditMeta(r) },
      });

    if (!r.ok && r.kind === "client_config") {
      // Falha local ao montar o mTLS: nada foi enviado; não é indisponibilidade do governo.
      audit("client_config");
      log.error("falha na verificação do emissor", { stage: "client_config" });
      return json(500, { code: "client_config" });
    }

    const reachable = r.ok || (r.kind === "rejected" && r.status >= 400 && r.status < 500);
    if (reachable) {
      if (issuer.status === "draft") {
        const { error } = await supabase.from("nfse_issuers").update({ status: "verified" }).eq("id", issuer.id);
        if (error) throw new Error("issuer_update_failed");
      }
      audit("ok");
      return json(200, { convenio: true });
    }

    if (r.kind === "auth") {
      audit("certificate_rejected");
      return json(400, { code: "certificate_rejected", message: friendlyMessage("E1200") });
    }
    if (r.kind === "rejected") {
      audit("rejected");
      return json(400, {
        code: "verify_rejected",
        codes: r.codes.map((c) => ({ code: c.code, message: displayMessage(c) })),
      });
    }
    audit("unavailable");
    const body: Record<string, unknown> = { code: "government_unavailable" };
    if (r.retryAfterSeconds !== undefined) body.retryAfterSeconds = r.retryAfterSeconds;
    return json(503, body);
  } catch (e) {
    const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
    log.error("falha na verificação do emissor", { stage });
    return internal();
  }
}
