import { describe, it, expect } from 'vitest';
import { applyPersonKind, toInput, type FormState } from '@/components/nfse/NfseIssuerSettings';

const base: FormState = {
  person_kind: 'pfae', document: '12345678000195', holder_cpf: '12345678909', legal_name: 'X',
  municipal_registration: '', city_ibge_code: '3550308', address_uf: 'SP', tax_regime: 'pf_contribuinte',
  simples_anexo: '', special_regime: '0', service_code: '041201', iss_rate: '', default_description: '',
};

const PJ_REGIMES = ['simples', 'mei', 'presumido', 'real'];

describe('troca de tipo de pessoa reseta o regime', () => {
  it('pfae → pj: regime vira simples (nunca pf_contribuinte num PJ)', () => {
    const f = applyPersonKind(base, 'pj');
    expect(f.person_kind).toBe('pj');
    expect(f.tax_regime).toBe('simples');
    expect(PJ_REGIMES).toContain(toInput(f).tax_regime);
  });

  it('pf → pj também', () => {
    const f = applyPersonKind({ ...base, person_kind: 'pf', tax_regime: 'pf_nao_contribuinte' }, 'pj');
    expect(f.tax_regime).toBe('simples');
    expect(toInput(f).tax_regime).toBe('simples');
  });

  it('pj → pfae / pf: regime de pessoa física e anexo do Simples limpo', () => {
    const pj: FormState = { ...base, person_kind: 'pj', tax_regime: 'presumido', simples_anexo: 'III' };
    const a = applyPersonKind(pj, 'pfae');
    expect(a.tax_regime).toBe('pf_contribuinte');
    expect(a.simples_anexo).toBe('');
    const b = applyPersonKind(pj, 'pf');
    expect(b.tax_regime).toBe('pf_nao_contribuinte');
    expect(toInput(b).simples_anexo).toBeNull();
  });

  it('mesmo tipo: não mexe no regime escolhido', () => {
    const pj: FormState = { ...base, person_kind: 'pj', tax_regime: 'real' };
    expect(applyPersonKind(pj, 'pj').tax_regime).toBe('real');
  });
});
