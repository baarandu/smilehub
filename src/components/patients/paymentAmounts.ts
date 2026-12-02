// Valores do pagamento de um item do orçamento (PaymentsTab).
//
// NFS-e (Task 7c, decisão de 02/12/2026): a nota do crédito do paciente sai no
// DEPÓSITO. Por isso, no pagamento do procedimento, só a parte em dinheiro vira
// receita (e nota), e o pagamento só com crédito não vira receita nenhuma.
// Task 7d: "só com crédito" vale para qualquer forma de pagamento escolhida —
// se o crédito cobre tudo, não há receita (nem de R$ 0).

/** Parte em dinheiro de um pagamento (misto ou não): valor do item − desconto − crédito usado. */
export function cashAmount(itemValue: number, discount: number, creditUsed: number): number {
  return itemValue - discount - creditUsed;
}

/** Valor em centavos > 0 (evita resíduo de ponto flutuante virar receita de R$ 0,00). */
function hasCash(cash: number): boolean {
  return Number.isFinite(cash) && Math.round(cash * 100) > 0;
}

/**
 * Cria receita no financeiro? Não quando o método é `credit_balance` nem quando
 * a parte em dinheiro (`cashAmount`) é zero ou negativa.
 */
export function createsIncome(method: string, cash: number): boolean {
  return method !== 'credit_balance' && hasCash(cash);
}

/**
 * Forma de pagamento gravada no item: pago 100% com crédito (crédito usado e
 * nenhuma parte em dinheiro) fica `credit_balance`, qualquer que seja o método
 * escolhido na tela — item sem receita e sem checkbox de nota (R13).
 */
export function paidItemMethod(method: string, creditUsed: number, cash: number): string {
  if (creditUsed > 0 && (method === 'credit_balance' || !hasCash(cash))) return 'credit_balance';
  return method;
}

/**
 * Item do orçamento depois do pagamento. Vale com ou sem receita no financeiro
 * (crédito total, desconto total): o atendimento continua registrado como pago,
 * com data, forma de pagamento e breakdown.
 */
export function paidToothEntry<T extends object>(
  tooth: T,
  p: {
    method: string;
    installments: number;
    creditUsed: number;
    cash: number;
    paymentDate: string;
    breakdown?: Record<string, unknown> | null;
  },
): T & {
  status: 'paid';
  paymentMethod: string;
  paymentInstallments: number;
  paymentDate: string;
  financialBreakdown: Record<string, unknown>;
} {
  return {
    ...tooth,
    status: 'paid',
    paymentMethod: paidItemMethod(p.method, p.creditUsed, p.cash),
    paymentInstallments: p.installments, // Keep original installments for record
    paymentDate: p.paymentDate,
    financialBreakdown: { ...p.breakdown, creditUsed: p.creditUsed }, // breakdown e crédito usado, para o histórico
  };
}
