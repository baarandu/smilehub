// Valores do pagamento de um item do orçamento (PaymentsTab).
//
// NFS-e (Task 7c, decisão de 02/12/2026): a nota do crédito do paciente sai no
// DEPÓSITO. Por isso, no pagamento do procedimento, só a parte em dinheiro vira
// receita (e nota), e o pagamento só com crédito não vira receita nenhuma.

/** Parte em dinheiro de um pagamento (misto ou não): valor do item − desconto − crédito usado. */
export function cashAmount(itemValue: number, discount: number, creditUsed: number): number {
  return itemValue - discount - creditUsed;
}

/** Pagamento só com crédito do paciente (`credit_balance`) não cria receita no financeiro. */
export function createsIncome(method: string): boolean {
  return method !== 'credit_balance';
}
