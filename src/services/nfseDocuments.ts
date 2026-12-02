import { supabase } from '@/lib/supabase';
import { getClinicContext } from './clinicContext';
import { buildCsv } from '@/utils/csv';
import { coveredByToothWide, isCountedNote, isExistingNote } from '@/components/nfse/nfseDocumentState';
import {
  invokeNfse,
  normalizeCancel,
  normalizeEmit,
  NfseFunctionError,
  type NfseCancelResult,
  type NfseEmitResult,
} from './nfseIssuers';
import type {
  NfseDocument,
  NfseDocumentWithRelations,
  NfseUploadInput,
  NfseStatus,
  MarkExternalNfseInput,
  PaymentWithoutNfse,
  NfseReportByDentist,
  NfseReportNote,
  NfseEmitInput,
  NfseCancelAppInput,
  NfsePreview,
  MarkablePayment,
  MarkExternalToothInput,
} from '@/types/nfseDocument';

const BUCKET = 'nfse-documents';

// Notas de teste (produção restrita, sem validade fiscal) ficam só na tela de
// configuração do emissor. Todo leitor de nfse_documents aqui filtra produção.
const PRODUCTION = 'production';

// Mesma regra da lista "sem NFS-e" no SQL: só 'issued'/'substituted' em produção contam como "tem nota".
const EXISTS_STATUSES = ['issued', 'substituted'];
// Índice "uma nota ativa por pagamento" (migration da fase 2).
const ACTIVE_INDEX = 'nfse_documents_one_active_per_payment';
const ACTIVE_STATUSES = ['processing', 'pending_check', 'queued', 'issued'];

// Nota do app nasce sem patient_id (nfse_reserve_dps): o paciente/descrição vêm do pagamento.
const APP_NOTE_SELECT = '*, patient:patients(name), payment:financial_transactions(description, date, patient:patients(name))';
function withAppNoteRelations(row: any): NfseDocumentWithRelations {
  return {
    ...row,
    patient_name: row.patient?.name ?? row.payment?.patient?.name ?? null,
    payment_description: row.payment?.description ?? null,
    payment_date: row.payment?.date ?? null,
  } as NfseDocumentWithRelations;
}

const NOTHING_CHANGED = 'Nenhuma nota foi alterada. Atualize a tela e tente novamente.';
const APP_NOTE_LOCKED = 'Notas emitidas pelo sistema não podem ser alteradas ou excluídas por aqui.';

async function assertNotAppNote(id: string): Promise<void> {
  // nfse_documents ainda não está em types/database.ts
  const { data, error } = await (supabase as any).from('nfse_documents').select('issuer_id').eq('id', id).maybeSingle();
  if (error) throw error; // falha fechada: sem saber se é nota do app, não escreve
  if ((data as { issuer_id?: string | null } | null)?.issuer_id) throw new Error(APP_NOTE_LOCKED);
}

// nfse_documents ainda não está em types/database.ts
const nfseTable = () => (supabase as any).from('nfse_documents');

function buildStoragePath(clinicId: string, invoiceNumber: string, ext: 'xml' | 'pdf'): string {
  const safe = invoiceNumber.replace(/[^a-zA-Z0-9-_]/g, '_');
  const ts = Date.now();
  return `${clinicId}/${safe}_${ts}.${ext}`;
}

async function uploadFile(path: string, file: File): Promise<string> {
  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(path, file, { upsert: false, contentType: file.type });
  if (error) throw error;
  return path;
}

/**
 * Totais do resumo do pacote mensal. Nota substituída e a sua substituta são
 * duas linhas para um serviço: só 'issued' conta e soma (a substituída continua
 * listada e com os arquivos no ZIP).
 */
export function summarizeNfseDocs(docs: Array<{ status: string; service_value: number | string }>) {
  // queued/pending_check/processing/rejected/withdrawn não entram em nenhum total.
  const issued = docs.filter((d) => d.status === 'issued');
  return {
    issuedCount: issued.length,
    substitutedCount: docs.filter((d) => d.status === 'substituted').length,
    canceledCount: docs.filter((d) => d.status === 'canceled').length,
    totalIssued: issued.reduce((sum, d) => sum + Number(d.service_value), 0),
  };
}

export const PATIENT_CREDIT_CATEGORY = 'Crédito do Paciente';

/**
 * Receita que pode receber nota (mesma regra de get_payments_without_nfse).
 * Depósito de crédito do paciente só a partir da data de corte do emissor
 * (Task 7c, decisão de 02/12/2026); sem corte, ou antes dele, fica fora.
 * Datas no formato YYYY-MM-DD (comparação de texto = comparação de data).
 */
export function isNfseEligibleIncome(
  t: { category: string | null; date: string | null },
  cutoff: string | null,
): boolean {
  if (t.category !== PATIENT_CREDIT_CATEGORY) return true;
  return !!cutoff && !!t.date && t.date >= cutoff;
}

/**
 * Receita com valor que pode virar nota (Task 7d, decisão de 02/12/2026):
 * valor zero ou negativo (ex.: pagamento coberto 100% pelo crédito) nunca é
 * pendência nem vira nota — mesma regra de get_payments_without_nfse.
 */
export function hasNfseAmount(t: { amount: number | string | null }): boolean {
  return t.amount != null && Number(t.amount) > 0;
}

/** Data de corte do emissor da clínica; sem emissor, sem corte ou erro de leitura → null. */
async function getEmissionCutoff(clinicId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('nfse_issuers')
    .select('app_emission_start_date')
    .eq('clinic_id', clinicId)
    .eq('kind', 'account')
    .maybeSingle();
  // falha fechada: sem saber o corte, nenhum depósito de crédito entra
  if (error) return null;
  return (data as { app_emission_start_date?: string | null } | null)?.app_emission_start_date ?? null;
}

/** Responsável do orçamento (notes.responsibleDentistId, senão created_by). */
async function budgetDentist(clinicId: string, budgetId: string): Promise<string | null> {
  const { data: budget } = await supabase
    .from('budgets')
    .select('created_by, notes')
    .eq('clinic_id', clinicId)
    .eq('id', budgetId)
    .maybeSingle();
  let responsibleDentistId: string | null = null;
  try {
    responsibleDentistId = JSON.parse((budget as any)?.notes || '{}')?.responsibleDentistId || null;
  } catch {
    responsibleDentistId = null;
  }
  return responsibleDentistId || budget?.created_by || null;
}

function isActiveIndexViolation(error: { code?: string; message?: string; details?: string }): boolean {
  return error.code === '23505' && `${error.message ?? ''} ${error.details ?? ''}`.includes(ACTIVE_INDEX);
}

async function activeNoteMessage(clinicId: string, transactionId: string | null): Promise<string> {
  let number: string | null = null;
  if (transactionId) {
    const { data } = await (supabase as any)
      .from('nfse_documents')
      .select('invoice_number')
      .eq('clinic_id', clinicId)
      .eq('financial_transaction_id', transactionId)
      .eq('environment', PRODUCTION)
      .in('status', ACTIVE_STATUSES)
      .maybeSingle();
    number = (data as { invoice_number?: string | null } | null)?.invoice_number ?? null;
  }
  return number
    ? `Este pagamento já tem uma nota ativa (nº ${number}) ou está em emissão.`
    : 'Este pagamento já tem uma nota ativa ou está em emissão.';
}

export const nfseDocumentsService = {
  async create(input: NfseUploadInput): Promise<NfseDocument> {
    const { clinicId, userId } = await getClinicContext();

    let xml_url: string | null = null;
    let pdf_url: string | null = null;
    let dentistId = input.dentist_id ?? null;

    if (!dentistId && input.financial_transaction_id) {
      const { data: transaction } = await supabase
        .from('financial_transactions')
        .select('dentist_id')
        .eq('clinic_id', clinicId)
        .eq('id', input.financial_transaction_id)
        .maybeSingle();
      dentistId = transaction?.dentist_id ?? null;
    }

    if (!dentistId && input.budget_id) {
      const { data: budget } = await supabase
        .from('budgets')
        .select('created_by, notes')
        .eq('clinic_id', clinicId)
        .eq('id', input.budget_id)
        .maybeSingle();
      let responsibleDentistId: string | null = null;
      try {
        responsibleDentistId = JSON.parse((budget as any)?.notes || '{}')?.responsibleDentistId || null;
      } catch {
        responsibleDentistId = null;
      }
      dentistId = responsibleDentistId || budget?.created_by || null;
    }

    if (input.xml_file) {
      xml_url = await uploadFile(
        buildStoragePath(clinicId, input.invoice_number, 'xml'),
        input.xml_file,
      );
    }
    if (input.pdf_file) {
      pdf_url = await uploadFile(
        buildStoragePath(clinicId, input.invoice_number, 'pdf'),
        input.pdf_file,
      );
    }

    const { data, error } = await supabase
      .from('nfse_documents')
      .insert({
        clinic_id: clinicId,
        patient_id: input.patient_id ?? null,
        budget_id: input.budget_id ?? null,
        financial_transaction_id: input.financial_transaction_id ?? null,
        tooth_index: input.tooth_index ?? null,
        dentist_id: dentistId,
        invoice_number: input.invoice_number,
        issue_date: input.issue_date,
        service_value: input.service_value,
        tax_value: input.tax_value ?? 0,
        net_value: input.net_value ?? null,
        service_description: input.service_description ?? null,
        notes: input.notes ?? null,
        xml_url,
        pdf_url,
        created_by: userId,
      } as any)
      .select()
      .single();

    if (error) {
      // Os arquivos já subiram; sem a nota eles ficariam órfãos no storage.
      const uploaded = [xml_url, pdf_url].filter(Boolean) as string[];
      if (uploaded.length > 0) {
        try { await supabase.storage.from(BUCKET).remove(uploaded); } catch { /* não mascara o erro do insert */ }
      }
      if (isActiveIndexViolation(error)) {
        throw new Error(await activeNoteMessage(clinicId, input.financial_transaction_id ?? null));
      }
      throw error;
    }

    // Só depois do insert: se ele falhar (ex.: nota ativa no pagamento), a marcação externa continua valendo.
    if (input.budget_id != null && input.tooth_index != null) {
      await supabase
        .from('nfse_documents')
        .delete()
        .eq('clinic_id', clinicId)
        .eq('budget_id', input.budget_id)
        .eq('tooth_index', input.tooth_index)
        .is('financial_transaction_id', null) // marcações por pagamento das outras parcelas ficam
        .eq('issued_externally', true);
    }
    return data as NfseDocument;
  },

  async listByPatient(patientId: string): Promise<NfseDocument[]> {
    const { data, error } = await supabase
      .from('nfse_documents')
      .select('*')
      .eq('patient_id', patientId)
      .eq('environment', PRODUCTION)
      .order('issue_date', { ascending: false });
    if (error) throw error;
    return (data || []) as NfseDocument[];
  },

  async listByTransaction(transactionId: string): Promise<NfseDocument[]> {
    const { data, error } = await supabase
      .from('nfse_documents')
      .select('*')
      .eq('financial_transaction_id', transactionId)
      .eq('environment', PRODUCTION)
      .order('issue_date', { ascending: false });
    if (error) throw error;
    return (data || []) as NfseDocument[];
  },

  async listByMonth(year: number, month: number): Promise<NfseDocumentWithRelations[]> {
    const { clinicId } = await getClinicContext();
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const endDate = new Date(year, month, 0).getDate();
    const end = `${year}-${String(month).padStart(2, '0')}-${String(endDate).padStart(2, '0')}`;

    const { data, error } = await supabase
      .from('nfse_documents')
      .select('*, patient:patients(name)')
      .eq('clinic_id', clinicId)
      .eq('environment', PRODUCTION)
      .gte('issue_date', start)
      .lte('issue_date', end)
      .order('issue_date', { ascending: false });
    if (error) throw error;

    const docs = data || [];
    const dentistIds = [...new Set(docs.map((row: any) => row.dentist_id).filter(Boolean))] as string[];

    let dentistNames: Record<string, string> = {};
    if (dentistIds.length > 0) {
      const { data: profiles } = await supabase.rpc('get_profiles_for_users', { user_ids: dentistIds });
      if (profiles) {
        dentistNames = (profiles as any[]).reduce((acc, p) => {
          acc[p.id] = p.full_name || p.email;
          return acc;
        }, {} as Record<string, string>);
      }
    }

    return docs.map((row: any) => ({
      ...row,
      patient_name: row.patient?.name ?? null,
      dentist_name: row.dentist_id ? (dentistNames[row.dentist_id] || null) : null,
    })) as NfseDocumentWithRelations[];
  },

  async getPaymentsWithoutNfse(year: number, month: number): Promise<PaymentWithoutNfse[]> {
    const { clinicId } = await getClinicContext();
    const { data, error } = await supabase.rpc('get_payments_without_nfse', {
      p_clinic_id: clinicId,
      p_year: year,
      p_month: month,
    });
    if (error) throw error;
    // o SQL já exclui valor <= 0 (20261202_nfse_fase2_zero_amount.sql); o filtro
    // aqui cobre o intervalo até a migration ser aplicada em prod
    return ((data || []) as PaymentWithoutNfse[]).filter(hasNfseAmount);
  },

  /**
   * Lists income transactions for a patient that don't have a NFS-e attached yet.
   * Used to let the user link a manually-uploaded NFS-e to a specific payment.
   */
  async getUnlinkedPaymentsByPatient(patientId: string, limitMonths = 6): Promise<PaymentWithoutNfse[]> {
    const { clinicId } = await getClinicContext();
    const since = new Date();
    since.setMonth(since.getMonth() - limitMonths);
    const sinceStr = since.toISOString().slice(0, 10);

    const [{ data: rows, error }, cutoff] = await Promise.all([
      supabase
        .from('financial_transactions')
        .select('id, date, amount, patient_id, dentist_id, description, category')
        .eq('clinic_id', clinicId)
        .eq('type', 'income')
        .eq('patient_id', patientId)
        .gte('date', sinceStr)
        .order('date', { ascending: false }),
      getEmissionCutoff(clinicId),
    ]);
    if (error) throw error;

    // Depósito de crédito do paciente só a partir do corte (Task 7c).
    // financial_transactions em types/database.ts está defasado (sem dentist_id).
    type IncomeRow = {
      id: string; date: string; amount: number | string; patient_id: string | null;
      dentist_id: string | null; description: string | null; category: string | null;
    };
    const data = ((rows || []) as unknown as IncomeRow[]).filter(
      (t) => isNfseEligibleIncome(t, cutoff) && hasNfseAmount(t),
    );
    if (data.length === 0) return [];

    // Filter out transactions that already have an active NFS-e
    const txIds = data.map((t) => t.id);
    const { data: linkedNfse } = await supabase
      .from('nfse_documents')
      .select('financial_transaction_id')
      .eq('clinic_id', clinicId)
      .in('financial_transaction_id', txIds)
      .eq('environment', PRODUCTION)
      .in('status', EXISTS_STATUSES);
    const linkedSet = new Set((linkedNfse || []).map((n) => n.financial_transaction_id));

    return data
      .filter((t) => !linkedSet.has(t.id))
      .map((t) => ({
        transaction_id: t.id,
        transaction_date: t.date,
        amount: Number(t.amount),
        patient_id: t.patient_id,
        patient_name: null, // not needed in this context
        dentist_id: t.dentist_id,
        description: t.description,
      })) as PaymentWithoutNfse[];
  },

  async updateStatus(
    id: string,
    status: NfseStatus,
    options?: { cancellation_reason?: string; substituted_by_id?: string },
  ): Promise<void> {
    const payload: Record<string, unknown> = { status };
    if (status === 'canceled') {
      payload.canceled_at = new Date().toISOString();
      if (options?.cancellation_reason) payload.cancellation_reason = options.cancellation_reason;
    }
    if (status === 'substituted' && options?.substituted_by_id) {
      payload.substituted_by_id = options.substituted_by_id;
    }
    await assertNotAppNote(id);
    const { data: rows, error } = await supabase
      .from('nfse_documents').update(payload).eq('id', id).is('issuer_id', null).select('id');
    if (error) throw error;
    if (!rows || rows.length === 0) throw new Error(NOTHING_CHANGED);
  },

  /**
   * "Nota emitida fora do sistema" de UM pagamento (Task 7b): grava o
   * financial_transaction_id, então o índice "uma nota ativa por pagamento"
   * também protege a marcação. budget_id/tooth_index vão junto quando houver
   * (no SQL a marcação com pagamento cobre só aquele pagamento).
   */
  async markIssuedExternally(input: MarkExternalNfseInput): Promise<NfseDocument> {
    if (!input.financial_transaction_id) {
      throw new Error('Informe o pagamento para marcar a nota como emitida.');
    }
    const { clinicId, userId } = await getClinicContext();
    const txId = input.financial_transaction_id;

    // Pagamento da própria clínica (falha fechada: sem ele não marca).
    const { data: txRow, error: txError } = await supabase
      .from('financial_transactions')
      .select('id, date, related_entity_id, tooth_index, dentist_id')
      .eq('clinic_id', clinicId)
      .eq('id', txId)
      .maybeSingle();
    if (txError) throw txError;
    const tx = txRow as unknown as {
      date: string | null; related_entity_id: string | null; tooth_index: number | null; dentist_id: string | null;
    } | null;
    if (!tx) throw new Error('Pagamento não encontrado. Atualize a tela e tente novamente.');
    const budgetId = input.budget_id ?? tx.related_entity_id ?? null;
    const toothIndex = input.tooth_index ?? tx.tooth_index ?? null;

    const { data: existingExternal } = await nfseTable()
      .select('*')
      .eq('clinic_id', clinicId)
      .eq('financial_transaction_id', txId)
      .eq('issued_externally', true)
      .eq('environment', PRODUCTION)
      .in('status', EXISTS_STATUSES)
      .limit(1)
      .maybeSingle();
    if (existingExternal) return existingExternal as NfseDocument;

    const { data: existingFull } = await nfseTable()
      .select('id')
      .eq('clinic_id', clinicId)
      .eq('financial_transaction_id', txId)
      .eq('issued_externally', false)
      .eq('environment', PRODUCTION)
      .in('status', EXISTS_STATUSES)
      .limit(1)
      .maybeSingle();
    if (existingFull) {
      throw new Error('Este pagamento já possui nota fiscal anexada.');
    }

    // Vínculo amplo (orçamento + dente): nota antiga do dente cobre o pagamento
    // só se ele é anterior ao corte, ou se não há corte (R12, mesma regra do SQL).
    if (budgetId && toothIndex != null) {
      const cutoff = await getEmissionCutoff(clinicId);
      if (coveredByToothWide(tx.date, cutoff)) {
        const { data: toothDocs, error: toothError } = await nfseTable()
          .select('id, issued_externally, financial_transaction_id')
          .eq('clinic_id', clinicId)
          .eq('budget_id', budgetId)
          .eq('tooth_index', toothIndex)
          .eq('environment', PRODUCTION)
          .in('status', EXISTS_STATUSES);
        if (toothError) throw toothError; // falha fechada: sem saber, não cria duplicata
        const covering = ((toothDocs || []) as Array<{ issued_externally: boolean; financial_transaction_id: string | null }>)
          .filter((d) => !(d.issued_externally && d.financial_transaction_id));
        if (covering.some((d) => d.issued_externally)) {
          throw new Error('Este dente já tem nota marcada (registro antigo).');
        }
        if (covering.length > 0) {
          throw new Error('Este pagamento já possui nota fiscal anexada.');
        }
      }
    }

    // Dentista: o informado; senão o do pagamento; senão o responsável do orçamento.
    const dentistId = input.dentist_id ?? tx.dentist_id ?? (budgetId ? await budgetDentist(clinicId, budgetId) : null);

    // Número por pagamento: parcelas do mesmo dente não colidem no índice de número por clínica.
    const invoiceNumber = `EXT-${txId.replace(/-/g, '').slice(0, 12)}`;

    const { data, error } = await nfseTable()
      .insert({
        clinic_id: clinicId,
        patient_id: input.patient_id,
        financial_transaction_id: txId,
        budget_id: budgetId,
        tooth_index: toothIndex,
        dentist_id: dentistId,
        invoice_number: invoiceNumber,
        issue_date: input.issue_date,
        service_value: input.service_value,
        tax_value: 0,
        service_description: input.service_description ?? null,
        issued_externally: true,
        created_by: userId,
      })
      .select()
      .single();

    if (error) {
      if (isActiveIndexViolation(error)) {
        throw new Error(await activeNoteMessage(clinicId, txId));
      }
      throw error;
    }
    return data as NfseDocument;
  },

  /**
   * Marcação por item (orçamento + dente, sem pagamento), como antes da Task 7b.
   * Só para item pago cujas receitas não têm tooth_index (antigas, sem como
   * saber qual pagamento é do dente): sem isso o item ficaria sem como marcar.
   */
  async markToothIssuedExternally(input: MarkExternalToothInput): Promise<NfseDocument> {
    const { clinicId, userId } = await getClinicContext();

    const { data: toothDocs, error: toothError } = await nfseTable()
      .select('*')
      .eq('clinic_id', clinicId)
      .eq('budget_id', input.budget_id)
      .eq('tooth_index', input.tooth_index)
      .eq('environment', PRODUCTION)
      .in('status', EXISTS_STATUSES);
    if (toothError) throw toothError;
    const docs = (toothDocs || []) as NfseDocument[];
    const existing = docs.find((d) => d.issued_externally && !d.financial_transaction_id);
    if (existing) return existing;
    if (docs.some((d) => !d.issued_externally)) {
      throw new Error('Este pagamento já possui nota fiscal anexada.');
    }

    const dentistId = input.dentist_id ?? await budgetDentist(clinicId, input.budget_id);
    const { data, error } = await nfseTable()
      .insert({
        clinic_id: clinicId,
        patient_id: input.patient_id,
        budget_id: input.budget_id,
        tooth_index: input.tooth_index,
        dentist_id: dentistId,
        invoice_number: `EXT-${input.budget_id.replace(/-/g, '').slice(0, 8)}-${input.tooth_index}`,
        issue_date: input.issue_date,
        service_value: input.service_value,
        tax_value: 0,
        service_description: input.service_description ?? null,
        issued_externally: true,
        created_by: userId,
      })
      .select()
      .single();
    if (error) throw error;
    return data as NfseDocument;
  },

  /** Desfaz só a marcação deste pagamento (as das outras parcelas e as antigas ficam). */
  async unmarkIssuedExternally(financialTransactionId: string): Promise<void> {
    if (!financialTransactionId) throw new Error('Informe o pagamento para desfazer a marcação.');
    const { clinicId } = await getClinicContext();
    const { data: rows, error } = await nfseTable()
      .delete()
      .eq('clinic_id', clinicId)
      .eq('financial_transaction_id', financialTransactionId)
      .eq('issued_externally', true)
      .is('issuer_id', null)
      .select('id');
    if (error) throw error;
    if (!rows || rows.length === 0) throw new Error(NOTHING_CHANGED);
  },

  /**
   * Marcação antiga (só orçamento+dente, sem pagamento): desmarca pelo caminho
   * de antes. Continua silenciosa com 0 linhas, como era (compatibilidade).
   */
  async unmarkLegacyIssuedExternally(budgetId: string, toothIndex: number): Promise<void> {
    const { clinicId } = await getClinicContext();
    const { error } = await nfseTable()
      .delete()
      .eq('clinic_id', clinicId)
      .eq('budget_id', budgetId)
      .eq('tooth_index', toothIndex)
      .is('financial_transaction_id', null)
      .eq('issued_externally', true);
    if (error) throw error;
  },

  /**
   * Receitas do paciente que aceitam a marcação "emitida fora do sistema"
   * (mesma regra da lista "sem NFS-e": depósito de crédito só a partir do
   * corte) e o corte do emissor, que decide até onde vale a marcação antiga.
   */
  async listMarkablePayments(patientId: string): Promise<{ payments: MarkablePayment[]; cutoff: string | null }> {
    const { clinicId } = await getClinicContext();
    const [{ data: rows, error }, cutoff] = await Promise.all([
      supabase
        .from('financial_transactions')
        .select('id, date, amount, description, category, related_entity_id, tooth_index')
        .eq('clinic_id', clinicId)
        .eq('type', 'income')
        .eq('patient_id', patientId)
        .order('date', { ascending: true }),
      getEmissionCutoff(clinicId),
    ]);
    if (error) throw error;
    const payments = ((rows || []) as unknown as Array<MarkablePayment & { amount: number | string }>)
      .filter((t) => isNfseEligibleIncome(t, cutoff))
      .map((t) => ({ ...t, amount: Number(t.amount) }));
    return { payments, cutoff };
  },

  async delete(id: string): Promise<void> {
    await assertNotAppNote(id);
    const { data: existing } = await supabase
      .from('nfse_documents')
      .select('xml_url, pdf_url')
      .eq('id', id)
      .single();

    // Linha primeiro: arquivos só saem do storage depois que a nota foi realmente apagada.
    const { data: rows, error } = await supabase
      .from('nfse_documents').delete().eq('id', id).is('issuer_id', null).select('id');
    if (error) throw error;
    if (!rows || rows.length === 0) throw new Error(NOTHING_CHANGED);

    const paths = [existing?.xml_url, existing?.pdf_url].filter(Boolean) as string[];
    if (paths.length > 0) {
      await supabase.storage.from(BUCKET).remove(paths);
    }
  },

  /**
   * Candidatas ao alerta "precisa de ação", só do ambiente em que o servidor emite hoje: em fila/verificação (sem
   * limite de data: são ativas e poucas) e rejeitadas desde `rejectedSince`. Traz também as outras notas dos
   * pagamentos rejeitados (mesmo ambiente), para saber se foram reemitidos/retirados/marcados depois.
   */
  async listNeedingActionCandidates(environment: 'test' | 'production', rejectedSince: string): Promise<NfseDocumentWithRelations[]> {
    const { clinicId } = await getClinicContext();
    const { data, error } = await (supabase as any)
      .from('nfse_documents')
      .select(APP_NOTE_SELECT)
      .eq('clinic_id', clinicId)
      .eq('environment', environment)
      .not('issuer_id', 'is', null)
      .or(`status.in.(queued,pending_check),and(status.eq.rejected,created_at.gte.${rejectedSince})`);
    if (error) throw error;
    const rows = (data || []) as any[];
    const rejectedFt = [...new Set(rows.filter((r) => r.status === 'rejected' && r.financial_transaction_id)
      .map((r) => r.financial_transaction_id as string))];
    const others: any[] = [];
    for (let i = 0; i < rejectedFt.length; i += 200) {
      const { data: more, error: e2 } = await (supabase as any)
        .from('nfse_documents')
        .select(APP_NOTE_SELECT)
        .eq('clinic_id', clinicId)
        .eq('environment', environment)
        .in('financial_transaction_id', rejectedFt.slice(i, i + 200))
        .not('status', 'in', '(rejected,queued,pending_check)');
      if (e2) throw e2; // falha fechada: sem saber se foi reemitida, não mostra nada errado
      others.push(...(more || []));
    }
    return [...rows, ...others].map(withAppNoteRelations);
  },

  /** Notas do app de um ambiente com data de emissão no mês (seção "teste" da aba enquanto a produção está travada). */
  async listAppNotesByMonth(year: number, month: number, environment: 'test' | 'production'): Promise<NfseDocumentWithRelations[]> {
    const { clinicId } = await getClinicContext();
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const end = `${year}-${String(month).padStart(2, '0')}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
    const { data, error } = await (supabase as any)
      .from('nfse_documents')
      .select(APP_NOTE_SELECT)
      .eq('clinic_id', clinicId)
      .eq('environment', environment)
      .not('issuer_id', 'is', null)
      .gte('issue_date', start)
      .lte('issue_date', end)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return ((data || []) as any[]).map(withAppNoteRelations);
  },

  /**
   * Todas as notas (qualquer status/origem, sem limite de data) dos pagamentos dados, no ambiente dado: a linha
   * "sem NFS-e" mostra a nota do app ativa ou o motivo da última rejeição.
   */
  async listNotesForPayments(ftIds: string[], environment: 'test' | 'production'): Promise<NfseDocumentWithRelations[]> {
    if (ftIds.length === 0) return [];
    const { clinicId } = await getClinicContext();
    const out: any[] = [];
    for (let i = 0; i < ftIds.length; i += 200) {
      const { data, error } = await (supabase as any)
        .from('nfse_documents')
        .select(APP_NOTE_SELECT)
        .eq('clinic_id', clinicId)
        .eq('environment', environment)
        .in('financial_transaction_id', ftIds.slice(i, i + 200));
      if (error) throw error;
      out.push(...(data || []));
    }
    return out.map(withAppNoteRelations);
  },

  // ---- Emissão pelo app. Todo 2xx é lido pelo CORPO (R8): 202 nunca vira "emitida"/"cancelada". ----

  async preview(financialTransactionId: string): Promise<NfsePreview> {
    const { data } = await invokeNfse<NfsePreview>('nfse-emit', {
      mode: 'preview',
      financial_transaction_id: financialTransactionId,
    });
    return data;
  },

  async emit(input: NfseEmitInput): Promise<NfseEmitResult> {
    const { data } = await invokeNfse<unknown>('nfse-emit', {
      mode: 'emit',
      financial_transaction_id: input.financial_transaction_id,
      competence: input.competence,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.taker ? { taker: input.taker } : {}),
      ...(input.confirm_legacy_mark ? { confirm_legacy_mark: true } : {}),
    });
    return normalizeEmit(data);
  },

  /** Verifica agora uma nota em verificação/fila. 409 not_due chega como NfseFunctionError (payload.retry_at). */
  async recover(documentId: string): Promise<{ status: NfseStatus; stale: boolean }> {
    const { data } = await invokeNfse<{ status: NfseStatus; stale?: boolean }>('nfse-recover', { document_id: documentId });
    return { status: data.status, stale: data.stale === true };
  },

  async cancelAppNote(input: NfseCancelAppInput): Promise<NfseCancelResult> {
    const { data } = await invokeNfse<unknown>('nfse-cancel', {
      action: 'cancel',
      document_id: input.documentId,
      justificativa: input.justificativa,
      ...(input.motivo ? { motivo: input.motivo } : {}),
    });
    return normalizeCancel(data);
  },

  /** Retira da fila uma nota `queued` (vira `withdrawn`). Qualquer outra resposta de sucesso é tratada como erro. */
  async withdraw(documentId: string): Promise<{ outcome: 'withdrawn'; documentId: string }> {
    const { data } = await invokeNfse<{ status?: string; document_id?: string }>('nfse-cancel', {
      action: 'withdraw',
      document_id: documentId,
    });
    if (data?.status !== 'withdrawn') throw new NfseFunctionError({ code: 'internal_error' });
    return { outcome: 'withdrawn', documentId: data.document_id ?? documentId };
  },

  /** Registra no app um cancelamento feito no portal; o servidor confere no governo antes de marcar. */
  async confirmPortalCancel(documentId: string): Promise<NfseCancelResult> {
    const { data } = await invokeNfse<unknown>('nfse-cancel', {
      action: 'confirm_portal_cancel',
      document_id: documentId,
    });
    return normalizeCancel(data);
  },

  async getSignedUrl(path: string, expiresIn = 300): Promise<string> {
    const { data, error } = await supabase.storage
      .from(BUCKET)
      .createSignedUrl(path, expiresIn);
    if (error) throw error;
    return data.signedUrl;
  },

  /**
   * Relatório de NFS-e agrupado por dentista.
   * Usado na sub-aba "Por Dentista" da aba Notas Fiscais.
   * p_month = undefined → relatório do ano inteiro
   */
  async getReportByDentist(year: number, month?: number): Promise<NfseReportByDentist[]> {
    const { clinicId } = await getClinicContext();
    const { data, error } = await supabase.rpc('get_nfse_report_by_dentist', {
      p_clinic_id: clinicId,
      p_year: year,
      p_month: month ?? null,
    });
    if (error) throw error;
    return ((data as any[]) || []).map((row: any) => ({
      dentist_id: row.dentist_id,
      dentist_name: row.dentist_name,
      note_count: Number(row.note_count),
      total_service_value: Number(row.total_service_value),
      notes: (row.notes as NfseReportNote[]) || [],
    }));
  },

  /**
   * Download all NFS-e files for a given month as a ZIP bundle.
   * Returns a Blob ready to be saved.
   */
  async downloadMonthlyBundle(year: number, month: number): Promise<Blob> {
    // A lista traz todos os status; ZIP, CSV e resumo só levam notas com resultado definitivo.
    const docs = (await this.listByMonth(year, month)).filter(isCountedNote);
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    const folder = zip.folder(`NFSe_${year}_${String(month).padStart(2, '0')}`);
    if (!folder) throw new Error('Falha ao criar pacote');

    let added = 0;
    for (const doc of docs) {
      if (doc.status === 'canceled' && !doc.xml_url && !doc.pdf_url) continue;
      const safe = `${doc.invoice_number}_${doc.status}`;
      for (const [path, ext] of [
        [doc.xml_url, 'xml'],
        [doc.pdf_url, 'pdf'],
      ] as const) {
        if (!path) continue;
        const { data, error } = await supabase.storage.from(BUCKET).download(path);
        if (error || !data) continue;
        folder.file(`${safe}.${ext}`, data);
        added++;
      }
    }

    const activeDocs = docs.filter(isExistingNote);
    folder.file(
      `_notas_fiscais_${year}_${String(month).padStart(2, '0')}.csv`,
      buildCsv([
        ['Numero', 'Dentista', 'Paciente', 'Data', 'Valor (R$)', 'Status', 'Descricao'],
        ...activeDocs.map((d) => [
          d.invoice_number,
          d.dentist_name || 'Sem dentista',
          d.patient_name || 'Avulso',
          d.issue_date,
          Number(d.service_value).toFixed(2),
          d.status,
          d.service_description || '',
        ]),
      ]),
    );

    const { issuedCount, substitutedCount, canceledCount, totalIssued } = summarizeNfseDocs(docs);
    const summary = [
      `Resumo NFS-e - ${year}/${String(month).padStart(2, '0')}`,
      ``,
      `Total de notas no periodo: ${docs.length}`,
      `Notas emitidas: ${issuedCount}`,
      `Notas substituidas (listadas, nao somadas): ${substitutedCount}`,
      `Notas canceladas: ${canceledCount}`,
      `Valor total emitido: R$ ${totalIssued.toFixed(2)}`,
      ``,
      `A planilha _notas_fiscais_${year}_${String(month).padStart(2, '0')}.csv contem as notas em formato tabular.`,
      `Arquivos XML/PDF anexados permanecem neste pacote quando disponiveis.`,
    ].join('\n');
    folder.file('_resumo.txt', summary);

    if (added === 0 && docs.length === 0) {
      throw new Error('Nenhuma nota encontrada para o período');
    }

    return zip.generateAsync({ type: 'blob' });
  },
};
