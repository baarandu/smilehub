import { describe, it, expect, vi, beforeEach } from 'vitest';

// Nota de teste (environment='test', produção restrita) nunca pode aparecer
// para o contador nem tirar um pagamento de "sem NFS-e". Todo leitor de
// nfse_documents no service precisa filtrar environment='production'.

type Call = { method: string; args: unknown[] };
type Query = { table: string; calls: Call[] };

const { queries, mockFrom, mockRpc, responses, overrides } = vi.hoisted(() => {
  const queries: Query[] = [];
  const responses: Record<string, unknown> = {};
  // Resultados específicos por tabela para single/maybeSingle (padrão: null / {id:'new'}).
  const overrides: { single?: Record<string, unknown>; maybeSingle?: Record<string, unknown> } = {};

  const mockFrom = (table: string) => {
    const query: Query = { table, calls: [] };
    queries.push(query);
    const result = () => ({ data: responses[table] ?? null, error: null });
    const builder: Record<string, unknown> = {};
    const chain = (method: string) =>
      (...args: unknown[]) => {
        query.calls.push({ method, args });
        return builder;
      };
    for (const m of [
      'select', 'insert', 'update', 'delete', 'eq', 'neq', 'in', 'gte', 'lte',
      'gt', 'lt', 'or', 'order', 'limit', 'is',
    ]) {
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
      Promise.resolve(result()).then(resolve, reject);
    return builder;
  };

  const mockRpc = () => Promise.resolve({ data: [], error: null });
  return { queries, mockFrom, mockRpc, responses, overrides };
});

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: mockFrom,
    rpc: mockRpc,
    storage: {
      from: () => ({
        download: () => Promise.resolve({ data: null, error: null }),
        remove: () => Promise.resolve({ data: null, error: null }),
        upload: () => Promise.resolve({ data: null, error: null }),
      }),
    },
  },
}));

vi.mock('@/services/clinicContext', () => ({
  getClinicContext: () => Promise.resolve({ clinicId: 'clinic-1', userId: 'user-1' }),
}));

import { nfseDocumentsService } from '@/services/nfseDocuments';

function nfseReads(): Query[] {
  return queries.filter(
    (q) =>
      q.table === 'nfse_documents' &&
      q.calls.some((c) => c.method === 'select') &&
      !q.calls.some((c) => ['insert', 'update', 'delete'].includes(c.method)),
  );
}

function filtersProduction(q: Query): boolean {
  return q.calls.some(
    (c) => c.method === 'eq' && c.args[0] === 'environment' && c.args[1] === 'production',
  );
}

function expectAllReadsFiltered() {
  const reads = nfseReads();
  expect(reads.length).toBeGreaterThan(0);
  for (const q of reads) {
    expect(filtersProduction(q), JSON.stringify(q.calls)).toBe(true);
  }
}

describe('nfseDocumentsService — só notas de produção', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const k of Object.keys(responses)) delete responses[k];
    delete overrides.single;
    delete overrides.maybeSingle;
  });

  it('listByMonth filtra environment=production', async () => {
    responses.nfse_documents = [];
    await nfseDocumentsService.listByMonth(2026, 11);
    expectAllReadsFiltered();
  });

  it('listByPatient filtra environment=production', async () => {
    responses.nfse_documents = [];
    await nfseDocumentsService.listByPatient('patient-1');
    expectAllReadsFiltered();
  });

  it('listByTransaction filtra environment=production', async () => {
    responses.nfse_documents = [];
    await nfseDocumentsService.listByTransaction('tx-1');
    expectAllReadsFiltered();
  });

  it('downloadMonthlyBundle filtra environment=production', async () => {
    responses.nfse_documents = [];
    await expect(nfseDocumentsService.downloadMonthlyBundle(2026, 11)).rejects.toThrow(
      'Nenhuma nota encontrada',
    );
    expectAllReadsFiltered();
  });

  it('getUnlinkedPaymentsByPatient só considera notas de produção como vínculo', async () => {
    responses.financial_transactions = [
      { id: 'tx-1', date: '2026-11-10', amount: 100, patient_id: 'p', dentist_id: null, description: 'x' },
    ];
    responses.nfse_documents = [];
    const result = await nfseDocumentsService.getUnlinkedPaymentsByPatient('p');
    expect(result).toHaveLength(1);
    expectAllReadsFiltered();
  });

  it('markIssuedExternally ignora notas de teste ao checar nota existente', async () => {
    await nfseDocumentsService.markIssuedExternally({
      patient_id: 'p',
      budget_id: '11111111-2222-3333-4444-555555555555',
      tooth_index: 0,
      issue_date: '2026-11-10',
      service_value: 100,
      dentist_id: 'd',
    } as any);
    expect(nfseReads()).toHaveLength(2);
    expectAllReadsFiltered();
  });

  const inStatuses = (q: Query) =>
    q.calls.find((c) => c.method === 'in' && c.args[0] === 'status')?.args[1] as string[] | undefined;

  it('existência (sem NFS-e) usa status issued/substituted em produção, não neq canceled', async () => {
    responses.financial_transactions = [
      { id: 'tx-1', date: '2026-11-10', amount: 100, patient_id: 'p', dentist_id: null, description: 'x' },
    ];
    responses.nfse_documents = [];
    await nfseDocumentsService.getUnlinkedPaymentsByPatient('p');
    const [q] = nfseReads();
    expect(inStatuses(q)).toEqual(['issued', 'substituted']);
    expect(filtersProduction(q)).toBe(true);
    expect(q.calls.some((c) => c.method === 'neq')).toBe(false);
  });

  it('markIssuedExternally checa existência com issued/substituted em produção', async () => {
    await nfseDocumentsService.markIssuedExternally({
      patient_id: 'p', budget_id: '11111111-2222-3333-4444-555555555555', tooth_index: 0,
      issue_date: '2026-11-10', service_value: 100, dentist_id: 'd',
    } as any);
    for (const q of nfseReads()) {
      expect(inStatuses(q)).toEqual(['issued', 'substituted']);
      expect(filtersProduction(q)).toBe(true);
    }
  });

  it('listByMonth, listByPatient e o pacote mensal só pedem notas issued/canceled/substituted', async () => {
    responses.nfse_documents = [];
    await nfseDocumentsService.listByMonth(2026, 11);
    await nfseDocumentsService.listByPatient('p');
    await expect(nfseDocumentsService.downloadMonthlyBundle(2026, 11)).rejects.toThrow();
    const reads = nfseReads();
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const q of reads) expect(inStatuses(q)).toEqual(['issued', 'canceled', 'substituted']);
  });

  it('delete e updateStatus recusam nota do app (issuer_id preenchido) sem tocar no banco', async () => {
    overrides.maybeSingle = { nfse_documents: { issuer_id: 'issuer-1' } };
    await expect(nfseDocumentsService.delete('doc-1')).rejects.toThrow('emitidas pelo sistema');
    await expect(nfseDocumentsService.updateStatus('doc-1', 'canceled')).rejects.toThrow('emitidas pelo sistema');
    const writes = queries.filter((q) => q.calls.some((c) => ['update', 'delete'].includes(c.method)));
    expect(writes).toHaveLength(0);
  });

  it('delete e updateStatus de nota manual filtram issuer_id IS NULL na própria escrita', async () => {
    await nfseDocumentsService.delete('doc-1');
    await nfseDocumentsService.updateStatus('doc-2', 'canceled');
    const writes = queries.filter((q) => q.calls.some((c) => ['update', 'delete'].includes(c.method)));
    expect(writes).toHaveLength(2);
    for (const q of writes) {
      expect(q.calls.some((c) => c.method === 'is' && c.args[0] === 'issuer_id' && c.args[1] === null)).toBe(true);
    }
  });

  it('upload no pagamento que já tem nota ativa (23505 do índice) → mensagem com o número', async () => {
    overrides.single = {
      nfse_documents: {
        data: null,
        error: { code: '23505', message: 'duplicate key value violates unique constraint "nfse_documents_one_active_per_payment"' },
      },
    };
    overrides.maybeSingle = { nfse_documents: { invoice_number: '123' } };
    await expect(
      nfseDocumentsService.create({
        invoice_number: '999', issue_date: '2026-11-10', service_value: 100,
        patient_id: 'p', financial_transaction_id: 'tx-1', dentist_id: 'd',
      }),
    ).rejects.toThrow('Este pagamento já tem uma nota ativa (nº 123) ou está em emissão.');
  });

  it('23505 de outro índice (número repetido) continua sendo o erro original', async () => {
    const original = { code: '23505', message: 'duplicate key value violates unique constraint "nfse_documents_clinic_number_key"' };
    overrides.single = { nfse_documents: { data: null, error: original } };
    await expect(
      nfseDocumentsService.create({
        invoice_number: '999', issue_date: '2026-11-10', service_value: 100, patient_id: 'p', dentist_id: 'd',
      }),
    ).rejects.toBe(original);
  });
});
