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
