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

import { useCancelNfseTest, useEmitNfseTest, useVerifyNfseIssuer } from '@/hooks/useNfseIssuer';

describe('mutações de NFS-e não disparam o toast global "Erro inesperado"', () => {
  it.each([
    ['verify', () => useVerifyNfseIssuer('c1'), 'i1'],
    ['emit', () => useEmitNfseTest('c1'), {}],
    ['cancel', () => useCancelNfseTest('c1'), { documentId: 'd', justificativa: 'j'.repeat(15) }],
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
