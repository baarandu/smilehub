import { describe, it, expect } from 'vitest';
import { nextStepFor, statusLabel, productionLockMessage } from '@/components/nfse/nfseIssuerStatus';
import { nfseErrorMessage } from '@/components/nfse/nfseErrorMessages';
import type { NfseIssuer } from '@/types/nfseIssuer';

const NOW = new Date('2026-12-01T12:00:00Z');
const base = {
  id: 'i1', clinic_id: 'c1', status: 'draft', cert_valid_until: null,
} as unknown as NfseIssuer;
const withCert = (over: Partial<NfseIssuer>) =>
  ({ ...base, cert_valid_until: '2027-06-01T00:00:00Z', ...over }) as NfseIssuer;

describe('nextStepFor', () => {
  it('sem emissor: create', () => expect(nextStepFor(null, NOW)).toBe('create'));
  it('draft sem certificado: upload_cert', () => expect(nextStepFor(base, NOW)).toBe('upload_cert'));
  it('draft com certificado: verify', () => expect(nextStepFor(withCert({ status: 'draft' }), NOW)).toBe('verify'));
  it('inactive com certificado: verify', () => expect(nextStepFor(withCert({ status: 'inactive' }), NOW)).toBe('verify'));
  it('verified: test_note', () => expect(nextStepFor(withCert({ status: 'verified' }), NOW)).toBe('test_note'));
  it('test_ok: done', () => expect(nextStepFor(withCert({ status: 'test_ok' }), NOW)).toBe('done'));
  it('production: done', () => expect(nextStepFor(withCert({ status: 'production' }), NOW)).toBe('done'));
  it('certificado vencido: cert_expired em qualquer status', () => {
    for (const status of ['draft', 'verified', 'test_ok', 'production']) {
      expect(nextStepFor(withCert({ status, cert_valid_until: '2026-11-30T00:00:00Z' }), NOW)).toBe('cert_expired');
    }
  });
});

describe('statusLabel', () => {
  it('traduz status conhecidos', () => {
    expect(statusLabel('draft')).toBe('Rascunho');
    expect(statusLabel('verified')).toBe('Verificado');
    expect(statusLabel('test_ok')).toBe('Teste concluído');
    expect(statusLabel('production')).toBe('Produção');
    expect(statusLabel('inactive')).toBe('Inativo');
  });
});

describe('nfseErrorMessage', () => {
  const codes = ['bad_file','wrong_password','expired','not_yet_valid','no_client_auth','document_mismatch','too_many_attempts',
    'no_certificate','city_missing','certificate_rejected','government_unavailable','verify_rejected','not_verified','invalid_input',
    'production_disabled','pending_check','cancel_unconfirmed','not_cancelable','invalid_justificativa','cancel_rejected',
    'forbidden','unauthorized','internal_error','bad_request'];
  it('mapeia todos os códigos do servidor', () => {
    for (const code of codes) {
      expect(nfseErrorMessage({ code })).not.toMatch(/Não foi possível concluir/);
    }
  });
  it('indisponibilidade inclui retryAfterSeconds', () => {
    const m = nfseErrorMessage({ code: 'government_unavailable', retryAfterSeconds: 30 });
    expect(m).toContain('Sistema do governo indisponível — tente mais tarde');
    expect(m).toContain('30');
  });
  it('justificativa cita 15–255', () => {
    expect(nfseErrorMessage({ code: 'invalid_justificativa' })).toContain('15');
  });
  it('código desconhecido cai em mensagem genérica', () => {
    expect(nfseErrorMessage({ code: 'xyz' })).toMatch(/Não foi possível/);
  });
});

describe('productionLockMessage', () => {
  it('chave desligada: aviso fixo', () => {
    expect(productionLockMessage(false)).toBe('Emissão com validade fiscal ainda bloqueada');
  });
  it('chave ligada: sem aviso', () => {
    expect(productionLockMessage(true)).toBeNull();
  });
});

describe('nfseSaveErrorMessage', () => {
  it('traduz as travas da data de corte', async () => {
    const { nfseSaveErrorMessage } = await import('@/components/nfse/nfseErrorMessages');
    expect(nfseSaveErrorMessage({ message: 'NFSE_CUTOFF_LOCKED: x' })).toMatch(/travada após a liberação da produção/);
    expect(nfseSaveErrorMessage(new Error('NFSE_CUTOFF_PAST: y'))).toMatch(/anterior a hoje/);
    expect(nfseSaveErrorMessage({ message: 'NFSE_CUTOFF_REQUIRED: z' })).toBe('Defina a data de corte antes de liberar a produção deste emissor.');
    expect(nfseSaveErrorMessage(null)).toBe('Erro ao salvar.');
  });
});
