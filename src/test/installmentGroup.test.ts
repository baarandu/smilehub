import { describe, it, expect } from 'vitest';
import { parseInstallmentSuffix, findInstallmentGroup } from '@/utils/installmentGroup';

describe('parseInstallmentSuffix', () => {
    it('reconhece o sufixo (i/N)', () => {
        expect(parseInstallmentSuffix('Coroa - Dente 36 (Crédito - VISA / MASTERCARD) (3/10)'))
            .toEqual({ base: 'Coroa - Dente 36 (Crédito - VISA / MASTERCARD)', index: 3, total: 10 });
    });

    it('ignora receita sem parcela', () => {
        expect(parseInstallmentSuffix('Canal (Crédito - VISA / MASTERCARD) - Dente 15')).toBeNull();
        expect(parseInstallmentSuffix(null)).toBeNull();
    });

    it('ignora sufixos inválidos', () => {
        expect(parseInstallmentSuffix('X (1/1)')).toBeNull();
        expect(parseInstallmentSuffix('X (4/3)')).toBeNull();
    });
});

describe('findInstallmentGroup', () => {
    const base = { patient_id: 'p1', related_entity_id: 'b1', tooth_index: 1, payment_method: 'credit' };
    const p = (id: string, description: string, extra: object = {}) => ({ id, description, ...base, ...extra });

    it('acha todas as parcelas do mesmo pagamento e ignora o resto', () => {
        const target = p('a', 'Extração (Crédito) - Dente 36 (2/3)');
        const candidates = [
            p('a', 'Extração (Crédito) - Dente 36 (2/3)'),
            p('b', 'Extração (Crédito) - Dente 36 (1/3)'),
            p('c', 'Extração (Crédito) - Dente 36 (3/3)'),
            p('full', 'Extração (Crédito) - Dente 36'),                       // receita cheia (antecipada)
            p('other-tooth', 'Extração (Crédito) - Dente 36 (1/3)', { tooth_index: 2 }),
            p('other-n', 'Extração (Crédito) - Dente 36 (1/2)'),
            p('other-budget', 'Extração (Crédito) - Dente 36 (1/3)', { related_entity_id: 'b2' }),
        ];
        expect(findInstallmentGroup(target, candidates).map(c => c.id).sort()).toEqual(['a', 'b', 'c']);
    });

    it('receita sem parcela retorna só ela', () => {
        const target = p('full', 'Extração (Crédito) - Dente 36');
        expect(findInstallmentGroup(target, [target, p('b', 'Extração (Crédito) - Dente 36 (1/3)')]).map(c => c.id))
            .toEqual(['full']);
    });
});
