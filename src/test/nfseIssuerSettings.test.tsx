import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NfseIssuer } from '@/types/nfseIssuer';

let issuer: NfseIssuer | null = null;
let notes: unknown[] = [];
let profile: unknown = null;

// cmdk/radix precisam disto no jsdom
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

vi.mock('@/components/nfse/municipios', async () => {
  const real = await vi.importActual<typeof import('@/components/nfse/municipios')>('@/components/nfse/municipios');
  const list = [['3550308', 'São Paulo', 'SP'], ['3304557', 'Rio de Janeiro', 'RJ'], ['3106200', 'Belo Horizonte', 'MG'], ['3534401', 'Osasco', 'SP']];
  return { ...real, loadMunicipios: vi.fn().mockResolvedValue(list) };
});

vi.mock('@/contexts/ClinicContext', () => ({ useClinic: () => ({ clinicId: 'c1', isAdmin: true }) }));
vi.mock('@/hooks/useClinicFeature', () => ({ useClinicFeature: () => ({ enabled: true, isLoading: false }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/hooks/useNfseIssuer', () => {
  const m = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useNfseIssuer: () => ({ data: issuer, isLoading: false }),
    useSaveNfseIssuer: m, useUploadNfseCertificate: m, useVerifyNfseIssuer: m,
    useEmitNfseTest: m, useCancelNfseTest: m,
    useNfseTestNotes: () => ({ data: notes }),
  };
});
vi.mock('@/services/incomeTaxService', () => ({
  incomeTaxService: { getFiscalProfile: vi.fn(() => Promise.resolve(profile)) },
}));

import { NfseIssuerSettings } from '@/components/nfse/NfseIssuerSettings';

const mk = (over: Partial<NfseIssuer>): NfseIssuer => ({
  id: 'i1', clinic_id: 'c1', kind: 'account', document_type: 'cnpj', document: '12345678000195',
  person_kind: 'pj', holder_cpf: null, legal_name: 'Clínica X', municipal_registration: '123',
  city_ibge_code: '3550308', address_uf: 'SP', tax_regime: 'simples', simples_anexo: 'III',
  special_regime: '0', service_code: '041201', iss_rate: 2, default_description: 'Serviços odontológicos',
  status: 'draft', cert_valid_until: null, cert_subject: null, cert_document: null,
  ...over,
} as unknown as NfseIssuer);

function renderIt() {
  const qc = new QueryClient();
  return render(<QueryClientProvider client={qc}><NfseIssuerSettings /></QueryClientProvider>);
}

beforeEach(() => { issuer = null; notes = []; profile = null; });

describe('NfseIssuerSettings', () => {
  it('emissor draft sem certificado: mostra Enviar certificado e nenhum botão de produção', () => {
    issuer = mk({ status: 'draft' });
    renderIt();
    expect(screen.getByRole('button', { name: /enviar certificado/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /produção/i })).toBeNull();
    expect(screen.getByText(/Emissão em produção será liberada na próxima etapa/)).toBeInTheDocument();
  });

  it('emissor verified: alterar município mostra aviso antes de salvar', async () => {
    issuer = mk({ status: 'verified', cert_valid_until: '2099-01-01T00:00:00Z', city_ibge_code: '3550308' });
    renderIt();
    await screen.findByText('São Paulo');
    expect(screen.queryByText(/nova verificação e nova nota de teste/i)).toBeNull();
    fireEvent.click(screen.getByRole('combobox', { name: /município/i }));
    fireEvent.click(await screen.findByText('Osasco'));
    expect(screen.getByText('Isso exigirá nova verificação e nova nota de teste.')).toBeInTheDocument();
  });

  it('alterar CNPJ com certificado avisa que o certificado será apagado', () => {
    issuer = mk({ status: 'draft', cert_valid_until: '2099-01-01T00:00:00Z' });
    renderIt();
    fireEvent.change(screen.getByLabelText(/^CNPJ$/), { target: { value: '11222333000181' } });
    expect(screen.getByText('Isso apagará o certificado enviado e exigirá novo envio, nova verificação e nova nota de teste.')).toBeInTheDocument();
  });

  it('emissor test_ok: alterar alíquota avisa só nova nota de teste', () => {
    issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z' });
    renderIt();
    fireEvent.change(screen.getByLabelText(/alíquota/i), { target: { value: '3' } });
    expect(screen.getByText(/^Isso exigirá nova nota de teste\.$/)).toBeInTheDocument();
  });

  it('aviso de certificado perto de vencer (< 30 dias)', () => {
    const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
    issuer = mk({ status: 'verified', cert_valid_until: soon, cert_subject: 'CN=X' });
    renderIt();
    expect(screen.getByText(/vence em/i)).toBeInTheDocument();
  });

  it('nota de teste emitida carregada da consulta mostra Cancelar; pending_check não', () => {
    issuer = mk({ status: 'verified', cert_valid_until: '2099-01-01T00:00:00Z' });
    notes = [
      { id: 'n1', status: 'issued', dps_id: 'DPS1', access_key: 'k', created_at: '2026-12-01T10:00:00Z', rejection_code: null },
      { id: 'n2', status: 'pending_check', dps_id: 'DPS2', access_key: null, created_at: '2026-12-01T09:00:00Z', rejection_code: null },
    ];
    renderIt();
    const list = within(screen.getByRole('list', { name: /notas de teste/i }));
    expect(list.getByText(/Emitida/)).toBeInTheDocument();
    expect(list.getByText(/Em verificação/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^cancelar$/i })).toHaveLength(1);
  });

  it('prefill: cidade+UF do perfil fiscal selecionam o município, UF normalizada', async () => {
    profile = { pj_enabled: true, pj_cnpj: '12345678000195', pj_razao_social: 'X', pf_city: ' SAO paulo ', pf_state: ' sp ' };
    renderIt();
    expect(await screen.findByText('São Paulo')).toBeInTheDocument();
    expect(screen.getByText(/Código IBGE: 3550308/)).toBeInTheDocument();
  });

  it('prefill: UF inválida do perfil fica vazia', async () => {
    profile = { pj_enabled: true, pj_cnpj: '12345678000195', pf_city: 'São Paulo', pf_state: 'XX' };
    renderIt();
    await waitFor(() => expect(screen.getByLabelText(/^CNPJ$/)).toHaveValue('12345678000195'));
    expect(screen.queryByText(/Código IBGE:/)).toBeNull();
  });
});
