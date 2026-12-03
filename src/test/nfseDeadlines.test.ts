import { describe, it, expect } from 'vitest';
import { CANCEL_WINDOW_MS, cancelWindow, monthEndAlert } from '@/components/nfse/nfseDocumentState';
import type { NfseStatus } from '@/types/nfseDocument';

const notes = (e: [string, NfseStatus][]) => new Map(e.map(([k, status]) => [k, { status }]));

const issued = {
  status: 'issued' as const, issuer_id: 'iss', cancel_requested_at: null, queued_since: null,
  created_at: '2026-12-03T13:00:00Z', last_attempt_at: '2026-12-03T13:00:05Z',
};

describe('cancelWindow (prazo de 24 h para cancelar, contador 03/12/2026)', () => {
  it('nota emitida direto: conta da criação (antes do envio = conservador)', () => {
    const w = cancelWindow(issued, new Date('2026-12-03T20:00:00Z'))!;
    expect(w.deadline.toISOString()).toBe('2026-12-04T13:00:00.000Z');
    expect(w.open).toBe(true);
    expect(CANCEL_WINDOW_MS).toBe(24 * 3600_000);
  });
  it('depois de 24 h: fechado', () => {
    expect(cancelWindow(issued, new Date('2026-12-04T13:00:01Z'))!.open).toBe(false);
  });
  it('nota que passou pela fila: conta da tentativa que emitiu, não da criação', () => {
    const q = { ...issued, queued_since: '2026-12-01T10:00:00Z', created_at: '2026-12-01T10:00:00Z', last_attempt_at: '2026-12-03T13:00:00Z' };
    const w = cancelWindow(q, new Date('2026-12-03T20:00:00Z'))!;
    expect(w.deadline.toISOString()).toBe('2026-12-04T13:00:00.000Z');
    expect(w.open).toBe(true);
  });
  it('não se aplica: não emitida, cancelamento já pedido, ou nota que não é do app', () => {
    const now = new Date('2026-12-03T20:00:00Z');
    expect(cancelWindow({ ...issued, status: 'queued' }, now)).toBeNull();
    expect(cancelWindow({ ...issued, cancel_requested_at: '2026-12-03T14:00:00Z' }, now)).toBeNull();
    expect(cancelWindow({ ...issued, issuer_id: null }, now)).toBeNull();
  });
});

describe('monthEndAlert (não existe nota retroativa: competência = mês do pagamento)', () => {
  const pays = [{ transaction_id: 'a' }, { transaction_id: 'b' }, { transaction_id: 'c' }];
  // 29/12/2026 12:00 em Brasília
  const d29 = new Date('2026-12-29T15:00:00Z');
  const d31 = new Date('2026-12-31T15:00:00Z');

  it('fora dos 3 últimos dias: nada', () => {
    expect(monthEndAlert(new Date('2026-12-28T15:00:00Z'), 2026, 12, pays, new Map(), 'production')).toBeNull();
  });
  it('29/12: faltam 2 dias, conta os pagamentos sem nota', () => {
    expect(monthEndAlert(d29, 2026, 12, pays, new Map(), 'production'))
      .toEqual({ daysLeft: 2, lastDay: '2026-12-31', withoutNote: 3, queued: 0 });
  });
  it('mês exibido diferente do mês corrente: nada', () => {
    expect(monthEndAlert(d29, 2026, 11, pays, new Map(), 'production')).toBeNull();
  });
  it('usa o dia de Brasília: 01/01 02:00 UTC ainda é 31/12', () => {
    expect(monthEndAlert(new Date('2027-01-01T02:00:00Z'), 2026, 12, pays, new Map(), 'production')!.daysLeft).toBe(0);
  });
  it('produção: nota na fila conta à parte; emitida/verificando sai da conta', () => {
    const active = notes([['a', 'queued'], ['b', 'issued']]);
    expect(monthEndAlert(d31, 2026, 12, pays, active, 'production'))
      .toEqual({ daysLeft: 0, lastDay: '2026-12-31', withoutNote: 1, queued: 1 });
  });
  it('teste: nota de teste não tira o pagamento da conta nem entra como fila', () => {
    const active = notes([['a', 'queued'], ['b', 'issued']]);
    expect(monthEndAlert(d31, 2026, 12, pays, active, 'test'))
      .toEqual({ daysLeft: 0, lastDay: '2026-12-31', withoutNote: 3, queued: 0 });
  });
  it('tudo resolvido: nada', () => {
    expect(monthEndAlert(d31, 2026, 12, [], new Map(), 'production')).toBeNull();
  });
  it('fevereiro (28 dias)', () => {
    expect(monthEndAlert(new Date('2027-02-26T15:00:00Z'), 2027, 2, pays, new Map(), 'production')!.daysLeft).toBe(2);
  });
});
