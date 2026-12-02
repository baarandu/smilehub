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
  const overrides: {
    single?: Record<string, unknown>;
    maybeSingle?: Record<string, unknown>;
    maybeSingleError?: Record<string, unknown>;
  } = {};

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
      return Promise.resolve({
        data: overrides.maybeSingle?.[table] ?? null,
        error: overrides.maybeSingleError?.[table] ?? null,
      });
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

  const mockRpc = (fn: string) => Promise.resolve({ data: responses[`rpc:${fn}`] ?? [], error: null });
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

import { nfseDocumentsService, isNfseEligibleIncome, hasNfseAmount } from '@/services/nfseDocuments';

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
    delete overrides.maybeSingleError;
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
    overrides.maybeSingle = { financial_transactions: { date: '2026-11-10', related_entity_id: null, tooth_index: null, dentist_id: null } };
    await nfseDocumentsService.markIssuedExternally({
      financial_transaction_id: 'tx-1',
      patient_id: 'p',
      budget_id: '11111111-2222-3333-4444-555555555555',
      tooth_index: 0,
      issue_date: '2026-11-10',
      service_value: 100,
      dentist_id: 'd',
    });
    // por pagamento (marcação e nota anexada) + notas do dente (vínculo amplo, sem corte)
    expect(nfseReads()).toHaveLength(3);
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
    overrides.maybeSingle = { financial_transactions: { date: '2026-11-10', related_entity_id: null, tooth_index: null, dentist_id: null } };
    await nfseDocumentsService.markIssuedExternally({
      financial_transaction_id: 'tx-1',
      patient_id: 'p', budget_id: '11111111-2222-3333-4444-555555555555', tooth_index: 0,
      issue_date: '2026-11-10', service_value: 100, dentist_id: 'd',
    });
    for (const q of nfseReads()) {
      expect(inStatuses(q)).toEqual(['issued', 'substituted']);
      expect(filtersProduction(q)).toBe(true);
    }
  });

  const row = (status: string, extra: Record<string, unknown> = {}) => ({
    id: status, status, invoice_number: `N-${status}`, issue_date: '2026-11-10', service_value: 10,
    dentist_id: null, patient: null, xml_url: null, pdf_url: null, ...extra,
  });

  it('listByMonth devolve notas na fila/verificando', async () => {
    responses.nfse_documents = [row('queued'), row('pending_check'), row('rejected'), row('issued')];
    const docs = await nfseDocumentsService.listByMonth(2026, 11);
    expect(docs.map((d) => d.status)).toEqual(['queued', 'pending_check', 'rejected', 'issued']);
    expect(nfseReads().every((q) => !inStatuses(q))).toBe(true);
    await nfseDocumentsService.listByPatient('p');
    expect(nfseReads().every((q) => !inStatuses(q))).toBe(true);
  });

  it('ZIP e totais ignoram queued/pending_check/rejected/withdrawn', async () => {
    responses.nfse_documents = ['queued', 'pending_check', 'processing', 'rejected', 'withdrawn', 'issued', 'canceled']
      .map((s) => row(s));
    const blob = await nfseDocumentsService.downloadMonthlyBundle(2026, 11);
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(blob);
    const names = Object.keys(zip.files);
    const csv = await zip.file(names.find((n) => n.endsWith('.csv'))!)!.async('string');
    const summary = await zip.file(names.find((n) => n.endsWith('_resumo.txt'))!)!.async('string');
    expect(csv).toContain('N-issued');
    for (const s of ['queued', 'pending_check', 'processing', 'rejected', 'withdrawn', 'canceled']) {
      expect(csv, s).not.toContain(`N-${s}`);
    }
    expect(summary).toContain('Total de notas no periodo: 2');
    expect(summary).toContain('Notas emitidas: 1');
  });

  it('upload com 23505 de nota ativa não apaga a marcação externa', async () => {
    overrides.single = {
      nfse_documents: { data: null, error: { code: '23505', message: 'violates "nfse_documents_one_active_per_payment"' } },
    };
    await expect(
      nfseDocumentsService.create({
        invoice_number: '9', issue_date: '2026-11-10', service_value: 1, patient_id: 'p', dentist_id: 'd',
        budget_id: 'b1', tooth_index: 0, financial_transaction_id: 'tx-1',
      }),
    ).rejects.toThrow('já tem uma nota ativa');
    expect(queries.some((q) => q.calls.some((c) => c.method === 'delete'))).toBe(false);
  });

  it('upload com sucesso apaga a marcação externa só depois do insert', async () => {
    await nfseDocumentsService.create({
      invoice_number: '9', issue_date: '2026-11-10', service_value: 1, patient_id: 'p', dentist_id: 'd',
      budget_id: 'b1', tooth_index: 0,
    });
    const idx = (m: string) => queries.findIndex((q) => q.calls.some((c) => c.method === m));
    expect(idx('insert')).toBeGreaterThanOrEqual(0);
    expect(idx('delete')).toBeGreaterThan(idx('insert'));
  });

  it('pré-checagem com erro de leitura falha fechada, sem escrever', async () => {
    overrides.maybeSingle = { nfse_documents: undefined };
    overrides.maybeSingleError = { nfse_documents: { message: 'boom' } };
    await expect(nfseDocumentsService.updateStatus('doc-1', 'canceled')).rejects.toMatchObject({ message: 'boom' });
    expect(queries.some((q) => q.calls.some((c) => ['update', 'delete'].includes(c.method)))).toBe(false);
  });

  it('escrita que afeta 0 linhas lança em vez de reportar sucesso', async () => {
    responses.nfse_documents = [];
    await expect(nfseDocumentsService.updateStatus('doc-1', 'canceled')).rejects.toThrow('Nenhuma nota foi alterada');
    await expect(nfseDocumentsService.delete('doc-1')).rejects.toThrow('Nenhuma nota foi alterada');
  });

  it('delete e updateStatus recusam nota do app (issuer_id preenchido) sem tocar no banco', async () => {
    overrides.maybeSingle = { nfse_documents: { issuer_id: 'issuer-1' } };
    await expect(nfseDocumentsService.delete('doc-1')).rejects.toThrow('emitidas pelo sistema');
    await expect(nfseDocumentsService.updateStatus('doc-1', 'canceled')).rejects.toThrow('emitidas pelo sistema');
    const writes = queries.filter((q) => q.calls.some((c) => ['update', 'delete'].includes(c.method)));
    expect(writes).toHaveLength(0);
  });

  it('delete e updateStatus de nota manual filtram issuer_id IS NULL na própria escrita', async () => {
    responses.nfse_documents = [{ id: 'x' }];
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

// Task 7c (decisão de 02/12/2026): a nota do crédito do paciente sai no DEPÓSITO,
// a partir da data de corte do emissor da clínica. Antes do corte, ou sem
// emissor/corte, o depósito fica fora (mesma regra de get_payments_without_nfse).
describe('crédito do paciente — depósito entra só a partir do corte', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const k of Object.keys(responses)) delete responses[k];
    delete overrides.single;
    delete overrides.maybeSingle;
    delete overrides.maybeSingleError;
  });

  it('isNfseEligibleIncome: depósito só com data >= corte; demais receitas sempre', () => {
    const credit = (date: string | null) => ({ category: 'Crédito do Paciente', date });
    expect(isNfseEligibleIncome(credit('2026-12-01'), '2026-12-01')).toBe(true);
    expect(isNfseEligibleIncome(credit('2026-12-05'), '2026-12-01')).toBe(true);
    expect(isNfseEligibleIncome(credit('2026-11-30'), '2026-12-01')).toBe(false);
    expect(isNfseEligibleIncome(credit('2026-12-05'), null)).toBe(false);
    expect(isNfseEligibleIncome(credit(null), '2026-12-01')).toBe(false);
    expect(isNfseEligibleIncome({ category: 'Tratamento', date: '2020-01-01' }, null)).toBe(true);
    expect(isNfseEligibleIncome({ category: null, date: '2020-01-01' }, '2026-12-01')).toBe(true);
  });

  const txs = () => [
    { id: 'credit-after', date: '2026-12-05', amount: 300, patient_id: 'p', dentist_id: null, description: 'Crédito', category: 'Crédito do Paciente' },
    { id: 'credit-before', date: '2026-11-20', amount: 200, patient_id: 'p', dentist_id: null, description: 'Crédito', category: 'Crédito do Paciente' },
    { id: 'treat', date: '2026-11-10', amount: 100, patient_id: 'p', dentist_id: null, description: 'x', category: 'Tratamento' },
  ];

  it('getUnlinkedPaymentsByPatient inclui depósito após o corte e exclui antes', async () => {
    responses.financial_transactions = txs();
    responses.nfse_documents = [];
    overrides.maybeSingle = { nfse_issuers: { app_emission_start_date: '2026-12-01' } };
    const result = await nfseDocumentsService.getUnlinkedPaymentsByPatient('p');
    expect(result.map((r) => r.transaction_id)).toEqual(['credit-after', 'treat']);
    const issuerQ = queries.find((q) => q.table === 'nfse_issuers')!;
    expect(issuerQ.calls).toEqual(expect.arrayContaining([
      { method: 'eq', args: ['clinic_id', 'clinic-1'] },
      { method: 'eq', args: ['kind', 'account'] },
    ]));
  });

  it('getUnlinkedPaymentsByPatient sem emissor, sem corte ou com erro: nenhum depósito', async () => {
    for (const setup of [
      () => { overrides.maybeSingle = { nfse_issuers: null }; },
      () => { overrides.maybeSingle = { nfse_issuers: { app_emission_start_date: null } }; },
      () => {
        overrides.maybeSingle = { nfse_issuers: { app_emission_start_date: '2026-12-01' } };
        overrides.maybeSingleError = { nfse_issuers: { message: 'boom' } };
      },
    ]) {
      delete overrides.maybeSingle;
      delete overrides.maybeSingleError;
      responses.financial_transactions = txs();
      responses.nfse_documents = [];
      setup();
      const result = await nfseDocumentsService.getUnlinkedPaymentsByPatient('p');
      expect(result.map((r) => r.transaction_id)).toEqual(['treat']);
    }
  });
});

// Task 7d (decisão de 02/12/2026): receita de valor zero (ou negativo) nunca é
// pendência nem vira nota (mesma regra de get_payments_without_nfse).
describe('receita de valor zero fora das pendências do front', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const k of Object.keys(responses)) delete responses[k];
    delete overrides.single;
    delete overrides.maybeSingle;
    delete overrides.maybeSingleError;
  });

  it('hasNfseAmount: só valor > 0', () => {
    expect(hasNfseAmount({ amount: 0.01 })).toBe(true);
    expect(hasNfseAmount({ amount: '250.00' })).toBe(true);
    expect(hasNfseAmount({ amount: 0 })).toBe(false);
    expect(hasNfseAmount({ amount: '0' })).toBe(false);
    expect(hasNfseAmount({ amount: -5 })).toBe(false);
    expect(hasNfseAmount({ amount: null })).toBe(false);
  });

  it('getPaymentsWithoutNfse também descarta valor <= 0 (antes da migration em prod)', async () => {
    responses['rpc:get_payments_without_nfse'] = [
      { transaction_id: 'zero', amount: 0 },
      { transaction_id: 'ok', amount: 120 },
      { transaction_id: 'neg', amount: -3 },
    ];
    const result = await nfseDocumentsService.getPaymentsWithoutNfse(2026, 11);
    expect(result.map((r) => r.transaction_id)).toEqual(['ok']);
  });

  it('getUnlinkedPaymentsByPatient exclui receita de valor <= 0', async () => {
    responses.financial_transactions = [
      { id: 'zero', date: '2026-11-12', amount: 0, patient_id: 'p', dentist_id: null, description: 'Canal (PIX) - 11', category: 'Tratamento' },
      { id: 'neg', date: '2026-11-11', amount: -1, patient_id: 'p', dentist_id: null, description: 'x', category: 'Tratamento' },
      { id: 'cent', date: '2026-11-10', amount: '0.01', patient_id: 'p', dentist_id: null, description: 'x', category: 'Tratamento' },
    ];
    responses.nfse_documents = [];
    overrides.maybeSingle = { nfse_issuers: { app_emission_start_date: '2026-12-01' } };
    const result = await nfseDocumentsService.getUnlinkedPaymentsByPatient('p');
    expect(result.map((r) => r.transaction_id)).toEqual(['cent']);
  });
});
