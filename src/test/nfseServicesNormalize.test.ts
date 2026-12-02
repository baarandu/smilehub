import { describe, it, expect, vi, beforeEach } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ supabase: { functions: { invoke }, from: vi.fn() } }));
vi.mock('@/services/clinicContext', () => ({
  getClinicContext: () => Promise.resolve({ clinicId: 'c', userId: 'u' }),
}));

import { nfseIssuersService, NfseFunctionError } from '@/services/nfseIssuers';
import { nfseDocumentsService } from '@/services/nfseDocuments';

const ok = (data: unknown) => invoke.mockResolvedValueOnce({ data, error: null });
const fail = (status: number, body: unknown) =>
  invoke.mockResolvedValueOnce({
    data: null,
    error: { context: { status, json: () => Promise.resolve(body) } },
  });

const testNote = { issuerId: 'i', takerCpf: '1', takerName: 'n', description: 'd', amount: 1, competence: '2026-12-01' };

describe('serviços da fase 1 normalizam o corpo (R8)', () => {
  beforeEach(() => invoke.mockReset());

  it("cancelTest com 202 cancel_unconfirmed devolve unconfirmed (nunca 'canceled')", async () => {
    ok({ code: 'cancel_unconfirmed', document_id: 'd1', message: 'x', retryAfterSeconds: 30 });
    const r = await nfseIssuersService.cancelTest('d1', 'justificativa longa o bastante');
    expect(r.status).toBe('unconfirmed');
    expect(r.outcome).toBe('unconfirmed');
    expect(r.retryAfterSeconds).toBe(30);
  });

  it('cancelTest com 200 canceled devolve canceled', async () => {
    ok({ document_id: 'd1', status: 'canceled' });
    expect((await nfseIssuersService.cancelTest('d1', 'j')).outcome).toBe('canceled');
  });

  it('emitTest com 202 pending_check nunca devolve issued', async () => {
    ok({ document_id: 'd1', status: 'pending_check' });
    const r = await nfseIssuersService.emitTest(testNote);
    expect(r.outcome).toBe('pending_check');
    expect(r.status).toBe('pending_check');
  });

  it('emitTest com 202 queued devolve queued', async () => {
    ok({ document_id: 'd1', status: 'queued', next_attempt_at: 'x' });
    expect((await nfseIssuersService.emitTest(testNote)).outcome).toBe('queued');
  });

  it('emitTest issued mantém access_key', async () => {
    ok({ document_id: 'd1', status: 'issued', access_key: 'K' });
    const r = await nfseIssuersService.emitTest(testNote);
    expect(r).toMatchObject({ outcome: 'issued', document_id: 'd1', access_key: 'K' });
  });

  it('verify só confirma com convenio: true', async () => {
    ok({});
    expect((await nfseIssuersService.verify('i')).convenio).toBe(false);
    ok({ convenio: true });
    expect((await nfseIssuersService.verify('i')).convenio).toBe(true);
  });
});

describe('nfseDocumentsService: emissão, recuperação e cancelamento', () => {
  beforeEach(() => invoke.mockReset());

  it('emit com 202 queued devolve queued', async () => {
    ok({ document_id: 'd1', status: 'queued', next_attempt_at: '2026-12-02T10:05:00Z' });
    const r = await nfseDocumentsService.emit({ financial_transaction_id: 'ft', competence: '2026-12-01', description: 'x' });
    expect(r).toMatchObject({ outcome: 'queued', documentId: 'd1', nextAttemptAt: '2026-12-02T10:05:00Z' });
    expect(invoke).toHaveBeenCalledWith('nfse-emit', {
      body: { mode: 'emit', financial_transaction_id: 'ft', competence: '2026-12-01', description: 'x' },
    });
  });

  it('emit envia confirm_legacy_mark só quando confirmado', async () => {
    ok({ document_id: 'd1', status: 'issued' });
    await nfseDocumentsService.emit({ financial_transaction_id: 'ft', competence: '2026-12-01', confirm_legacy_mark: true });
    expect(invoke).toHaveBeenLastCalledWith('nfse-emit', {
      body: { mode: 'emit', financial_transaction_id: 'ft', competence: '2026-12-01', confirm_legacy_mark: true },
    });
    ok({ document_id: 'd1', status: 'issued' });
    await nfseDocumentsService.emit({ financial_transaction_id: 'ft', competence: '2026-12-01', confirm_legacy_mark: false });
    expect(invoke).toHaveBeenLastCalledWith('nfse-emit', {
      body: { mode: 'emit', financial_transaction_id: 'ft', competence: '2026-12-01' },
    });
  });

  it('emit com 202 pending_check devolve pending_check', async () => {
    ok({ document_id: 'd1', status: 'pending_check' });
    expect((await nfseDocumentsService.emit({ financial_transaction_id: 'ft', competence: '2026-12-01' })).outcome)
      .toBe('pending_check');
  });

  it('emit 200 rejected devolve rejected com os códigos', async () => {
    ok({ document_id: 'd1', status: 'rejected', codes: [{ code: 'E1', message: 'm' }] });
    const r = await nfseDocumentsService.emit({ financial_transaction_id: 'ft', competence: '2026-12-01' });
    expect(r.outcome).toBe('rejected');
    expect(r.codes).toEqual([{ code: 'E1', message: 'm' }]);
  });

  it('emit idempotente (existing) preserva o status da nota existente', async () => {
    ok({ document_id: 'd1', status: 'issued', existing: true });
    const r = await nfseDocumentsService.emit({ financial_transaction_id: 'ft', competence: '2026-12-01' });
    expect(r).toMatchObject({ outcome: 'issued', existing: true });
  });

  it('emit com 400 de bloqueio lança NfseFunctionError com o code', async () => {
    fail(400, { code: 'before_cutoff' });
    await expect(nfseDocumentsService.emit({ financial_transaction_id: 'ft', competence: '2026-12-01' }))
      .rejects.toMatchObject({ payload: { code: 'before_cutoff' }, httpStatus: 400 });
  });

  it('preview envia mode=preview', async () => {
    ok({ environment: 'test', blocks: [], amount: 10 });
    const r = await nfseDocumentsService.preview('ft');
    expect(r.environment).toBe('test');
    expect(invoke).toHaveBeenCalledWith('nfse-emit', { body: { mode: 'preview', financial_transaction_id: 'ft' } });
  });

  it('recover devolve status e stale; 409 not_due lança com retry_at', async () => {
    ok({ status: 'issued', stale: false });
    expect(await nfseDocumentsService.recover('d1')).toEqual({ status: 'issued', stale: false });
    fail(409, { code: 'not_due', retry_at: '2026-12-02T10:02:00Z' });
    const err = await nfseDocumentsService.recover('d1').catch((e) => e);
    expect(err).toBeInstanceOf(NfseFunctionError);
    expect(err.payload).toMatchObject({ code: 'not_due', retry_at: '2026-12-02T10:02:00Z' });
  });

  it('cancelAppNote 202 → unconfirmed', async () => {
    ok({ code: 'cancel_unconfirmed', document_id: 'd1' });
    const r = await nfseDocumentsService.cancelAppNote({ documentId: 'd1', justificativa: 'j' });
    expect(r.outcome).toBe('unconfirmed');
    expect(invoke).toHaveBeenCalledWith('nfse-cancel', { body: { action: 'cancel', document_id: 'd1', justificativa: 'j' } });
  });

  it('cancelAppNote 200 canceled → canceled', async () => {
    ok({ document_id: 'd1', status: 'canceled' });
    expect((await nfseDocumentsService.cancelAppNote({ documentId: 'd1', justificativa: 'j' })).outcome).toBe('canceled');
  });

  it('confirmPortalCancel 200 → canceled; 409 cancel_not_found lança', async () => {
    ok({ document_id: 'd1', status: 'canceled' });
    expect((await nfseDocumentsService.confirmPortalCancel('d1')).outcome).toBe('canceled');
    fail(409, { code: 'cancel_not_found' });
    await expect(nfseDocumentsService.confirmPortalCancel('d1')).rejects.toMatchObject({ payload: { code: 'cancel_not_found' } });
  });

  it('confirmPortalCancel 202 → unconfirmed', async () => {
    ok({ code: 'cancel_unconfirmed', document_id: 'd1' });
    expect((await nfseDocumentsService.confirmPortalCancel('d1')).outcome).toBe('unconfirmed');
  });

  it('withdraw 200 withdrawn; 409 not_withdrawable lança; sucesso sem withdrawn é erro', async () => {
    ok({ document_id: 'd1', status: 'withdrawn' });
    expect(await nfseDocumentsService.withdraw('d1')).toEqual({ outcome: 'withdrawn', documentId: 'd1' });
    fail(409, { code: 'not_withdrawable_in_flight' });
    await expect(nfseDocumentsService.withdraw('d1')).rejects.toMatchObject({ payload: { code: 'not_withdrawable_in_flight' } });
    ok({ document_id: 'd1', status: 'queued' });
    await expect(nfseDocumentsService.withdraw('d1')).rejects.toBeInstanceOf(NfseFunctionError);
  });
});
