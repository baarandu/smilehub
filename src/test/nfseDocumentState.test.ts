import { describe, it, expect } from 'vitest';
import {
  nfseOrigin, isActive, isInFlight, verifyAvailableAt, isQueueStale, canDeleteFromApp, isExistingNote, isCountedNote,
  emitCutoffBlock,
} from '@/components/nfse/nfseDocumentState';

describe('nfseOrigin', () => {
  it('issuer_id → app', () => {
    expect(nfseOrigin({ issuer_id: 'i', issued_externally: false })).toBe('app');
  });
  it('sem issuer_id e issued_externally → external', () => {
    expect(nfseOrigin({ issuer_id: null, issued_externally: true })).toBe('external');
  });
  it('senão → manual', () => {
    expect(nfseOrigin({ issuer_id: null, issued_externally: false })).toBe('manual');
  });
});

describe('isActive / isInFlight', () => {
  it.each([
    ['processing', true, true],
    ['pending_check', true, true],
    ['queued', true, true],
    ['issued', true, false],
    ['substituted', false, false],
    ['canceled', false, false],
    ['rejected', false, false],
    ['withdrawn', false, false],
  ])('%s → ativa=%s, em andamento=%s', (status, active, inFlight) => {
    expect(isActive({ status } as never)).toBe(active);
    expect(isInFlight({ status } as never)).toBe(inFlight);
  });
});

describe('verifyAvailableAt', () => {
  it('pending_check = last_attempt_at + 120 s', () => {
    const d = verifyAvailableAt({ status: 'pending_check', last_attempt_at: '2026-12-02T10:00:00.000Z' });
    expect(d?.toISOString()).toBe('2026-12-02T10:02:00.000Z');
  });
  it('aceita outro prazo de órfã', () => {
    const d = verifyAvailableAt({ status: 'pending_check', last_attempt_at: '2026-12-02T10:00:00.000Z' }, 60_000);
    expect(d?.toISOString()).toBe('2026-12-02T10:01:00.000Z');
  });
  it('queued = next_attempt_at', () => {
    const d = verifyAvailableAt({ status: 'queued', next_attempt_at: '2026-12-02T11:00:00.000Z' });
    expect(d?.toISOString()).toBe('2026-12-02T11:00:00.000Z');
  });
  it('issued → null', () => {
    expect(verifyAvailableAt({ status: 'issued', last_attempt_at: '2026-12-02T10:00:00.000Z' })).toBeNull();
  });
  it('pending_check sem last_attempt_at → null', () => {
    expect(verifyAvailableAt({ status: 'pending_check', last_attempt_at: null })).toBeNull();
  });
});

describe('isQueueStale', () => {
  const now = new Date('2026-12-02T12:00:00.000Z');
  it('23 h em fila → não', () => {
    expect(isQueueStale({ status: 'queued', queued_since: '2026-12-01T13:00:00.000Z' }, now)).toBe(false);
  });
  it('25 h em fila → sim', () => {
    expect(isQueueStale({ status: 'queued', queued_since: '2026-12-01T11:00:00.000Z' }, now)).toBe(true);
  });
  it('fora da fila → não', () => {
    expect(isQueueStale({ status: 'issued', queued_since: '2026-11-01T11:00:00.000Z' }, now)).toBe(false);
  });
});

describe('canDeleteFromApp', () => {
  it('só sem issuer_id', () => {
    expect(canDeleteFromApp({ issuer_id: null })).toBe(true);
    expect(canDeleteFromApp({ issuer_id: 'i' })).toBe(false);
  });
});

describe('isExistingNote / isCountedNote', () => {
  it("PaymentsTab: nota queued no pagamento não conta como 'nota emitida'", () => {
    for (const status of ['queued', 'pending_check', 'processing', 'rejected', 'withdrawn', 'canceled']) {
      expect(isExistingNote({ status } as never), status).toBe(false);
    }
    expect(isExistingNote({ status: 'issued' } as never)).toBe(true);
    expect(isExistingNote({ status: 'substituted' } as never)).toBe(true);
  });
  it('contadas: emitida, substituída e cancelada; em andamento/rejeitada/retirada não', () => {
    expect(['issued', 'substituted', 'canceled'].every((status) => isCountedNote({ status } as never))).toBe(true);
    expect(['queued', 'pending_check', 'processing', 'rejected', 'withdrawn'].some((status) => isCountedNote({ status } as never))).toBe(false);
  });
});

// Revisão final (I3, decisão de 02/12/2026): o botão Emitir da lista "sem NFS-e" segue o servidor —
// a data de corte só bloqueia em produção.
describe('emitCutoffBlock', () => {
  it('teste: nunca bloqueia pelo corte (antes do corte ou sem corte)', () => {
    expect(emitCutoffBlock('2026-12-10', '2026-11-15', 'test')).toBeNull();
    expect(emitCutoffBlock(null, '2026-11-15', 'test')).toBeNull();
  });
  it('produção: antes do corte → before_cutoff; sem corte → cutoff_not_set; do corte em diante → livre', () => {
    expect(emitCutoffBlock('2026-12-10', '2026-11-15', 'production')).toBe('before_cutoff');
    expect(emitCutoffBlock(null, '2026-11-15', 'production')).toBe('cutoff_not_set');
    expect(emitCutoffBlock('2026-12-10', '2026-12-10', 'production')).toBeNull();
  });
});
