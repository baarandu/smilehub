import { describe, it, expect, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

vi.mock('@/services/nfseIssuers', () => ({
  nfseIssuersService: {
    verify: vi.fn().mockRejectedValue(new Error('x')),
    emitTest: vi.fn().mockRejectedValue(new Error('x')),
    cancelTest: vi.fn().mockRejectedValue(new Error('x')),
  },
}));

vi.mock('@/services/nfseDocuments', () => ({
  nfseDocumentsService: {
    preview: vi.fn().mockRejectedValue(new Error('x')),
    emit: vi.fn().mockRejectedValue(new Error('x')),
    recover: vi.fn().mockRejectedValue(new Error('x')),
    cancelAppNote: vi.fn().mockRejectedValue(new Error('x')),
    withdraw: vi.fn().mockRejectedValue(new Error('x')),
    confirmPortalCancel: vi.fn().mockRejectedValue(new Error('x')),
  },
}));

import {
  useCancelAppNfse, useConfirmPortalCancelNfse, useEmitNfse, useRecoverNfse, useWithdrawNfse,
} from '@/hooks/useNfseDocuments';
import { useCancelNfseTest, useEmitNfseTest, useVerifyNfseIssuer } from '@/hooks/useNfseIssuer';

describe('mutações de NFS-e não disparam o toast global "Erro inesperado"', () => {
  it.each([
    ['verify', () => useVerifyNfseIssuer('c1'), 'i1'],
    ['emit', () => useEmitNfseTest('c1'), {}],
    ['cancel', () => useCancelNfseTest('c1'), { documentId: 'd', justificativa: 'j'.repeat(15) }],
    ['emit (pagamento)', () => useEmitNfse(), { financial_transaction_id: 'f', competence: '2026-12-01' }],
    ['recover', () => useRecoverNfse(), 'd'],
    ['cancelAppNote', () => useCancelAppNfse(), { documentId: 'd', justificativa: 'j' }],
    ['withdraw', () => useWithdrawNfse(), 'd'],
    ['confirmPortalCancel', () => useConfirmPortalCancelNfse(), 'd'],
  ] as const)('%s: erro tratado pela tela, sem onError global', async (_n, hook, arg) => {
    const globalOnError = vi.fn();
    const qc = new QueryClient({ defaultOptions: { mutations: { onError: globalOnError } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const { result } = renderHook(hook, { wrapper });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (result.current.mutateAsync as (a: any) => Promise<unknown>)(arg).catch(() => {});
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(globalOnError).not.toHaveBeenCalled();
  });
});
