import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NfseDocument, NfseDocumentWithRelations, PaymentWithoutNfse } from '@/types/nfseDocument';

let roles: string[] = ['admin'];
let featureOn = true;
let issuer: { status: string; app_emission_start_date: string | null } | null = null;
let monthDocs: NfseDocumentWithRelations[] = [];
let without: PaymentWithoutNfse[] = [];
let candidates: NfseDocumentWithRelations[] = [];
let env: 'test' | 'production' = 'production';
let appMonth: NfseDocumentWithRelations[] = [];
let paymentNotes: NfseDocumentWithRelations[] = [];
const toastFn = vi.fn();
const deleteFn = vi.fn();
const updateFn = vi.fn();

vi.mock('@/contexts/ClinicContext', () => ({ useClinic: () => ({ clinicId: 'c1', roles, isAdmin: roles.includes('admin') }) }));
vi.mock('@/hooks/useClinicFeature', () => ({ useClinicFeature: () => ({ enabled: featureOn, isLoading: false }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: toastFn }) }));
vi.mock('@/hooks/useNfseIssuer', () => ({ useNfseIssuer: () => ({ data: issuer, isLoading: false }) }));
vi.mock('@/services/nfseDocuments', () => ({ nfseDocumentsService: {} }));
vi.mock('@/hooks/useNfseDocuments', async () => {
  const st = await import('@/components/nfse/nfseDocumentState');
  const m = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useNfseByMonth: () => ({ data: monthDocs, isLoading: false }),
    usePaymentsWithoutNfse: () => ({ data: without }),
    useUpdateNfseStatus: () => ({ mutateAsync: (...a: unknown[]) => updateFn(...a), isPending: false }),
    useDeleteNfse: () => ({ mutateAsync: (...a: unknown[]) => deleteFn(...a), isPending: false }),
    useCreateNfse: m,
    useNfseNeedingAction: () => ({
      environment: env,
      items: st.notesNeedingAction(candidates, new Date(), env),
      isLoading: false,
    }),
    useNfseEmissionEnvironment: () => env,
    useAppNotesByMonth: () => ({ data: appMonth }),
    useNotesForPayments: () => ({ data: paymentNotes }),
    useRecoverNfse: m, useWithdrawNfse: m, useCancelAppNfse: m, useConfirmPortalCancelNfse: m,
    useNfsePreview: () => ({ data: undefined, isLoading: true, error: null }),
    useEmitNfse: m,
  };
});

import { NfseTab, NfseNeedingActionCount } from '@/components/financial/tabs/NfseTab';
import { NfseAppNoteActions } from '@/components/nfse/NfseAppNoteActions';

const H = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let seq = 0;
const doc = (over: Partial<NfseDocument> & { patient_name?: string | null }): NfseDocumentWithRelations => ({
  id: `d${++seq}`, clinic_id: 'c1', patient_id: 'p1', budget_id: null, financial_transaction_id: 'ft1', tooth_index: null,
  dentist_id: null, invoice_number: `${100 + seq}`, issue_date: '2026-12-01', reference_month: '2026-12-01',
  service_value: 200, tax_value: 0, net_value: null, service_description: null, status: 'issued',
  substituted_by_id: null, cancellation_reason: null, canceled_at: null, xml_url: null, pdf_url: null,
  issued_externally: false, issuer_id: 'i1', environment: 'production', dps_id: 'x', access_key: null, taker_name: null,
  rejection_code: null, rejection_message: null, last_attempt_at: null, next_attempt_at: null, queued_since: null,
  cancel_requested_at: null, notes: null, created_by: null, created_at: ago(H), updated_at: ago(H), patient_name: 'Maria',
  ...over,
} as NfseDocumentWithRelations);
const pay = (over: Partial<PaymentWithoutNfse> = {}): PaymentWithoutNfse => ({
  transaction_id: 'ft1', transaction_date: '2026-12-01', amount: 200, patient_id: 'p1', patient_name: 'Maria',
  dentist_id: null, description: 'Limpeza', ...over,
});

const renderTab = () => render(
  <QueryClientProvider client={new QueryClient()}><NfseTab year={2026} month={11} /></QueryClientProvider>,
);

beforeEach(() => {
  roles = ['admin']; featureOn = true; issuer = { status: 'test_ok', app_emission_start_date: '2026-11-01' };
  monthDocs = []; without = []; candidates = []; env = 'production'; appMonth = []; paymentNotes = [];
  toastFn.mockReset(); deleteFn.mockReset(); updateFn.mockReset();
});

describe('NfseAppNoteActions', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const pc = (secondsAgo: number) => doc({
    status: 'pending_check', last_attempt_at: new Date(now.getTime() - secondsAgo * 1000).toISOString(),
  });

  it('"Verificar" desabilitado com última tentativa há 30 s, com contagem', () => {
    render(<NfseAppNoteActions doc={pc(30)} now={now} />);
    const b = screen.getByRole('button', { name: /verificar em ~2 min/i });
    expect(b).toBeDisabled();
  });

  it('"Verificar" habilitado com última tentativa há 3 min', () => {
    render(<NfseAppNoteActions doc={pc(180)} now={now} />);
    expect(screen.getByRole('button', { name: /^verificar$/i })).toBeEnabled();
  });

  it('na fila: "Retirar da fila" para admin; destaque vermelho com mais de 24 h', () => {
    render(<NfseAppNoteActions doc={doc({ status: 'queued', queued_since: new Date(now.getTime() - 25 * H).toISOString() })} now={now} />);
    expect(screen.getByRole('button', { name: /retirar da fila/i })).toBeInTheDocument();
    expect(screen.getByText(/fora do ar há mais de 24 h/)).toBeInTheDocument();
  });

  it('emitida: "Cancelar" e "Já cancelei no portal" para admin/manager e secretária (assistant); dentista-só não', () => {
    for (const r of [['admin'], ['assistant']]) {
      roles = r;
      const { unmount } = render(<NfseAppNoteActions doc={doc({ status: 'issued' })} now={now} />);
      expect(screen.getByRole('button', { name: /^cancelar$/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /já cancelei no portal/i })).toBeInTheDocument();
      unmount();
    }
    roles = ['dentist'];
    render(<NfseAppNoteActions doc={doc({ status: 'issued' })} now={now} />);
    expect(screen.queryByRole('button', { name: /^cancelar$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /já cancelei no portal/i })).toBeNull();
  });

  it('cancelamento em verificação: Verificar e "Já cancelei no portal", sem 2º Cancelar', () => {
    render(<NfseAppNoteActions doc={doc({ status: 'issued', cancel_requested_at: now.toISOString() })} now={now} />);
    expect(screen.getByRole('button', { name: /^verificar$/i })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^cancelar$/i })).toBeNull();
    expect(screen.getByRole('button', { name: /já cancelei no portal/i })).toBeInTheDocument();
  });

  it('emitida há menos de 24 h: "Pode cancelar até dd/mm às hh:mm" (horário de Brasília)', () => {
    render(<NfseAppNoteActions doc={doc({ status: 'issued', created_at: '2026-12-02T10:00:00Z' })} now={now} />);
    expect(screen.getByText('Pode cancelar até 03/12 às 07:00')).toBeInTheDocument();
  });

  it('emitida há mais de 24 h: avisa que o prazo de cancelamento acabou', () => {
    render(<NfseAppNoteActions doc={doc({ status: 'issued', created_at: '2026-12-01T10:00:00Z' })} now={now} />);
    expect(screen.getByText('Prazo de 24 h para cancelar encerrado')).toBeInTheDocument();
    expect(screen.queryByText(/Pode cancelar até/)).toBeNull();
  });

  it('cancelamento já pedido ou nota na fila: sem indicador de prazo', () => {
    const { unmount } = render(<NfseAppNoteActions doc={doc({ status: 'issued', created_at: '2026-12-02T10:00:00Z', cancel_requested_at: now.toISOString() })} now={now} />);
    expect(screen.queryByText(/Pode cancelar até|Prazo de 24 h/)).toBeNull();
    unmount();
    render(<NfseAppNoteActions doc={doc({ status: 'queued' })} now={now} />);
    expect(screen.queryByText(/Pode cancelar até|Prazo de 24 h/)).toBeNull();
  });

  it('secretária (assistant) vê "Verificar" e "Retirar da fila"; viewer não vê nada', () => {
    roles = ['assistant'];
    const q = doc({ status: 'queued', next_attempt_at: new Date(now.getTime() - 1000).toISOString() });
    const { unmount } = render(<NfseAppNoteActions doc={q} now={now} />);
    expect(screen.getByRole('button', { name: /^verificar$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retirar da fila/i })).toBeInTheDocument();
    unmount();
    roles = ['viewer'];
    render(<NfseAppNoteActions doc={q} now={now} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('NfseTab: notas do mês', () => {
  it('nota do app não mostra "Excluir" nem o menu de nota manual', () => {
    monthDocs = [doc({ status: 'issued' })];
    renderTab();
    expect(screen.queryByText('Excluir')).toBeNull();
    expect(screen.queryByRole('button', { name: /ações da nota/i })).toBeNull();
    expect(screen.getByText(/Emitida \(app\)/)).toBeInTheDocument();
  });

  it('nota manual mantém o menu (Excluir) e erro na exclusão vira toast, sem exceção solta', async () => {
    monthDocs = [doc({ issuer_id: null, dps_id: null })];
    deleteFn.mockRejectedValue(new Error('NFSE_ACTIVE_NOTE bloqueado'));
    renderTab();
    const trigger = screen.getByRole('button', { name: /ações da nota/i });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText('Excluir'));
    fireEvent.click(await screen.findByRole('button', { name: /^excluir$/i }));
    await waitFor(() => expect(deleteFn).toHaveBeenCalled());
    await waitFor(() => expect(toastFn).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' })));
  });

  it('nota na fila com erro gravado mostra o motivo sob o selo', () => {
    monthDocs = [doc({ status: 'queued', queued_since: ago(H), rejection_code: 'CERT_REJECTED', rejection_message: null })];
    renderTab();
    expect(screen.getByText(/O governo rejeitou o certificado/)).toBeInTheDocument();
  });
});

describe('NfseTab: pagamentos sem NFS-e', () => {
  it("pagamento com nota rejeitada aparece em 'sem NFS-e' com o motivo", () => {
    env = 'test';
    without = [pay()];
    paymentNotes = [doc({ status: 'rejected', environment: 'test', rejection_code: 'E0001', rejection_message: 'CPF do tomador inválido' })];
    renderTab();
    const list = within(screen.getByTestId('nfse-without-list'));
    expect(list.getByText(/CPF do tomador inválido/)).toBeInTheDocument();
    expect(list.getByRole('button', { name: /^emitir$/i })).toBeEnabled();
  });

  it("rejeição de 31 dias: fora do alerta, pagamento continua em 'sem NFS-e' com o motivo", () => {
    env = 'test';
    const old = doc({
      status: 'rejected', environment: 'test', created_at: ago(31 * 24 * H), rejection_message: 'Município não habilitado',
    });
    // a lista "sem NFS-e" vem do SQL (rejeitada não conta como nota): o pagamento está nela
    without = [pay()];
    candidates = [old];
    paymentNotes = [old];
    renderTab();
    expect(screen.queryByRole('button', { name: /precisa.* de ação/i })).toBeNull();
    const list = within(screen.getByTestId('nfse-without-list'));
    expect(list.getByText(/Município não habilitado/)).toBeInTheDocument();
    expect(list.getByRole('button', { name: /^emitir$/i })).toBeEnabled();
    expect(screen.getByText('Sem nota').nextSibling).toHaveTextContent('1');
  });

  it('Emitir desabilitado com motivo antes da data de corte e sem data de corte', () => {
    without = [pay({ transaction_id: 'a', transaction_date: '2026-10-15' })];
    renderTab();
    expect(screen.getByRole('button', { name: /^emitir$/i })).toBeDisabled();
    expect(screen.getByText(/anterior à data de corte/)).toBeInTheDocument();
  });

  it('Emitir desabilitado sem data de corte definida', () => {
    issuer = { status: 'verified', app_emission_start_date: null };
    without = [pay()];
    renderTab();
    expect(screen.getByRole('button', { name: /^emitir$/i })).toBeDisabled();
    expect(screen.getByText(/Defina a data de corte/)).toBeInTheDocument();
  });

  it.each([
    ['sem o recurso nfse', () => { featureOn = false; }],
    ['emissor em rascunho', () => { issuer = { status: 'draft', app_emission_start_date: '2026-11-01' }; }],
    ['sem emissor', () => { issuer = null; }],
    ['papel dentista', () => { roles = ['dentist']; }],
    ['papel viewer', () => { roles = ['viewer']; }],
  ])('sem botão Emitir: %s', (_n, setup) => {
    setup();
    without = [pay()];
    renderTab();
    expect(screen.queryByRole('button', { name: /^emitir$/i })).toBeNull();
  });

  it('Emitir abre o diálogo de emissão', () => {
    without = [pay()];
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: /^emitir$/i }));
    expect(screen.getByText('Emitir NFS-e')).toBeInTheDocument();
  });
});

describe('R18: notas de teste do sistema', () => {
  it('nota de teste emitida aparece na seção de teste com Verificar/Cancelar', () => {
    env = 'test';
    appMonth = [
      doc({ status: 'issued', environment: 'test', patient_name: null, payment_description: 'Limpeza Joana' } as never),
      doc({ status: 'pending_check', environment: 'test', last_attempt_at: ago(3 * 60_000), financial_transaction_id: 'ft2' }),
    ];
    renderTab();
    const sec = within(screen.getByTestId('nfse-test-notes'));
    expect(sec.getByText('Notas emitidas pelo sistema — teste (sem validade fiscal)')).toBeInTheDocument();
    expect(sec.getByText(/Emitida \(teste\)/)).toBeInTheDocument();
    expect(sec.getByText(/Limpeza Joana/)).toBeInTheDocument();
    expect(sec.getByRole('button', { name: /^cancelar$/i })).toBeInTheDocument();
    expect(sec.getByRole('button', { name: /já cancelei no portal/i })).toBeInTheDocument();
    expect(sec.getByRole('button', { name: /^verificar$/i })).toBeEnabled();
    // lista/totais de produção seguem só produção
    expect(screen.getByText(/Notas Fiscais do Mês \(0\)/)).toBeInTheDocument();
  });

  it('em produção a seção de teste não aparece', () => {
    env = 'production';
    appMonth = [doc({ status: 'issued', environment: 'test' })];
    renderTab();
    expect(screen.queryByTestId('nfse-test-notes')).toBeNull();
  });

  it('pagamento com nota de teste ativa mostra o status e não o Emitir', () => {
    env = 'test';
    without = [pay()];
    paymentNotes = [doc({ status: 'queued', environment: 'test', queued_since: ago(H) })];
    renderTab();
    const list = within(screen.getByTestId('nfse-without-list'));
    expect(list.getByText(/Na fila/)).toBeInTheDocument();
    expect(list.getByRole('button', { name: /retirar da fila/i })).toBeInTheDocument();
    expect(list.queryByRole('button', { name: /^emitir$/i })).toBeNull();
  });
});

describe('alerta "precisa de ação"', () => {
  const cases: [string, () => NfseDocumentWithRelations[]][] = [
    ['(a) rejeitada sem reemissão', () => [doc({ status: 'rejected', rejection_message: 'x' })]],
    ['(b) fila há mais de 24 h', () => [doc({ status: 'queued', queued_since: ago(25 * H) })]],
    ['(c) fila com certificado recusado', () => [doc({ status: 'queued', queued_since: ago(H), rejection_code: 'CERT_REJECTED' })]],
    ['(d) verificando há mais de 2 h', () => [doc({ status: 'pending_check', created_at: ago(3 * H) })]],
  ];

  it.each(cases)('%s: contagem 1 no cabeçalho e banner na aba', (_n, mk) => {
    candidates = mk();
    const { unmount } = render(<NfseNeedingActionCount />);
    expect(screen.getByTestId('nfse-needing-action-count')).toHaveTextContent('1');
    unmount();
    renderTab();
    expect(screen.getByRole('button', { name: /1 nota precisa de ação/i })).toBeInTheDocument();
  });

  it('rejeitada e depois reemitida: sem contagem e sem banner', () => {
    candidates = [
      doc({ status: 'rejected', created_at: ago(5 * H) }),
      doc({ status: 'issued', created_at: ago(H) }),
    ];
    render(<NfseNeedingActionCount />);
    expect(screen.queryByTestId('nfse-needing-action-count')).toBeNull();
    renderTab();
    expect(screen.queryByRole('button', { name: /precisa.* de ação/i })).toBeNull();
  });

  it('clicar no banner mostra as notas com o motivo e as ações', () => {
    candidates = [doc({ status: 'queued', queued_since: ago(25 * H), patient_name: 'Joana' })];
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: /1 nota precisa de ação/i }));
    const list = within(screen.getByTestId('nfse-needing-action-list'));
    expect(list.getByText(/Joana/)).toBeInTheDocument();
    expect(list.getByText(/fila há mais de 24 h/i)).toBeInTheDocument();
    expect(list.getByRole('button', { name: /retirar da fila/i })).toBeInTheDocument();
  });
});

describe('alerta de fim de mês (não existe nota retroativa)', () => {
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)); };
  afterEach(() => { vi.useRealTimers(); });

  it('30/12: falta 1 dia, conta os pagamentos do mês sem nota', () => {
    at('2026-12-30T15:00:00Z');
    without = [pay(), pay({ transaction_id: 'ft2' })];
    renderTab();
    const b = screen.getByTestId('nfse-month-end');
    expect(b).toHaveTextContent('Falta 1 dia para fechar o mês (31/12).');
    expect(b).toHaveTextContent('2 pagamentos deste mês ainda sem nota.');
    expect(b).toHaveTextContent('Emita ainda este mês: a nota de um pagamento deve sair dentro do mês do pagamento.');
  });

  it('último dia, com nota presa na fila: destaque da fila e orientação', () => {
    at('2026-12-31T15:00:00Z');
    without = [pay(), pay({ transaction_id: 'ft2' })];
    paymentNotes = [doc({ status: 'queued', financial_transaction_id: 'ft2', queued_since: '2026-12-31T12:00:00Z' })];
    renderTab();
    const b = screen.getByTestId('nfse-month-end');
    expect(b).toHaveTextContent('Hoje é o último dia do mês (31/12).');
    expect(b).toHaveTextContent('1 pagamento deste mês ainda sem nota.');
    expect(b).toHaveTextContent('1 nota na fila (sistema do governo fora do ar). Se não sair até o fim do dia 31/12, avise o contador.');
  });

  it('clínica sem a emissão pelo app (flag nfse desligada): sem alerta', () => {
    at('2026-12-31T15:00:00Z');
    featureOn = false;
    without = [pay()];
    renderTab();
    expect(screen.queryByTestId('nfse-month-end')).toBeNull();
  });

  it('antes dos 3 últimos dias: sem alerta', () => {
    at('2026-12-20T15:00:00Z');
    without = [pay()];
    renderTab();
    expect(screen.queryByTestId('nfse-month-end')).toBeNull();
  });
});
