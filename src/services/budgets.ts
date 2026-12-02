import { supabase } from '@/lib/supabase';
import type { Budget, BudgetInsert, BudgetUpdate, BudgetItem, BudgetItemInsert, BudgetWithItems } from '@/types/database';
import { calculateBudgetStatus, getToothNetValue } from '@/utils/budgetUtils';
import { getClinicContext } from './clinicContext';
import { logger } from '@/utils/logger';
import { checkPaymentsNfse, NfseActiveNoteError, toNfseDeleteError } from './nfsePaymentGuard';

const MAX_ITEM_VALUE_CENTS = 10_000_000; // R$ 100.000,00

function validateBudgetItems(items: Omit<BudgetItemInsert, 'budget_id'>[]) {
    for (const item of items) {
        const val = (item as any).value;
        if (val !== undefined && val !== null) {
            const num = typeof val === 'string' ? Number(val) : val;
            if (!Number.isFinite(num) || num < 0 || num > MAX_ITEM_VALUE_CENTS) {
                throw new Error('Valor do item inválido. Deve ser entre R$ 0,00 e R$ 100.000,00.');
            }
        }
    }
}

export const budgetsService = {
    async getByPatient(patientId: string): Promise<BudgetWithItems[]> {
        const { data, error } = await supabase
            .from('budgets')
            .select(`
        *,
        budget_items (*)
      `)
            .eq('patient_id', patientId)
            .is('deleted_at', null)
            .order('created_at', { ascending: false });

        if (error) throw error;

        // Fetch creator names for budgets with created_by
        const budgets = data || [];
        const responsibleIds = budgets.map((b: any) => {
            try {
                return JSON.parse(b.notes || '{}')?.responsibleDentistId || null;
            } catch {
                return null;
            }
        });
        const creatorIds = [...new Set([...budgets.map(b => b.created_by), ...responsibleIds].filter(Boolean))];

        let creatorNames: Record<string, string> = {};
        if (creatorIds.length > 0) {
            const { data: profiles } = await supabase.rpc('get_profiles_for_users', { user_ids: creatorIds });
            if (profiles) {
                creatorNames = profiles.reduce((acc: Record<string, string>, p: any) => {
                    acc[p.id] = p.full_name || p.email;
                    return acc;
                }, {});
            }
        }

        return budgets.map(b => ({
            ...b,
            created_by_name: b.created_by ? creatorNames[b.created_by] || null : null,
            responsible_dentist_name: (() => {
                try {
                    const parsed = JSON.parse((b as any).notes || '{}');
                    return parsed.responsibleDentistName || (parsed.responsibleDentistId ? creatorNames[parsed.responsibleDentistId] : null);
                } catch {
                    return null;
                }
            })(),
        })) as BudgetWithItems[];
    },

    async create(budget: BudgetInsert, items: Omit<BudgetItemInsert, 'budget_id'>[]): Promise<BudgetWithItems> {
        validateBudgetItems(items);

        const { userId, clinicId } = await getClinicContext();

        const { data: budgetData, error: budgetError } = await supabase
            .from('budgets')
            .insert({ ...budget, clinic_id: clinicId, created_by: userId })
            .select()
            .single();

        if (budgetError) throw budgetError;
        if (!budgetData) throw new Error('Failed to create budget');

        // Create budget items
        if (items.length > 0) {
            const itemsWithBudgetId = items.map(item => ({
                ...item,
                budget_id: budgetData.id,
            }));

            const { error: itemsError } = await supabase
                .from('budget_items')
                .insert(itemsWithBudgetId);

            if (itemsError) throw itemsError;
        }

        // Return full budget with items
        return this.getById(budgetData.id);
    },

    async getById(id: string): Promise<BudgetWithItems> {
        const { clinicId } = await getClinicContext();
        const { data, error } = await supabase
            .from('budgets')
            .select(`
        *,
        budget_items (*)
      `)
            .eq('id', id)
            .eq('clinic_id', clinicId)
            .single();

        if (error) throw error;
        if (!data) throw new Error('Budget not found');
        return data as unknown as BudgetWithItems;
    },

    async update(id: string, budget: BudgetUpdate): Promise<Budget> {
        const { clinicId } = await getClinicContext();
        const { data, error } = await supabase
            .from('budgets')
            .update(budget)
            .eq('id', id)
            .eq('clinic_id', clinicId)
            .select()
            .single();

        if (error) throw error;
        if (!data) throw new Error('Failed to update budget');
        return data as Budget;
    },

    // Soft-delete: marca deleted_at em vez de apagar. Não dispara o CASCADE de
    // payment_receivables, então parcelas e recebimentos são preservados e o
    // orçamento pode ser restaurado. Ver migração 20260626_budgets_soft_delete.
    async delete(id: string): Promise<void> {
        const { clinicId } = await getClinicContext();

        const { data: deleted, error } = await supabase
            .from('budgets')
            .update({ deleted_at: new Date().toISOString() } as any)
            .eq('id', id)
            .eq('clinic_id', clinicId)
            .is('deleted_at', null)
            .select('id');

        if (error) throw error;
        if (!deleted || deleted.length === 0) {
            throw new Error('Não foi possível excluir o orçamento. Verifique se você tem permissão.');
        }
    },

    // Parcelas, receitas, notas fiscais e ordens de prótese apontam para o item
    // pela POSIÇÃO dele no array `teeth` do notes. Quando um item é removido,
    // os itens seguintes descem uma posição — sem este ajuste esses vínculos
    // passariam a apontar para o item errado.
    async reindexItemRefs(budgetId: string, removedIndex: number): Promise<void> {
        const { clinicId } = await getClinicContext();

        // manualOnly: notas emitidas pelo app (issuer_id preenchido) nunca são alteradas aqui.
        const shift = async (table: string, indexCol: string, budgetCol: string, manualOnly = false) => {
            let select = (supabase as any)
                .from(table)
                .select(`id, ${indexCol}`)
                .eq('clinic_id', clinicId)
                .eq(budgetCol, budgetId)
                .gt(indexCol, removedIndex);
            if (manualOnly) select = select.is('issuer_id', null);
            const { data, error } = await select;
            if (error) throw error;
            for (const row of (data || [])) {
                let update = (supabase as any)
                    .from(table)
                    .update({ [indexCol]: row[indexCol] - 1 })
                    .eq('id', row.id);
                if (manualOnly) update = update.is('issuer_id', null);
                const { error: upError } = await update;
                if (upError) throw upError;
            }
        };

        await shift('payment_receivables', 'tooth_index', 'budget_id');
        await shift('financial_transactions', 'tooth_index', 'related_entity_id');
        await shift('nfse_documents', 'tooth_index', 'budget_id', true);
        await shift('prosthesis_orders', 'budget_tooth_index', 'budget_id');
    },

    // Remove um único item (dente/tratamento) do orçamento, preservando os demais.
    async removeItem(budgetId: string, itemIndex: number): Promise<{ budgetDeleted: boolean }> {
        return this.removeItems(budgetId, [itemIndex]);
    },

    // Remove itens específicos do orçamento, preservando os demais. Itens pagos
    // ou parcialmente pagos têm receitas, parcelas e notas vinculadas e não
    // podem ser removidos por aqui.
    async removeItems(budgetId: string, itemIndices: number[]): Promise<{ budgetDeleted: boolean }> {
        const { clinicId } = await getClinicContext();

        const { data: budget, error } = await supabase
            .from('budgets')
            .select('id, notes')
            .eq('id', budgetId)
            .eq('clinic_id', clinicId)
            .is('deleted_at', null)
            .single();
        if (error) throw error;

        let parsed: any;
        try {
            parsed = JSON.parse((budget as any).notes || '{}');
        } catch {
            throw new Error('Não foi possível ler os itens deste orçamento.');
        }
        const teeth: any[] = Array.isArray(parsed.teeth) ? parsed.teeth : [];

        const indices = [...new Set(itemIndices)].sort((a, b) => b - a);
        if (indices.length === 0) throw new Error('Nenhum item selecionado.');
        for (const idx of indices) {
            const item = teeth[idx];
            if (!item) throw new Error('Item não encontrado no orçamento.');
            if (item.status === 'paid' || item.status === 'completed' || item.status === 'partially_paid') {
                throw new Error('Itens pagos ou parcialmente pagos não podem ser removidos.');
            }
        }

        // Sem itens restantes o orçamento ficaria vazio; vai inteiro para a lixeira.
        if (indices.length >= teeth.length) {
            await this.delete(budgetId);
            return { budgetDeleted: true };
        }

        const removeSet = new Set(indices);
        const newTeeth = teeth.filter((_, i) => !removeSet.has(i));
        const value = newTeeth.reduce((sum, t) => sum + getToothNetValue(t), 0);
        const treatment = [...new Set(newTeeth.flatMap(t => t.treatments || []))].join(', ');

        await this.update(budgetId, {
            notes: JSON.stringify({ ...parsed, teeth: newTeeth }),
            value,
            treatment,
            status: calculateBudgetStatus(newTeeth),
        });

        // Descendente: cada ajuste é aplicado sobre os índices como estavam antes dele.
        for (const idx of indices) {
            await this.reindexItemRefs(budgetId, idx);
        }
        return { budgetDeleted: false };
    },

    // Restaura um orçamento da lixeira.
    async restore(id: string): Promise<void> {
        const { clinicId } = await getClinicContext();
        const { error } = await supabase
            .from('budgets')
            .update({ deleted_at: null } as any)
            .eq('id', id)
            .eq('clinic_id', clinicId);
        if (error) throw error;
    },

    // O que a exclusão definitiva vai levar junto — usado no diálogo de
    // confirmação da lixeira para o usuário saber o impacto antes de apagar.
    // txIds: receitas do orçamento, para conferir as notas fiscais antes.
    async getHardDeleteImpact(id: string): Promise<{ txCount: number; txTotal: number; nfseCount: number; txIds: string[] }> {
        const { clinicId } = await getClinicContext();
        const [txRes, nfseRes] = await Promise.all([
            supabase
                .from('financial_transactions')
                .select('id, amount')
                .eq('clinic_id', clinicId)
                .eq('type', 'income')
                .eq('related_entity_id', id),
            supabase
                .from('nfse_documents')
                .select('id', { count: 'exact', head: true })
                .eq('clinic_id', clinicId)
                .eq('budget_id', id)
                .eq('issued_externally', true),
        ]);
        const txs = txRes.data || [];
        return {
            txCount: txs.length,
            txTotal: txs.reduce((s, t: any) => s + Number(t.amount || 0), 0),
            nfseCount: nfseRes.count || 0,
            txIds: txs.map((t: any) => t.id as string),
        };
    },

    // Exclusão DEFINITIVA (apaga de vez; dispara o CASCADE das parcelas).
    // Usada apenas pelo "excluir definitivamente" dentro da lixeira.
    // Receitas, itens e o orçamento saem numa transação só no servidor
    // (hard_delete_budget, migration 20261202_nfse_fase2_delete_group.sql):
    // receita com nota do app ativa, ou sem permissão para excluir as receitas
    // (só admin/gerente), barra tudo — antes o erro/0 linhas da exclusão das
    // receitas era ignorado e o orçamento sumia deixando pagamento órfão.
    // Marcações "emitida fora do sistema" e notas anexadas NÃO são apagadas
    // (registram nota real emitida): ficam como histórico, sem orçamento.
    async hardDelete(id: string): Promise<void> {
        const { clinicId } = await getClinicContext();

        const { data: incomes, error: incomesError } = await supabase
            .from('financial_transactions')
            .select('id')
            .eq('clinic_id', clinicId)
            .eq('type', 'income')
            .eq('related_entity_id', id);
        if (incomesError) throw incomesError;

        const { blocking } = await checkPaymentsNfse((incomes || []).map((t: any) => t.id as string));
        if (blocking.length > 0) throw new NfseActiveNoteError(undefined, blocking);

        const { error } = await (supabase as any).rpc('hard_delete_budget', { p_budget_id: id });
        if (error) {
            if (String(error.message || '').startsWith('BUDGET_NOT_DELETED')) {
                throw new Error('Não foi possível excluir o orçamento. Verifique se você tem permissão.');
            }
            throw toNfseDeleteError(error);
        }
    },

    // Orçamentos na lixeira de um paciente (para restaurar / excluir de vez).
    async listDeletedByPatient(patientId: string): Promise<BudgetWithItems[]> {
        const { data, error } = await supabase
            .from('budgets')
            .select(`
        *,
        budget_items (*)
      `)
            .eq('patient_id', patientId)
            .not('deleted_at', 'is', null)
            .order('deleted_at', { ascending: false });

        if (error) throw error;
        return (data || []) as unknown as BudgetWithItems[];
    },

    async updateStatus(id: string, status: Budget['status']): Promise<Budget> {
        return this.update(id, { status });
    },

    async getAllPending(clinicId?: string): Promise<{ budgetId: string; patientId: string; patientName: string; date: string; tooth: any; totalBudgetValue: number }[]> {
        const resolvedClinicId = clinicId || (await getClinicContext()).clinicId;

        const { data, error } = await supabase.rpc('get_pending_budget_items', {
            p_clinic_id: resolvedClinicId,
        });

        if (error) throw error;

        return (data || []).map((row: any) => ({
            budgetId: row.budget_id,
            patientId: row.patient_id,
            patientName: row.patient_name || 'Paciente',
            date: row.budget_date,
            tooth: row.tooth,
            totalBudgetValue: row.total_budget_value,
        }));
    },

    async getPendingCount(clinicId?: string): Promise<number> {
        const resolvedClinicId = clinicId || (await getClinicContext()).clinicId;

        const { data, error } = await supabase.rpc('get_pending_budget_count', {
            p_clinic_id: resolvedClinicId,
        });

        if (error) throw error;
        return data ?? 0;
    },

    async getPendingPatientsCount(clinicId?: string): Promise<number> {
        const resolvedClinicId = clinicId || (await getClinicContext()).clinicId;

        const { data, error } = await supabase.rpc('get_pending_patients_count', {
            p_clinic_id: resolvedClinicId,
        });

        if (error) throw error;
        return data ?? 0;
    },

    async updateToothStatus(budgetId: string, toothIndex: number, newStatus: 'paid' | 'completed'): Promise<void> {
        const budget = await this.getById(budgetId);
        const parsed = JSON.parse(budget.notes || '{}');
        const teeth = parsed.teeth as any[];
        if (!teeth || !teeth[toothIndex]) throw new Error('Tooth not found');

        teeth[toothIndex] = { ...teeth[toothIndex], status: newStatus };

        const newBudgetStatus = calculateBudgetStatus(teeth);
        const updatedNotes = JSON.stringify({ ...parsed, teeth });

        await this.update(budgetId, {
            notes: updatedNotes,
            status: newBudgetStatus,
        });
    },

    async reconcileAllStatuses(): Promise<void> {
        const { clinicId } = await getClinicContext();
        const { data, error } = await supabase
            .from('budgets')
            .select('id, notes, status')
            .eq('clinic_id', clinicId);

        if (error) throw error;
        const budgets = data || [];

        // Group budgets by their calculated status to do batch updates
        const statusGroups: Record<string, string[]> = {};

        for (const budget of budgets) {
            if (!budget.notes) continue;
            try {
                const parsed = JSON.parse(budget.notes);
                if (parsed.teeth && Array.isArray(parsed.teeth)) {
                    const calculatedStatus = calculateBudgetStatus(parsed.teeth);
                    if (calculatedStatus !== budget.status) {
                        if (!statusGroups[calculatedStatus]) statusGroups[calculatedStatus] = [];
                        statusGroups[calculatedStatus].push(budget.id);
                    }
                }
            } catch (e) {
                logger.error(`Error parsing budget ${budget.id}`, e);
            }
        }

        // Batch update by status
        await Promise.all(
            Object.entries(statusGroups).map(([status, ids]) =>
                supabase
                    .from('budgets')
                    .update({ status })
                    .in('id', ids)
            )
        );
    }
};
