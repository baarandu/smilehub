import { supabase } from '@/lib/supabase';
import type { NfseStatus } from '@/types/nfseDocument';
import { isExistingNote } from '@/components/nfse/nfseDocumentState';

/**
 * Exclusão de pagamento x NFS-e (Task 10).
 *
 * O banco é quem garante: o trigger `nfse_block_payment_delete` recusa apagar
 * pagamento com nota do app ativa (erro com prefixo NFSE_ACTIVE_NOTE) e as
 * exclusões de várias linhas rodam numa transação só (delete_income_group,
 * hard_delete_budget). Aqui fica a checagem ANTES (para a tela avisar sem
 * tentar) e a tradução do erro do banco para português.
 */

export const NFSE_ACTIVE_NOTE_CODE = 'NFSE_ACTIVE_NOTE';

export const NFSE_EXTERNAL_DELETE_WARNING =
  "Este pagamento foi marcado como 'nota emitida fora do sistema'. Excluir não cancela a nota no portal.";

export const NFSE_PATIENT_DELETE_MESSAGE =
  'Não é possível excluir: há notas fiscais emitidas que precisam ser mantidas por lei (5 anos).';

const GENERIC_BLOCK_MESSAGE = 'Este pagamento tem NFS-e emitida pelo sistema. Cancele a nota antes de excluir.';

export interface PaymentNfseBlocking {
  transactionId: string;
  invoiceNumber: string;
  status: NfseStatus;
}

export interface PaymentsNfseCheck {
  blocking: PaymentNfseBlocking[];
  externalWarnings: Array<{ transactionId: string }>;
}

/** Mensagem da janela de exclusão para as notas do app que impedem excluir. */
export function nfseBlockingMessage(blocking: Pick<PaymentNfseBlocking, 'invoiceNumber'>[]): string {
  const numbers = [...new Set(blocking.map((b) => b.invoiceNumber).filter(Boolean))];
  if (numbers.length === 0) return GENERIC_BLOCK_MESSAGE;
  return `Este pagamento tem NFS-e nº ${numbers.join(', ')} emitida pelo sistema. Cancele a nota antes de excluir.`;
}

export class NfseActiveNoteError extends Error {
  readonly blocking: PaymentNfseBlocking[];

  constructor(message?: string, blocking: PaymentNfseBlocking[] = []) {
    super(message ?? nfseBlockingMessage(blocking));
    this.name = 'NfseActiveNoteError';
    this.blocking = blocking;
  }
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  const m = (e as { message?: unknown } | null)?.message;
  return typeof m === 'string' ? m : '';
}

/** Erro de exclusão barrada por nota do app (do trigger no banco ou da checagem prévia). */
export function isNfseActiveNoteError(e: unknown): boolean {
  if (e instanceof NfseActiveNoteError) return true;
  return errorText(e).trim().startsWith(NFSE_ACTIVE_NOTE_CODE);
}

export const DELETE_INCOMPLETE_MESSAGE =
  'Exclusão não concluída: você não tem permissão para excluir estes pagamentos (ou eles foram alterados por outra pessoa). Nada foi excluído.';
export const ORTHO_NOT_CHANGED_MESSAGE =
  'Você não tem permissão para alterar o caso ortodôntico. Escolha "Manter o caso" ou peça a um administrador. Nada foi excluído.';
export const BUDGET_NOT_IN_TRASH_MESSAGE =
  'Mova o orçamento para a lixeira antes de excluí-lo definitivamente. Nada foi excluído.';

/** Exclusão recusada pelo servidor por inteiro (nada foi alterado), com o motivo em português. */
export class PaymentDeleteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentDeleteRefusedError';
  }
}

// Códigos levantados por delete_income_group / hard_delete_budget (20261202_nfse_fase2_delete_group.sql)
const REFUSAL_CODES: Array<[string, string]> = [
  ['NFSE_DELETE_INCOMPLETE', DELETE_INCOMPLETE_MESSAGE],
  ['ORTHO_CASE_NOT_CHANGED', ORTHO_NOT_CHANGED_MESSAGE],
  ['BUDGET_NOT_IN_TRASH', BUDGET_NOT_IN_TRASH_MESSAGE],
];

/**
 * Converte o erro do banco (PostgREST): NFSE_ACTIVE_NOTE → NfseActiveNoteError; recusas das funções de
 * exclusão → PaymentDeleteRefusedError; outros erros passam como estão.
 */
export function toNfseDeleteError(e: unknown, message?: string): unknown {
  if (e instanceof NfseActiveNoteError) return message ? new NfseActiveNoteError(message, e.blocking) : e;
  if (isNfseActiveNoteError(e)) return new NfseActiveNoteError(message ?? GENERIC_BLOCK_MESSAGE);
  const text = errorText(e).trim();
  const refusal = REFUSAL_CODES.find(([code]) => text.startsWith(code));
  if (refusal) return new PaymentDeleteRefusedError(refusal[1]);
  return e;
}

/** Texto para toast/alerta: nota ativa ou recusa do servidor, senão o texto padrão do fluxo. */
export function nfseDeleteErrorMessage(e: unknown, fallback: string): string {
  if (e instanceof NfseActiveNoteError || e instanceof PaymentDeleteRefusedError) return e.message;
  if (isNfseActiveNoteError(e)) return GENERIC_BLOCK_MESSAGE;
  const mapped = toNfseDeleteError(e);
  if (mapped instanceof PaymentDeleteRefusedError) return mapped.message;
  return fallback;
}

/** Mesma regra do trigger: nota do app ativa (produção inclui issued; teste não). */
export function blocksPaymentDelete(d: { issuer_id: string | null; environment: string | null; status: string }): boolean {
  if (!d.issuer_id) return false;
  if (d.environment === 'production') return ['processing', 'pending_check', 'queued', 'issued'].includes(d.status);
  if (d.environment === 'test') return ['processing', 'pending_check', 'queued'].includes(d.status);
  return false;
}

type DocRow = {
  financial_transaction_id: string | null;
  budget_id?: string | null;
  tooth_index?: number | null;
  invoice_number: string;
  status: NfseStatus;
  environment: string | null;
  issuer_id: string | null;
  issued_externally: boolean | null;
};

/**
 * Situação fiscal dos pagamentos que serão excluídos (todos de uma vez: o grupo
 * de parcelas inteiro, ou todas as receitas do orçamento).
 * `blocking`: nota do app ativa pela regra do trigger.
 * `externalWarnings`: marcação "emitida fora do sistema" do próprio pagamento
 * ou, nas antigas sem pagamento, do mesmo orçamento + dente.
 */
export async function checkPaymentsNfse(transactionIds: string[]): Promise<PaymentsNfseCheck> {
  const ids = [...new Set(transactionIds.filter(Boolean))];
  if (ids.length === 0) return { blocking: [], externalWarnings: [] };

  // nfse_documents tem colunas da fase 2 fora dos tipos gerados
  const { data: docs, error } = await (supabase as any)
    .from('nfse_documents')
    .select('financial_transaction_id, invoice_number, status, environment, issuer_id, issued_externally')
    .in('financial_transaction_id', ids);
  if (error) throw error;

  const blocking: PaymentNfseBlocking[] = [];
  const external = new Set<string>();
  for (const d of (docs || []) as DocRow[]) {
    if (!d.financial_transaction_id) continue;
    if (blocksPaymentDelete(d)) {
      blocking.push({ transactionId: d.financial_transaction_id, invoiceNumber: d.invoice_number, status: d.status });
    } else if (d.issued_externally && isExistingNote(d)) {
      external.add(d.financial_transaction_id);
    }
  }

  // marcação antiga (sem pagamento) por orçamento + dente
  const { data: txs, error: txError } = await supabase
    .from('financial_transactions')
    .select('id, related_entity_id, tooth_index')
    .in('id', ids);
  if (txError) throw txError;
  const withTooth = ((txs || []) as Array<{ id: string; related_entity_id: string | null; tooth_index: number | null }>)
    .filter((t) => t.related_entity_id && t.tooth_index !== null && t.tooth_index !== undefined);
  const budgetIds = [...new Set(withTooth.map((t) => t.related_entity_id as string))];
  if (budgetIds.length > 0) {
    const { data: marks, error: markError } = await (supabase as any)
      .from('nfse_documents')
      .select('financial_transaction_id, budget_id, tooth_index, invoice_number, status, environment, issuer_id, issued_externally')
      .in('budget_id', budgetIds)
      .eq('issued_externally', true)
      .is('financial_transaction_id', null);
    if (markError) throw markError;
    for (const t of withTooth) {
      const hit = ((marks || []) as DocRow[]).some(
        (m) => m.budget_id === t.related_entity_id && m.tooth_index === t.tooth_index && isExistingNote(m),
      );
      if (hit) external.add(t.id);
    }
  }

  return {
    blocking,
    externalWarnings: [...external].map((transactionId) => ({ transactionId })),
  };
}
