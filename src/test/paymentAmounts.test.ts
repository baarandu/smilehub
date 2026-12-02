import { describe, it, expect } from 'vitest';
import { cashAmount, createsIncome, paidItemMethod, paidToothEntry } from '@/components/patients/paymentAmounts';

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

// Sem receita no financeiro, o atendimento continua registrado no orçamento:
// item pago, com data, forma de pagamento e breakdown.
describe('item pago sem receita continua pago no orçamento', () => {
  const tooth = { tooth: '11', treatments: ['Canal'], status: 'approved', value: 500 };

  it("item 100% desconto continua 'pago' no orçamento com data", () => {
    const breakdown = { grossAmount: 0, discountAmount: 500 };
    const cash = cashAmount(500, 500, 0);
    expect(createsIncome('credit_balance', cash)).toBe(false);
    const entry = paidToothEntry(tooth, {
      method: 'credit_balance', installments: 1, creditUsed: 0, cash, paymentDate: '2026-12-02', breakdown,
    });
    expect(entry).toMatchObject({
      tooth: '11', treatments: ['Canal'], value: 500,
      status: 'paid', paymentDate: '2026-12-02', paymentInstallments: 1,
      financialBreakdown: { grossAmount: 0, discountAmount: 500, creditUsed: 0 },
    });
  });

  it('item 100% crédito (método PIX) continua pago, com data e crédito usado', () => {
    const cash = cashAmount(500, 0, 500);
    expect(createsIncome('pix', cash)).toBe(false);
    const entry = paidToothEntry(tooth, {
      method: 'pix', installments: 1, creditUsed: 500, cash, paymentDate: '2026-12-01', breakdown: { grossAmount: 0 },
    });
    expect(entry).toMatchObject({
      status: 'paid', paymentMethod: 'credit_balance', paymentDate: '2026-12-01',
      financialBreakdown: { grossAmount: 0, creditUsed: 500 },
    });
  });
});
