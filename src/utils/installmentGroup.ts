/**
 * Receitas parceladas no cartão viram N transações com o sufixo " (i/N)" na descrição.
 * Excluir só uma delas volta o item do orçamento para pendente e deixa as demais
 * órfãs no financeiro — por isso a exclusão precisa achar o grupo inteiro.
 */

const INSTALLMENT_SUFFIX = /\s*\((\d+)\/(\d+)\)\s*$/;

export interface InstallmentInfo {
    base: string;
    index: number;
    total: number;
}

export function parseInstallmentSuffix(description: string | null | undefined): InstallmentInfo | null {
    if (!description) return null;
    const match = description.match(INSTALLMENT_SUFFIX);
    if (!match) return null;
    const index = Number(match[1]);
    const total = Number(match[2]);
    if (total < 2 || index < 1 || index > total) return null;
    return { base: description.slice(0, match.index).trim(), index, total };
}

export interface InstallmentCandidate {
    id: string;
    description?: string | null;
    patient_id?: string | null;
    related_entity_id?: string | null;
    tooth_index?: number | null;
    payment_method?: string | null;
}

/** Filtra, entre os candidatos, as parcelas do mesmo pagamento que `target` (inclui o próprio). */
export function findInstallmentGroup<T extends InstallmentCandidate>(target: T, candidates: T[]): T[] {
    const info = parseInstallmentSuffix(target.description);
    if (!info) return [target];

    const group = candidates.filter(c => {
        if (c.id === target.id) return true;
        const ci = parseInstallmentSuffix(c.description);
        return !!ci
            && ci.total === info.total
            && ci.base === info.base
            && (c.patient_id ?? null) === (target.patient_id ?? null)
            && (c.related_entity_id ?? null) === (target.related_entity_id ?? null)
            && (c.tooth_index ?? null) === (target.tooth_index ?? null)
            && (c.payment_method ?? null) === (target.payment_method ?? null);
    });

    if (!group.some(c => c.id === target.id)) group.push(target);
    return group;
}
