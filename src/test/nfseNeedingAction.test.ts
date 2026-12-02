import { describe, it, expect } from 'vitest';
import { notesNeedingAction, latestRejectedByPayment, QUEUE_ALERT_MS, PENDING_CHECK_ALERT_MS, REJECTION_ALERT_WINDOW_MS, emissionEnvironment } from '@/components/nfse/nfseDocumentState';
import { nfseRejectionText } from '@/components/nfse/nfseErrorMessages';
import type { NfseDocument } from '@/types/nfseDocument';

const NOW = new Date('2026-12-02T12:00:00Z');
const H = 3600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

let seq = 0;
const doc = (over: Partial<NfseDocument>): NfseDocument => ({
  id: `d${++seq}`, status: 'issued', issuer_id: 'i1', issued_externally: false,
  financial_transaction_id: 'ft1', environment: 'test', created_at: ago(H),
  rejection_code: null, rejection_message: null, last_attempt_at: null, next_attempt_at: null, queued_since: null,
  ...over,
} as NfseDocument);

const ids = (docs: NfseDocument[]) => notesNeedingAction(docs, NOW, 'test').map((x) => x.doc.id);

describe('notesNeedingAction', () => {
  it('(a) pagamento cuja última nota do app foi rejeitada e sem nota ativa conta', () => {
    const r = doc({ status: 'rejected', rejection_message: 'CPF inválido' });
    expect(notesNeedingAction([r], NOW, 'test')).toEqual([{ doc: r, reasons: ['rejected'] }]);
  });

  it('(a) rejeitada e depois reemitida (nota ativa no mesmo pagamento/ambiente) NÃO conta', () => {
    const r = doc({ status: 'rejected', created_at: ago(5 * H) });
    const ok = doc({ status: 'issued', created_at: ago(H) });
    expect(ids([r, ok])).toEqual([]);
  });

  it('(a) rejeitada, reemitida e a nova retirada da fila: última nota é a retirada → não conta', () => {
    const r = doc({ status: 'rejected', created_at: ago(5 * H) });
    const w = doc({ status: 'withdrawn', created_at: ago(H) });
    expect(ids([r, w])).toEqual([]);
  });

  it('(a) nota ativa em OUTRO ambiente não limpa a rejeição', () => {
    const r = doc({ status: 'rejected', environment: 'test' });
    const prod = doc({ status: 'issued', environment: 'production', created_at: ago(10 * H) });
    expect(ids([r, prod])).toEqual([r.id]);
  });

  it('(a) duas rejeições no mesmo pagamento contam uma vez (a mais recente)', () => {
    const r1 = doc({ status: 'rejected', created_at: ago(5 * H) });
    const r2 = doc({ status: 'rejected', created_at: ago(H) });
    expect(ids([r1, r2])).toEqual([r2.id]);
  });

  it('(a) marcação externa ativa no pagamento limpa a rejeição', () => {
    const r = doc({ status: 'rejected', environment: 'production', created_at: ago(5 * H) });
    const ext = doc({ status: 'issued', issuer_id: null, issued_externally: true, environment: 'production', created_at: ago(H) });
    expect(ids([r, ext])).toEqual([]);
  });

  it('(b) fila há mais de 24 h conta; há 2 h não', () => {
    const stale = doc({ status: 'queued', queued_since: ago(25 * H) });
    const fresh = doc({ status: 'queued', queued_since: ago(2 * H), financial_transaction_id: 'ft2' });
    expect(notesNeedingAction([stale, fresh], NOW, 'test')).toEqual([{ doc: stale, reasons: ['queue_stale'] }]);
  });

  it('(c) na fila com erro gravado (certificado recusado) conta', () => {
    const q = doc({ status: 'queued', queued_since: ago(H), rejection_code: 'CERT_REJECTED' });
    expect(notesNeedingAction([q], NOW, 'test')).toEqual([{ doc: q, reasons: ['queue_error'] }]);
  });

  it('(b)+(c) na mesma nota: uma entrada com os dois motivos', () => {
    const q = doc({ status: 'queued', queued_since: ago(30 * H), rejection_message: 'x' });
    expect(notesNeedingAction([q], NOW, 'test')).toEqual([{ doc: q, reasons: ['queue_stale', 'queue_error'] }]);
  });

  it('(d) verificando: 1h59 não conta; 2h01 conta', () => {
    const old = doc({ status: 'pending_check', created_at: ago(2 * H + 60_000) });
    const recent = doc({ status: 'pending_check', created_at: ago(2 * H - 60_000), financial_transaction_id: 'ft2' });
    expect(notesNeedingAction([old, recent], NOW, 'test')).toEqual([{ doc: old, reasons: ['pending_check_stale'] }]);
  });

  it('(b) fila: 23 h não conta; 25 h conta', () => {
    const q23 = doc({ status: 'queued', queued_since: ago(23 * H) });
    const q25 = doc({ status: 'queued', queued_since: ago(25 * H), financial_transaction_id: 'ft2' });
    expect(ids([q23, q25])).toEqual([q25.id]);
  });

  it('limiares nomeados: fila 24 h, verificação 2 h', () => {
    expect(QUEUE_ALERT_MS).toBe(24 * H);
    expect(PENDING_CHECK_ALERT_MS).toBe(2 * H);
  });

  it('rejeição de teste não conta quando a emissão é produção', () => {
    const r = doc({ status: 'rejected', environment: 'test' });
    const q = doc({ status: 'queued', environment: 'test', queued_since: ago(30 * H), financial_transaction_id: 'ft2' });
    expect(notesNeedingAction([r, q], NOW, 'production')).toEqual([]);
    expect(notesNeedingAction([r, q], NOW, 'test').map((x) => x.doc.id)).toEqual([r.id, q.id]);
  });

  it('rejeição com mais de 30 dias não conta', () => {
    const old = doc({ status: 'rejected', created_at: ago(REJECTION_ALERT_WINDOW_MS + H) });
    const recent = doc({ status: 'rejected', created_at: ago(REJECTION_ALERT_WINDOW_MS - H), financial_transaction_id: 'ft2' });
    expect(ids([old, recent])).toEqual([recent.id]);
    expect(REJECTION_ALERT_WINDOW_MS).toBe(30 * 24 * H);
  });

  it('rejeição de pagamento excluído não conta', () => {
    // FK ON DELETE SET NULL: pagamento excluído deixa a nota sem financial_transaction_id
    const r = doc({ status: 'rejected', financial_transaction_id: null });
    expect(ids([r])).toEqual([]);
    expect(latestRejectedByPayment([r], NOW, 'test').size).toBe(0);
  });

  it('nada a fazer: emitida, retirada, cancelada, em emissão → lista vazia', () => {
    expect(ids([
      doc({ status: 'issued' }), doc({ status: 'withdrawn', financial_transaction_id: 'ft2' }),
      doc({ status: 'canceled', financial_transaction_id: 'ft3' }), doc({ status: 'processing', financial_transaction_id: 'ft4' }),
    ])).toEqual([]);
  });
});

describe('emissionEnvironment', () => {
  it('produção só com a chave ligada e o emissor em produção', () => {
    expect(emissionEnvironment(true, 'production')).toBe('production');
    expect(emissionEnvironment(false, 'production')).toBe('test');
    expect(emissionEnvironment(true, 'test_ok')).toBe('test');
    expect(emissionEnvironment(undefined, undefined)).toBe('test');
  });
});

describe('latestRejectedByPayment', () => {
  it('só o ambiente atual e a janela de 30 dias', () => {
    const t = doc({ status: 'rejected', environment: 'test', financial_transaction_id: 'ftA' });
    const old = doc({ status: 'rejected', environment: 'test', financial_transaction_id: 'ftB', created_at: ago(40 * 24 * H) });
    expect(latestRejectedByPayment([t, old], NOW, 'production').size).toBe(0);
    expect([...latestRejectedByPayment([t, old], NOW, 'test').keys()]).toEqual(['ftA']);
  });

  it('mapa pagamento → rejeição que ainda precisa de ação', () => {
    const r = doc({ status: 'rejected', financial_transaction_id: 'ftA' });
    const r2 = doc({ status: 'rejected', financial_transaction_id: 'ftB', created_at: ago(5 * H) });
    const ok = doc({ status: 'issued', financial_transaction_id: 'ftB', created_at: ago(H) });
    const m = latestRejectedByPayment([r, r2, ok], NOW, 'test');
    expect(m.get('ftA')).toBe(r);
    expect(m.has('ftB')).toBe(false);
  });
});

describe('nfseRejectionText', () => {
  it('texto do governo quando existe', () => {
    expect(nfseRejectionText({ rejection_code: 'E0001', rejection_message: 'CPF do tomador inválido' })).toBe('CPF do tomador inválido');
  });
  it('sem texto: mensagem em PT do código', () => {
    expect(nfseRejectionText({ rejection_code: 'CERT_REJECTED', rejection_message: null })).toBe('O governo rejeitou o certificado.');
  });
  it('código desconhecido sem texto: mostra o código', () => {
    expect(nfseRejectionText({ rejection_code: 'E9999', rejection_message: null })).toBe('Código E9999');
  });
});
