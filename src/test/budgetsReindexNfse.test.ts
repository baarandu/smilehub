import { describe, it, expect, vi } from 'vitest';

type Call = { method: string; args: unknown[] };
const { queries, mockFrom } = vi.hoisted(() => {
  const queries: { table: string; calls: Call[] }[] = [];
  const mockFrom = (table: string) => {
    const q = { table, calls: [] as Call[] };
    queries.push(q);
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'update', 'eq', 'gt', 'is']) {
      b[m] = (...args: unknown[]) => { q.calls.push({ method: m, args }); return b; };
    }
    b.then = (res: (v: unknown) => unknown) => {
      const isSelect = q.calls.some((c) => c.method === 'select');
      return Promise.resolve({ data: isSelect ? [{ id: 'r1', tooth_index: 3, budget_tooth_index: 3 }] : null, error: null }).then(res);
    };
    return b;
  };
  return { queries, mockFrom };
});

vi.mock('@/lib/supabase', () => ({ supabase: { from: mockFrom } }));
vi.mock('@/services/clinicContext', () => ({
  getClinicContext: () => Promise.resolve({ clinicId: 'clinic-1', userId: 'u' }),
}));

import { budgetsService } from '@/services/budgets';

describe('reindexItemRefs e notas do app', () => {
  it('nfse_documents: select e update só com issuer_id IS NULL; outras tabelas sem o filtro', async () => {
    queries.length = 0;
    await budgetsService.reindexItemRefs('b1', 1);
    const hasIsNull = (q: { calls: Call[] }) =>
      q.calls.some((c) => c.method === 'is' && c.args[0] === 'issuer_id' && c.args[1] === null);

    const nfse = queries.filter((q) => q.table === 'nfse_documents');
    expect(nfse).toHaveLength(2); // select + update
    for (const q of nfse) expect(hasIsNull(q), JSON.stringify(q.calls)).toBe(true);
    expect(nfse.some((q) => q.calls.some((c) => c.method === 'update'))).toBe(true);

    for (const q of queries.filter((x) => x.table !== 'nfse_documents')) expect(hasIsNull(q)).toBe(false);
  });
});
