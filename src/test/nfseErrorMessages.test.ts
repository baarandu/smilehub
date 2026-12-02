import { describe, it, expect } from 'vitest';
import { nfseErrorMessage } from '@/components/nfse/nfseErrorMessages';

describe('nfseErrorMessage', () => {
  it('client_config: falha local de configuração, não "governo indisponível"', () => {
    const msg = nfseErrorMessage({ code: 'client_config' });
    expect(msg).toBe('Falha de configuração do certificado no servidor — contate o suporte');
    expect(msg).not.toMatch(/governo/i);
  });

  it('expired continua com a mensagem de certificado vencido', () => {
    expect(nfseErrorMessage({ code: 'expired' })).toMatch(/vencido/i);
  });
});

describe('nfseErrorMessage: rejeição da emissão', () => {
  it('note_rejected fala da nota, não da verificação, e traz o motivo do governo', () => {
    const msg = nfseErrorMessage({ code: 'note_rejected', codes: [{ code: 'E0712', message: 'E0712: motivo' }] });
    expect(msg).toBe('A nota foi rejeitada pelo governo: E0712: motivo');
    expect(msg).not.toMatch(/verificação/i);
  });
});

describe('nfseErrorMessage: fase 2', () => {
  const KEYS = [
    'production_locked', 'not_app_note', 'not_withdrawable', 'not_withdrawable_in_flight', 'cancel_not_found',
    'cancel_unconfirmed', 'taker_override_required_in_test', 'external_note', 'before_cutoff', 'cutoff_not_set',
    'patient_credit', 'payment_date_missing', 'future_competence', 'dest_unsupported_in_production', 'not_due',
    'queued', 'pending_check',
  ];
  it.each(KEYS)('%s tem mensagem própria', (code) => {
    const msg = nfseErrorMessage({ code });
    expect(msg).not.toMatch(/^Não foi possível concluir/);
    expect(msg.length).toBeGreaterThan(8);
    expect(msg.length).toBeLessThan(160);
  });
  it('external_note usa o texto combinado', () => {
    expect(nfseErrorMessage({ code: 'external_note' })).toBe('Já marcada como emitida fora do sistema');
  });
  it('not_app_note explica que nota de fora não é cancelada pelo sistema', () => {
    expect(nfseErrorMessage({ code: 'not_app_note' })).toMatch(/fora do sistema.*cancel/i);
  });
  it('cancel_unconfirmed nunca diz que foi cancelada', () => {
    expect(nfseErrorMessage({ code: 'cancel_unconfirmed' })).toMatch(/verificação/);
  });
});
