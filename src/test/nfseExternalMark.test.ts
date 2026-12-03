import { describe, it, expect, vi, beforeEach } from 'vitest';

// Task 7b: a marcação "emitida fora do sistema" passa a gravar o pagamento
// (financial_transaction_id), um checkbox por pagamento. Marcações antigas
// (só orçamento+dente) continuam valendo e desmarcáveis pelo caminho antigo.

type Call = { method: string; args: unknown[] };
type Query = { table: string; calls: Call[] };

const { queries, mockFrom, responses, overrides } = vi.hoisted(() => {
  const queries: Query[] = [];
  const responses: Record<string, unknown> = {};
  const overrides: { single?: Record<string, unknown>; maybeSingle?: Record<string, unknown> } = {};

  const mockFrom = (table: string) => {
    const query: Query = { table, calls: [] };
    queries.push(query);
    const builder: Record<string, unknown> = {};
    const chain = (method: string) =>
      (...args: unknown[]) => {
        query.calls.push({ method, args });
        return builder;
      };
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'in', 'gte', 'lte', 'order', 'is', 'or', 'limit']) {
      builder[m] = chain(m);
    }
    builder.maybeSingle = () => {
      query.calls.push({ method: 'maybeSingle', args: [] });
      return Promise.resolve({ data: overrides.maybeSingle?.[table] ?? null, error: null });
    };
    builder.single = () => {
      query.calls.push({ method: 'single', args: [] });
      if (overrides.single && table in overrides.single) return Promise.resolve(overrides.single[table]);
      return Promise.resolve({ data: { id: 'new' }, error: null });
    };
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve({ data: responses[table] ?? null, error: null }).then(resolve, reject);
    return builder;
  };
  return { queries, mockFrom, responses, overrides };
});

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: mockFrom,
    rpc: () => Promise.resolve({ data: [], error: null }),
    storage: { from: () => ({ remove: () => Promise.resolve({ data: null, error: null }) }) },
  },
}));

vi.mock('@/services/clinicContext', () => ({
  getClinicContext: () => Promise.resolve({ clinicId: 'clinic-1', userId: 'user-1' }),
}));

import { nfseDocumentsService } from '@/services/nfseDocuments';
import {
  creditItemCheckbox, creditItemMark, isCreditOnlyPayment, isPaidWithCreditOnly, itemHasNoIncome, itemMarkMode,
  markStateForPayment, noIncomeAttachState, paymentCheckbox, paymentEmitButton, paymentsForTooth, unmarkTarget,
  type MarkablePayment,
} from '@/components/patients/nfseMarkRows';
import type { NfseDocument } from '@/types/nfseDocument';

const BUDGET = '11111111-2222-3333-4444-555555555555';

const baseMark = {
  patient_id: 'p', budget_id: BUDGET, tooth_index: 0,
  issue_date: '2026-11-10', service_value: 100, dentist_id: 'd',
};

const writes = (method: string) => queries.filter((q) => q.calls.some((c) => c.method === method));
const eqArgs = (q: Query) => q.calls.filter((c) => c.method === 'eq').map((c) => c.args);

function payment(id: string, date: string, extra: Partial<MarkablePayment> = {}): MarkablePayment {
  return {
    id, date, amount: 100, description: 'Canal (Crédito) - 11', category: 'Tratamento',
    related_entity_id: BUDGET, tooth_index: 0, ...extra,
  };
}

function doc(extra: Partial<NfseDocument>): NfseDocument {
  return {
    id: 'doc', status: 'issued', issued_externally: true, issuer_id: null, environment: 'production',
    budget_id: BUDGET, tooth_index: 0, financial_transaction_id: null, invoice_number: 'EXT', ...extra,
  } as NfseDocument;
}

const txRow = (date: string, tooth = 0) => ({ date, related_entity_id: BUDGET, tooth_index: tooth, dentist_id: 'dt' });

describe('marcação externa por pagamento (service)', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const k of Object.keys(responses)) delete responses[k];
    delete overrides.single;
    overrides.maybeSingle = { financial_transactions: txRow('2026-11-10') };
  });

  it('marcar grava financial_transaction_id', async () => {
    await nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: 'tx-2' });
    const [ins] = writes('insert');
    const payload = ins.calls.find((c) => c.method === 'insert')!.args[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      clinic_id: 'clinic-1', financial_transaction_id: 'tx-2', budget_id: BUDGET, tooth_index: 0,
      issued_externally: true, issue_date: '2026-11-10', service_value: 100,
    });
    // número por pagamento: parcelas do mesmo dente não colidem no índice de número
    expect(payload.invoice_number).not.toBe(`EXT-${BUDGET.replace(/-/g, '').slice(0, 8)}-0`);
  });

  it('marcar sem financial_transaction_id lança', async () => {
    await expect(nfseDocumentsService.markIssuedExternally({ ...baseMark } as any)).rejects.toThrow('pagamento');
    await expect(
      nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: '' }),
    ).rejects.toThrow('pagamento');
    expect(writes('insert')).toHaveLength(0);
  });

  it('desmarcar remove só a marcação daquele pagamento', async () => {
    responses.nfse_documents = [{ id: 'm2' }];
    await nfseDocumentsService.unmarkIssuedExternally('tx-2');
    const dels = writes('delete');
    expect(dels).toHaveLength(1);
    const eqs = eqArgs(dels[0]);
    expect(eqs).toContainEqual(['financial_transaction_id', 'tx-2']);
    expect(eqs).toContainEqual(['issued_externally', true]);
    expect(eqs).toContainEqual(['clinic_id', 'clinic-1']);
    expect(eqs.some(([col]) => col === 'budget_id' || col === 'tooth_index')).toBe(false);
  });

  it('desmarcar marcação antiga (orçamento+dente) não apaga marcações por pagamento', async () => {
    await nfseDocumentsService.unmarkLegacyIssuedExternally(BUDGET, 0);
    const [del] = writes('delete');
    expect(eqArgs(del)).toContainEqual(['budget_id', BUDGET]);
    expect(del.calls).toContainEqual({ method: 'is', args: ['financial_transaction_id', null] });
  });

  it('pagamento inexistente/de outra clínica → recusa sem gravar', async () => {
    overrides.maybeSingle = {};
    await expect(
      nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: 'tx-x' }),
    ).rejects.toThrow('Pagamento não encontrado');
    expect(writes('insert')).toHaveLength(0);
  });

  it('marcar parcela com marcação antiga no dente → recusa sem criar duplicata', async () => {
    // sem corte: a marcação antiga cobre o dente inteiro (como antes)
    responses.nfse_documents = [{ id: 'old', issued_externally: true, financial_transaction_id: null }];
    await expect(
      nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: 'tx-2' }),
    ).rejects.toThrow('Este dente já tem nota marcada (registro antigo).');
    expect(writes('insert')).toHaveLength(0);
  });

  it('marcação antiga: parcela antes do corte recusa; depois do corte marca normalmente (R12)', async () => {
    responses.nfse_documents = [{ id: 'old', issued_externally: true, financial_transaction_id: null }];
    overrides.maybeSingle = {
      financial_transactions: txRow('2026-11-30'),
      nfse_issuers: { app_emission_start_date: '2026-12-01' },
    };
    await expect(
      nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: 'tx-1' }),
    ).rejects.toThrow('registro antigo');
    expect(writes('insert')).toHaveLength(0);

    overrides.maybeSingle = {
      financial_transactions: txRow('2027-01-10'),
      nfse_issuers: { app_emission_start_date: '2026-12-01' },
    };
    await nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: 'tx-3' });
    expect(writes('insert')).toHaveLength(1);
  });

  it('marcação por pagamento de outra parcela não impede marcar esta', async () => {
    responses.nfse_documents = [{ id: 'm1', issued_externally: true, financial_transaction_id: 'tx-1' }];
    await nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: 'tx-2' });
    expect(writes('insert')).toHaveLength(1);
  });

  it('item pago sem receitas com tooth_index → checkbox por item (como antes)', async () => {
    const legacyPay = payment('tx-old', '2026-03-10', { tooth_index: null });
    expect(itemMarkMode([legacyPay], BUDGET, 0)).toBe('per-item');
    expect(itemMarkMode([legacyPay, payment('tx-1', '2026-03-10')], BUDGET, 0)).toBe('per-payment');
    await nfseDocumentsService.markToothIssuedExternally({
      patient_id: 'p', budget_id: BUDGET, tooth_index: 0, issue_date: '2026-03-10', service_value: 100, dentist_id: 'd',
    });
    const payload = writes('insert')[0].calls.find((c) => c.method === 'insert')!.args[0] as Record<string, unknown>;
    expect(payload).toMatchObject({ budget_id: BUDGET, tooth_index: 0, issued_externally: true });
    expect(payload.financial_transaction_id).toBeUndefined();
    expect(payload.invoice_number).toBe(`EXT-${BUDGET.replace(/-/g, '').slice(0, 8)}-0`);
  });

  it('segunda marcação no mesmo pagamento → mensagem do índice', async () => {
    overrides.single = {
      nfse_documents: {
        data: null,
        error: { code: '23505', message: 'duplicate key value violates unique constraint "nfse_documents_one_active_per_payment"' },
      },
    };
    await expect(
      nfseDocumentsService.markIssuedExternally({ ...baseMark, financial_transaction_id: 'tx-2' }),
    ).rejects.toThrow('Este pagamento já tem uma nota ativa');
  });

  it('upload com sucesso apaga só a marcação antiga do dente, não as por pagamento', async () => {
    await nfseDocumentsService.create({
      invoice_number: '9', issue_date: '2026-11-10', service_value: 1, patient_id: 'p', dentist_id: 'd',
      budget_id: BUDGET, tooth_index: 0, financial_transaction_id: 'tx-1',
    });
    const [del] = writes('delete');
    expect(del.calls).toContainEqual({ method: 'is', args: ['financial_transaction_id', null] });
  });
});

describe('checkbox por pagamento (linhas)', () => {
  const p1 = payment('tx-1', '2026-09-10');
  const p2 = payment('tx-2', '2026-10-10');
  const p3 = payment('tx-3', '2026-11-10');
  const other = payment('tx-9', '2026-10-10', { tooth_index: 1 });

  it('dente com 3 parcelas: 3 checkboxes, marcar a 2ª não marca as outras', () => {
    const rows = paymentsForTooth([p3, other, p1, p2], BUDGET, 0);
    expect(rows.map((p) => p.id)).toEqual(['tx-1', 'tx-2', 'tx-3']);
    const docs = [doc({ id: 'm2', financial_transaction_id: 'tx-2' })];
    expect(rows.map((p) => markStateForPayment(p, docs).kind)).toEqual(['unmarked', 'marked', 'unmarked']);
  });

  it('marcação antiga (sem ft) aparece como registro antigo em todas as parcelas do dente', () => {
    const docs = [doc({ id: 'old', financial_transaction_id: null })];
    const rows = paymentsForTooth([p1, p2, p3], BUDGET, 0);
    expect(rows.map((p) => markStateForPayment(p, docs).kind)).toEqual(['legacy', 'legacy', 'legacy']);
    expect(markStateForPayment(other, docs).kind).toBe('unmarked');
  });

  it('marcação antiga no dente → checkbox por pagamento desabilitado', () => {
    const docs = [doc({ id: 'old', financial_transaction_id: null })];
    for (const p of [p1, p2, p3]) {
      const box = paymentCheckbox(markStateForPayment(p, docs));
      expect(box).toMatchObject({ show: true, checked: true, disabled: true, label: 'NF emitida (registro antigo)' });
    }
    expect(paymentCheckbox(markStateForPayment(p1, [])).disabled).toBe(false);
  });

  it('marcação antiga: parcela depois do corte tem checkbox habilitado e aparece como pendente', () => {
    const docs = [doc({ id: 'old', financial_transaction_id: null })];
    const after = payment('tx-jan', '2027-01-10');
    const state = markStateForPayment(after, docs, '2026-12-01');
    expect(state.kind).toBe('unmarked');
    expect(paymentCheckbox(state)).toMatchObject({ show: true, checked: false, disabled: false, label: 'NF emitida' });
    // no dia do corte já vale só o vínculo por pagamento
    expect(markStateForPayment(payment('tx-cut', '2026-12-01'), docs, '2026-12-01').kind).toBe('unmarked');
  });

  it("parcela antes do corte continua 'registro antigo'", () => {
    const docs = [doc({ id: 'old', financial_transaction_id: null })];
    const state = markStateForPayment(payment('tx-nov', '2026-11-30'), docs, '2026-12-01');
    expect(state.kind).toBe('legacy');
    expect(paymentCheckbox(state).label).toBe('NF emitida (registro antigo)');
  });

  it('nota anexada antiga do dente cobre parcelas antes do corte (como o SQL), não as depois', () => {
    const docs = [doc({ id: 'up', issued_externally: false, financial_transaction_id: null })];
    expect(markStateForPayment(payment('a', '2026-11-30'), docs, '2026-12-01').kind).toBe('note');
    expect(markStateForPayment(payment('b', '2027-01-10'), docs, '2026-12-01').kind).toBe('unmarked');
  });

  it('nota do app ou anexada no pagamento → mostra a nota, sem checkbox', () => {
    const docs = [doc({ id: 'app', issued_externally: false, issuer_id: 'i', status: 'queued', financial_transaction_id: 'tx-1' })];
    expect(markStateForPayment(p1, docs).kind).toBe('note');
    expect(markStateForPayment(p2, docs).kind).toBe('unmarked');
  });

  it('marcação cancelada não conta; depósito de crédito (sem orçamento) tem checkbox próprio', () => {
    expect(markStateForPayment(p1, [doc({ financial_transaction_id: 'tx-1', status: 'canceled' })]).kind).toBe('unmarked');
    const deposit = payment('dep-1', '2026-12-05', {
      category: 'Crédito do Paciente', related_entity_id: null, tooth_index: null,
    });
    expect(markStateForPayment(deposit, [doc({ budget_id: null, tooth_index: null })]).kind).toBe('unmarked');
    expect(markStateForPayment(deposit, [doc({ financial_transaction_id: 'dep-1', budget_id: null, tooth_index: null })]).kind)
      .toBe('marked');
  });
});

// R13 (decisão do usuário, 02/12/2026): pagamento com crédito nunca gera nota
// (a nota sai no depósito). Item pago 100% com crédito não aceita marcação nova;
// marcação que já existe (de quando a nota ia no "uso" do crédito) continua
// visível, marcada como "registro antigo" e desmarcável.
describe('item pago 100% com crédito (R13)', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const k of Object.keys(responses)) delete responses[k];
    delete overrides.single;
    overrides.maybeSingle = { financial_transactions: txRow('2026-11-10') };
  });

  const creditTooth = { paymentMethod: 'credit_balance' };

  it('item pago 100% com crédito não tem checkbox de nota', () => {
    expect(isPaidWithCreditOnly(creditTooth)).toBe(true);
    expect(isPaidWithCreditOnly({ paymentMethod: 'pix' })).toBe(false);
    // sem receita com tooth_index → caminho por item, sem checkbox
    expect(itemMarkMode([], BUDGET, 0)).toBe('per-item');
    expect(creditItemCheckbox(creditItemMark([], BUDGET, 0)).show).toBe(false);
    // receita legada de R$ 0 (PIX coberto pelo crédito): linha sem checkbox
    const zero = payment('tx-0', '2026-11-10', { amount: 0 });
    expect(isCreditOnlyPayment(zero)).toBe(true);
    expect(isCreditOnlyPayment(payment('tx-1', '2026-11-10'))).toBe(false);
    expect(isCreditOnlyPayment(payment('tx-1', '2026-11-10'), creditTooth)).toBe(true);
    expect(paymentCheckbox(markStateForPayment(zero, []), { creditOnly: true }).show).toBe(false);
  });

  it('item pago 100% com crédito sem marcação → sem checkbox', () => {
    // marcação cancelada, de outro dente ou nota de teste não contam
    const docs = [
      doc({ id: 'cx', status: 'canceled' }),
      doc({ id: 'other', tooth_index: 1 }),
      doc({ id: 'tst', environment: 'test', issued_externally: false, issuer_id: 'i', status: 'queued' }),
    ];
    expect(creditItemMark(docs, BUDGET, 0)).toBeUndefined();
    expect(creditItemCheckbox(creditItemMark(docs, BUDGET, 0))).toMatchObject({ show: false });
    const zero = payment('tx-0', '2026-11-10', { amount: 0 });
    expect(paymentCheckbox(markStateForPayment(zero, [doc({ id: 'cx', status: 'canceled', financial_transaction_id: 'tx-0' })]), { creditOnly: true }).show)
      .toBe(false);
  });

  it("item pago 100% com crédito já marcado → checkbox marcado 'registro antigo', desmarcável", () => {
    // marcação antiga do dente (sem pagamento)
    const legacy = doc({ id: 'old', financial_transaction_id: null });
    expect(creditItemMark([legacy], BUDGET, 0)).toBe(legacy);
    expect(creditItemCheckbox(legacy)).toEqual({
      show: true, checked: true, disabled: false, label: 'Nota fiscal emitida (registro antigo)',
    });
    expect(unmarkTarget(legacy)).toEqual({ budgetId: BUDGET, toothIndex: 0 });
    // marcação por pagamento (receita de R$ 0 sem tooth_index, ou gravada com orçamento+dente)
    const perPayment = doc({ id: 'pp', financial_transaction_id: 'tx-0' });
    expect(creditItemMark([perPayment], BUDGET, 0)).toBe(perPayment);
    expect(creditItemCheckbox(perPayment)).toMatchObject({ show: true, checked: true, disabled: false });
    expect(unmarkTarget(perPayment)).toEqual({ financialTransactionId: 'tx-0' });
    // linha da receita de R$ 0 marcada: mesma coisa no caminho por pagamento
    const zero = payment('tx-0', '2026-11-10', { amount: 0 });
    expect(paymentCheckbox(markStateForPayment(zero, [perPayment]), { creditOnly: true })).toEqual({
      show: true, checked: true, disabled: false, label: 'NF emitida (registro antigo)',
    });
    // coberta pela marcação antiga do dente: continua visível (desmarca pelo dente)
    expect(paymentCheckbox(markStateForPayment(zero, [legacy]), { creditOnly: true })).toMatchObject({
      show: true, checked: true, label: 'NF emitida (registro antigo)',
    });
  });

  it('desmarcar marcação existente em item pago com crédito funciona e o checkbox some', async () => {
    const legacy = doc({ id: 'old', financial_transaction_id: null });
    const perPayment = doc({ id: 'pp', financial_transaction_id: 'tx-0' });

    // por pagamento
    responses.nfse_documents = [{ id: 'pp' }];
    const t1 = unmarkTarget(perPayment);
    expect('financialTransactionId' in t1).toBe(true);
    await nfseDocumentsService.unmarkIssuedExternally((t1 as { financialTransactionId: string }).financialTransactionId);
    expect(eqArgs(writes('delete')[0])).toContainEqual(['financial_transaction_id', 'tx-0']);
    expect(creditItemCheckbox(creditItemMark([], BUDGET, 0)).show).toBe(false);
    const zero = payment('tx-0', '2026-11-10', { amount: 0 });
    expect(paymentCheckbox(markStateForPayment(zero, []), { creditOnly: true }).show).toBe(false);

    // antiga (orçamento + dente)
    queries.length = 0;
    const t2 = unmarkTarget(legacy) as { budgetId: string; toothIndex: number };
    await nfseDocumentsService.unmarkLegacyIssuedExternally(t2.budgetId, t2.toothIndex);
    const [del] = writes('delete');
    expect(eqArgs(del)).toContainEqual(['budget_id', BUDGET]);
    expect(eqArgs(del)).toContainEqual(['tooth_index', 0]);
    expect(creditItemCheckbox(creditItemMark([], BUDGET, 0)).show).toBe(false);

    // marcar uma nova continua impossível: sem marcação não há checkbox
    expect(creditItemCheckbox(undefined)).toMatchObject({ show: false, checked: false });
  });
});

// R14 + extensão (decisão do usuário, 02/12/2026): item SEM receita — pago 100%
// com crédito ou com desconto total — não recebe nota: sem checkbox nem
// "Anexar nota fiscal" novos. Anexo/marcação que já existem ficam visíveis
// como registro antigo e removíveis.
describe('item sem receita (crédito ou desconto total)', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const k of Object.keys(responses)) delete responses[k];
    delete overrides.single;
    overrides.maybeSingle = {};
  });

  const creditTooth = { paymentMethod: 'credit_balance', financialBreakdown: { grossAmount: 0, creditUsed: 500 } };
  const discountTooth = { paymentMethod: 'cash', financialBreakdown: { grossAmount: 0, discountAmount: 500, creditUsed: 0 } };
  const attached = (extra: Partial<NfseDocument> = {}) =>
    doc({ id: 'up', issued_externally: false, issuer_id: null, invoice_number: '123', ...extra });

  it('itemHasNoIncome: crédito total ou parte em dinheiro <= 0', () => {
    expect(itemHasNoIncome(creditTooth)).toBe(true);
    expect(itemHasNoIncome(discountTooth)).toBe(true);
    expect(itemHasNoIncome({ paymentMethod: 'pix', financialBreakdown: { grossAmount: 0.004 } })).toBe(true);
    expect(itemHasNoIncome({ paymentMethod: 'pix', financialBreakdown: { grossAmount: 300, creditUsed: 200 } })).toBe(false);
    // registro antigo sem breakdown: não dá para afirmar que não houve receita
    expect(itemHasNoIncome({ paymentMethod: 'pix' })).toBe(false);
  });

  it('item 100% crédito sem anexo → sem botão Anexar', () => {
    expect(itemHasNoIncome(creditTooth)).toBe(true);
    expect(noIncomeAttachState([], BUDGET, 0)).toEqual({ showAttachButton: false, attachment: undefined, removable: false });
    // marcação externa não é anexo
    expect(noIncomeAttachState([doc({ id: 'mk' })], BUDGET, 0).attachment).toBeUndefined();
  });

  it('item 100% crédito com anexo antigo → anexo visível e removível', async () => {
    const up = attached();
    const st = noIncomeAttachState([up], BUDGET, 0);
    expect(st).toEqual({ showAttachButton: false, attachment: up, removable: true });
    // remover usa o caminho de sempre (só nota manual, issuer_id IS NULL)
    overrides.single = { nfse_documents: { data: { xml_url: null, pdf_url: null }, error: null } };
    responses.nfse_documents = [{ id: 'up' }];
    await nfseDocumentsService.delete(st.attachment!.id);
    const del = writes('delete')[0];
    expect(eqArgs(del)).toContainEqual(['id', 'up']);
    expect(del.calls).toContainEqual({ method: 'is', args: ['issuer_id', null] });
    // depois de removido: nada aparece e continua sem botão Anexar
    expect(noIncomeAttachState([], BUDGET, 0)).toMatchObject({ showAttachButton: false, attachment: undefined });
    // nota do app (issuer_id): visível, mas não removível por aqui
    expect(noIncomeAttachState([attached({ issuer_id: 'i' })], BUDGET, 0)).toMatchObject({ removable: false });
    expect(noIncomeAttachState([attached({ issuer_id: 'i' })], BUDGET, 0).attachment).toBeDefined();
  });

  it('item 100% desconto → sem checkbox nem Anexar', () => {
    expect(itemHasNoIncome(discountTooth)).toBe(true);
    expect(creditItemCheckbox(creditItemMark([], BUDGET, 0)).show).toBe(false);
    expect(noIncomeAttachState([], BUDGET, 0).showAttachButton).toBe(false);
    // linha de receita do dente (legado) também não aceita marcação nova
    expect(isCreditOnlyPayment(payment('tx-1', '2026-11-10'), discountTooth)).toBe(true);
    // marcação antiga no item de desconto total continua visível e desmarcável
    expect(creditItemCheckbox(creditItemMark([doc({ id: 'old' })], BUDGET, 0)))
      .toMatchObject({ show: true, checked: true, disabled: false });
  });
});

describe('paymentEmitButton (emitir pela ficha do paciente, a partir do corte)', () => {
  const ok = { canEmitHere: true, cutoff: '2026-12-03', paymentDate: '2026-12-03' };
  const unmarked = { kind: 'unmarked' } as const;

  it('pagamento do dia do corte em diante, sem nota nem marcação → mostra Emitir', () => {
    expect(paymentEmitButton(unmarked, ok)).toBe(true);
    expect(paymentEmitButton(unmarked, { ...ok, paymentDate: '2026-12-20' })).toBe(true);
  });
  it('antes do corte, sem corte, ou sem poder emitir aqui (produção desligada/papel) → não mostra', () => {
    expect(paymentEmitButton(unmarked, { ...ok, paymentDate: '2026-12-02' })).toBe(false);
    expect(paymentEmitButton(unmarked, { ...ok, cutoff: null })).toBe(false);
    expect(paymentEmitButton(unmarked, { ...ok, canEmitHere: false })).toBe(false);
  });
  it('já tem nota, marcação ou registro antigo, ou foi pago só com crédito → não mostra', () => {
    expect(paymentEmitButton({ kind: 'note', doc: {} as never }, ok)).toBe(false);
    expect(paymentEmitButton({ kind: 'marked', doc: {} as never }, ok)).toBe(false);
    expect(paymentEmitButton({ kind: 'legacy', doc: {} as never }, ok)).toBe(false);
    expect(paymentEmitButton(unmarked, { ...ok, creditOnly: true })).toBe(false);
  });
});
