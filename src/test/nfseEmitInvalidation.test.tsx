import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

vi.mock('@/services/nfseDocuments', () => ({
  nfseDocumentsService: { emit: vi.fn().mockResolvedValue({ outcome: 'issued', documentId: 'd1' }) },
}));

import { useEmitNfse } from '@/hooks/useNfseDocuments';

describe('após emitir', () => {
  it('invalida a prévia em cache e as listas (sem NFS-e, mês, notas do app, alerta)', async () => {
    const qc = new QueryClient();
    const keys = [
      ['nfse', 'preview', 'ft1'],
      ['nfse', 'payments-without', 2026, 12],
      ['nfse', 'month', 2026, 12],
      ['nfse', 'app-month', 'test', 2026, 12],
      ['nfse', 'payment-notes', 'test', 'ft1'],
      ['nfse', 'needing-action', 'test'],
    ];
    for (const k of keys) qc.setQueryData(k, { x: 1 });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useEmitNfse(), { wrapper });
    await result.current.mutateAsync({ financial_transaction_id: 'ft1', competence: '2026-12-01' });
    for (const k of keys) expect(qc.getQueryState(k)?.isInvalidated, JSON.stringify(k)).toBe(true);
  });
});
