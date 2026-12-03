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

type Checkbox = { show: boolean; checked: boolean; disabled: boolean; label: string };

/**
 * Checkbox da linha do pagamento (sem checkbox quando já há nota).
 * `creditOnly` (R13): pagamento com crédito nunca gera nota — sem marcação,
 * sem checkbox; marcação que já existe aparece como "registro antigo" e
 * continua desmarcável.
 */
export function paymentCheckbox(state: MarkState, opts: { creditOnly?: boolean } = {}): Checkbox {
  if (opts.creditOnly) {
    if (state.kind === 'unmarked') return { show: false, checked: false, disabled: true, label: '' };
    if (state.kind === 'marked') return { show: true, checked: true, disabled: false, label: 'NF emitida (registro antigo)' };
  }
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

/**
 * Botão "Emitir NFS-e" na ficha do paciente (03/12/2026: a secretária não acessa o Financeiro). Só a partir do
 * corte, sem nota/marcação/registro antigo e fora do pago-só-com-crédito (R13). `canEmitHere`: produção ligada,
 * emissor em produção e papel que emite. Quando aparece, substitui a caixinha "NF emitida" (fora do sistema).
 */
export function paymentEmitButton(
  state: MarkState,
  opts: { canEmitHere: boolean; cutoff: string | null; paymentDate: string; creditOnly?: boolean },
): boolean {
  if (!opts.canEmitHere || !opts.cutoff || opts.creditOnly) return false;
  if (opts.paymentDate < opts.cutoff) return false;
  return state.kind === 'unmarked';
}

// ---- R13 (decisão do usuário, 02/12/2026): item pago 100% com crédito ----
// A nota do crédito sai no depósito (Task 7c); o pagamento com crédito nunca
// gera nota, e marcá-lo contaria o dinheiro duas vezes. Marcações que já
// existem (de quando a nota ia no "uso" do crédito) continuam valendo nos
// totais: ficam visíveis como "registro antigo" e desmarcáveis.

/** Item do orçamento pago 100% com o crédito do paciente (sem receita). */
export function isPaidWithCreditOnly(tooth: { paymentMethod?: string | null }): boolean {
  return tooth.paymentMethod === 'credit_balance';
}

type PaidTooth = { paymentMethod?: string | null; financialBreakdown?: unknown };

/**
 * Item pago SEM receita no financeiro (extensão da R13, 02/12/2026): pago 100%
 * com crédito ou com a parte em dinheiro <= 0 (ex.: desconto total). Não entrou
 * dinheiro → não há nota. Sem breakdown (registro antigo) não dá para afirmar → false.
 */
export function itemHasNoIncome(tooth: PaidTooth): boolean {
  if (isPaidWithCreditOnly(tooth)) return true;
  const gross = (tooth.financialBreakdown as { grossAmount?: unknown } | null | undefined)?.grossAmount;
  return typeof gross === 'number' && Math.round(gross * 100) <= 0;
}

/** Linha de pagamento que não aceita marcação nova: receita de valor <= 0 (legado do 100% crédito) ou item sem receita. */
export function isCreditOnlyPayment(payment: Pick<MarkablePayment, 'amount'>, tooth?: PaidTooth): boolean {
  return !(Number(payment.amount) > 0) || (!!tooth && itemHasNoIncome(tooth));
}

/** Marcação "emitida fora do sistema" já existente no dente (antiga ou por pagamento). */
export function creditItemMark<D extends Doc>(docs: D[], budgetId: string, toothIndex: number): D | undefined {
  return docs.find(
    (d) => d.budget_id === budgetId && d.tooth_index === toothIndex && d.issued_externally && isExistingNote(d),
  );
}

/** Checkbox do item pago 100% com crédito: só aparece se já houver marcação (para desmarcar). */
export function creditItemCheckbox(mark: Doc | undefined): Checkbox {
  return mark
    ? { show: true, checked: true, disabled: false, label: 'Nota fiscal emitida (registro antigo)' }
    : { show: false, checked: false, disabled: true, label: '' };
}

/** Como desmarcar: por pagamento quando a marcação tem pagamento; senão pelo dente (antiga). */
export function unmarkTarget(
  mark: Doc,
): { financialTransactionId: string } | { budgetId: string; toothIndex: number } {
  if (mark.financial_transaction_id) return { financialTransactionId: mark.financial_transaction_id };
  return { budgetId: mark.budget_id as string, toothIndex: mark.tooth_index as number };
}

/**
 * R14: item sem receita não recebe anexo novo ("Anexar nota fiscal" some). Nota
 * anexada que já existe no dente continua visível; a manual (sem issuer_id)
 * pode ser removida dali. A nota desse dinheiro é a do depósito do crédito.
 */
export function noIncomeAttachState<D extends Doc>(
  docs: D[],
  budgetId: string,
  toothIndex: number,
): { showAttachButton: false; attachment: D | undefined; removable: boolean } {
  const attachment = docs.find(
    (d) => d.budget_id === budgetId && d.tooth_index === toothIndex && !d.issued_externally && isExistingNote(d),
  );
  return { showAttachButton: false, attachment, removable: !!attachment && !attachment.issuer_id };
}
