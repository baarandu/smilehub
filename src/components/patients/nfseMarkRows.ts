import { coveredByToothWide, isActive, isExistingNote } from '@/components/nfse/nfseDocumentState';
import type { MarkablePayment, NfseDocument } from '@/types/nfseDocument';

export type { MarkablePayment };

type Doc = Pick<
  NfseDocument,
  'status' | 'issued_externally' | 'financial_transaction_id' | 'budget_id' | 'tooth_index'
> & Partial<NfseDocument>;

export type MarkState<D extends Doc = Doc> =
  | { kind: 'note'; doc: D }      // nota (do app, anexada ou antiga do dente) cobre o pagamento: mostra a nota
  | { kind: 'marked'; doc: D }    // marcação deste pagamento
  | { kind: 'legacy'; doc: D }    // marcação antiga do dente (sem pagamento) cobre este pagamento
  | { kind: 'unmarked' };

/** Pagamentos (parcelas) de um dente do orçamento, do mais antigo para o mais novo. */
export function paymentsForTooth<P extends MarkablePayment>(payments: P[], budgetId: string, toothIndex: number): P[] {
  return payments
    .filter((p) => p.related_entity_id === budgetId && p.tooth_index === toothIndex)
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Item pago sem nenhuma receita com tooth_index (receitas antigas, coluna sem
 * backfill): não dá para saber qual pagamento é do dente → checkbox por item,
 * como antes da Task 7b.
 */
export function itemMarkMode(payments: MarkablePayment[], budgetId: string, toothIndex: number): 'per-payment' | 'per-item' {
  return paymentsForTooth(payments, budgetId, toothIndex).length > 0 ? 'per-payment' : 'per-item';
}

/**
 * Mesma regra do SQL (get_payments_without_nfse / nfse_payment_blocks):
 * vínculo direto pelo pagamento; vínculo amplo (orçamento + dente) só para
 * nota sem pagamento — ou anexada — e só para pagamento antes do corte (R12).
 */
export function markStateForPayment<D extends Doc>(
  payment: MarkablePayment,
  docs: D[],
  cutoff: string | null = null,
): MarkState<D> {
  const note = docs.find(
    (d) => d.financial_transaction_id === payment.id && !d.issued_externally && (isActive(d) || isExistingNote(d)),
  );
  if (note) return { kind: 'note', doc: note };

  const mark = docs.find((d) => d.financial_transaction_id === payment.id && d.issued_externally && isExistingNote(d));
  if (mark) return { kind: 'marked', doc: mark };

  if (payment.related_entity_id && payment.tooth_index != null && coveredByToothWide(payment.date, cutoff)) {
    const toothWide = docs.filter(
      (d) =>
        isExistingNote(d) &&
        d.budget_id === payment.related_entity_id &&
        d.tooth_index === payment.tooth_index &&
        !(d.issued_externally && d.financial_transaction_id),
    );
    const legacy = toothWide.find((d) => d.issued_externally);
    if (legacy) return { kind: 'legacy', doc: legacy };
    if (toothWide.length > 0) return { kind: 'note', doc: toothWide[0] };
  }
  return { kind: 'unmarked' };
}

/** Checkbox da linha do pagamento (sem checkbox quando já há nota). */
export function paymentCheckbox(state: MarkState): { show: boolean; checked: boolean; disabled: boolean; label: string } {
  switch (state.kind) {
    case 'note':
      return { show: false, checked: true, disabled: true, label: '' };
    case 'legacy':
      // coberto pela marcação antiga do dente: desmarca-se só pelo dente inteiro
      return { show: true, checked: true, disabled: true, label: 'NF emitida (registro antigo)' };
    case 'marked':
      return { show: true, checked: true, disabled: false, label: 'NF emitida' };
    default:
      return { show: true, checked: false, disabled: false, label: 'NF emitida' };
  }
}
