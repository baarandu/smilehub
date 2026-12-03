// Emissão de NFS-e:
//   mode 'preview'   → prévia de um pagamento (nada gravado, nada enviado);
//   mode 'emit'      → reserva a DPS do pagamento e envia (núcleo compartilhado emitCore);
//   mode 'test_note' → nota de teste avulsa da fase 1 (admin, sem pagamento). Sem mode = test_note.
// O ambiente é decidido no servidor (chave global + emissor em production); o do cliente é ignorado.
// Nunca devolve nem loga XML, PEM, CPF/CNPJ, corpo de resposta ou mensagem de exceção.
import { dentistDescription } from "../_shared/nfse/dentistDescription.ts";
import { createLogger, type StructuredLogger } from "../_shared/logger.ts";
import type { ApiResult, NfseClient } from "../_shared/nfse/client.ts";
import { auditMeta, certExpired } from "../_shared/nfse/guards.ts";
import { friendlyMessage } from "../_shared/nfse/errors.ts";
import { sanitizeXmlText } from "../_shared/nfse/sanitize.ts";
import {
  EMIT_ROLES,
  IssuerAccessError,
  type IssuerContext,
  type IssuerRow,
  loadIssuerContext,
  loadIssuerContextForMember,
  loadIssuerForMember,
  NoCertificateError,
} from "../_shared/nfse/issuerContext.ts";
import {
  loadPaymentForEmission,
  type NfseEnvironment,
  PaymentAccessError,
  paymentClinicId,
  loadPaymentDentist,
  productionLayoutV2,
  resolveEnvironment,
} from "../_shared/nfse/paymentContext.ts";
import { applyTakerOverride, resolveTaker, type Taker } from "../_shared/nfse/taker.ts";
import { type DocRow, type SendResult, sendReservedDps, todayInBrasilia } from "../_shared/nfse/emitCore.ts";

export type Deps = {
  // deno-lint-ignore no-explicit-any
  supabase: any; // client service role
  keyB64: string;
  makeClient: (o: { env: NfseEnvironment; certPem: string; keyPem: string }) => NfseClient;
  now?: () => Date;
};

const FN = "nfse-emit";
const TEST_NOTE_ALLOWED = ["verified", "test_ok"];
const PAYMENT_ALLOWED = { test: ["verified", "test_ok", "production"], production: ["production"] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const internal = () => json(500, { code: "internal_error" });
const invalid = () => json(400, { code: "invalid_input" });
const forbidden = () => json(403, { code: "forbidden" });

function isRealDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseDescription(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const d = sanitizeXmlText(v);
  return d.length >= 1 && d.length <= 2000 ? d : null;
}

// ---------------------------------------------------------------------------------------------
// test_note (fase 1)
// ---------------------------------------------------------------------------------------------
type TestNoteBody = {
  issuerId: string;
  takerCpf: string;
  takerName: string;
  description: string;
  amount: number;
  competence: string;
};

function parseTestNote(b: Record<string, unknown>): TestNoteBody | null {
  const taker = (b.taker && typeof b.taker === "object" ? b.taker : {}) as Record<string, unknown>;
  if (typeof taker.cpf !== "string" || typeof taker.name !== "string") return null;
  const takerCpf = taker.cpf.replace(/\D/g, "");
  if (!/^\d{11}$/.test(takerCpf)) return null;
  const takerName = sanitizeXmlText(taker.name);
  if (takerName.length < 1 || takerName.length > 300) return null;
  const description = parseDescription(b.description);
  if (!description) return null;
  const amount = b.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount >= 1e12) return null;
  if (Math.round(amount * 100) / 100 !== amount) return null;
  if (!isRealDate(b.competence)) return null;
  return { issuerId: b.issuer_id as string, takerCpf, takerName, description, amount, competence: b.competence };
}

// ---------------------------------------------------------------------------------------------
// emit (pagamento)
// ---------------------------------------------------------------------------------------------
type EmitBody = {
  ftId: string;
  description: string | null;
  competence: string;
  taker?: Taker;
  /** Revisão final (I2): confirmação explícita do aviso legacy_tooth_mark. */
  confirmLegacyMark: boolean;
};

/** Texto fixo da descrição quando o emissor não tem default_description. */
export const FALLBACK_DESCRIPTION = "Serviços odontológicos";

// R1: em teste a descrição nunca vem do pagamento nem do cliente (pode conter o nome do paciente).
function testDescription(issuer: IssuerRow): string {
  const d = sanitizeXmlText(String(issuer.default_description ?? ""));
  return d.length >= 1 && d.length <= 2000 ? d : FALLBACK_DESCRIPTION;
}

// null = corpo inválido. O documento/nome do tomador são validados depois (problems → 400 com código).
// description é opcional aqui (em teste é ignorada); a produção exige.
function parseEmit(b: Record<string, unknown>): EmitBody | null {
  const description = b.description === undefined || b.description === null ? null : parseDescription(b.description);
  if (description === null && b.description !== undefined && b.description !== null) return null;
  if (!isRealDate(b.competence)) return null;
  if (b.confirm_legacy_mark !== undefined && typeof b.confirm_legacy_mark !== "boolean") return null;
  const out: EmitBody = {
    ftId: b.financial_transaction_id as string,
    description,
    competence: b.competence,
    confirmLegacyMark: b.confirm_legacy_mark === true,
  };
  if (b.taker !== undefined && b.taker !== null) {
    if (typeof b.taker !== "object") return null;
    const t = b.taker as Record<string, unknown>;
    if ((t.docType !== "cpf" && t.docType !== "cnpj") || typeof t.doc !== "string" || typeof t.name !== "string") {
      return null;
    }
    if (t.doc.length > 40 || t.name.length > 300) return null;
    out.taker = { docType: t.docType, doc: t.doc, name: t.name };
  }
  return out;
}

const RESERVE_CODES: [RegExp, string][] = [
  [/^NFSE_EXTERNAL_NOTE/, "external_note"],
  [/^NFSE_BEFORE_CUTOFF/, "before_cutoff"],
  [/^NFSE_CUTOFF_NOT_SET/, "cutoff_not_set"],
  [/^NFSE_PATIENT_CREDIT/, "patient_credit"],
  [/^NFSE_PAYMENT_DATE_MISSING/, "payment_date_missing"],
  [/^NFSE_INVALID_AMOUNT/, "invalid_amount"],
  [/^NFSE_PRODUCTION_LOCKED/, "production_locked"],
  [/não é receita/, "not_income"],
];

function sendResponse(r: SendResult): Response {
  switch (r.status) {
    case "issued":
      return json(200, { document_id: r.documentId, status: "issued", access_key: r.accessKey });
    case "queued":
      return json(202, { document_id: r.documentId, status: "queued", next_attempt_at: r.nextAttemptAt });
    case "pending_check":
      return json(202, { document_id: r.documentId, status: "pending_check" });
    case "rejected":
      if (r.codes?.[0]?.code === "INVALID_INPUT") return invalid();
      return json(200, { document_id: r.documentId, status: "rejected", codes: r.codes ?? [] });
    case "cert_rejected":
      return json(400, { code: "certificate_rejected", document_id: r.documentId, message: friendlyMessage("E1200") });
    case "client_config":
      return json(500, { code: "client_config", document_id: r.documentId });
  }
}

type Ctx = { supabase: Deps["supabase"]; deps: Deps; log: StructuredLogger; clock: () => Date; userId: string };

async function handlePreview(c: Ctx, ftId: string): Promise<Response> {
  const { supabase } = c;
  let issuer: IssuerRow;
  let clinicId: string;
  try {
    clinicId = await paymentClinicId(supabase, ftId);
    issuer = await loadIssuerForMember(supabase, clinicId, c.userId, EMIT_ROLES);
  } catch (e) {
    if (e instanceof IssuerAccessError || e instanceof PaymentAccessError) return forbidden();
    throw e;
  }
  const environment = await resolveEnvironment(supabase, issuer);
  let pe;
  try {
    pe = await loadPaymentForEmission(supabase, ftId, clinicId, environment);
  } catch (e) {
    if (e instanceof PaymentAccessError) return forbidden();
    throw e;
  }
  const { payment, patient, blocks, warnings, existing } = pe;
  // Produção: descrição com o dentista do pagamento (decisão de 03/12/2026); sem dentista, o padrão do emissor
  // e aviso no diálogo. Teste: texto fixo do emissor (nada do pagamento vai à produção restrita).
  const dentistText = environment === "production"
    ? dentistDescription(await loadPaymentDentist(supabase, ftId, clinicId))
    : null;
  const description_default = environment === "test"
    ? testDescription(issuer)
    : dentistText ?? sanitizeXmlText(String(issuer.default_description || payment.description || ""));
  // Competência = dia exato do pagamento (igual às notas do portal). Pagamento com data futura por engano: o
  // diálogo mostra a data e a emissão recusa (future_competence) antes de reservar número.
  const competence_default = payment.date ? String(payment.date).slice(0, 10) : null;
  // Destinatário em produção só no leiaute novo (chave production_layout_v2); em teste o dest nunca sai (R2).
  const layoutV2 = environment === "production" && await productionLayoutV2(supabase);
  const out: Record<string, unknown> = {
    environment,
    dest_supported: environment === "test" || layoutV2,
    dentist_missing: environment === "production" && dentistText === null,
    blocks,
    // avisos que pedem confirmação no diálogo (não bloqueiam): ex. legacy_tooth_mark
    warnings,
    amount: Number(payment.amount),
    competence_default,
    description_default,
  };
  if (environment === "test") {
    // R1: nada do pagador/paciente sai em teste; o tomador é digitado na tela.
    Object.assign(out, {
      taker: null,
      candidate: { docType: "cpf", doc: "", name: "" },
      dest: null,
      source: null,
      problems: [],
      taker_required: true,
    });
  } else {
    const resolved = resolveTaker({
      payment: {
        payer_is_patient: payment.payer_is_patient,
        payer_type: payment.payer_type,
        payer_name: payment.payer_name,
        payer_cpf: payment.payer_cpf_decrypted,
      },
      patient,
      sendPatientAsDest: issuer.send_patient_as_dest === true,
    });
    Object.assign(out, {
      taker: resolved.taker,
      candidate: resolved.candidate, // pré-preenchimento da edição: ANTES de qualquer override
      dest: resolved.dest,
      source: resolved.source,
      problems: resolved.problems,
      taker_required: false,
    });
  }
  if (existing) out.existing = existing;
  return json(200, out);
}

async function handleEmit(c: Ctx, body: EmitBody): Promise<Response> {
  const { supabase, log, clock } = c;
  let ctx: IssuerContext;
  let clinicId: string;
  try {
    clinicId = await paymentClinicId(supabase, body.ftId);
    // papel, recurso "nfse" e emissor da clínica checados ANTES de ler a credencial/reservar
    ctx = await loadIssuerContextForMember(supabase, clinicId, c.userId, c.deps.keyB64, EMIT_ROLES);
  } catch (e) {
    if (e instanceof IssuerAccessError || e instanceof PaymentAccessError) return forbidden();
    if (e instanceof NoCertificateError) return json(400, { code: "no_certificate" });
    throw new Error("context_failed");
  }
  const { issuer } = ctx;
  const environment = await resolveEnvironment(supabase, issuer);
  if (!PAYMENT_ALLOWED[environment].includes(issuer.status)) return json(400, { code: "not_verified" });
  if (!issuer.city_ibge_code) return json(400, { code: "city_missing" });
  if (certExpired(issuer, clock())) return json(400, { code: "expired" });
  // R1: em teste o tomador é SEMPRE digitado (nenhum dado de paciente na produção restrita).
  if (environment === "test" && !body.taker) return json(400, { code: "taker_override_required_in_test" });
  // R1: em teste a descrição do body é IGNORADA (a tela pré-preenchia a do pagamento, com nome do paciente).
  const description = environment === "test" ? testDescription(issuer) : body.description;
  if (!description) return invalid();

  let pe;
  try {
    pe = await loadPaymentForEmission(supabase, body.ftId, clinicId, environment);
  } catch (e) {
    if (e instanceof PaymentAccessError) return forbidden();
    throw e;
  }
  const { payment, patient, blocks, warnings, existing } = pe;
  if (blocks[0] === "active_note") {
    // idempotente: a nota do app já existe (se sumiu no meio, a reserva decide)
    if (existing) return json(200, { document_id: existing.document_id, status: existing.status, existing: true });
  } else if (blocks.length > 0) {
    return json(400, { code: blocks[0] });
  }
  // Revisão final (I2, spec §10b): dente com marcação antiga (nota do item inteiro, parcelas futuras
  // inclusive) → só emite com confirmação explícita de que esta parcela não está coberta. Antes de reservar.
  const legacyMark = warnings.includes("legacy_tooth_mark");
  if (legacyMark && !body.confirmLegacyMark) return json(409, { code: "legacy_mark_confirmation_required" });

  const amount = Number(payment.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount >= 1e12) return json(400, { code: "invalid_amount" });
  const serviceValue = Math.round(amount * 100) / 100;

  const resolved = resolveTaker({
    payment: {
      payer_is_patient: payment.payer_is_patient,
      payer_type: payment.payer_type,
      payer_name: payment.payer_name,
      payer_cpf: payment.payer_cpf_decrypted,
    },
    patient,
    // R2: em teste o grupo dest nunca sai com dados reais
    sendPatientAsDest: environment === "production" && issuer.send_patient_as_dest === true,
  });
  const final = applyTakerOverride(resolved, body.taker);
  if (final.problems.length > 0 || !final.taker) {
    return json(400, { code: final.problems[0] ?? "taker_document_missing" });
  }
  // dest só existe no leiaute novo: com a chave desligada, em produção falharia DEPOIS de consumir o número.
  const layoutV2 = environment === "production" && await productionLayoutV2(supabase);
  if (environment === "production" && final.dest && !layoutV2) {
    return json(400, { code: "dest_unsupported_in_production" });
  }
  const taker = final.taker;
  const dest = environment === "test" ? null : final.dest;

  const at = clock();
  const today = todayInBrasilia(at);
  if (body.competence > today) return json(400, { code: "future_competence" });

  const series = String(issuer.dps_series ?? "1");
  const { data: reserved, error: reserveError } = await supabase.rpc("nfse_reserve_dps", {
    p_issuer_id: issuer.id,
    p_environment: environment,
    p_financial_transaction_id: body.ftId,
    p_city_ibge: issuer.city_ibge_code,
    p_doc_type: issuer.document_type,
    p_doc: issuer.document,
    p_series: series,
    p_competence: body.competence,
  });
  if (reserveError) {
    const msg = String(reserveError.message ?? "");
    const hit = RESERVE_CODES.find(([re]) => re.test(msg));
    if (hit) return json(400, { code: hit[1] });
    throw new Error("reserve_failed");
  }
  const row = Array.isArray(reserved) ? reserved[0] : reserved;
  if (!row?.document_id) throw new Error("reserve_failed");
  const documentId: string = row.document_id;
  if (row.created === false) {
    const { data: d } = await supabase.from("nfse_documents").select("status").eq("id", documentId).maybeSingle();
    return json(200, { document_id: documentId, status: d?.status ?? "processing", existing: true });
  }

  const audit = (outcome: string, r?: ApiResult<unknown>) =>
    log.audit(supabase, {
      action: "NFSE_EMIT",
      table_name: "nfse_documents",
      record_id: documentId,
      user_id: c.userId,
      clinic_id: issuer.clinic_id,
      details: {
        issuer_id: issuer.id,
        document_id: documentId,
        environment,
        outcome,
        ...(legacyMark ? { legacy_mark_confirmed: true } : {}),
        ...(r ? auditMeta(r) : {}),
      },
    });

  // R4: sem budget_id/tooth_index (a regra externa ampla bloquearia as parcelas irmãs).
  const patch = {
    service_value: serviceValue,
    service_description: description,
    taker_name: taker.name,
    taker_document: taker.doc,
    taker_document_type: taker.docType,
    dest_document: dest?.cpf ?? null,
    dest_name: dest?.name ?? null,
    competence: body.competence,
    reference_month: body.competence.slice(0, 7) + "-01",
    issue_date: today,
    patient_id: payment.patient_id,
    issued_externally: false,
    last_attempt_at: at.toISOString(),
  };
  const { error: upError } = await supabase.from("nfse_documents").update(patch).eq("id", documentId);
  if (upError) {
    await supabase.from("nfse_documents").update({
      status: "rejected",
      rejection_code: "INTERNAL_ERROR",
      rejection_message: "Falha interna antes do envio.",
      last_attempt_at: clock().toISOString(),
    }).eq("id", documentId);
    throw new Error("document_update_failed");
  }

  const doc: DocRow = {
    id: documentId,
    clinic_id: issuer.clinic_id,
    issuer_id: issuer.id,
    environment,
    dps_id: row.dps_id,
    dps_number: row.dps_number,
    competence: body.competence,
    taker_document_type: taker.docType,
    taker_document: taker.doc,
    taker_name: taker.name,
    dest_document: patch.dest_document,
    dest_name: patch.dest_name,
    service_description: description,
    service_value: serviceValue,
    attempt_count: 0,
    queued_since: null,
  };
  const client = c.deps.makeClient({ env: environment, certPem: ctx.chainPem, keyPem: ctx.keyPem });
  const result = await sendReservedDps(
    { supabase, client, clock, log, audit, productionLayoutV2: layoutV2 }, ctx, doc, { checkFirst: false },
  );
  return sendResponse(result);
}

async function handleTestNote(c: Ctx, raw: Record<string, unknown>): Promise<Response> {
  const { supabase, log, clock } = c;
  if (typeof raw.issuer_id !== "string" || !raw.issuer_id) return json(400, { code: "bad_request" });
  // Fase 1: a nota avulsa é só de produção restrita. Antes de qualquer leitura/escrita.
  if (raw.environment !== "test") return json(400, { code: "production_disabled" });
  const body = parseTestNote(raw);
  if (!body) return invalid();

  let ctx: IssuerContext;
  try {
    // Papel owner/admin e recurso "nfse" da clínica checados no helper, antes de ler a credencial/reservar.
    ctx = await loadIssuerContext(supabase, body.issuerId, c.userId, c.deps.keyB64);
  } catch (e) {
    if (e instanceof IssuerAccessError) return forbidden();
    if (e instanceof NoCertificateError) return json(400, { code: "no_certificate" });
    throw new Error("context_failed");
  }
  const { issuer } = ctx;
  if (!TEST_NOTE_ALLOWED.includes(issuer.status)) return json(400, { code: "not_verified" });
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

  const audit = (outcome: string, r?: ApiResult<unknown>) =>
    log.audit(supabase, {
      action: "NFSE_TEST_EMIT",
      table_name: "nfse_documents",
      record_id: documentId,
      user_id: c.userId,
      clinic_id: issuer.clinic_id,
      details: { issuer_id: issuer.id, document_id: documentId, outcome, ...(r ? auditMeta(r) : {}) },
    });

  const at = clock();
  const patch = {
    service_value: body.amount,
    service_description: body.description,
    taker_name: body.takerName,
    taker_document: body.takerCpf,
    taker_document_type: "cpf",
    competence: body.competence,
    issue_date: todayInBrasilia(at),
    reference_month: body.competence.slice(0, 7) + "-01",
    issued_externally: false,
    last_attempt_at: at.toISOString(),
  };
  const { error: upError } = await supabase.from("nfse_documents").update(patch).eq("id", documentId);
  if (upError) {
    await supabase.from("nfse_documents").update({
      status: "rejected",
      rejection_code: "INTERNAL_ERROR",
      rejection_message: "Falha interna antes do envio.",
      last_attempt_at: clock().toISOString(),
    }).eq("id", documentId);
    throw new Error("document_update_failed");
  }

  const doc: DocRow = {
    id: documentId,
    clinic_id: issuer.clinic_id,
    issuer_id: issuer.id,
    environment: "test",
    dps_id: row.dps_id,
    dps_number: row.dps_number,
    competence: body.competence,
    taker_document_type: "cpf",
    taker_document: body.takerCpf,
    taker_name: body.takerName,
    service_description: body.description,
    service_value: body.amount,
    attempt_count: 0,
    queued_since: null,
  };
  const client = c.deps.makeClient({ env: "test", certPem: ctx.chainPem, keyPem: ctx.keyPem });
  const result = await sendReservedDps({ supabase, client, clock, log, audit }, ctx, doc, { checkFirst: false });
  return sendResponse(result);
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
    if (!raw || typeof raw !== "object") return json(400, { code: "bad_request" });

    const c: Ctx = { supabase, deps, log, clock, userId: user.id };
    const mode = raw.mode ?? "test_note";
    if (mode === "test_note") return await handleTestNote(c, raw);
    if (mode !== "preview" && mode !== "emit") return json(400, { code: "bad_request" });
    const ftId = raw.financial_transaction_id;
    if (typeof ftId !== "string" || !UUID.test(ftId)) return json(400, { code: "bad_request" });
    if (mode === "preview") return await handlePreview(c, ftId);
    const body = parseEmit(raw);
    if (!body) return invalid();
    return await handleEmit(c, body);
  } catch (e) {
    const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
    log.error("falha na emissão", { stage });
    return internal();
  }
}
