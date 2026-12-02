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
import { markStateForPayment, paymentsForTooth, type MarkablePayment } from '@/components/patients/nfseMarkRows';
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

describe('marcação externa por pagamento (service)', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const k of Object.keys(responses)) delete responses[k];
    delete overrides.single;
    delete overrides.maybeSingle;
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
