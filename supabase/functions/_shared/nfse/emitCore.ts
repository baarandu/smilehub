// Núcleo de envio de uma DPS JÁ RESERVADA (linha em nfse_documents): monta a DPS a partir da linha,
// assina, envia e grava o resultado. Usado pela emissão (nfse-emit) e pelo job da fila/verificação.
// Nunca loga nem devolve XML, PEM, CPF/CNPJ ou corpos; só código, dps_id, document_id, issuer_id.
import type { StructuredLogger } from "../logger.ts";
import type { ApiResult, NfseClient } from "./client.ts";
import { displayMessage, type ErrorCode, friendlyMessage } from "./errors.ts";
import { buildDpsXml, type DpsInput, DpsInputError, dpsId } from "./dps.ts";
import { signXml } from "./sign.ts";
import { packXml, unpackXml } from "./pack.ts";
import type { IssuerContext, IssuerRow } from "./issuerContext.ts";
import { classifyPost, isDuplicateDpsRejection, nextAttemptAt, type Outcome } from "./outcome.ts";

export const NFSE_BUCKET = "nfse-documents";

export type DocRow = {
  id: string;
  clinic_id: string;
  issuer_id: string;
  environment: "test" | "production";
  dps_id: string;
  dps_number: number | string;
  competence: string;
  taker_document_type: "cpf" | "cnpj" | null;
  taker_document: string;
  taker_name: string;
  dest_document?: string | null;
  dest_name?: string | null;
  service_description: string;
  service_value: number | string;
  attempt_count?: number | null;
  queued_since?: string | null;
  /** status atual da linha (recuperação: decide fila × pending_check e o que manter) */
  status?: string;
};

export type SendResult = {
  /** client_config na recuperação: nada foi enviado e o status da linha NÃO mudou */
  status: Outcome;
  documentId: string;
  accessKey?: string;
  codes?: ErrorCode[];
  retryAfterSeconds?: number;
  nextAttemptAt?: string;
};

export type SendDeps = {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  client: NfseClient;
  clock: () => Date;
  log: StructuredLogger;
  /** auditoria (fire-and-forget) com o resultado e metadados seguros da resposta */
  audit?: (outcome: string, r?: ApiResult<unknown>) => void;
  /** chave production_layout_v2 (só vale para nota de produção) */
  productionLayoutV2?: boolean;
};

export function todayInBrasilia(d: Date): string {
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

function nNFSe(xml: string): string | null {
  const m = xml.match(/<(?:[A-Za-z0-9_]+:)?nNFSe>\s*(\d{1,15})\s*<\//);
  return m ? m[1] : null;
}

/** DPS a partir da linha reservada; dhEmi = agora (reenvios regeram só o dhEmi). */
/**
 * Folga no dhEmi: desde 30/11/2026 servidores da Sefin de PRODUÇÃO com relógio atrasado recusam com E0008 ("data de
 * emissão posterior ao processamento") um dhEmi correto mas alguns segundos à frente do relógio deles (fórum NFS-e,
 * tópicos 2219/2220; 1ª nota real da Essência, 03/12). Contorno usado pelos emissores: dhEmi um pouco no passado.
 */
export const DHEMI_SKEW_MS = 2 * 60 * 1000;

/** dhEmi = agora − folga, sem cair antes da meia-noite (Brasília) do dia da competência (dCompet ≤ data de dhEmi). */
export function dhEmiFor(now: Date, competence: string): Date {
  const skewed = new Date(now.getTime() - DHEMI_SKEW_MS);
  const midnight = new Date(`${competence}T00:00:00-03:00`);
  return Number.isNaN(midnight.getTime()) || skewed >= midnight || now < midnight ? skewed : midnight;
}

export function dpsInputFromRow(issuer: IssuerRow, doc: DocRow, at: Date, productionLayoutV2 = false): DpsInput {
  const apuracao = issuer.simples_apuracao;
  const rate = issuer.approx_tax_rate;
  const input: DpsInput = {
    environment: doc.environment,
    cityIbge: issuer.city_ibge_code!,
    issuer: {
      docType: issuer.document_type as "cnpj" | "cpf",
      doc: issuer.document,
      municipalRegistration: issuer.municipal_registration || undefined,
      simplesOption: simplesOption(String(issuer.tax_regime)),
      simplesApuracao: apuracao === "1" || apuracao === "2" || apuracao === "3" ? apuracao : undefined,
      approxTaxRate: rate === null || rate === undefined || rate === "" ? undefined : Number(rate),
      specialRegime: issuer.special_regime || "0",
    },
    series: String(issuer.dps_series ?? "1"),
    number: Number(doc.dps_number),
    issuedAt: dhEmiFor(at, doc.competence),
    competence: doc.competence,
    taker: { docType: doc.taker_document_type ?? "cpf", doc: doc.taker_document, name: doc.taker_name },
    service: { nationalCode: issuer.service_code, description: doc.service_description },
    amount: Number(doc.service_value),
    ...(doc.environment === "production" && productionLayoutV2 ? { productionLayoutV2: true } : {}),
  };
  // Em teste o grupo dest nunca sai (R2), mesmo com dest_* gravado na linha (vale para reenvios do job).
  // Em produção, dest informado → DpsInputError em buildDpsXml (falha fechada até a virada do leiaute).
  if (doc.dest_document && doc.environment !== "test") {
    input.dest = { cpf: doc.dest_document, name: doc.dest_name ?? "" };
  }
  return input;
}

export async function sendReservedDps(
  deps: SendDeps,
  ctx: IssuerContext,
  doc: DocRow,
  opts: {
    checkFirst: boolean;
    /**
     * Recuperação (nfse-recover): falha local/relé (client_config) ou antes do envio não muda o status
     * (só registra a tentativa); 503/429 só mantém/põe em fila nota que já estava `queued` (nunca chegou);
     * pending_check/processing com 503 continuam pending_check.
     */
    recover?: boolean;
  },
): Promise<SendResult> {
  const recover = opts.recover === true;
  const { supabase, client, clock, log } = deps;
  const audit = deps.audit ?? (() => {});
  const { issuer, leafPem, keyPem } = ctx;
  const documentId = doc.id;
  const base = `${doc.clinic_id}/nfse-emitidas/${doc.environment}`;
  // tentativa atual: a emissão é a 1ª; o job chega com attempt_count já incrementado pelo claim
  const attempt = Math.max(1, Number(doc.attempt_count ?? 0));

  const updateDoc = async (patch: Record<string, unknown>) => {
    const { error } = await supabase.from("nfse_documents").update(patch).eq("id", documentId);
    return !error;
  };
  const upload = async (path: string, xml: string): Promise<boolean> => {
    try {
      const { error } = await supabase.storage
        .from(NFSE_BUCKET)
        .upload(path, new Blob([xml], { type: "application/xml" }), { contentType: "application/xml", upsert: true });
      return !error;
    } catch {
      return false;
    }
  };
  const markRejected = (code: string, message: string) =>
    updateDoc({
      status: "rejected",
      rejection_code: code,
      rejection_message: message,
      next_attempt_at: null,
      attempt_count: attempt,
      last_attempt_at: clock().toISOString(),
    });
  const pendingCheck = async (attemptAt: string, extra: Record<string, unknown> = {}): Promise<SendResult> => {
    if (
      !(await updateDoc({
        status: "pending_check",
        rejection_code: null,
        rejection_message: null,
        next_attempt_at: null,
        attempt_count: attempt,
        last_attempt_at: attemptAt,
        ...extra,
      }))
    ) throw new Error("pending_update_failed");
    return { status: "pending_check", documentId };
  };

  // Recuperação: nada foi enviado; o status fica como está, só a tentativa é registrada.
  const keepStatus = async (attemptAt: string, outcome: string, r?: ApiResult<unknown>): Promise<SendResult> => {
    await updateDoc({ attempt_count: attempt, last_attempt_at: attemptAt });
    audit(outcome, r);
    log.warn("tentativa sem envio; status mantido", { stage: outcome, document_id: documentId });
    return { status: "client_config", documentId };
  };
  const queue = async (attemptAt: string, retryAfterSeconds: number | undefined): Promise<SendResult> => {
    const next = nextAttemptAt(new Date(attemptAt), attempt, retryAfterSeconds).toISOString();
    if (
      !(await updateDoc({
        status: "queued",
        rejection_code: null,
        rejection_message: null,
        next_attempt_at: next,
        queued_since: doc.queued_since ?? attemptAt,
        attempt_count: attempt,
        last_attempt_at: attemptAt,
      }))
    ) throw new Error("queued_update_failed");
    const out: SendResult = { status: "queued", documentId, nextAttemptAt: next };
    if (retryAfterSeconds !== undefined) out.retryAfterSeconds = retryAfterSeconds;
    return out;
  };

  // Grava issued a partir da chave; busca o XML da NFS-e se não veio junto.
  const markIssued = async (
    accessKey: string,
    gz: string | undefined,
    attemptAt: string,
    fetchXml: boolean,
  ): Promise<SendResult> => {
    let packed = gz;
    if (!packed && fetchXml) {
      try {
        const n = await client.getNfse(accessKey);
        if (n.ok && typeof n.data?.nfseXmlGZipB64 === "string") packed = n.data.nfseXmlGZipB64;
      } catch {
        log.warn("falha ao buscar XML da NFS-e", { document_id: documentId });
      }
    }
    let nfseXml: string | null = null;
    if (packed) {
      try {
        nfseXml = await unpackXml(packed);
      } catch {
        log.warn("XML da NFS-e devolvido não pôde ser lido", { document_id: documentId });
      }
    }
    let xmlUrl: string | null = null;
    if (nfseXml) {
      const path = `${base}/${doc.dps_id}.xml`;
      if (await upload(path, nfseXml)) xmlUrl = path;
      else log.warn("falha ao guardar XML da NFS-e", { document_id: documentId });
    }
    const issued: Record<string, unknown> = {
      status: "issued",
      access_key: accessKey,
      invoice_number: (nfseXml && nNFSe(nfseXml)) || doc.dps_id,
      xml_url: xmlUrl,
      rejection_code: null,
      rejection_message: null,
      next_attempt_at: null,
      attempt_count: attempt,
      last_attempt_at: attemptAt,
    };
    if (!(await updateDoc(issued))) {
      // A nota existe no governo: não perder a chave por causa do número (índice único).
      if (!(await updateDoc({ ...issued, invoice_number: doc.dps_id }))) {
        log.error("nota emitida mas não registrada", { document_id: documentId, stage: "issued_update_failed" });
        throw new Error("issued_update_failed");
      }
    }
    if (doc.environment === "test" && issuer.status === "verified") {
      const { error } = await supabase
        .from("nfse_issuers")
        .update({ status: "test_ok" })
        .eq("id", issuer.id)
        .eq("status", "verified");
      if (error) log.warn("falha ao marcar emissor test_ok", { issuer_id: issuer.id });
    }
    return { status: "issued", documentId, accessKey };
  };

  // Recupera pelo Id da DPS (já recebida pelo governo): GET /dps → chave → issued. Falha → pending_check.
  const recoverByDps = async (attemptAt: string, how: string): Promise<SendResult> => {
    const g = await client.getDps(doc.dps_id);
    const key = g.ok && typeof g.data?.chaveAcesso === "string" ? g.data.chaveAcesso : "";
    if (!key) {
      audit(`${how}_pending_check`, g);
      return pendingCheck(attemptAt);
    }
    const out = await markIssued(key, undefined, attemptAt, true);
    audit(`${how}_issued`, g);
    return out;
  };

  if (opts.checkFirst) {
    const h = await client.headDps(doc.dps_id);
    const at = clock().toISOString();
    if (!h.ok && recover && doc.status === "queued") {
      // Nota da fila: todo POST anterior voltou 503/429 (nunca chegou). HEAD é só leitura: falhar
      // (timeout, rede, incerto, 503, relé) não cria dúvida nova → continua na fila, sem POST.
      const out = await queue(at, h.retryAfterSeconds);
      audit(h.kind === "client_config" ? "client_config_kept" : "check_failed_queued", h);
      return out;
    }
    if (!h.ok && recover && h.kind === "client_config") return keepStatus(at, "client_config_kept", h);
    if (!h.ok) {
      // não dá para saber se a DPS chegou: nunca reenviar no escuro
      audit("check_uncertain", h);
      return pendingCheck(at);
    }
    if (h.data.exists) return recoverByDps(at, "check");
  }

  // Nada foi enviado nesta tentativa até aqui: falha local fecha como rejeitada.
  const now = clock();
  let dpsXml: string;
  try {
    const input = dpsInputFromRow(issuer, doc, now, deps.productionLayoutV2 === true);
    if (dpsId(input) !== doc.dps_id) throw new Error("dps_id_mismatch");
    dpsXml = buildDpsXml(input);
  } catch (e) {
    if (e instanceof DpsInputError) {
      await markRejected("INVALID_INPUT", "Dados do emissor ou da nota inválidos para a DPS.");
      audit("invalid_input");
      return { status: "rejected", documentId, codes: [{ code: "INVALID_INPUT", message: "" }] };
    }
    if (e instanceof Error && e.message === "dps_id_mismatch") {
      // emissor mudou depois da reserva: não enviar outra DPS com o mesmo número; a linha fica como está
      log.error("Id da DPS não confere com o emissor", { document_id: documentId, stage: "dps_id_mismatch" });
      throw e;
    }
    if (recover) {
      await keepStatus(now.toISOString(), "build_failed_kept");
      throw new Error("build_failed");
    }
    await markRejected("INTERNAL_ERROR", "Falha interna antes do envio.");
    throw new Error("build_failed");
  }
  let packed: string;
  try {
    // Assinatura só com o certificado do titular; a cadeia vai apenas no mTLS.
    packed = await packXml(signXml(dpsXml, "infDPS", keyPem, leafPem));
  } catch {
    if (recover) {
      await keepStatus(now.toISOString(), "sign_failed_kept");
      throw new Error("sign_failed");
    }
    await markRejected("INTERNAL_ERROR", "Falha interna antes do envio.");
    throw new Error("sign_failed");
  }

  const r = await client.postDps(packed);
  const attemptAt = clock().toISOString();
  const outcome = classifyPost(r);

  if (r.ok) {
    const key = typeof r.data?.chaveAcesso === "string" ? r.data.chaveAcesso : "";
    const gz = typeof r.data?.nfseXmlGZipB64 === "string" && r.data.nfseXmlGZipB64 ? r.data.nfseXmlGZipB64 : undefined;
    if (outcome === "issued" && key) {
      const out = await markIssued(key, gz, attemptAt, false);
      audit("issued", r);
      return out;
    }
    // 2xx sem chave utilizável: nunca "issued" sem chave; guarda o XML devolvido (se houver)
    const extra: Record<string, unknown> = {};
    if (gz) {
      try {
        const path = `${base}/${doc.dps_id}.xml`;
        if (await upload(path, await unpackXml(gz))) extra.xml_url = path;
      } catch {
        log.warn("XML da NFS-e devolvido não pôde ser lido", { document_id: documentId });
      }
    }
    audit("ok_without_key_pending_check", r);
    return pendingCheck(attemptAt, extra);
  }

  switch (outcome) {
    case "client_config": {
      // Falha LOCAL do mTLS ou recusa do relé antes do governo: nada foi enviado.
      // Na recuperação o status fica (fila continua fila, pending_check continua pending_check).
      if (recover) return keepStatus(attemptAt, "client_config_kept", r);
      await markRejected("CLIENT_CONFIG", "Falha de configuração do certificado no servidor.");
      audit("client_config", r);
      log.error("falha no envio da DPS", { stage: "client_config", document_id: documentId });
      return { status: "client_config", documentId };
    }
    case "cert_rejected": {
      await updateDoc({
        status: "rejected",
        rejection_code: "CERT_REJECTED",
        rejection_message: friendlyMessage("E1200"),
        next_attempt_at: null,
        attempt_count: attempt,
        last_attempt_at: attemptAt,
      });
      audit("certificate_rejected", r);
      return { status: "cert_rejected", documentId };
    }
    case "queued": {
      if (recover && doc.status !== "queued") {
        // só nota que NUNCA chegou ao governo entra na fila; incerta continua pending_check
        audit("unavailable_pending_check", r);
        return pendingCheck(attemptAt);
      }
      const out = await queue(attemptAt, r.retryAfterSeconds);
      audit("queued", r);
      return out;
    }
    case "rejected": {
      if (isDuplicateDpsRejection(r.codes)) {
        // a DPS já existe no governo (envio anterior chegou): nunca "rejected"
        audit("duplicate_dps", r);
        return recoverByDps(attemptAt, "duplicate");
      }
      const codes = r.codes.map((c) => ({ code: c.code, message: displayMessage(c) }));
      const first = codes[0] ?? { code: `HTTP_${r.status}`, message: friendlyMessage(`HTTP_${r.status}`) };
      if (!(await upload(`${base}/rejected/${doc.dps_id}.xml`, dpsXml))) {
        log.warn("falha ao guardar DPS rejeitada", { document_id: documentId });
      }
      if (
        !(await updateDoc({
          status: "rejected",
          rejection_code: first.code,
          rejection_message: first.message,
          next_attempt_at: null,
          attempt_count: attempt,
          last_attempt_at: attemptAt,
        }))
      ) throw new Error("rejected_update_failed");
      audit("rejected", r);
      return { status: "rejected", documentId, codes: codes.length ? codes : [first] };
    }
    default: {
      // timeout | network | uncertain: pode ter chegado → pending_check com o mesmo dps_id
      audit("pending_check", r);
      return pendingCheck(attemptAt);
    }
  }
}
