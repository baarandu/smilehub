export type NfseStatus =
  | 'issued' | 'canceled' | 'substituted'
  | 'processing' | 'pending_check' | 'queued' | 'rejected' | 'withdrawn';

export interface NfseDocument {
  id: string;
  clinic_id: string;
  patient_id: string | null;
  budget_id: string | null;
  financial_transaction_id: string | null;
  tooth_index: number | null;
  dentist_id: string | null;

  invoice_number: string;
  issue_date: string; // YYYY-MM-DD
  reference_month: string; // YYYY-MM-01
  service_value: number;
  tax_value: number;
  net_value: number | null;
  service_description: string | null;

  status: NfseStatus;
  substituted_by_id: string | null;
  cancellation_reason: string | null;
  canceled_at: string | null;

  xml_url: string | null;
  pdf_url: string | null;
  issued_externally: boolean;

  // Emissão pelo app (fase 2). Notas manuais/externas têm issuer_id nulo.
  issuer_id: string | null;
  environment: 'production' | 'test';
  dps_id: string | null;
  access_key: string | null;
  taker_name: string | null;
  rejection_code: string | null;
  rejection_message: string | null;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  queued_since: string | null;
  cancel_requested_at: string | null;

  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface NfseDocumentWithRelations extends NfseDocument {
  patient_name?: string | null;
  dentist_name?: string | null;
  /** Só nas listas de notas do app: descrição/data do pagamento ligado. */
  payment_description?: string | null;
  payment_date?: string | null;
}

export interface NfseUploadInput {
  invoice_number: string;
  issue_date: string;
  service_value: number;
  tax_value?: number;
  net_value?: number;
  service_description?: string;
  patient_id?: string | null;
  budget_id?: string | null;
  financial_transaction_id?: string | null;
  tooth_index?: number | null;
  dentist_id?: string | null;
  notes?: string;
  xml_file?: File | null;
  pdf_file?: File | null;
}

export interface MarkExternalNfseInput {
  /** Obrigatório: a marcação é de UM pagamento (parcela ou depósito de crédito). */
  financial_transaction_id: string;
  patient_id: string;
  budget_id?: string | null;
  tooth_index?: number | null;
  service_value: number;
  issue_date: string;
  service_description?: string;
  dentist_id?: string | null;  // vazio → dentista do pagamento, depois o responsável do orçamento
}

/** Marcação por item (orçamento + dente, sem pagamento), só para item sem receita com tooth_index. */
export interface MarkExternalToothInput {
  patient_id: string;
  budget_id: string;
  tooth_index: number;
  service_value: number;
  issue_date: string;
  service_description?: string;
  dentist_id?: string | null;
}

/** Receita do paciente que pode ser marcada como "nota emitida fora do sistema" (um checkbox por linha). */
export interface MarkablePayment {
  id: string;
  date: string;
  amount: number;
  description: string | null;
  category: string | null;
  related_entity_id: string | null;
  tooth_index: number | null;
}

export interface PaymentWithoutNfse {
  transaction_id: string;
  transaction_date: string;
  amount: number;
  patient_id: string | null;
  patient_name: string | null;
  dentist_id: string | null;
  description: string;
}

// ---- Relatório NFS-e por Dentista ----

export interface NfseReportNote {
  id: string;
  patient_name: string;
  issue_date: string;
  service_value: number;
  description: string | null;
}

export interface NfseReportByDentist {
  dentist_id: string;
  dentist_name: string;
  note_count: number;
  total_service_value: number;
  notes: NfseReportNote[];
}

// ---- Emissão pelo app (edge functions nfse-emit / nfse-recover / nfse-cancel) ----

export interface NfseTaker {
  docType: 'cpf' | 'cnpj';
  doc: string;
  name: string;
}

export interface NfseEmitInput {
  financial_transaction_id: string;
  competence: string; // YYYY-MM-DD
  /** Ignorada em teste (o servidor usa a descrição padrão do emissor). */
  description?: string;
  /** Obrigatório em teste; em produção substitui o tomador resolvido do pagamento. */
  taker?: NfseTaker;
  /** Confirmação explícita do aviso legacy_tooth_mark (sem ela o servidor responde 409). */
  confirm_legacy_mark?: boolean;
}

export interface NfsePreview {
  environment: 'production' | 'test';
  /** Códigos de bloqueio (external_note, before_cutoff, active_note, ...); o 1º é o que a reserva aplicaria. Corte só em produção. */
  blocks: string[];
  /** Avisos que não bloqueiam mas pedem confirmação (legacy_tooth_mark). Ausente em servidor antigo. */
  warnings?: string[];
  amount: number;
  competence_default: string | null;
  description_default: string;
  taker: NfseTaker | null;
  candidate: NfseTaker;
  dest: { cpf: string; name: string } | null;
  /** Produção aceita o destinatário (chave production_layout_v2). Ausente (servidor antigo) = não. */
  dest_supported?: boolean;
  /** Produção: pagamento sem dentista vinculado (a descrição usa o padrão do emissor). */
  dentist_missing?: boolean;
  source: string | null;
  problems: string[];
  taker_required: boolean;
  existing?: { document_id: string; status: string };
}

export interface NfseCancelAppInput {
  documentId: string;
  justificativa: string;
  motivo?: '1' | '2' | '9';
}
