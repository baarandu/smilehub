// Ambiente efetivo e dados do pagamento para a emissão por pagamento (prévia e emissão).
// Os bloqueios vêm do banco (nfse_payment_blocks): mesma regra da reserva, sem cópia em TypeScript.
// Os avisos também (nfse_payment_warnings).
import type { IssuerRow } from "./issuerContext.ts";

export type NfseEnvironment = "test" | "production";

export type Block =
  | "not_income"
  // não sai mais do banco desde 20261202_nfse_fase2_credit_deposit.sql (Task 7c);
  // fica para o caso de a migration ser revertida (rollback)
  | "patient_credit"
  | "payment_date_missing"
  // valor nulo, zero ou negativo (Task 7d, 20261202_nfse_fase2_zero_amount.sql)
  | "invalid_amount"
  | "active_note"
  | "external_note"
  // data de corte: só em produção (revisão final, I3 — em teste o corte não vale)
  | "before_cutoff"
  | "cutoff_not_set";

/**
 * Avisos que NÃO bloqueiam (nfse_payment_warnings). 'legacy_tooth_mark': o dente do pagamento tem
 * marcação externa antiga (sem pagamento) e o pagamento é do corte em diante — a emissão exige
 * confirm_legacy_mark (revisão final, I2; spec §10b).
 */
export type Warning = "legacy_tooth_mark";

export type PaymentRow = {
  id: string;
  clinic_id: string;
  type: string | null;
  category: string | null;
  date: string | null;
  amount: number | string | null;
  description: string | null;
  patient_id: string | null;
  payer_is_patient: boolean | null;
  payer_type: string | null;
  payer_name: string | null;
  payer_cpf_decrypted: string | null;
};

export type PaymentEmission = {
  payment: PaymentRow;
  patient: { name: string; cpf: string | null } | null;
  /** Ordem da reserva: o 1º é o que nfse_reserve_dps faria. */
  blocks: Block[];
  /** Avisos que pedem confirmação explícita, sem bloquear. */
  warnings: Warning[];
  /** Nota do app ativa neste (pagamento, ambiente). */
  existing?: { document_id: string; status: string };
};

export class PaymentAccessError extends Error {
  constructor() {
    super("payment_access");
    this.name = "PaymentAccessError";
  }
}

const ACTIVE = ["processing", "pending_check", "queued", "issued"];

/** production só com a chave global ligada E o emissor em production; qualquer dúvida → test. */
export async function resolveEnvironment(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  issuer: Pick<IssuerRow, "status">,
): Promise<NfseEnvironment> {
  if (issuer.status !== "production") return "test";
  const { data, error } = await supabase.rpc("nfse_production_enabled");
  return !error && data === true ? "production" : "test";
}

/**
 * Leiaute de produção (NT009 Releases 1–2, previstas para a produção em 07/12/2026): chave `production_layout_v2`
 * em nfse_runtime_flags. Ausente, desligada ou erro de leitura → leiaute antigo (nunca liga sozinho).
 * Reversível sem deploy: se a produção recusar o leiaute novo, basta desligar a chave.
 */
export async function productionLayoutV2(
  // deno-lint-ignore no-explicit-any
  supabase: any,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("nfse_runtime_flags").select("enabled").eq("key", "production_layout_v2").maybeSingle();
  return !error && data?.enabled === true;
}

/**
 * Dentista do pagamento (financial_transactions.dentist_id → profiles). Lido da TABELA: a view
 * financial_transactions_secure foi criada antes da coluna dentist_id (SELECT * congela as colunas).
 * Sem dentista, sem perfil ou erro de leitura → null (a descrição cai no padrão do emissor e o diálogo avisa).
 */
export async function loadPaymentDentist(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  ftId: string,
  clinicId: string,
): Promise<{ full_name: string | null; gender: string | null } | null> {
  const { data: ft, error } = await supabase
    .from("financial_transactions").select("dentist_id").eq("id", ftId).eq("clinic_id", clinicId).maybeSingle();
  if (error || !ft?.dentist_id) return null;
  const { data: p, error: pError } = await supabase
    .from("profiles").select("full_name, gender").eq("id", ft.dentist_id).maybeSingle();
  if (pError || !p) return null;
  return { full_name: p.full_name ?? null, gender: p.gender ?? null };
}

/** Clínica do pagamento (para checar o acesso antes de ler qualquer outro dado). Inexistente → PaymentAccessError. */
export async function paymentClinicId(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  ftId: string,
): Promise<string> {
  const { data, error } = await supabase.from("financial_transactions").select("clinic_id").eq("id", ftId).maybeSingle();
  if (error) throw new Error("payment_load_failed");
  if (!data?.clinic_id) throw new PaymentAccessError();
  return data.clinic_id as string;
}

export async function loadPaymentForEmission(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  ftId: string,
  clinicId: string,
  environment: NfseEnvironment,
): Promise<PaymentEmission> {
  const { data: payment, error } = await supabase
    .from("financial_transactions_secure")
    .select(
      "id, clinic_id, type, category, date, amount, description, patient_id, payer_is_patient, payer_type, payer_name, payer_cpf_decrypted",
    )
    .eq("id", ftId)
    .eq("clinic_id", clinicId)
    .maybeSingle();
  if (error) throw new Error("payment_load_failed");
  if (!payment) throw new PaymentAccessError();

  let patient: PaymentEmission["patient"] = null;
  if (payment.patient_id) {
    const { data: p, error: pError } = await supabase
      .from("patients_secure")
      .select("name, cpf")
      .eq("id", payment.patient_id)
      .eq("clinic_id", clinicId)
      .maybeSingle();
    if (pError) throw new Error("patient_load_failed");
    if (p) patient = { name: p.name ?? "", cpf: p.cpf ?? null };
  }

  const { data: blocks, error: bError } = await supabase.rpc("nfse_payment_blocks", {
    p_financial_transaction_id: ftId,
    p_environment: environment,
  });
  if (bError || !Array.isArray(blocks)) throw new Error("blocks_failed");
  const { data: warnings, error: wError } = await supabase.rpc("nfse_payment_warnings", {
    p_financial_transaction_id: ftId,
  });
  if (wError || !Array.isArray(warnings)) throw new Error("warnings_failed");

  const out: PaymentEmission = {
    payment: payment as PaymentRow,
    patient,
    blocks: blocks as Block[],
    warnings: warnings as Warning[],
  };
  if (blocks.includes("active_note")) {
    const { data: docs, error: dError } = await supabase
      .from("nfse_documents")
      .select("id, status, issuer_id")
      .eq("financial_transaction_id", ftId)
      .eq("environment", environment);
    if (dError) throw new Error("document_load_failed");
    // deno-lint-ignore no-explicit-any
    const active = (docs ?? []).find((d: any) => d.issuer_id && ACTIVE.includes(d.status));
    if (active) out.existing = { document_id: active.id, status: active.status };
  }
  return out;
}
