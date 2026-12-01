import { supabase } from '@/lib/supabase';
import { getClinicContext, getClinicContextWithRole } from './clinicContext';
import type { FinancialTransaction, FinancialTransactionInsert } from '@/types/database';
import { getToothDisplayName, type ToothEntry } from '@/utils/budgetUtils';
import { logger } from '@/utils/logger';
import { toLocalDateString } from '@/utils/formatters';
import { parseInstallmentSuffix, findInstallmentGroup } from '@/utils/installmentGroup';

export const financialService = {
    /**
     * Get user role and clinic info
     * Returns { userId, clinicId, role, canSeeAllFinancials }
     */
    async getUserContext(): Promise<{
        userId: string;
        clinicId: string;
        role: string;
        canSeeAllFinancials: boolean;
    } | null> {
        const context = await getClinicContextWithRole();
        if (!context) return null;
        const { userId: userIdVal, clinicId, role, roles } = context;

        const userRoles: string[] = roles || [role];
        // Owners, admins, and managers can see all financials
        // Dentists and other roles only see their own transactions
        const canSeeAll = userRoles.some(r => ['owner', 'admin', 'manager'].includes(r));

        return {
            userId: userIdVal,
            clinicId,
            role,
            canSeeAllFinancials: canSeeAll
        };
    },

    async getTransactions(start: Date, end: Date, page?: number, pageSize = 500): Promise<any[]> {
        // Get user context to determine filtering
        const context = await this.getUserContext();

        if (!context) return [];

        let query = supabase
            .from('financial_transactions')
            .select('*, patients(name)')
            .eq('clinic_id', context.clinicId)
            .gte('date', toLocalDateString(start))
            .lte('date', toLocalDateString(end))
            .order('date', { ascending: false })
            .order('created_at', { ascending: false });

        // If user is a dentist (not owner/admin), filter by their user_id
        if (!context.canSeeAllFinancials) {
            query = query.eq('user_id', context.userId);
        }

        if (page !== undefined) {
            const from = page * pageSize;
            query = query.range(from, from + pageSize - 1);
        }

        const { data, error } = await query;

        if (error) throw error;

        // Fetch creator and dentist names
        const transactions = data || [];
        const creatorIds = [...new Set(transactions.map(t => t.created_by || t.user_id).filter(Boolean))];
        const dentistIds = [...new Set(transactions.map(t => t.dentist_id).filter(Boolean))];
        const allUserIds = [...new Set([...creatorIds, ...dentistIds])];

        let profileNames: Record<string, string> = {};
        if (allUserIds.length > 0) {
            const { data: profiles } = await supabase.rpc('get_profiles_for_users', { user_ids: allUserIds });
            if (profiles) {
                profileNames = profiles.reduce((acc: Record<string, string>, p: any) => {
                    acc[p.id] = p.full_name || p.email;
                    return acc;
                }, {});
            }
        }

        return transactions.map(t => ({
            ...t,
            created_by_name: profileNames[t.created_by || t.user_id] || null,
            dentist_name: t.dentist_id ? (profileNames[t.dentist_id] || null) : null
        }));
    },

    async createTransaction(transaction: FinancialTransactionInsert): Promise<FinancialTransaction> {
        const { userId, clinicId } = await getClinicContext();

        const cardMachineId = (transaction as any).card_machine_id || null;
        const revenueType = (transaction as any).revenue_type || 'individual';

        // Determine dentist_id: card machine's dentist > explicit > from budget > current user if dentist
        let dentistId = (transaction as any).dentist_id || null;

        // Highest priority: if a card machine is provided and it has a dentist atrelada,
        // attribute the revenue to that dentist (overrides budget/user fallback).
        if (revenueType !== 'clinic' && cardMachineId) {
            const { data: machine } = await supabase
                .from('card_machines')
                .select('dentist_id')
                .eq('id', cardMachineId)
                .maybeSingle();
            if (machine && (machine as any).dentist_id) {
                dentistId = (machine as any).dentist_id;
            }
        }

        if (!dentistId && revenueType !== 'clinic' && transaction.type === 'income' && (transaction as any).related_entity_id) {
            const { data: budget } = await supabase
                .from('budgets')
                .select('created_by, notes')
                .eq('id', (transaction as any).related_entity_id)
                .maybeSingle();
            if (budget) {
                let responsibleDentistId: string | null = null;
                try {
                    responsibleDentistId = JSON.parse((budget as any).notes || '{}')?.responsibleDentistId || null;
                } catch {
                    responsibleDentistId = null;
                }
                dentistId = responsibleDentistId || budget.created_by || null;
            }
        }

        if (!dentistId && revenueType !== 'clinic' && transaction.type === 'income') {
            const { data: cu } = await supabase
                .from('clinic_users')
                .select('roles')
                .eq('clinic_id', clinicId)
                .eq('user_id', userId)
                .maybeSingle();
            if (cu && (cu as any).roles && (cu as any).roles.includes('dentist')) {
                dentistId = userId;
            }
        }

        const { data, error } = await supabase
            .from('financial_transactions')
            .insert({
                ...transaction,
                clinic_id: clinicId,
                user_id: userId,
                created_by: userId,
                dentist_id: revenueType === 'clinic' ? null : dentistId,
            } as any)
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    async listDentists(): Promise<Array<{ id: string; name: string }>> {
        const { clinicId } = await getClinicContext();
        const { data, error } = await supabase
            .from('clinic_users')
            .select('user_id, role, roles')
            .eq('clinic_id', clinicId);
        if (error) throw error;

        const dentistIds = [...new Set((data || [])
            .filter((u: any) => {
                const roles = Array.isArray(u.roles) ? u.roles : [u.role].filter(Boolean);
                return roles.some((role: string) => ['dentist', 'owner', 'admin'].includes(role));
            })
            .map((u: any) => u.user_id)
            .filter(Boolean))] as string[];

        if (dentistIds.length === 0) return [];

        const { data: profiles } = await supabase.rpc('get_profiles_for_users', { user_ids: dentistIds });
        const names = ((profiles || []) as any[]).reduce((acc, p) => {
            acc[p.id] = p.full_name || p.email || 'Sem nome';
            return acc;
        }, {} as Record<string, string>);

        return dentistIds.map((id) => ({ id, name: names[id] || 'Sem nome' }));
    },

    async createExpense(expense: {
        amount: number;
        description: string;
        category: string;
        date: string;
        location?: string | null;
        related_entity_id?: string | null;
        receipt_attachment_url?: string | null;
        payment_status?: 'paid' | 'pending';
    }): Promise<FinancialTransaction> {
        const { userId, clinicId } = await getClinicContext();

        // Determine payment_status:
        // If explicitly provided, use it. Otherwise, auto-detect by date:
        // future date → 'pending', today or past → 'paid'
        let paymentStatus = expense.payment_status;
        if (!paymentStatus) {
            const expenseDate = new Date(expense.date + 'T00:00:00');
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            paymentStatus = expenseDate > today ? 'pending' : 'paid';
        }

        const { data, error } = await supabase
            .from('financial_transactions')
            .insert({
                type: 'expense',
                amount: expense.amount,
                description: expense.description,
                category: expense.category,
                date: expense.date,
                location: expense.location || null,
                related_entity_id: expense.related_entity_id || null,
                receipt_attachment_url: expense.receipt_attachment_url || null,
                payment_status: paymentStatus,
                paid_at: paymentStatus === 'paid' ? new Date().toISOString() : null,
                clinic_id: clinicId,
                user_id: userId,
                created_by: userId
            })
            .select()
            .single();

        if (error) throw error;
        return data;
    },

    /**
     * Upload a receipt file for an expense to the expense-receipts bucket.
     * Returns the storage path, which should be stored in receipt_attachment_url.
     */
    async uploadExpenseReceipt(file: File): Promise<string> {
        const { clinicId } = await getClinicContext();
        const ext = file.name.split('.').pop() || 'bin';
        const safe = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const path = `${clinicId}/${Date.now()}_${safe}`;

        const { error } = await supabase.storage
            .from('expense-receipts')
            .upload(path, file, { upsert: false, contentType: file.type });
        if (error) throw error;
        return path;
    },

    async getReceiptSignedUrl(path: string, expiresIn = 300): Promise<string> {
        const { data, error } = await supabase.storage
            .from('expense-receipts')
            .createSignedUrl(path, expiresIn);
        if (error) throw error;
        return data.signedUrl;
    },

    async deleteReceipt(path: string): Promise<void> {
        await supabase.storage.from('expense-receipts').remove([path]);
    },

    async confirmExpense(id: string, date?: string): Promise<void> {
        const { error } = await supabase
            .from('financial_transactions')
            .update({
                payment_status: 'paid',
                paid_at: new Date().toISOString(),
                ...(date ? { date } : {})
            })
            .eq('id', id);

        if (error) throw error;
    },

    async updateTransaction(id: string, updates: Partial<FinancialTransactionInsert>): Promise<void> {
        const { error } = await supabase
            .from('financial_transactions')
            .update(updates)
            .eq('id', id);

        if (error) throw error;
    },

    async getByRecurrenceId(recurrenceId: string): Promise<FinancialTransaction[]> {
        const { data, error } = await supabase
            .from('financial_transactions')
            .select('*')
            .eq('recurrence_id', recurrenceId)
            .order('date', { ascending: true });

        if (error) throw error;
        return data || [];
    },

    async updateRecurrence(recurrenceId: string, updates: any): Promise<void> {
        const { error } = await supabase
            .from('financial_transactions')
            .update(updates)
            .eq('recurrence_id', recurrenceId);

        if (error) throw error;
    },

    async deleteTransaction(id: string): Promise<void> {
        const { error } = await supabase
            .from('financial_transactions')
            .delete()
            .eq('id', id);

        if (error) throw error;
    },

    async deleteRecurrence(recurrenceId: string): Promise<void> {
        const { error } = await supabase
            .from('financial_transactions')
            .delete()
            .eq('recurrence_id', recurrenceId);

        if (error) throw error;
    },

    // Delete income and revert linked budget tooth to approved status
    async deleteIncomeAndRevertBudget(transactionId: string, orthoAction: 'delete' | 'pause' | 'keep' = 'delete'): Promise<void> {
        const { clinicId } = await getClinicContext();

        // 1. Get the transaction to find the linked budget
        const { data: transaction, error: fetchError } = await supabase
            .from('financial_transactions')
            .select('*')
            .eq('id', transactionId)
            .eq('clinic_id', clinicId)
            .single();

        if (fetchError) throw fetchError;
        if (!transaction) throw new Error('Transaction not found');

        const txn = transaction;

        // 1b. If this income came from a split-payment parcela, revert that parcela to
        // pending and re-sync the tooth from the receivables. Without this the parcela
        // stays 'confirmed' and the patient ledger keeps counting money that no longer
        // exists in Financeiro. This replaces the fragile description-based revert below.
        const { data: linkedReceivable } = await supabase
            .from('payment_receivables')
            .select('id, split_group_id, budget_id, tooth_index')
            .eq('financial_transaction_id', transactionId)
            .eq('clinic_id', clinicId)
            .maybeSingle();

        let handledBySplit = false;
        if (linkedReceivable) {
            handledBySplit = true;
            const lr = linkedReceivable as any;
            await supabase
                .from('payment_receivables')
                .update({ status: 'pending', confirmed_at: null, confirmed_by: null, financial_transaction_id: null })
                .eq('id', lr.id);

            // Re-sync the tooth's splitPayments + status from the (now reverted) receivables.
            const { receivablesService } = await import('./receivables');
            await receivablesService._syncBudgetToothStatus(lr.split_group_id, lr.budget_id, lr.tooth_index);
        }

        // 2. If there's a linked budget (related_entity_id), revert the specific tooth status
        if (!handledBySplit && txn.related_entity_id) {
            const budgetId = txn.related_entity_id;

            // Get the budget
            const { data: budget, error: budgetError } = await supabase
                .from('budgets')
                .select('notes, status')
                .eq('id', budgetId)
                .single();

            const budgetData = budget;

            if (!budgetError && budgetData && budgetData.notes) {
                try {
                    const parsed = JSON.parse(budgetData.notes);
                    if (parsed.teeth && Array.isArray(parsed.teeth)) {
                        // Extract tooth identifier from transaction description
                        // Format: "Treatment1, Treatment2 (PaymentMethod) - Dente XX" or "... - Arcada Superior"
                        const description = txn.description || '';

                        // Helper to get display name for matching
                        const getToothDisplayName = (tooth: string): string => {
                            if (tooth === 'ARC_SUP') return 'Arcada Superior';
                            if (tooth === 'ARC_INF') return 'Arcada Inferior';
                            if (tooth === 'ARC_AMBAS') return 'Ambas Arcadas';
                            if (tooth.includes('Arcada')) return tooth;
                            return `Dente ${tooth}`;
                        };

                        let changed = false;
                        parsed.teeth = parsed.teeth.map((tooth: any) => {
                            // Only process paid/completed items
                            if (tooth.status !== 'paid' && tooth.status !== 'completed') {
                                return tooth;
                            }

                            // Check if this tooth matches the transaction description
                            const toothName = getToothDisplayName(tooth.tooth);
                            const treatments = tooth.treatments?.join(', ') || '';

                            // Match by tooth name in description
                            const toothMatches = description.includes(toothName);
                            // Also verify treatments match (for cases with same tooth, different treatments)
                            const treatmentsMatch = treatments && description.includes(treatments);

                            if (toothMatches && treatmentsMatch) {
                                changed = true;
                                // Revert to 'pending'
                                return { ...tooth, status: 'pending' };
                            }
                            return tooth;
                        });

                        if (changed) {
                            // Recalculate budget status
                            const allPaid = parsed.teeth.every((t: any) => t.status === 'paid' || t.status === 'completed');
                            const hasApprovedOrPaid = parsed.teeth.some((t: any) =>
                                t.status === 'approved' || t.status === 'paid' || t.status === 'completed'
                            );
                            const newStatus = allPaid ? 'completed' : (hasApprovedOrPaid ? 'approved' : 'pending');

                            await supabase
                                .from('budgets')
                                .update({
                                    notes: JSON.stringify(parsed),
                                    status: newStatus
                                })
                                .eq('id', budgetId);
                        }
                    }
                } catch (e) {
                    logger.error('Error parsing budget notes:', e);
                }
            }
        }

        // 3. If the reverted tooth has orthodontic treatment, handle the linked ortho case
        if (txn.related_entity_id && orthoAction !== 'keep') {
            const ORTHO_TREATMENTS = ['Aparelho Ortodôntico', 'Aparelho ortopédico'];
            const description = txn.description || '';
            const hasOrtho = ORTHO_TREATMENTS.some(t => description.includes(t));

            if (hasOrtho) {
                const { data: orthoCase } = await supabase
                    .from('orthodontic_cases')
                    .select('id')
                    .eq('budget_id', txn.related_entity_id)
                    .maybeSingle();

                if (orthoCase) {
                    if (orthoAction === 'delete') {
                        await supabase
                            .from('orthodontic_cases')
                            .delete()
                            .eq('id', orthoCase.id);
                    } else if (orthoAction === 'pause') {
                        await supabase
                            .from('orthodontic_cases')
                            .update({ status: 'paused' })
                            .eq('id', orthoCase.id);
                    }
                }
            }
        }

        // 4. Delete the transaction — and, if it is one parcela of a card installment
        // payment, every parcela of that payment. Step 2 reverts the whole tooth to
        // pending, so leaving the other parcelas would keep orphan income in later months
        // (and re-registering the payment would count it twice).
        const idsToDelete = handledBySplit
            ? [transactionId]
            : (await financialService.getInstallmentGroup(transactionId)).map(t => t.id);

        const { error: deleteError } = await supabase
            .from('financial_transactions')
            .delete()
            .in('id', idsToDelete.length ? idsToDelete : [transactionId])
            .eq('clinic_id', clinicId);

        if (deleteError) throw deleteError;
    },

    /**
     * Parcelas do mesmo pagamento parcelado que a receita informada (inclui ela mesma).
     * Para receita sem parcela, ou vinda de pagamento dividido (payment_receivables),
     * retorna só a própria receita.
     */
    async getInstallmentGroup(transactionId: string): Promise<Array<{ id: string; date: string; amount: number; description: string | null }>> {
        const { clinicId } = await getClinicContext();
        const cols = 'id, date, amount, description, patient_id, related_entity_id, tooth_index, payment_method';

        const { data: txn, error } = await supabase
            .from('financial_transactions')
            .select(cols)
            .eq('id', transactionId)
            .eq('clinic_id', clinicId)
            .single();
        if (error) throw error;

        const target = txn as any;
        if (!parseInstallmentSuffix(target.description) || !target.patient_id) return [target];

        const { data: linkedReceivable } = await supabase
            .from('payment_receivables' as any)
            .select('id')
            .eq('financial_transaction_id', transactionId)
            .eq('clinic_id', clinicId)
            .maybeSingle();
        if (linkedReceivable) return [target];

        let query = supabase
            .from('financial_transactions')
            .select(cols)
            .eq('clinic_id', clinicId)
            .eq('type', 'income')
            .eq('patient_id', target.patient_id);
        query = target.related_entity_id
            ? query.eq('related_entity_id', target.related_entity_id)
            : query.is('related_entity_id', null);

        const { data: candidates, error: candError } = await query;
        if (candError) throw candError;

        return findInstallmentGroup(target, (candidates || []) as any[])
            .sort((a: any, b: any) => (a.date || '').localeCompare(b.date || ''));
    },

    /**
     * Delete an expense and revert the linked shopping order to pending status if it's a materials expense
     */
    async deleteExpenseAndRevertMaterials(transactionId: string): Promise<void> {
        const { clinicId } = await getClinicContext();

        // 1. Get the expense and, for installments, find the selected and future parcels.
        const { data: transaction } = await supabase
            .from('financial_transactions')
            .select('id, category, related_entity_id, recurrence_id, date')
            .eq('id', transactionId)
            .eq('clinic_id', clinicId)
            .maybeSingle();

        if (!transaction) return;

        let transactionsToDelete = [transaction];

        if (transaction.recurrence_id && transaction.date) {
            const { data: futureTransactions, error } = await supabase
                .from('financial_transactions')
                .select('id, category, related_entity_id, recurrence_id, date')
                .eq('clinic_id', clinicId)
                .eq('recurrence_id', transaction.recurrence_id)
                .gte('date', transaction.date);

            if (error) throw error;
            transactionsToDelete = futureTransactions || transactionsToDelete;
        }

        const shoppingOrderIds = [
            ...new Set(
                transactionsToDelete
                    .filter(t => t.category === 'Materiais' && t.related_entity_id)
                    .map(t => t.related_entity_id as string)
            )
        ];

        // 2. If any deleted expense is linked to shopping orders, revert them.
        if (shoppingOrderIds.length > 0) {
            await supabase
                .from('shopping_orders')
                .update({
                    status: 'pending',
                    completed_at: null
                })
                .in('id', shoppingOrderIds);
        }

        const transactionIds = transactionsToDelete.map(t => t.id).filter(Boolean);
        if (transactionIds.length === 0) return;

        // 3. Delete the selected expense and future parcels in the same recurrence.
        const { error: deleteError } = await supabase
            .from('financial_transactions')
            .delete()
            .in('id', transactionIds)
            .eq('clinic_id', clinicId);

        if (deleteError) throw deleteError;
    },

    /**
     * Sync budget item rates to existing financial transactions
     * Called when a budget is updated to ensure proper financial reporting
     */
    async syncBudgetRates(budgetId: string, teeth: ToothEntry[]): Promise<void> {
        // 1. Fetch all income transactions linked to this budget
        const { data: transactions, error } = await supabase
            .from('financial_transactions')
            .select('*')
            .eq('related_entity_id', budgetId)
            .eq('type', 'income');

        if (error) throw error;
        if (!transactions || transactions.length === 0) return;

        // 2. Iterate through updated teeth and sync corresponding transactions
        for (const tooth of teeth) {
            // Skip invalid entries
            if (!tooth.treatments || tooth.treatments.length === 0) continue;

            const treatmentsStr = tooth.treatments.join(', ');
            const toothDisplay = getToothDisplayName(tooth.tooth);

            // Find transactions that match this tooth/item
            // Matching strategy: description must contain tooth name AND at least one of the treatments
            const matchingTransactions = transactions.filter(t => {
                const hasTooth = t.description.includes(toothDisplay);
                const hasTreatment = tooth.treatments.some(treatment => t.description.includes(treatment));
                return hasTooth && hasTreatment;
            });

            if (matchingTransactions.length === 0) continue;

            // Determine correct rate for this item
            // Priority: Item specific > Global logic (handled by caller passing loaded/merged value if possible, 
            // but here we rely on what's in the tooth object from NewBudgetDialog)
            const newRate = tooth.locationRate || 0;

            // Update found transactions
            for (const tx of matchingTransactions) {
                // Skip if rate is already correct (optimization)
                // We cast to any because standard definitions might be missing location_rate properties in some types
                const currentRate = tx.location_rate || 0;

                // Always recalculate to ensure consistency, even if rate looks same (maybe amount changed? unlikely in this context but safe)

                // Calculate new location amount (based on gross minus card fee, consistent with PaymentMethodDialog)
                const baseForLocation = tx.amount - (tx.card_fee_amount || 0);
                const newLocationAmount = (baseForLocation * newRate) / 100;

                // Recalculate net amount
                // Start with gross amount
                let newNetAmount = tx.amount;

                // Deduct known fees (if fields exist and are non-null)
                if (tx.tax_amount) newNetAmount -= tx.tax_amount;
                if (tx.card_fee_amount) newNetAmount -= tx.card_fee_amount;
                if (tx.anticipation_amount) newNetAmount -= tx.anticipation_amount;
                if (tx.commission_amount) newNetAmount -= tx.commission_amount;

                // Deduct new location amount
                newNetAmount -= newLocationAmount;



                await supabase.from('financial_transactions').update({
                    location_rate: newRate,
                    location_amount: newLocationAmount,
                    net_amount: newNetAmount
                }).eq('id', tx.id);
            }
        }
    },

    // Reatribuir o dentista responsável de um orçamento também precisa
    // re-atribuir a receita já lançada dele. Sem isso, o financeiro fica preso
    // no dentista original (bug: orçamento mostra o novo, financeiro o antigo).
    // Preservamos receita atrelada a maquininha (dentista é override deliberado)
    // e receita da clínica (dentist_id null por definição).
    async syncBudgetDentist(budgetId: string, dentistId: string | null): Promise<void> {
        const { error } = await supabase
            .from('financial_transactions')
            .update({ dentist_id: dentistId })
            .eq('related_entity_id', budgetId)
            .eq('type', 'income')
            .is('card_machine_id', null)
            .or('revenue_type.is.null,revenue_type.neq.clinic');
        if (error) throw error;
    },

    /**
     * Migração: Recalcula taxas de localização de transações em lote
     * Corrige transações que usavam média das taxas em vez de cálculo individual
     * Retorna um relatório com as transações corrigidas
     */
    async migrateBatchLocationRates(): Promise<{
        total: number;
        corrected: number;
        skipped: number;
        errors: string[];
        details: Array<{
            transactionId: string;
            budgetId: string;
            description: string;
            oldLocationAmount: number;
            newLocationAmount: number;
            difference: number;
        }>;
    }> {
        const report = {
            total: 0,
            corrected: 0,
            skipped: 0,
            errors: [] as string[],
            details: [] as Array<{
                transactionId: string;
                budgetId: string;
                description: string;
                oldLocationAmount: number;
                newLocationAmount: number;
                difference: number;
            }>
        };

        // Get clinic context for filtering
        const context = await this.getUserContext();
        if (!context) {
            report.errors.push('Usuário não autenticado');
            return report;
        }

        // 1. Busca todas as transações de income vinculadas a orçamentos
        const { data: transactions, error: txError } = await supabase
            .from('financial_transactions')
            .select('*')
            .eq('clinic_id', context.clinicId)
            .eq('type', 'income')
            .not('related_entity_id', 'is', null);

        if (txError) {
            report.errors.push(`Erro ao buscar transações: ${txError.message}`);
            return report;
        }

        if (!transactions || transactions.length === 0) {
            return report;
        }

        // Agrupa transações por budget_id para otimizar consultas
        const transactionsByBudget = new Map<string, any[]>();
        for (const tx of transactions) {
            const budgetId = tx.related_entity_id;
            if (!transactionsByBudget.has(budgetId)) {
                transactionsByBudget.set(budgetId, []);
            }
            transactionsByBudget.get(budgetId)!.push(tx);
        }

        // 2. Processa cada orçamento
        for (const [budgetId, budgetTransactions] of transactionsByBudget) {
            // Busca o orçamento
            const { data: budget, error: budgetError } = await supabase
                .from('budgets')
                .select('notes, location_rate')
                .eq('id', budgetId)
                .single();

            if (budgetError || !budget) {
                report.errors.push(`Orçamento ${budgetId} não encontrado`);
                report.skipped += budgetTransactions.length;
                continue;
            }

            let teeth: ToothEntry[] = [];
            let defaultLocationRate = budget.location_rate || 0;

            try {
                const parsed = JSON.parse(budget.notes || '{}');
                teeth = parsed.teeth || [];
                if (parsed.locationRate) {
                    defaultLocationRate = parseFloat(parsed.locationRate);
                }
            } catch {
                report.errors.push(`Erro ao parsear notes do orçamento ${budgetId}`);
                report.skipped += budgetTransactions.length;
                continue;
            }

            if (teeth.length === 0) {
                report.skipped += budgetTransactions.length;
                continue;
            }

            // 3. Processa cada transação deste orçamento
            for (const tx of budgetTransactions) {
                report.total++;

                // Verifica se é transação em lote (contém "|" na descrição)
                const isBatch = tx.description && tx.description.includes(' | ');

                if (!isBatch) {
                    // Transação individual - já está correta
                    report.skipped++;
                    continue;
                }

                // Identifica os itens da transação pela descrição
                // Formato: "Tratamento - Dente | Tratamento - Dente (Método)"
                const descWithoutMethod = tx.description.replace(/\s*\([^)]+\)\s*(\(\d+\/\d+\))?$/, '');
                const itemDescriptions = descWithoutMethod.split(' | ');

                // Encontra os itens correspondentes no orçamento
                const matchedTeeth: ToothEntry[] = [];
                for (const itemDesc of itemDescriptions) {
                    // Formato: "Tratamento1, Tratamento2 - Dente"
                    const match = itemDesc.match(/^(.+)\s*-\s*(.+)$/);
                    if (!match) continue;

                    const treatments = match[1].split(',').map(t => t.trim());
                    const toothName = match[2].trim();

                    // Busca o tooth correspondente
                    const matchedTooth = teeth.find(t => {
                        const toothDisplay = getToothDisplayName(t.tooth);
                        const matchesTooth = toothDisplay === toothName || t.tooth === toothName;
                        const matchesTreatments = treatments.every(treatment =>
                            t.treatments.some(tt => tt.includes(treatment) || treatment.includes(tt))
                        );
                        return matchesTooth && matchesTreatments;
                    });

                    if (matchedTooth) {
                        matchedTeeth.push(matchedTooth);
                    }
                }

                if (matchedTeeth.length === 0) {
                    report.errors.push(`Transação ${tx.id}: nenhum item encontrado no orçamento`);
                    report.skipped++;
                    continue;
                }

                // 4. Recalcula a taxa de localização individualmente
                let newLocationAmountTotal = 0;
                let totalItemValue = 0;

                for (const tooth of matchedTeeth) {
                    const itemValue = Object.values(tooth.values as Record<string, string>)
                        .reduce((a: number, b: string) => a + (parseInt(b) || 0) / 100, 0);
                    const itemRate = (tooth as any).locationRate ?? defaultLocationRate;

                    totalItemValue += itemValue;
                    newLocationAmountTotal += (itemValue * itemRate / 100);
                }

                // Considera a taxa de cartão se houver
                const cardFeePerTx = tx.card_fee_amount || 0;
                const baseForLocation = tx.amount - cardFeePerTx;

                // Se o valor total dos itens encontrados for diferente do valor da transação,
                // ajusta proporcionalmente (pode haver parcelamento)
                if (totalItemValue > 0 && Math.abs(totalItemValue - tx.amount) > 0.01) {
                    const ratio = tx.amount / totalItemValue;
                    newLocationAmountTotal = newLocationAmountTotal * ratio;
                }

                // Ajusta considerando a taxa de cartão
                if (cardFeePerTx > 0 && totalItemValue > 0) {
                    // Recalcula: para cada item, (valor - proporcional da taxa de cartão) * taxa
                    const cardFeeRatio = cardFeePerTx / tx.amount;
                    newLocationAmountTotal = matchedTeeth.reduce((sum, tooth) => {
                        const itemValue = Object.values(tooth.values as Record<string, string>)
                            .reduce((a: number, b: string) => a + (parseInt(b) || 0) / 100, 0);
                        const itemRate = (tooth as any).locationRate ?? defaultLocationRate;
                        const itemBase = itemValue * (1 - cardFeeRatio);
                        return sum + (itemBase * itemRate / 100);
                    }, 0);

                    // Ajusta proporcionalmente se for parcela
                    if (totalItemValue > 0 && Math.abs(totalItemValue - tx.amount) > 0.01) {
                        const ratio = tx.amount / totalItemValue;
                        newLocationAmountTotal = newLocationAmountTotal * ratio;
                    }
                }

                const oldLocationAmount = tx.location_amount || 0;
                const difference = newLocationAmountTotal - oldLocationAmount;

                // Só atualiza se houver diferença significativa (> 1 centavo)
                if (Math.abs(difference) < 0.01) {
                    report.skipped++;
                    continue;
                }

                // 5. Calcula nova taxa efetiva e net_amount
                const effectiveRate = tx.amount > 0 ? (newLocationAmountTotal / tx.amount) * 100 : 0;

                let newNetAmount = tx.amount;
                if (tx.tax_amount) newNetAmount -= tx.tax_amount;
                if (tx.card_fee_amount) newNetAmount -= tx.card_fee_amount;
                if (tx.anticipation_amount) newNetAmount -= tx.anticipation_amount;
                if (tx.commission_amount) newNetAmount -= tx.commission_amount;
                newNetAmount -= newLocationAmountTotal;

                // 6. Atualiza a transação
                const { error: updateError } = await supabase.from('financial_transactions')
                    .update({
                        location_rate: effectiveRate,
                        location_amount: newLocationAmountTotal,
                        net_amount: newNetAmount
                    })
                    .eq('id', tx.id);

                if (updateError) {
                    report.errors.push(`Erro ao atualizar transação ${tx.id}: ${updateError.message}`);
                    continue;
                }

                report.corrected++;
                report.details.push({
                    transactionId: tx.id,
                    budgetId,
                    description: tx.description,
                    oldLocationAmount,
                    newLocationAmount: newLocationAmountTotal,
                    difference
                });
            }
        }

        return report;
    }
};
