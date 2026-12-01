import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NfseIssuer } from '@/types/nfseIssuer';

let issuer: NfseIssuer | null = null;

vi.mock('@/contexts/ClinicContext', () => ({ useClinic: () => ({ clinicId: 'c1', isAdmin: true }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/hooks/useNfseIssuer', () => {
  const m = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useNfseIssuer: () => ({ data: issuer, isLoading: false }),
    useSaveNfseIssuer: m, useUploadNfseCertificate: m, useVerifyNfseIssuer: m,
    useEmitNfseTest: m, useCancelNfseTest: m,
  };
});
vi.mock('@/services/incomeTaxService', () => ({
  incomeTaxService: { getFiscalProfile: vi.fn().mockResolvedValue(null) },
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

beforeEach(() => { issuer = null; });

describe('NfseIssuerSettings', () => {
  it('emissor draft sem certificado: mostra Enviar certificado e nenhum botão de produção', () => {
    issuer = mk({ status: 'draft' });
    renderIt();
    expect(screen.getByRole('button', { name: /enviar certificado/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /produção/i })).toBeNull();
    expect(screen.getByText(/Emissão em produção será liberada na próxima etapa/)).toBeInTheDocument();
  });

  it('emissor verified: alterar município mostra aviso antes de salvar', () => {
    issuer = mk({ status: 'verified', cert_valid_until: '2099-01-01T00:00:00Z' });
    renderIt();
    expect(screen.queryByText(/nova verificação e nova nota de teste/i)).toBeNull();
    fireEvent.change(screen.getByLabelText(/código ibge/i), { target: { value: '3304557' } });
    expect(screen.getByText(/Isso exigirá nova verificação e nova nota de teste/)).toBeInTheDocument();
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

  it('código IBGE inválido bloqueia o salvar', () => {
    issuer = mk({ status: 'draft' });
    renderIt();
    fireEvent.change(screen.getByLabelText(/código ibge/i), { target: { value: '123' } });
    expect(screen.getByText(/7 dígitos/i, { selector: '[role="alert"]' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /salvar/i })).toBeDisabled();
  });
});
