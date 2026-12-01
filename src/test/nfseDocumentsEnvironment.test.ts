import { describe, it, expect, vi, beforeEach } from 'vitest';

// Nota de teste (environment='test', produção restrita) nunca pode aparecer
// para o contador nem tirar um pagamento de "sem NFS-e". Todo leitor de
// nfse_documents no service precisa filtrar environment='production'.

type Call = { method: string; args: unknown[] };
type Query = { table: string; calls: Call[] };

const { queries, mockFrom, mockRpc, responses } = vi.hoisted(() => {
  const queries: Query[] = [];
  const responses: Record<string, unknown> = {};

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
      'gt', 'lt', 'or', 'order', 'limit',
    ]) {
      builder[m] = chain(m);
    }
    builder.maybeSingle = () => {
      query.calls.push({ method: 'maybeSingle', args: [] });
      return Promise.resolve({ data: null, error: null });
    };
    builder.single = () => {
      query.calls.push({ method: 'single', args: [] });
      return Promise.resolve({ data: { id: 'new' }, error: null });
    };
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(result()).then(resolve, reject);
    return builder;
  };

  const mockRpc = () => Promise.resolve({ data: [], error: null });
  return { queries, mockFrom, mockRpc, responses };
});

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: mockFrom,
    rpc: mockRpc,
    storage: { from: () => ({ download: () => Promise.resolve({ data: null, error: null }) }) },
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
});
