import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Recurso NFS-e liberado por clínica: a seção "Emissão de NFS-e" só aparece
// quando clinic_features tem a flag 'nfse' para a clínica ativa.

const { calls, state } = vi.hoisted(() => ({
  calls: [] as { table: string; method: string; args: unknown[] }[],
  state: { result: { data: null as unknown, error: null as unknown }, pending: false },
}));

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      for (const m of ['select', 'eq']) {
        b[m] = (...args: unknown[]) => { calls.push({ table, method: m, args }); return b; };
      }
      b.maybeSingle = () => {
        calls.push({ table, method: 'maybeSingle', args: [] });
        return state.pending ? new Promise(() => {}) : Promise.resolve(state.result);
      };
      return b;
    },
  },
}));

const issuerHook = vi.fn(() => ({ data: null, isLoading: false }));
vi.mock('@/contexts/ClinicContext', () => ({ useClinic: () => ({ clinicId: 'c1', isAdmin: true }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/nfse/municipios', async () => {
  const real = await vi.importActual<typeof import('@/components/nfse/municipios')>('@/components/nfse/municipios');
  return { ...real, loadMunicipios: vi.fn().mockResolvedValue([]) };
});
vi.mock('@/hooks/useNfseIssuer', () => {
  const m = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useNfseIssuer: (...a: unknown[]) => issuerHook(...(a as [])),
    useSaveNfseIssuer: m, useUploadNfseCertificate: m, useVerifyNfseIssuer: m,
    useEmitNfseTest: m, useCancelNfseTest: m,
    useNfseTestNotes: () => ({ data: [] }),
    useNfseProductionEnabled: () => ({ data: false }),
  };
});
vi.mock('@/services/incomeTaxService', () => ({
  incomeTaxService: { getFiscalProfile: vi.fn(() => Promise.resolve(null)) },
}));

import { clinicFeaturesService } from '@/services/clinicFeatures';
import { NfseIssuerSettings } from '@/components/nfse/NfseIssuerSettings';

function renderIt() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><NfseIssuerSettings /></QueryClientProvider>);
}

beforeEach(() => {
  calls.length = 0;
  state.result = { data: null, error: null };
  state.pending = false;
  issuerHook.mockClear();
});

describe('clinicFeaturesService.has', () => {
  it('consulta clinic_features pela clínica e recurso; true só com linha', async () => {
    state.result = { data: { feature: 'nfse' }, error: null };
    expect(await clinicFeaturesService.has('c1', 'nfse')).toBe(true);
    expect(calls.every((c) => c.table === 'clinic_features')).toBe(true);
    expect(calls).toContainEqual({ table: 'clinic_features', method: 'eq', args: ['clinic_id', 'c1'] });
    expect(calls).toContainEqual({ table: 'clinic_features', method: 'eq', args: ['feature', 'nfse'] });

    state.result = { data: null, error: null };
    expect(await clinicFeaturesService.has('c1', 'nfse')).toBe(false);
  });

  it('erro na consulta é propagado (não vira "liberado")', async () => {
    state.result = { data: null, error: { message: 'boom' } };
    await expect(clinicFeaturesService.has('c1', 'nfse')).rejects.toBeTruthy();
  });
});

describe('NfseIssuerSettings — recurso por clínica', () => {
  it('sem a flag: a seção não aparece e o emissor nem é consultado', async () => {
    renderIt();
    await waitFor(() => expect(calls.some((c) => c.method === 'maybeSingle')).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/Emissão de NFS-e/i)).toBeNull();
    expect(issuerHook).not.toHaveBeenCalled();
  });

  it('enquanto carrega a flag: não renderiza', async () => {
    state.pending = true;
    renderIt();
    await waitFor(() => expect(calls.some((c) => c.method === 'maybeSingle')).toBe(true));
    expect(screen.queryByText(/Emissão de NFS-e/i)).toBeNull();
    expect(issuerHook).not.toHaveBeenCalled();
  });

  it('erro ao ler a flag: não renderiza', async () => {
    state.result = { data: null, error: { message: 'boom' } };
    renderIt();
    await waitFor(() => expect(calls.some((c) => c.method === 'maybeSingle')).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/Emissão de NFS-e/i)).toBeNull();
  });

  it('com a flag: a seção aparece', async () => {
    state.result = { data: { feature: 'nfse' }, error: null };
    renderIt();
    expect((await screen.findAllByText(/Emissão de NFS-e/i)).length).toBeGreaterThan(0);
    expect(issuerHook).toHaveBeenCalledWith('c1');
  });
});
