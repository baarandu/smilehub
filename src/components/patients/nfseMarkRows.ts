import { isActive, isExistingNote } from '@/components/nfse/nfseDocumentState';
import type { NfseDocument } from '@/types/nfseDocument';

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

type Doc = Pick<
  NfseDocument,
  'status' | 'issued_externally' | 'financial_transaction_id' | 'budget_id' | 'tooth_index'
> & Partial<NfseDocument>;

export type MarkState<D extends Doc = Doc> =
  | { kind: 'note'; doc: D }      // nota anexada ou do app neste pagamento: mostra a nota, sem checkbox
  | { kind: 'marked'; doc: D }    // marcação deste pagamento
  | { kind: 'legacy'; doc: D }    // marcação antiga do dente (sem pagamento): vale para todas as parcelas
  | { kind: 'unmarked' };

/** Pagamentos (parcelas) de um dente do orçamento, do mais antigo para o mais novo. */
export function paymentsForTooth<P extends MarkablePayment>(payments: P[], budgetId: string, toothIndex: number): P[] {
  return payments
    .filter((p) => p.related_entity_id === budgetId && p.tooth_index === toothIndex)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function markStateForPayment<D extends Doc>(payment: MarkablePayment, docs: D[]): MarkState<D> {
  const note = docs.find(
    (d) => d.financial_transaction_id === payment.id && !d.issued_externally && (isActive(d) || isExistingNote(d)),
  );
  if (note) return { kind: 'note', doc: note };

  const mark = docs.find((d) => d.financial_transaction_id === payment.id && d.issued_externally && isExistingNote(d));
  if (mark) return { kind: 'marked', doc: mark };

  if (payment.related_entity_id && payment.tooth_index != null) {
    const legacy = docs.find(
      (d) =>
        d.issued_externally &&
        !d.financial_transaction_id &&
        isExistingNote(d) &&
        d.budget_id === payment.related_entity_id &&
        d.tooth_index === payment.tooth_index,
    );
    if (legacy) return { kind: 'legacy', doc: legacy };
  }
  return { kind: 'unmarked' };
}
