import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NfseIssuer } from '@/types/nfseIssuer';

let issuer: NfseIssuer | null = null;
let notes: unknown[] = [];
let profile: unknown = null;
let prodOn = false;
const emitFn = vi.fn();
const cancelFn = vi.fn();
const verifyFn = vi.fn();
const saveFn = vi.fn();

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
  const mk2 = (fn: () => unknown) => () => ({ mutateAsync: (...a: unknown[]) => (fn() as (...x: unknown[]) => unknown)(...a), isPending: false });
  return {
    useNfseProductionEnabled: () => ({ data: prodOn }),
    useSaveNfseIssuer: mk2(() => saveFn), useVerifyNfseIssuer: mk2(() => verifyFn),
    useEmitNfseTest: mk2(() => emitFn), useCancelNfseTest: mk2(() => cancelFn),
    useNfseIssuer: () => ({ data: issuer, isLoading: false }),
    useUploadNfseCertificate: m,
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
  special_regime: '0', service_code: '041201', iss_rate: 2,
  approx_tax_rate: 4, simples_apuracao: '1', send_patient_as_dest: false, app_emission_start_date: null, default_description: 'Serviços odontológicos',
  status: 'draft', cert_valid_until: null, cert_subject: null, cert_document: null,
  ...over,
} as unknown as NfseIssuer);

function renderIt() {
  const qc = new QueryClient();
  return render(<QueryClientProvider client={qc}><NfseIssuerSettings /></QueryClientProvider>);
}

beforeEach(() => { issuer = null; notes = []; profile = null; prodOn = false; emitFn.mockReset(); cancelFn.mockReset(); verifyFn.mockReset(); saveFn.mockReset(); });

describe('NfseIssuerSettings', () => {
  it('emissor draft sem certificado: mostra Enviar certificado e nenhum botão de produção', () => {
    issuer = mk({ status: 'draft' });
    renderIt();
    expect(screen.getByRole('button', { name: /enviar certificado/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /produção/i })).toBeNull();
    expect(screen.getByText('Emissão com validade fiscal ainda bloqueada')).toBeInTheDocument();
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

  it('inscrição municipal: aviso para preencher só se estiver no CNC NFS-e do município (E0120)', () => {
    issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z' });
    renderIt();
    expect(screen.getByText('Deixe em branco, a menos que a inscrição esteja cadastrada no CNC NFS-e do município. Se a prefeitura não cadastrou, o governo recusa a nota (erro E0120).')).toBeInTheDocument();
  });

  it('emissor test_ok: alterar alíquota avisa só nova nota de teste', () => {
    issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z' });
    renderIt();
    fireEvent.change(screen.getByLabelText(/Alíquota ISS/i), { target: { value: '3' } });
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
  describe('Simples, destinatário e data de corte', () => {
    const saveBtn = () => screen.getByRole('button', { name: /salvar emissor/i });
    const today = () => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    it('campos do Simples só aparecem com regime simples', () => {
      issuer = mk({ tax_regime: 'simples' });
      const { unmount } = renderIt();
      expect(screen.getByLabelText('Alíquota aproximada do Simples (%)')).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: /regime de apuração do simples/i })).toBeInTheDocument();
      expect(screen.getByText('Tudo pelo Simples')).toBeInTheDocument();
      unmount();
      issuer = mk({ tax_regime: 'mei' });
      renderIt();
      expect(screen.queryByLabelText('Alíquota aproximada do Simples (%)')).toBeNull();
      expect(screen.queryByRole('combobox', { name: /regime de apuração do simples/i })).toBeNull();
    });

    it.each(['100', '-1', 'abc'])('alíquota aproximada %s bloqueia salvar', async (v) => {
      issuer = mk({});
      renderIt();
      await screen.findByText('São Paulo');
      expect(saveBtn()).not.toBeDisabled();
      fireEvent.change(screen.getByLabelText('Alíquota aproximada do Simples (%)'), { target: { value: v } });
      expect(saveBtn()).toBeDisabled();
    });

    it('alíquota 99,99 é aceita', async () => {
      issuer = mk({});
      renderIt();
      await screen.findByText('São Paulo');
      fireEvent.change(screen.getByLabelText('Alíquota aproximada do Simples (%)'), { target: { value: '99,99' } });
      expect(saveBtn()).not.toBeDisabled();
    });

    it('switch de destinatário vem desligado com o texto de privacidade', () => {
      issuer = mk({});
      renderIt();
      const sw = screen.getByRole('switch', { name: /Enviar o paciente como destinatário quando ele não for quem pagou/ });
      expect(sw).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByText('Só ligue se o contador orientar. O CPF do paciente (ex.: filho menor) passa a aparecer na nota.')).toBeInTheDocument();
    });

    it('test_ok: alterar alíquota aproximada ou destinatário exige nova nota de teste; data de corte não', () => {
      issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z' });
      renderIt();
      fireEvent.change(screen.getByLabelText('Emitir pelo sistema a partir de'), { target: { value: '2099-01-01' } });
      expect(screen.queryByText(/nova nota de teste/i)).toBeNull();
      fireEvent.click(screen.getByRole('switch'));
      expect(screen.getByText('Isso exigirá nova nota de teste.')).toBeInTheDocument();
    });

    it('alíquota aproximada (muda todo mês com o DAS) não rebaixa: sem aviso em test_ok nem em produção', () => {
      for (const status of ['test_ok', 'production']) {
        issuer = mk({ status, cert_valid_until: '2099-01-01T00:00:00Z' });
        const { unmount } = renderIt();
        fireEvent.change(screen.getByLabelText('Alíquota aproximada do Simples (%)'), { target: { value: '5' } });
        expect(screen.queryByText(/nova nota de teste|sai de produção/i)).toBeNull();
        unmount();
      }
    });

    it('produção: outro dado da nota (alíquota de ISS) avisa que o emissor sai de produção', () => {
      issuer = mk({ status: 'production', cert_valid_until: '2099-01-01T00:00:00Z' });
      renderIt();
      fireEvent.change(screen.getByLabelText(/Alíquota ISS/i), { target: { value: '3' } });
      expect(screen.getByText('Isso tira o emissor de produção até uma nova nota de teste e nova liberação.')).toBeInTheDocument();
    });

    it('data de corte: ajuda com o alerta de pagamentos antigos', () => {
      issuer = mk({});
      renderIt();
      expect(screen.getByText(/Nunca uma data no passado: pagamentos antigos já marcados podem voltar como pendentes e gerar nota em dobro\./)).toBeInTheDocument();
      expect(screen.getByText(/Use a data em que a clínica começa a emitir pelo sistema \(o dia da virada ou depois\)\./)).toBeInTheDocument();
      expect(screen.getByText('Pagamentos anteriores ficam como emitidos fora do sistema')).toBeInTheDocument();
    });

    it('data de corte no passado sem data anterior bloqueia salvar; hoje e futuro passam', async () => {
      issuer = mk({ app_emission_start_date: null });
      renderIt();
      await screen.findByText('São Paulo');
      const input = screen.getByLabelText('Emitir pelo sistema a partir de');
      fireEvent.change(input, { target: { value: '2020-01-01' } });
      expect(saveBtn()).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent(/anterior a hoje/i);
      fireEvent.change(input, { target: { value: today() } });
      expect(saveBtn()).not.toBeDisabled();
      fireEvent.change(input, { target: { value: '2099-01-01' } });
      expect(saveBtn()).not.toBeDisabled();
    });

    it('data de corte já salva (mesmo no passado) pode ser mantida', async () => {
      issuer = mk({ app_emission_start_date: '2026-11-01' });
      renderIt();
      await screen.findByText('São Paulo');
      expect(screen.getByLabelText('Emitir pelo sistema a partir de')).toHaveValue('2026-11-01');
      expect(saveBtn()).not.toBeDisabled();
    });

    it('produção ligada → campo data de corte só leitura com o aviso', async () => {
      prodOn = true;
      issuer = mk({ status: 'production', cert_valid_until: '2099-01-01T00:00:00Z', app_emission_start_date: '2026-11-01' });
      renderIt();
      await screen.findByText('São Paulo');
      const input = screen.getByLabelText('Emitir pelo sistema a partir de');
      expect(input).toHaveAttribute('readonly');
      expect(screen.getByText('Data de corte travada após a liberação da produção. Alterações só pelo suporte (SQL), com a consulta prévia.')).toBeInTheDocument();
      expect(saveBtn()).not.toBeDisabled();
    });

    it('mudar data de corte para o passado bloqueia salvar', async () => {
      issuer = mk({ app_emission_start_date: '2099-01-01' });
      renderIt();
      await screen.findByText('São Paulo');
      fireEvent.change(screen.getByLabelText('Emitir pelo sistema a partir de'), { target: { value: '2020-01-01' } });
      expect(saveBtn()).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Emitir pelo sistema a partir de'), { target: { value: '2099-01-01' } });
      expect(saveBtn()).not.toBeDisabled();
    });

    it('corte vazio continua editável mesmo com a chave global ligada', async () => {
      prodOn = true;
      issuer = mk({ status: 'production', cert_valid_until: '2099-01-01T00:00:00Z', app_emission_start_date: null });
      renderIt();
      await screen.findByText('São Paulo');
      const input = screen.getByLabelText('Emitir pelo sistema a partir de');
      expect(input).not.toHaveAttribute('readonly');
      fireEvent.change(input, { target: { value: '2020-01-01' } });
      expect(saveBtn()).toBeDisabled();
      fireEvent.change(input, { target: { value: '2099-01-01' } });
      expect(saveBtn()).not.toBeDisabled();
    });

    it('chave global ligada, emissor fora de produção com corte definido: segue editável (só futuro)', async () => {
      prodOn = true;
      issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z', app_emission_start_date: '2099-01-01' });
      renderIt();
      await screen.findByText('São Paulo');
      expect(screen.getByLabelText('Emitir pelo sistema a partir de')).not.toHaveAttribute('readonly');
    });

    it('salvar só a data de corte não rebaixa o status (simples_apuracao NULL preservado)', async () => {
      issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z', simples_apuracao: null });
      saveFn.mockResolvedValue({});
      renderIt();
      await screen.findByText('São Paulo');
      fireEvent.change(screen.getByLabelText('Emitir pelo sistema a partir de'), { target: { value: '2099-01-01' } });
      expect(screen.queryByText(/nova nota de teste/i)).toBeNull();
      fireEvent.click(saveBtn());
      await waitFor(() => expect(saveFn).toHaveBeenCalled());
      const payload = saveFn.mock.calls[0][0];
      expect(payload.simples_apuracao).toBeNull();
      expect(payload.app_emission_start_date).toBe('2099-01-01');
    });

    it('alterar a apuração mostra o aviso de nova nota de teste', async () => {
      issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z', simples_apuracao: '1' });
      renderIt();
      await screen.findByText('São Paulo');
      const trigger = screen.getByRole('combobox', { name: /regime de apuração do simples/i });
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'ISS fora do Simples' }));
      expect(screen.getByText('Isso exigirá nova nota de teste.')).toBeInTheDocument();
    });

    it('apuração NULL: escolher explicitamente um valor avisa e envia o valor', async () => {
      issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z', simples_apuracao: null });
      saveFn.mockResolvedValue({});
      renderIt();
      await screen.findByText('São Paulo');
      fireEvent.keyDown(screen.getByRole('combobox', { name: /regime de apuração do simples/i }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'Tudo fora do Simples' }));
      expect(screen.getByText('Isso exigirá nova nota de teste.')).toBeInTheDocument();
      fireEvent.click(saveBtn());
      await waitFor(() => expect(saveFn).toHaveBeenCalled());
      expect(saveFn.mock.calls[0][0].simples_apuracao).toBe('3');
    });

    it('chave de produção desligada: aviso fixo e nenhum botão de liberar produção', () => {
      issuer = mk({ status: 'test_ok', cert_valid_until: '2099-01-01T00:00:00Z' });
      renderIt();
      expect(screen.getByText('Emissão com validade fiscal ainda bloqueada')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /liberar|produção/i })).toBeNull();
    });
  });

  describe('notas de teste: resultado normalizado (R8)', () => {
    const fillAndEmit = async () => {
      issuer = mk({ status: 'verified', cert_valid_until: '2099-01-01T00:00:00Z' });
      renderIt();
      fireEvent.change(screen.getByLabelText('CPF do tomador'), { target: { value: '52998224725' } });
      fireEvent.change(screen.getByLabelText('Nome do tomador'), { target: { value: 'Equipe' } });
      fireEvent.click(screen.getByRole('button', { name: /emitir nota de teste/i }));
      return screen.findByRole('status');
    };

    it('nota de teste na fila mostra mensagem da fila, nunca "emitida"', async () => {
      emitFn.mockResolvedValue({ document_id: 'd1', status: 'queued', outcome: 'queued' });
      const msg = await fillAndEmit();
      expect(msg).toHaveTextContent(/Nota na fila/);
      expect(msg.textContent).not.toMatch(/emitida/i);
    });

    it('nota de teste pending_check mostra "Aguardando resposta do governo"', async () => {
      emitFn.mockResolvedValue({ document_id: 'd1', status: 'pending_check', outcome: 'pending_check' });
      const msg = await fillAndEmit();
      expect(msg).toHaveTextContent('Aguardando resposta do governo');
      expect(msg.textContent).not.toMatch(/emitida/i);
    });

    it('nota de teste issued mostra emitida', async () => {
      emitFn.mockResolvedValue({ document_id: 'd1', status: 'issued', outcome: 'issued' });
      expect(await fillAndEmit()).toHaveTextContent('Nota de teste emitida (sem validade fiscal).');
    });

    it('nota de teste processing não é "emitida"', async () => {
      emitFn.mockResolvedValue({ document_id: 'd1', status: 'processing', outcome: 'processing' });
      const msg = await fillAndEmit();
      expect(msg.textContent).not.toMatch(/emitida/i);
    });

    it('cancelamento de teste não confirmado mostra "Cancelamento em verificação", nunca "cancelada"', async () => {
      issuer = mk({ status: 'verified', cert_valid_until: '2099-01-01T00:00:00Z' });
      notes = [{ id: 'n1', status: 'issued', dps_id: 'DPS1', access_key: 'k', created_at: '2026-12-01T10:00:00Z', rejection_code: null }];
      cancelFn.mockResolvedValue({ status: 'unconfirmed', outcome: 'unconfirmed' });
      renderIt();
      fireEvent.click(screen.getByRole('button', { name: /^cancelar$/i }));
      fireEvent.change(screen.getByLabelText(/Justificativa do cancelamento/), { target: { value: 'Teste de cancelamento do emissor' } });
      fireEvent.click(screen.getByRole('button', { name: /confirmar cancelamento/i }));
      const msg = await screen.findByRole('status');
      expect(msg).toHaveTextContent('Cancelamento em verificação');
      expect(msg.textContent).not.toMatch(/cancelada/i);
    });

    it('cancelamento confirmado mostra cancelada', async () => {
      issuer = mk({ status: 'verified', cert_valid_until: '2099-01-01T00:00:00Z' });
      notes = [{ id: 'n1', status: 'issued', dps_id: 'DPS1', access_key: 'k', created_at: '2026-12-01T10:00:00Z', rejection_code: null }];
      cancelFn.mockResolvedValue({ status: 'canceled', outcome: 'canceled' });
      renderIt();
      fireEvent.click(screen.getByRole('button', { name: /^cancelar$/i }));
      fireEvent.change(screen.getByLabelText(/Justificativa do cancelamento/), { target: { value: 'Teste de cancelamento do emissor' } });
      fireEvent.click(screen.getByRole('button', { name: /confirmar cancelamento/i }));
      expect(await screen.findByRole('status')).toHaveTextContent('Nota de teste cancelada.');
    });
  });
});
