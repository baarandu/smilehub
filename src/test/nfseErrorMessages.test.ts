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
