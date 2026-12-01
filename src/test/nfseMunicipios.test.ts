import { describe, it, expect } from 'vitest';
import { findMunicipioCode, isKnownMunicipio, normalizeUf, loadMunicipios } from '@/components/nfse/municipios';

const list = [['3550308', 'São Paulo', 'SP'], ['3304557', 'Rio de Janeiro', 'RJ']] as const;

describe('municipios', () => {
  it('busca por nome normalizado + UF', () => {
    expect(findMunicipioCode(list, 'sao paulo', 'SP')).toBe('3550308');
    expect(findMunicipioCode(list, ' SÃO  PAULO ', 'sp')).toBe('3550308');
    expect(findMunicipioCode(list, 'sao paulo', 'RJ')).toBeNull();
  });
  it('valida por pertencimento à lista, não por dígito verificador', () => {
    expect(isKnownMunicipio(list, '3550308')).toBe(true);
    expect(isKnownMunicipio(list, '3550309')).toBe(false);
  });
  it('normalizeUf aceita só UFs válidas', () => {
    expect(normalizeUf(' sp ', ['SP'])).toBe('SP');
    expect(normalizeUf('XX', ['SP'])).toBe('');
    expect(normalizeUf(null, ['SP'])).toBe('');
  });
  it('lista real carrega sob demanda e contém SP e rejeita 3550309', async () => {
    const real = await loadMunicipios();
    expect(real.length).toBeGreaterThan(5500);
    expect(findMunicipioCode(real, 'sao paulo', 'SP')).toBe('3550308');
    expect(isKnownMunicipio(real, '3550309')).toBe(false);
  });
});
