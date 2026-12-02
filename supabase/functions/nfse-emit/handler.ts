// Emite NFS-e de TESTE (produção restrita): reserva a DPS, monta/assina/empacota e envia.
// Lógica com dependências injetáveis; index.ts só liga serve + CORS.
// Nunca devolve nem loga XML, PEM, corpo de resposta ou mensagem de exceção.
import { createLogger } from "../_shared/logger.ts";
import { displayMessage, friendlyMessage } from "../_shared/nfse/errors.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { auditMeta, certExpired } from "../_shared/nfse/guards.ts";
import { buildDpsXml, type DpsInput, DpsInputError } from "../_shared/nfse/dps.ts";
import { signXml } from "../_shared/nfse/sign.ts";
import { packXml, unpackXml } from "../_shared/nfse/pack.ts";
import { sanitizeXmlText } from "../_shared/nfse/sanitize.ts";
import { IssuerAccessError, type IssuerRow, loadIssuerContext, NoCertificateError } from "../_shared/nfse/issuerContext.ts";

export type Deps = {
  // deno-lint-ignore no-explicit-any
  supabase: any; // client service role
  keyB64: string;
  makeClient: (o: { env: "test"; certPem: string; keyPem: string }) => NfseClient;
  now?: () => Date;
};

const FN = "nfse-emit";
const BUCKET = "nfse-documents";
const EMIT_ALLOWED = ["verified", "test_ok"];

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const internal = () => json(500, { code: "internal_error" });
const invalid = () => json(400, { code: "invalid_input" });

type EmitBody = {
  issuerId: string;
  takerCpf: string;
  takerName: string;
  description: string;
  amount: number;
  competence: string;
};

function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// null = corpo inválido
function parseBody(b: Record<string, unknown>): EmitBody | null {
  const taker = (b.taker && typeof b.taker === "object" ? b.taker : {}) as Record<string, unknown>;
  if (typeof taker.cpf !== "string" || typeof taker.name !== "string") return null;
  if (typeof b.description !== "string" || typeof b.competence !== "string") return null;
  const takerCpf = taker.cpf.replace(/\D/g, "");
  if (!/^\d{11}$/.test(takerCpf)) return null;
  const takerName = sanitizeXmlText(taker.name);
  if (takerName.length < 1 || takerName.length > 300) return null;
  const description = sanitizeXmlText(b.description);
  if (description.length < 1 || description.length > 2000) return null;
  const amount = b.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount >= 1e12) return null;
  if (Math.round(amount * 100) / 100 !== amount) return null;
  if (!isRealDate(b.competence)) return null;
  return { issuerId: b.issuer_id as string, takerCpf, takerName, description, amount, competence: b.competence };
}

function todayInBrasilia(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function simplesOption(regime: string): "1" | "2" | "3" {
  if (regime === "mei") return "2";
  if (regime === "simples") return "3";
  return "1";
}

function dpsInputFor(issuer: IssuerRow, series: string, number: number, body: EmitBody, at: Date): DpsInput {
  return {
    environment: "test",
    cityIbge: issuer.city_ibge_code!,
    issuer: {
      docType: issuer.document_type as "cnpj" | "cpf",
      doc: issuer.document,
      municipalRegistration: issuer.municipal_registration || undefined,
      simplesOption: simplesOption(String(issuer.tax_regime)),
      specialRegime: issuer.special_regime || "0",
    },
    series,
    number,
    issuedAt: at,
    competence: body.competence,
    taker: { docType: "cpf", doc: body.takerCpf, name: body.takerName },
    service: { nationalCode: issuer.service_code, description: body.description },
    amount: body.amount,
  };
}

function nNFSe(xml: string): string | null {
  const m = xml.match(/<(?:[A-Za-z0-9_]+:)?nNFSe>\s*(\d{1,15})\s*<\//);
  return m ? m[1] : null;
}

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
    if (!raw || typeof raw !== "object" || typeof raw.issuer_id !== "string" || !raw.issuer_id) {
      return json(400, { code: "bad_request" });
    }
    // Fase 1: só produção restrita. Antes de qualquer leitura/escrita.
    if (raw.environment !== "test") return json(400, { code: "production_disabled" });
    const body = parseBody(raw);
    if (!body) return invalid();

    let ctx;
    try {
      // Papel owner/admin e recurso "nfse" da clínica checados no helper, antes de ler a credencial/reservar.
      ctx = await loadIssuerContext(supabase, body.issuerId, user.id, deps.keyB64);
    } catch (e) {
      if (e instanceof IssuerAccessError) return json(403, { code: "forbidden" });
      if (e instanceof NoCertificateError) return json(400, { code: "no_certificate" });
      throw new Error("context_failed");
    }
    const { issuer, chainPem, leafPem, keyPem } = ctx;
    if (!EMIT_ALLOWED.includes(issuer.status)) return json(400, { code: "not_verified" });
    if (!issuer.city_ibge_code) return json(400, { code: "city_missing" });
    // Certificado vencido: recusa antes de reservar número (nada é gravado).
    if (certExpired(issuer, clock())) return json(400, { code: "expired" });

    const series = String(issuer.dps_series ?? "1");
    const { data: reserved, error: reserveError } = await supabase.rpc("nfse_reserve_dps", {
      p_issuer_id: issuer.id,
      p_environment: "test",
      p_financial_transaction_id: null,
      p_city_ibge: issuer.city_ibge_code,
      p_doc_type: issuer.document_type,
      p_doc: issuer.document,
      p_series: series,
    });
    const row = Array.isArray(reserved) ? reserved[0] : reserved;
    if (reserveError || !row?.document_id) throw new Error("reserve_failed");
    const documentId: string = row.document_id;
    const dpsIdStr: string = row.dps_id;
    const dpsNumber = Number(row.dps_number);

    const audit = (outcome: string, r?: ApiResult<unknown>) =>
      log.audit(supabase, {
        action: "NFSE_TEST_EMIT",
        table_name: "nfse_documents",
        record_id: documentId,
        user_id: user.id,
        clinic_id: issuer.clinic_id,
        details: { issuer_id: issuer.id, document_id: documentId, outcome, ...(r ? auditMeta(r) : {}) },
      });

    const updateDoc = async (patch: Record<string, unknown>) => {
      const { error } = await supabase.from("nfse_documents").update(patch).eq("id", documentId);
      return !error;
    };
    const markRejected = (code: string, message: string) =>
      updateDoc({
        status: "rejected",
        rejection_code: code,
        rejection_message: message,
        last_attempt_at: clock().toISOString(),
      });

    const at = clock();
    if (
      !(await updateDoc({
        service_value: body.amount,
        service_description: body.description,
        taker_name: body.takerName,
        taker_document: body.takerCpf,
        issue_date: todayInBrasilia(at),
        reference_month: body.competence.slice(0, 7) + "-01",
        issued_externally: false,
        last_attempt_at: at.toISOString(),
      }))
    ) {
      await markRejected("INTERNAL_ERROR", "Falha interna antes do envio.");
      throw new Error("document_update_failed");
    }

    // Nada foi enviado até aqui: qualquer falha local fecha a reserva como rejeitada.
    let dpsXml: string;
    let packed: string;
    try {
      dpsXml = buildDpsXml(dpsInputFor(issuer, series, dpsNumber, body, at));
    } catch (e) {
      if (e instanceof DpsInputError) {
        await markRejected("INVALID_INPUT", "Dados do emissor ou da nota inválidos para a DPS.");
        audit("invalid_input");
        return invalid();
      }
      await markRejected("INTERNAL_ERROR", "Falha interna antes do envio.");
      throw new Error("build_failed");
    }
    try {
      // Assinatura só com o certificado do titular; a cadeia vai apenas no mTLS.
      packed = await packXml(signXml(dpsXml, "infDPS", keyPem, leafPem));
    } catch {
      await markRejected("INTERNAL_ERROR", "Falha interna antes do envio.");
      throw new Error("sign_failed");
    }

    const upload = async (path: string, xml: string): Promise<boolean> => {
      try {
        const { error } = await supabase.storage
          .from(BUCKET)
          .upload(path, new Blob([xml], { type: "application/xml" }), { contentType: "application/xml", upsert: true });
        return !error;
      } catch {
        return false;
      }
    };
    // 1º segmento = clínica (política de storage por clínica), mesmo prefixo das notas manuais.
    const base = `${issuer.clinic_id}/nfse-emitidas/test`;

    const client = deps.makeClient({ env: "test", certPem: chainPem, keyPem });
    const r = await client.postDps(packed);
    const attemptAt = clock().toISOString();

    if (!r.ok && r.kind === "client_config") {
      // Falha LOCAL ao montar o mTLS: com certeza nada foi enviado → a reserva fecha como rejeitada.
      await markRejected("CLIENT_CONFIG", "Falha de configuração do certificado no servidor.");
      audit("client_config", r);
      log.error("falha na emissão de teste", { stage: "client_config", document_id: documentId });
      return json(500, { code: "client_config", document_id: documentId });
    }

    if (r.ok) {
      const accessKey = typeof r.data?.chaveAcesso === "string" && r.data.chaveAcesso ? r.data.chaveAcesso : null;
      let nfseXml: string | null = null;
      if (typeof r.data?.nfseXmlGZipB64 === "string" && r.data.nfseXmlGZipB64) {
        try {
          nfseXml = await unpackXml(r.data.nfseXmlGZipB64);
        } catch {
          log.warn("XML da NFS-e devolvido não pôde ser lido", { document_id: documentId });
        }
      }
      let xmlUrl: string | null = null;
      if (nfseXml) {
        const path = `${base}/${dpsIdStr}.xml`;
        if (await upload(path, nfseXml)) xmlUrl = path;
        else log.warn("falha ao guardar XML da NFS-e", { document_id: documentId });
      }
      if (!accessKey) {
        // 2xx sem chave utilizável (campos da resposta ainda não confirmados): nunca registrar "issued" sem
        // chave. Fica em verificação com a mesma DPS; o XML devolvido (se houver) já foi guardado.
        const pending: Record<string, unknown> = {
          status: "pending_check",
          rejection_code: null,
          rejection_message: null,
          last_attempt_at: attemptAt,
        };
        if (xmlUrl) pending.xml_url = xmlUrl;
        if (!(await updateDoc(pending))) throw new Error("pending_update_failed");
        audit("ok_without_key_pending_check", r);
        return json(202, { document_id: documentId, status: "pending_check" });
      }
      const issued: Record<string, unknown> = {
        status: "issued",
        access_key: accessKey,
        invoice_number: (nfseXml && nNFSe(nfseXml)) || dpsIdStr,
        xml_url: xmlUrl,
        rejection_code: null,
        rejection_message: null,
        last_attempt_at: attemptAt,
      };
      if (!(await updateDoc(issued))) {
        // A nota existe no governo: não perder a chave por causa do número (índice único).
        if (!(await updateDoc({ ...issued, invoice_number: dpsIdStr }))) {
          log.error("nota emitida mas não registrada", { document_id: documentId, stage: "issued_update_failed" });
          throw new Error("issued_update_failed");
        }
      }
      if (issuer.status === "verified") {
        const { error } = await supabase
          .from("nfse_issuers")
          .update({ status: "test_ok" })
          .eq("id", issuer.id)
          .eq("status", "verified");
        if (error) log.warn("falha ao marcar emissor test_ok", { issuer_id: issuer.id });
      }
      audit("issued", r);
      return json(200, { document_id: documentId, status: "issued", access_key: accessKey });
    }

    if (r.kind === "rejected") {
      const codes = r.codes.map((c) => ({ code: c.code, message: displayMessage(c) }));
      const first = codes[0] ?? { code: `HTTP_${r.status}`, message: friendlyMessage(`HTTP_${r.status}`) };
      if (!(await upload(`${base}/rejected/${dpsIdStr}.xml`, dpsXml))) {
        log.warn("falha ao guardar DPS rejeitada", { document_id: documentId });
      }
      if (!(await updateDoc({ status: "rejected", rejection_code: first.code, rejection_message: first.message, last_attempt_at: attemptAt }))) {
        throw new Error("rejected_update_failed");
      }
      audit("rejected", r);
      return json(200, { document_id: documentId, status: "rejected", codes: codes.length ? codes : [first] });
    }

    if (r.kind === "auth") {
      await updateDoc({ status: "rejected", rejection_code: "CERT_REJECTED", rejection_message: friendlyMessage("E1200"), last_attempt_at: attemptAt });
      audit("certificate_rejected", r);
      return json(400, { code: "certificate_rejected", document_id: documentId, message: friendlyMessage("E1200") });
    }

    // unavailable | timeout | network | uncertain: pending_check. Nunca reservar outro número para esta nota;
    // a verificação posterior consulta /dps primeiro. rejection_* ficam NULL; o motivo vai só na resposta.
    if (!(await updateDoc({ status: "pending_check", rejection_code: null, rejection_message: null, last_attempt_at: attemptAt }))) {
      throw new Error("pending_update_failed");
    }
    if (r.kind === "unavailable") {
      audit("unavailable_pending_check", r);
      const out: Record<string, unknown> = { code: "government_unavailable", document_id: documentId, status: "pending_check" };
      if (r.retryAfterSeconds !== undefined) out.retryAfterSeconds = r.retryAfterSeconds;
      return json(503, out);
    }
    audit("pending_check", r);
    return json(202, { document_id: documentId, status: "pending_check" });
  } catch (e) {
    const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
    log.error("falha na emissão de teste", { stage });
    return internal();
  }
}
