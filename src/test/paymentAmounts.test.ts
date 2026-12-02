import { describe, it, expect } from 'vitest';
import { cashAmount, createsIncome, paidItemMethod } from '@/components/patients/paymentAmounts';

// Task 7c (NFS-e): a nota do crédito do paciente sai no depósito. No pagamento
// do procedimento só a parte em dinheiro vira receita (e nota); pagamento só
// com crédito não vira receita nenhuma.
// Task 7d: o pagamento coberto 100% pelo crédito não cria receita (de R$ 0),
// qualquer que seja a forma de pagamento escolhida.
describe('paymentAmounts', () => {
  it('cashAmount: misto = valor − desconto − crédito', () => {
    expect(cashAmount(1000, 100, 300)).toBe(600);
    expect(cashAmount(1000, 0, 0)).toBe(1000);
    expect(cashAmount(250.5, 0.5, 50)).toBe(200);
  });

  it('pagamento 100% crédito (credit_balance) não cria receita', () => {
    expect(createsIncome('credit_balance', 0)).toBe(false);
    for (const m of ['cash', 'pix', 'debit', 'credit', 'transfer']) {
      expect(createsIncome(m, 100)).toBe(true);
    }
  });

  it('pagamento com método PIX coberto 100% pelo crédito não cria receita', () => {
    const cash = cashAmount(500, 0, 500);
    expect(cash).toBe(0);
    expect(createsIncome('pix', cash)).toBe(false);
    // crédito + desconto passando do valor também não cria receita negativa
    expect(createsIncome('cash', cashAmount(500, 100, 450))).toBe(false);
    // o item fica registrado como pago com crédito (sem receita, sem checkbox de nota)
    expect(paidItemMethod('pix', 500, cash)).toBe('credit_balance');
  });

  it('pagamento misto continua criando receita só da parte em dinheiro', () => {
    const cash = cashAmount(500, 0, 200);
    expect(cash).toBe(300);
    expect(createsIncome('pix', cash)).toBe(true);
    expect(paidItemMethod('pix', 200, cash)).toBe('pix');
    // sem crédito: método escolhido
    expect(paidItemMethod('credit', 0, 500)).toBe('credit');
    // 100% de desconto, sem crédito: não é "pago com crédito"
    expect(paidItemMethod('cash', 0, 0)).toBe('cash');
  });
});
