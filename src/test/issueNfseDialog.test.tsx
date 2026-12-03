import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { NfsePreview } from '@/types/nfseDocument';
import { NfseFunctionError } from '@/services/nfseIssuers';

let preview: NfsePreview | undefined;
let previewError: unknown = null;
const emitFn = vi.fn();

vi.mock('@/hooks/useNfseDocuments', () => ({
  useNfsePreview: () => ({ data: preview, isLoading: false, error: previewError }),
  useEmitNfse: () => ({ mutateAsync: (...a: unknown[]) => emitFn(...a), isPending: false }),
}));

import { IssueNfseDialog } from '@/components/nfse/IssueNfseDialog';

const base = (over: Partial<NfsePreview> = {}): NfsePreview => ({
  environment: 'test', blocks: [], amount: 350, competence_default: '2026-11-01',
  description_default: 'Serviços odontológicos (teste)', taker: null,
  candidate: { docType: 'cpf', doc: '', name: '' }, dest: null, source: null, problems: [], taker_required: true,
  ...over,
});

const prod = (over: Partial<NfsePreview> = {}) => base({
  environment: 'production', taker_required: false, description_default: 'Limpeza',
  taker: { docType: 'cpf', doc: '11144477735', name: 'Joana Mãe' },
  candidate: { docType: 'cpf', doc: '11144477735', name: 'Joana Mãe' }, source: 'payer',
  ...over,
});

const renderIt = () => render(<IssueNfseDialog transactionId="ft1" open onClose={() => {}} />);
const confirmBtn = () => screen.queryByRole('button', { name: /confirmar e emitir/i });
const fillTaker = (doc = '52998224725', name = 'Ana da Equipe') => {
  fireEvent.change(screen.getByLabelText(/cpf ou cnpj do tomador/i), { target: { value: doc } });
  fireEvent.change(screen.getByLabelText(/nome do tomador/i), { target: { value: name } });
};

beforeEach(() => { preview = undefined; previewError = null; emitFn.mockReset(); });

describe('IssueNfseDialog', () => {
  it('teste: tomador vazio e aviso', () => {
    preview = base();
    renderIt();
    expect(screen.getByText('Nota de teste — sem validade fiscal')).toBeInTheDocument();
    expect(screen.getByText('Nota de teste: digite o CPF e o nome de alguém da equipe que concordou. Não use dados do paciente.')).toBeInTheDocument();
    expect(screen.getByLabelText(/cpf ou cnpj do tomador/i)).toHaveValue('');
    expect(screen.getByLabelText(/nome do tomador/i)).toHaveValue('');
    expect(confirmBtn()).toBeDisabled();
  });

  it('teste: mesmo se o preview trouxesse candidato, não pré-preenche', () => {
    preview = base({ candidate: { docType: 'cpf', doc: '11144477735', name: 'Paciente' } });
    renderIt();
    expect(screen.getByLabelText(/cpf ou cnpj do tomador/i)).toHaveValue('');
  });

  it('produção: tomador preenchido automaticamente', () => {
    preview = prod();
    renderIt();
    expect(screen.queryByText(/Nota de teste/)).toBeNull();
    expect(screen.getByLabelText(/cpf ou cnpj do tomador/i)).toHaveValue('11144477735');
    expect(screen.getByLabelText(/nome do tomador/i)).toHaveValue('Joana Mãe');
    fireEvent.change(screen.getByLabelText(/nome do tomador/i), { target: { value: 'Joana M. Silva' } });
    expect(screen.getByLabelText(/nome do tomador/i)).toHaveValue('Joana M. Silva');
    expect(confirmBtn()).toBeEnabled();
  });

  it('teste: descrição só leitura e não é enviada; tomador digitado vai no emit', async () => {
    preview = base();
    emitFn.mockResolvedValue({ outcome: 'issued', documentId: 'd1' });
    renderIt();
    expect(screen.getAllByText('Serviços odontológicos (teste)').length).toBeGreaterThan(0); // campo + quadro de conferência
    expect(screen.queryByLabelText(/descrição/i)).toBeNull();
    fillTaker();
    fireEvent.click(confirmBtn()!);
    await waitFor(() => expect(emitFn).toHaveBeenCalled());
    expect(emitFn.mock.calls[0][0]).toEqual({
      financial_transaction_id: 'ft1', competence: '2026-11-01',
      taker: { docType: 'cpf', doc: '52998224725', name: 'Ana da Equipe' },
    });
  });

  it('produção: descrição editável e enviada', async () => {
    preview = prod();
    emitFn.mockResolvedValue({ outcome: 'issued', documentId: 'd1' });
    renderIt();
    fireEvent.change(screen.getByLabelText(/descrição/i), { target: { value: 'Limpeza e profilaxia' } });
    fireEvent.click(confirmBtn()!);
    await waitFor(() => expect(emitFn).toHaveBeenCalled());
    expect(emitFn.mock.calls[0][0].description).toBe('Limpeza e profilaxia');
  });

  it('preview com external_note: sem botão de confirmar e com o texto da marcação externa', () => {
    preview = base({ blocks: ['external_note'] });
    renderIt();
    expect(confirmBtn()).toBeNull();
    expect(screen.getByText('Já marcada como emitida fora do sistema')).toBeInTheDocument();
  });

  it.each([
    ['before_cutoff', /anterior à data de corte/],
    ['cutoff_not_set', /Defina a data de corte/],
    ['invalid_amount', /valor deste pagamento é inválido/],
    ['payment_date_missing', /sem data/],
    ['not_income', /não é uma receita/],
    ['active_note', /já tem uma nota ativa/],
  ])('bloqueio %s: motivo em PT e sem confirmar', (code, text) => {
    preview = base({ blocks: [code] });
    renderIt();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(confirmBtn()).toBeNull();
  });

  it('destinatário só aparece se veio no preview', () => {
    preview = base();
    const { unmount } = renderIt();
    expect(screen.queryByText(/Destinatário/)).toBeNull();
    unmount();
    preview = prod({ dest: { cpf: '52998224725', name: 'Pedro Filho' } });
    renderIt();
    expect(screen.getByText(/Destinatário/)).toBeInTheDocument();
    expect(screen.getByText(/Pedro Filho/)).toBeInTheDocument();
  });

  it('produção com destinatário: aviso dest_unsupported_in_production e confirmar desabilitado', () => {
    preview = prod({ dest: { cpf: '52998224725', name: 'Pedro Filho' } });
    renderIt();
    expect(screen.getByText(/Em produção ainda não dá para enviar o destinatário/)).toBeInTheDocument();
    expect(confirmBtn()).toBeDisabled();
  });

  it('produção com destinatário e dest_supported=false (chave desligada): continua bloqueado', () => {
    preview = prod({ dest: { cpf: '52998224725', name: 'Pedro Filho' }, dest_supported: false });
    renderIt();
    expect(screen.getByText(/Em produção ainda não dá para enviar o destinatário/)).toBeInTheDocument();
    expect(confirmBtn()).toBeDisabled();
  });

  it('produção com destinatário e dest_supported=true (leiaute novo ligado): sem bloqueio, destinatário aparece', () => {
    preview = prod({ dest: { cpf: '52998224725', name: 'Pedro Filho' }, dest_supported: true });
    renderIt();
    expect(screen.queryByText(/Em produção ainda não dá para enviar o destinatário/)).toBeNull();
    expect(screen.getByText(/Destinatário/)).toBeInTheDocument();
    expect(confirmBtn()).toBeEnabled();
  });

  it.each([
    ['queued', 'O sistema do governo está fora do ar — a nota foi para a fila e será enviada sozinha'],
    ['pending_check', 'Aguardando resposta do governo'],
    ['issued', 'Nota emitida'],
  ] as const)('resultado %s', async (outcome, text) => {
    preview = prod();
    emitFn.mockResolvedValue({ outcome, documentId: 'd1' });
    renderIt();
    fireEvent.click(confirmBtn()!);
    expect(await screen.findByText(text)).toBeInTheDocument();
    if (outcome !== 'issued') expect(screen.queryByText('Nota emitida')).toBeNull();
  });

  it('resultado rejected: mostra a mensagem do governo', async () => {
    preview = prod();
    emitFn.mockResolvedValue({ outcome: 'rejected', documentId: 'd1', codes: [{ code: 'E0001', message: 'CPF do tomador inválido' }] });
    renderIt();
    fireEvent.click(confirmBtn()!);
    expect(await screen.findByText(/Nota rejeitada pelo governo/)).toBeInTheDocument();
    expect(screen.getByText(/CPF do tomador inválido/)).toBeInTheDocument();
    expect(screen.queryByText('Nota emitida')).toBeNull();
  });

  it('erro do servidor: mensagem em PT do código', async () => {
    preview = prod();
    emitFn.mockRejectedValue(new NfseFunctionError({ code: 'future_competence' }, 400));
    renderIt();
    fireEvent.click(confirmBtn()!);
    expect(await screen.findByText('A competência não pode ser uma data futura. Confira a data do pagamento.')).toBeInTheDocument();
  });

  it('erro no preview: mensagem em PT', () => {
    previewError = new NfseFunctionError({ code: 'forbidden' }, 403);
    renderIt();
    expect(screen.getByText('Você não tem permissão para esta ação.')).toBeInTheDocument();
  });
});

describe('IssueNfseDialog: pagamento que já tem nota de teste emitida', () => {
  it('mostra o bloqueio active_note com o status da nota existente', () => {
    preview = base({ blocks: ['active_note'], existing: { document_id: 'd9', status: 'issued' } });
    renderIt();
    expect(screen.getByText(/já tem uma nota ativa/)).toBeInTheDocument();
    expect(screen.getByText(/Nota existente: Emitida \(teste\)/)).toBeInTheDocument();
    expect(confirmBtn()).toBeNull();
  });
});

describe('IssueNfseDialog: revisão final (teste ignora o corte; marcação antiga no dente)', () => {
  const LEGACY_TEXT = 'Este dente já tem uma nota marcada como emitida fora do sistema (registro antigo). Confirme que esta parcela ainda não está coberta por aquela nota.';

  it('diálogo em teste não mostra bloqueio de corte', async () => {
    // o servidor não devolve before_cutoff/cutoff_not_set em teste: o diálogo segue só os bloqueios do preview
    preview = base({ blocks: [] });
    emitFn.mockResolvedValue({ outcome: 'issued', documentId: 'd1' });
    renderIt();
    expect(screen.queryByText(/data de corte/i)).toBeNull();
    expect(screen.queryByText(/Não dá para emitir/)).toBeNull();
    fillTaker();
    expect(confirmBtn()).toBeEnabled();
    fireEvent.click(confirmBtn()!);
    await waitFor(() => expect(emitFn).toHaveBeenCalled());
  });

  it('aviso legacy_tooth_mark: texto e caixa de confirmação obrigatória antes de "Confirmar e emitir"', async () => {
    preview = base({ warnings: ['legacy_tooth_mark'] });
    emitFn.mockResolvedValue({ outcome: 'issued', documentId: 'd1' });
    renderIt();
    expect(screen.getByText(LEGACY_TEXT)).toBeInTheDocument();
    fillTaker();
    const box = screen.getByRole('checkbox', { name: /esta parcela ainda não está coberta/i });
    expect(box).not.toBeChecked();
    expect(confirmBtn()).toBeDisabled();
    fireEvent.click(box);
    expect(box).toBeChecked();
    expect(confirmBtn()).toBeEnabled();
    fireEvent.click(confirmBtn()!);
    await waitFor(() => expect(emitFn).toHaveBeenCalled());
    expect(emitFn.mock.calls[0][0]).toMatchObject({ financial_transaction_id: 'ft1', confirm_legacy_mark: true });
  });

  it('desmarcar a confirmação volta a desabilitar; sem aviso não há caixa nem confirm_legacy_mark', async () => {
    preview = prod({ warnings: ['legacy_tooth_mark'] });
    const { unmount } = renderIt();
    const box = screen.getByRole('checkbox', { name: /esta parcela ainda não está coberta/i });
    fireEvent.click(box);
    expect(confirmBtn()).toBeEnabled();
    fireEvent.click(box);
    expect(confirmBtn()).toBeDisabled();
    unmount();
    preview = prod();
    emitFn.mockResolvedValue({ outcome: 'issued', documentId: 'd1' });
    renderIt();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(confirmBtn()!);
    await waitFor(() => expect(emitFn).toHaveBeenCalled());
    expect(emitFn.mock.calls[0][0]).not.toHaveProperty('confirm_legacy_mark');
  });

  it('409 legacy_mark_confirmation_required: mensagem em PT', async () => {
    preview = prod();
    emitFn.mockRejectedValue(new NfseFunctionError({ code: 'legacy_mark_confirmation_required' }, 409));
    renderIt();
    fireEvent.click(confirmBtn()!);
    expect(await screen.findByText(/Confirme que esta parcela ainda não está coberta/)).toBeInTheDocument();
  });
});

describe('IssueNfseDialog — conferência antes de emitir (tomador/valor/competência não se corrigem depois)', () => {
  const summary = () => screen.getByTestId('nfse-confirm-summary');
  const FIXED = 'Tomador, valor e competência não podem ser corrigidos depois, só cancelando em até 24 h.';

  it('resumo em destaque com tomador formatado, valor, competência e a frase fixa', () => {
    preview = base();
    renderIt();
    fillTaker('52998224725', 'Ana da Equipe');
    const s = summary();
    expect(s).toHaveTextContent('Ana da Equipe');
    expect(s).toHaveTextContent('529.982.247-25');
    expect(s).toHaveTextContent('R$ 350,00');
    expect(s).toHaveTextContent('01/11/2026');
    expect(s).toHaveTextContent(FIXED);
  });

  it('bloqueado: sem resumo', () => {
    preview = base({ blocks: ['active_note'] });
    renderIt();
    expect(screen.queryByTestId('nfse-confirm-summary')).toBeNull();
  });

  it('produção, pagador registrado e não alterado: avisa que a nota sai em nome de quem pagou', () => {
    preview = prod();
    renderIt();
    expect(summary()).toHaveTextContent('A nota sai em nome de quem pagou, não do paciente.');
  });

  it('produção: tomador trocado em relação ao pagador registrado → aviso', () => {
    preview = prod();
    renderIt();
    fillTaker('52998224725', 'Outra Pessoa');
    expect(summary()).toHaveTextContent('O tomador é diferente de quem pagou (registrado no pagamento).');
  });

  it('produção: tomador trocado em relação ao paciente → aviso', () => {
    preview = prod({ source: 'patient' });
    renderIt();
    fillTaker('52998224725', 'Outra Pessoa');
    expect(summary()).toHaveTextContent('O tomador é diferente do paciente.');
  });

  it('produção: tomador digitado é o paciente, havendo outro pagador registrado → aviso', () => {
    preview = prod({ dest: { cpf: '52998224725', name: 'Filho Paciente' } });
    renderIt();
    fillTaker('52998224725', 'Filho Paciente');
    expect(summary()).toHaveTextContent('O tomador é o paciente, mas há outro pagador registrado no pagamento.');
  });

  it('teste: sem avisos de pagador/paciente (tomador sempre digitado)', () => {
    preview = base();
    renderIt();
    fillTaker();
    expect(summary()).not.toHaveTextContent(/pagou|paciente/);
  });
});

describe('IssueNfseDialog — pagamento com data futura (competência = dia do pagamento)', () => {
  it('mostra a mensagem e não deixa emitir', () => {
    preview = base({ competence_default: '2099-01-10' });
    renderIt();
    fillTaker();
    expect(screen.getAllByText('A competência não pode ser uma data futura. Confira a data do pagamento.').length).toBeGreaterThan(0);
    expect(confirmBtn()).toBeDisabled();
  });
});

describe('IssueNfseDialog — descrição com o dentista (produção)', () => {
  const summary = () => screen.getByTestId('nfse-confirm-summary');

  it('a descrição aparece no quadro "Confira antes de emitir" (vinda do dentista do pagamento)', () => {
    preview = prod({ description_default: 'Atendimento odontológico realizado por Dra. Bárbara Queiroz', dentist_missing: false });
    renderIt();
    expect(summary()).toHaveTextContent('Atendimento odontológico realizado por Dra. Bárbara Queiroz');
    expect(screen.queryByText(/sem dentista vinculado/i)).toBeNull();
  });

  it('editar a descrição atualiza o quadro', () => {
    preview = prod({ description_default: 'Atendimento odontológico realizado por Dra. Bárbara Queiroz' });
    renderIt();
    fireEvent.change(screen.getByLabelText(/descrição/i), { target: { value: 'Limpeza e restauração' } });
    expect(summary()).toHaveTextContent('Limpeza e restauração');
  });

  it('pagamento sem dentista: aviso no quadro, sem bloquear', () => {
    preview = prod({ description_default: 'Serviços odontológicos', dentist_missing: true });
    renderIt();
    expect(summary()).toHaveTextContent('Pagamento sem dentista vinculado: a descrição usa o texto padrão do emissor.');
    expect(confirmBtn()).toBeEnabled();
  });

  it('teste: o quadro mostra a descrição fixa do teste', () => {
    preview = base();
    renderIt();
    fillTaker();
    expect(summary()).toHaveTextContent('Serviços odontológicos (teste)');
  });
});
