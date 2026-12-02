import { describe, it, expect } from 'vitest';
import { cashAmount, createsIncome } from '@/components/patients/paymentAmounts';

// Task 7c (NFS-e): a nota do crédito do paciente sai no depósito. No pagamento
// do procedimento só a parte em dinheiro vira receita (e nota); pagamento só
// com crédito não vira receita nenhuma.
describe('paymentAmounts', () => {
  it('cashAmount: misto = valor − desconto − crédito', () => {
    expect(cashAmount(1000, 100, 300)).toBe(600);
    expect(cashAmount(1000, 0, 0)).toBe(1000);
    expect(cashAmount(250.5, 0.5, 50)).toBe(200);
  });

  it('pagamento 100% crédito (credit_balance) não cria receita', () => {
    expect(createsIncome('credit_balance')).toBe(false);
    for (const m of ['cash', 'pix', 'debit', 'credit', 'transfer']) {
      expect(createsIncome(m)).toBe(true);
    }
  });
});
