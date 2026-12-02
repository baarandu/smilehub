import { describe, it, expect, vi, beforeEach } from 'vitest';

// Banco em memória: filtros eq/in/is, select/single/maybeSingle e registro de
// toda escrita (update/delete/insert) e de toda chamada rpc.
type Row = Record<string, unknown>;
const { db, writes, rpcCalls, rpcResult, mockFrom, mockRpc } = vi.hoisted(() => {
  const db: Record<string, Row[]> = {};
  const writes: { table: string; op: string }[] = [];
  const rpcCalls: { fn: string; args: unknown }[] = [];
  const rpcResult: { error: { message: string } | null; writeError: { message: string } | null } = { error: null, writeError: null };
  const mockFrom = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let mode: 'select' | 'write' = 'select';
    let single: 'one' | 'maybe' | null = null;
    const b: Record<string, unknown> = {};
    b.select = () => b;
    for (const op of ['update', 'delete', 'insert', 'upsert']) {
      b[op] = () => { mode = 'write'; writes.push({ table, op }); return b; };
    }
    b.eq = (c: string, v: unknown) => { filters.push((r) => r[c] === v); return b; };
    b.in = (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return b; };
    b.is = (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return b; };
    b.order = () => b;
    b.single = () => { single = 'one'; return b; };
    b.maybeSingle = () => { single = 'maybe'; return b; };
    b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
      if (mode === 'write') return Promise.resolve({ data: null, error: rpcResult.writeError }).then(res, rej);
      const rows = (db[table] || []).filter((r) => filters.every((f) => f(r)));
      if (single === 'one') {
        return Promise.resolve(rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: 'not single' } }).then(res, rej);
      }
      if (single === 'maybe') return Promise.resolve({ data: rows[0] ?? null, error: null }).then(res, rej);
      return Promise.resolve({ data: rows, error: null, count: rows.length }).then(res, rej);
    };
    return b;
  };
  const mockRpc = (fn: string, args: unknown) => {
    rpcCalls.push({ fn, args });
    return Promise.resolve({ data: rpcResult.error ? null : 1, error: rpcResult.error });
  };
  return { db, writes, rpcCalls, rpcResult, mockFrom, mockRpc };
});

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: mockFrom,
    rpc: mockRpc,
    auth: { getUser: () => Promise.resolve({ data: { user: { id: 'u1' } } }) },
  },
}));
vi.mock('@/services/clinicContext', () => ({
  getClinicContext: () => Promise.resolve({ clinicId: 'c1', userId: 'u1' }),
  getClinicContextWithRole: () => Promise.resolve({ clinicId: 'c1', userId: 'u1', roles: ['admin'] }),
  getClinicContextSafe: () => Promise.resolve({ clinicId: 'c1', userId: 'u1' }),
}));

import {
  checkPaymentsNfse, isNfseActiveNoteError, NfseActiveNoteError, nfseDeleteErrorMessage, NFSE_PATIENT_DELETE_MESSAGE,
  PaymentDeleteRefusedError, DELETE_INCOMPLETE_MESSAGE,
} from '@/services/nfsePaymentGuard';
import { financialService } from '@/services/financial';
import { budgetsService } from '@/services/budgets';
import { deletePatient } from '@/services/patients';

const parcel = (id: string, i: number, extra: Row = {}): Row => ({
  id, clinic_id: 'c1', type: 'income', date: `2026-0${i}-10`, amount: 100, patient_id: 'p1',
  related_entity_id: 'b1', tooth_index: 0, payment_method: 'credit',
  description: `Aparelho Ortodôntico (Crédito) - Dente 11 (${i}/3)`, ...extra,
});
const appNote = (ft: string, environment: string, status: string, n = '123'): Row => ({
  id: `n-${ft}-${status}`, clinic_id: 'c1', financial_transaction_id: ft, budget_id: null, tooth_index: null,
  invoice_number: n, status, environment, issuer_id: 'iss1', issued_externally: false,
});
const extMark = (extra: Row): Row => ({
  id: `m-${Math.random()}`, clinic_id: 'c1', financial_transaction_id: null, budget_id: null, tooth_index: null,
  invoice_number: 'EXT', status: 'issued', environment: 'production', issuer_id: null, issued_externally: true, ...extra,
});

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k];
  db.financial_transactions = [parcel('t1', 1), parcel('t2', 2), parcel('t3', 3)];
  db.nfse_documents = [];
  db.payment_receivables = [];
  writes.length = 0;
  rpcCalls.length = 0;
  rpcResult.error = null;
  rpcResult.writeError = null;
});

describe('exclusão de receita com NFS-e', () => {
  it('grupo de 3 parcelas com nota do app na 2ª → lança antes de qualquer update/delete', async () => {
    db.nfse_documents.push(appNote('t2', 'production', 'issued', '4567'));
    const p = financialService.deleteIncomeAndRevertBudget('t1', 'delete');
    await expect(p).rejects.toBeInstanceOf(NfseActiveNoteError);
    await expect(p).rejects.toThrow('Este pagamento tem NFS-e nº 4567 emitida pelo sistema. Cancele a nota antes de excluir.');
    expect(writes).toEqual([]); // nada em budgets/budget_items/orthodontic_cases/payment_receivables/financial_transactions
    expect(rpcCalls).toEqual([]);
  });

  it('grupo sem nota → uma chamada só ao servidor (delete_income_group), nenhuma escrita pelo front', async () => {
    await financialService.deleteIncomeAndRevertBudget('t2', 'pause');
    expect(rpcCalls).toEqual([{ fn: 'delete_income_group', args: { p_transaction_id: 't2', p_ortho_action: 'pause' } }]);
    expect(writes).toEqual([]);
  });

  it('nota de teste issued não bloqueia; pending_check de teste bloqueia', async () => {
    db.nfse_documents.push(appNote('t1', 'test', 'issued'));
    expect((await checkPaymentsNfse(['t1', 't2', 't3'])).blocking).toEqual([]);
    db.nfse_documents.push(appNote('t3', 'test', 'pending_check', '99'));
    expect((await checkPaymentsNfse(['t1', 't2', 't3'])).blocking)
      .toEqual([{ transactionId: 't3', invoiceNumber: '99', status: 'pending_check' }]);
  });

  it('nota de produção cancelada/rejeitada não bloqueia; em fila bloqueia', async () => {
    db.nfse_documents.push(appNote('t1', 'production', 'canceled'), appNote('t2', 'production', 'rejected'));
    expect((await checkPaymentsNfse(['t1', 't2'])).blocking).toEqual([]);
    db.nfse_documents.push(appNote('t2', 'production', 'queued', '7'));
    expect((await checkPaymentsNfse(['t1', 't2'])).blocking.map((b) => b.transactionId)).toEqual(['t2']);
  });

  it('marcação externa por orçamento+dente → externalWarnings, não bloqueia', async () => {
    db.nfse_documents.push(extMark({ budget_id: 'b1', tooth_index: 0 }));
    const r = await checkPaymentsNfse(['t1', 't2', 't3']);
    expect(r.blocking).toEqual([]);
    expect(r.externalWarnings.map((w) => w.transactionId).sort()).toEqual(['t1', 't2', 't3']);
  });

  it('marcação externa por pagamento avisa só aquele pagamento; outro dente não avisa; cancelada não avisa', async () => {
    db.nfse_documents.push(
      extMark({ financial_transaction_id: 't2', budget_id: 'b1', tooth_index: 0 }),
      extMark({ budget_id: 'b1', tooth_index: 5 }),
      extMark({ budget_id: 'b1', tooth_index: 0, status: 'canceled' }),
    );
    const r = await checkPaymentsNfse(['t1', 't2', 't3']);
    expect(r.blocking).toEqual([]);
    expect(r.externalWarnings).toEqual([{ transactionId: 't2' }]);
  });
});

describe('exclusão definitiva de orçamento com NFS-e', () => {
  it('hardDelete de orçamento com receita com nota do app → lança antes de apagar receitas', async () => {
    db.nfse_documents.push(appNote('t3', 'production', 'issued', '88'));
    await expect(budgetsService.hardDelete('b1')).rejects.toThrow('NFS-e nº 88');
    expect(writes).toEqual([]);
    expect(rpcCalls).toEqual([]);
  });

  it('sem nota → só hard_delete_budget no servidor; sem permissão vira a mensagem de antes', async () => {
    await budgetsService.hardDelete('b1');
    expect(rpcCalls).toEqual([{ fn: 'hard_delete_budget', args: { p_budget_id: 'b1' } }]);
    expect(writes).toEqual([]);

    rpcResult.error = { message: 'BUDGET_NOT_DELETED: orçamento não encontrado ou sem permissão' };
    await expect(budgetsService.hardDelete('b1'))
      .rejects.toThrow('Não foi possível excluir o orçamento. Verifique se você tem permissão.');
  });
});

describe('erro do banco NFSE_ACTIVE_NOTE', () => {
  const dbError = { message: 'NFSE_ACTIVE_NOTE: pagamento com NFS-e emitida pelo sistema; cancele a nota antes', code: 'P0001' };

  it('erro do trigger NFSE_ACTIVE_NOTE vira mensagem amigável', async () => {
    // corrida: a nota nasceu depois da checagem prévia — o servidor barra
    rpcResult.error = dbError;
    const p = financialService.deleteIncomeAndRevertBudget('t1');
    await expect(p).rejects.toBeInstanceOf(NfseActiveNoteError);
    await expect(p).rejects.toThrow('Este pagamento tem NFS-e emitida pelo sistema. Cancele a nota antes de excluir.');
    await expect(budgetsService.hardDelete('b1')).rejects.toBeInstanceOf(NfseActiveNoteError);

    expect(isNfseActiveNoteError(dbError)).toBe(true);
    expect(isNfseActiveNoteError(new Error('outro erro'))).toBe(false);
    expect(nfseDeleteErrorMessage(dbError, 'Erro ao excluir receita'))
      .toBe('Este pagamento tem NFS-e emitida pelo sistema. Cancele a nota antes de excluir.');
    expect(nfseDeleteErrorMessage(new Error('x'), 'Erro ao excluir receita')).toBe('Erro ao excluir receita');
  });

  it('exclusão de recorrência/lançamento barrada → mensagem amigável (instrução única, nada parcial)', async () => {
    rpcResult.writeError = dbError;
    await expect(financialService.deleteRecurrence('r1')).rejects.toBeInstanceOf(NfseActiveNoteError);
    await expect(financialService.deleteTransaction('t1')).rejects.toBeInstanceOf(NfseActiveNoteError);
    expect(writes.filter((w) => w.table === 'financial_transactions')).toHaveLength(2);
  });

  it('sem permissão (RLS apagou 0 linhas) → servidor recusa tudo e a tela explica; nada parcial no front', async () => {
    rpcResult.error = { message: 'NFSE_DELETE_INCOMPLETE: 0 de 3 pagamentos excluídos (sem permissão?); nada foi alterado' };
    const p = financialService.deleteIncomeAndRevertBudget('t1', 'pause');
    await expect(p).rejects.toBeInstanceOf(PaymentDeleteRefusedError);
    await expect(p).rejects.toThrow(DELETE_INCOMPLETE_MESSAGE);
    await expect(budgetsService.hardDelete('b1')).rejects.toThrow(DELETE_INCOMPLETE_MESSAGE);
    expect(writes).toEqual([]);
    expect(nfseDeleteErrorMessage(rpcResult.error, 'Erro ao excluir receita')).toBe(DELETE_INCOMPLETE_MESSAGE);
  });

  it('caso orto sem permissão e orçamento fora da lixeira viram mensagens próprias', async () => {
    rpcResult.error = { message: 'ORTHO_CASE_NOT_CHANGED: sem permissão para alterar o caso ortodôntico; nada foi alterado' };
    await expect(financialService.deleteIncomeAndRevertBudget('t1', 'delete')).rejects.toThrow(/Manter o caso/);
    rpcResult.error = { message: 'BUDGET_NOT_IN_TRASH: mova o orçamento para a lixeira antes de excluir definitivamente' };
    await expect(budgetsService.hardDelete('b1')).rejects.toThrow(/lixeira/);
  });

  it('exclusão de paciente barrada → mensagem dos 5 anos', async () => {
    rpcResult.error = dbError;
    const p = deletePatient('p1');
    await expect(p).rejects.toThrow('Não é possível excluir: há notas fiscais emitidas que precisam ser mantidas por lei (5 anos).');
    await p.catch((e) => expect(nfseDeleteErrorMessage(e, 'Erro ao excluir paciente')).toBe(NFSE_PATIENT_DELETE_MESSAGE));
  });
});
