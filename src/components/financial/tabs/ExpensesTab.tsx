import { useState, useMemo, useEffect } from 'react';
import {
    TrendingDown,
    Plus,
    Trash2,
    Search,
    X,
    CreditCard,
    Filter,
    Pencil,
    Receipt,
    MapPin,
    Percent,
    Calendar,
    Tag,
    Package,
    Loader2,
    Eye,
    User,
    CheckCircle,
    Clock,
    Paperclip,
    FileCheck2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Transaction } from '@/components/financial/types'; // Assuming types exist or will be shared
import { useMutation, useQuery } from '@tanstack/react-query';
import { financialService } from '@/services/financial';
import { locationsService, normalizeName } from '@/services/locations';
import { useClinic } from '@/contexts/ClinicContext';
import { toast } from 'sonner';
import { NewExpenseForm } from './NewExpenseForm'; // We'll create this form component next
import { supabase } from '@/lib/supabase';
import { FinancialInsights } from '../FinancialInsights';
import { nfseDeleteErrorMessage } from '@/services/nfsePaymentGuard';

interface ExpensesTabProps {
    transactions: Transaction[];
    loading: boolean;
    onRefresh?: () => void;
}

function ReceiptIndicator({ url }: { url?: string | null }) {
    if (!url) return null;
    return (
        <button
            type="button"
            onClick={async (e) => {
                e.stopPropagation();
                try {
                    const signed = await financialService.getReceiptSignedUrl(url);
                    window.open(signed, '_blank');
                } catch {
                    toast.error('Não foi possível abrir o recibo');
                }
            }}
            className="inline-flex items-center gap-1 px-1.5 h-5 rounded bg-emerald-100 text-emerald-700 text-[10px] hover:bg-emerald-200 transition-colors"
            title="Ver recibo anexado"
        >
            <FileCheck2 className="w-3 h-3" />
            Recibo
        </button>
    );
}

export function ExpensesTab({ transactions, loading, onRefresh }: ExpensesTabProps) {
    const [search, setSearch] = useState('');
    const [newExpenseOpen, setNewExpenseOpen] = useState(false);
    const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
    const [deleteId, setDeleteId] = useState<string | null>(null);

    // Detail Modal State
    const [selectedExpense, setSelectedExpense] = useState<Transaction | null>(null);
    const [detailModalOpen, setDetailModalOpen] = useState(false);
    const [materialItems, setMaterialItems] = useState<any[]>([]);
    const [loadingMaterialItems, setLoadingMaterialItems] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [confirming, setConfirming] = useState(false);

    const deleteMutation = useMutation({
        mutationFn: financialService.deleteTransaction,
        onSuccess: () => {
            toast.success('Despesa excluída com sucesso');
            onRefresh?.();
            setDeleteId(null);
        },
        onError: (error) => {
            toast.error(nfseDeleteErrorMessage(error, 'Erro ao excluir despesa'));
        }
    });

    const [filterOpen, setFilterOpen] = useState(false);
    const [locationFilter, setLocationFilter] = useState('all');
    const [categoryFilter, setCategoryFilter] = useState('all');

    // Escopado por clínica: getAll filtra pela clínica ativa, então a chave
    // precisa mudar junto — senão a troca de clínica serve locais da anterior.
    const { clinicId } = useClinic();
    const { data: locations = [] } = useQuery({
        queryKey: ['locations', clinicId],
        queryFn: locationsService.getAll
    });

    const uniqueCategories = useMemo(() => {
        const categories = new Set<string>();
        transactions.forEach(t => {
            if (t.type === 'expense' && t.category) {
                categories.add(t.category);
            }
        });
        return Array.from(categories).sort();
    }, [transactions]);

    const filtered = useMemo(() => {
        return transactions.filter(t => {
            if (t.type !== 'expense') return false;

            // Search: description or amount (e.g. "200", "200,00", "200.00")
            if (search) {
                const q = search.toLowerCase().trim();
                const amountFixed = (t.amount ?? 0).toFixed(2);
                const haystacks = [
                    t.description?.toLowerCase() || '',
                    amountFixed,
                    amountFixed.replace('.', ','),
                ];
                if (!haystacks.some(h => h.includes(q))) return false;
            }

            if (locationFilter !== 'all') {
                if (!t.location || normalizeName(t.location) !== normalizeName(locationFilter)) return false;
            }

            if (categoryFilter !== 'all') {
                if (t.category !== categoryFilter) return false;
            }

            return true;
        });
    }, [transactions, search, locationFilter, categoryFilter]);

    // Calculate automatic deductions from income transactions
    const automaticDeductions = useMemo(() => {
        const income = transactions.filter(t => t.type === 'income');

        const cardFees = income.reduce((sum, t) => sum + Number(t.card_fee_amount || 0), 0);
        const taxes = income.reduce((sum, t) => sum + Number(t.tax_amount || 0), 0);

        // Location breakdown - same logic as ClosureTab, including implicit fees
        const locationBreakdown: Record<string, number> = {};
        let totalLocationFees = 0;

        income.forEach(t => {
            if (!t.location) return;

            const explicit = Number((t as any).location_amount || 0);
            const gross = Number(t.amount || 0);
            const net = Number((t.net_amount !== undefined && t.net_amount !== null) ? t.net_amount : gross);

            // Calculate implicit fees (amount deducted that isn't accounted for by other fees)
            const deductions =
                Number(t.tax_amount || 0) +
                Number(t.card_fee_amount || 0) +
                Number((t as any).anticipation_amount || 0) +
                Number((t as any).commission_amount || 0) +
                explicit;

            let implicit = gross - net - deductions;
            if (implicit < 0.01) implicit = 0;

            const totalFee = explicit + implicit;

            if (totalFee > 0) {
                const loc = normalizeName(t.location);
                locationBreakdown[loc] = (locationBreakdown[loc] || 0) + totalFee;
                totalLocationFees += totalFee;
            }
        });

        return {
            cardFees,
            taxes,
            locationFees: totalLocationFees,
            locationBreakdown,
            total: cardFees + taxes + totalLocationFees
        };
    }, [transactions]);

    const paidExpenses = useMemo(() => filtered.filter(t => (t as any).payment_status !== 'pending'), [filtered]);
    const pendingExpenses = useMemo(() => filtered.filter(t => (t as any).payment_status === 'pending'), [filtered]);

    const activeFilterCount = (locationFilter !== 'all' ? 1 : 0) + (categoryFilter !== 'all' ? 1 : 0);

    const totalManualExpenses = paidExpenses.reduce((sum, t) => sum + t.amount, 0);
    const totalPendingExpenses = pendingExpenses.reduce((sum, t) => sum + t.amount, 0);
    const totalExpenses = totalManualExpenses + automaticDeductions.total;

    const formatCurrency = (val: number) => {
        return val.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    };

    const openExpenseDetail = async (expense: Transaction) => {
        setSelectedExpense(expense);
        setDetailModalOpen(true);
        if (expense.category === 'Materiais' && (expense as any).related_entity_id) {
            setLoadingMaterialItems(true);
            try {
                const { data: order } = await (supabase
                    .from('shopping_orders') as any)
                    .select('items')
                    .eq('id', (expense as any).related_entity_id)
                    .single();
                if (order?.items) {
                    setMaterialItems(order.items as any[]);
                }
            } catch (e) {
                console.error('Error fetching material items:', e);
            } finally {
                setLoadingMaterialItems(false);
            }
        } else {
            setMaterialItems([]);
        }
    };

    const handleDeleteExpense = async (expense: Transaction) => {
        setDeleting(true);
        try {
            await financialService.deleteExpenseAndRevertMaterials(expense.id);
            toast.success(
                expense.category === 'Materiais' && (expense as any).related_entity_id
                    ? 'Despesa excluída! Lista de materiais revertida para pendente.'
                    : (expense as any).recurrence_id
                        ? 'Parcela excluída! As parcelas posteriores também foram removidas.'
                    : 'Despesa excluída com sucesso!'
            );
            onRefresh?.();
            setDetailModalOpen(false);
            setSelectedExpense(null);
        } catch (error) {
            console.error('Error deleting expense:', error);
            toast.error(nfseDeleteErrorMessage(error, 'Erro ao excluir despesa'));
        } finally {
            setDeleting(false);
        }
    };

    return (
        <div className="space-y-6 animate-in fade-in duration-500">
            <div className="flex flex-col sm:flex-row gap-4 justify-between items-start sm:items-center">
                <div className="relative flex-1 sm:max-w-xs">
                    <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input
                        placeholder="Buscar por descrição ou valor..."
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        className="pl-9 h-9"
                    />
                    {search && (
                        <button
                            onClick={() => setSearch('')}
                            className="absolute right-2.5 top-2.5 text-muted-foreground hover:text-foreground"
                        >
                            <X className="h-4 w-4" />
                        </button>
                    )}
                </div>

                <div className="flex gap-2">
                    <Button
                        variant="outline"
                        className={`gap-2 ${activeFilterCount > 0 ? 'bg-red-50 border-red-200 text-red-700 hover:bg-red-100' : ''}`}
                        onClick={() => setFilterOpen(true)}
                    >
                        <Filter className="h-4 w-4" />
                        <span className="hidden sm:inline">Filtros</span>
                        {activeFilterCount > 0 && (
                            <Badge variant="secondary" className="h-5 w-5 p-0 flex items-center justify-center bg-red-200 text-red-800 hover:bg-red-300">
                                {activeFilterCount}
                            </Badge>
                        )}
                    </Button>

                    <Button onClick={() => {
                        setEditingTransaction(null);
                        setNewExpenseOpen(true);
                    }} className="bg-red-600 hover:bg-red-700 text-white gap-2">
                        <Plus className="h-4 w-4" />
                        Nova Despesa
                    </Button>
                </div>
            </div>

            {/* Summary Cards */}
            <div className="grid gap-4 grid-cols-1 sm:grid-cols-4">
                <div className="bg-white rounded-xl border border-red-100 p-4 shadow-sm">
                    <div className="flex items-center justify-between mb-2">
                        <p className="text-sm font-medium text-muted-foreground">Despesas Pagas</p>
                        <div className="h-8 w-8 bg-red-100 rounded-lg flex items-center justify-center">
                            <TrendingDown className="h-4 w-4 text-red-600" />
                        </div>
                    </div>
                    <p className="text-2xl font-bold text-red-600">{formatCurrency(totalManualExpenses)}</p>
                    <p className="text-xs text-muted-foreground mt-1">{paidExpenses.length} no período</p>
                </div>

                {pendingExpenses.length > 0 && (
                    <div className="bg-white rounded-xl border border-amber-100 p-4 shadow-sm">
                        <div className="flex items-center justify-between mb-2">
                            <p className="text-sm font-medium text-muted-foreground">A Pagar</p>
                            <div className="h-8 w-8 bg-amber-100 rounded-lg flex items-center justify-center">
                                <Clock className="h-4 w-4 text-amber-600" />
                            </div>
                        </div>
                        <p className="text-2xl font-bold text-amber-600">{formatCurrency(totalPendingExpenses)}</p>
                        <p className="text-xs text-muted-foreground mt-1">{pendingExpenses.length} pendente{pendingExpenses.length !== 1 ? 's' : ''}</p>
                    </div>
                )}

                <div className="bg-white rounded-xl border border-orange-100 p-4 shadow-sm">
                    <div className="flex items-center justify-between mb-2">
                        <p className="text-sm font-medium text-muted-foreground">Taxas e Impostos</p>
                        <div className="h-8 w-8 bg-orange-100 rounded-lg flex items-center justify-center">
                            <Percent className="h-4 w-4 text-orange-600" />
                        </div>
                    </div>
                    <p className="text-2xl font-bold text-orange-600">{formatCurrency(automaticDeductions.total)}</p>
                    <p className="text-xs text-muted-foreground mt-1">taxas e antecipações</p>
                </div>

                <div className="bg-white rounded-xl border border-red-200 p-4 shadow-sm">
                    <div className="flex items-center justify-between mb-2">
                        <p className="text-sm font-medium text-muted-foreground">Total despesas</p>
                        <div className="h-8 w-8 bg-red-200 rounded-lg flex items-center justify-center">
                            <Receipt className="h-4 w-4 text-red-700" />
                        </div>
                    </div>
                    <p className="text-2xl font-bold text-red-700">{formatCurrency(totalExpenses)}</p>
                    <p className="text-xs text-muted-foreground mt-1">consolidado (pagas)</p>
                </div>
            </div>

            {/* Layout 2 colunas: Lista à esquerda, Insights à direita */}
            <div className="grid gap-6 lg:grid-cols-5">
                {/* Coluna Esquerda: Lista de Despesas */}
                <div className="lg:col-span-3 space-y-4">
                    {/* Automatic Deductions Section */}
                    {automaticDeductions.total > 0 && (
                        <div className="bg-orange-50/50 rounded-xl border border-orange-100 p-4">
                            <h3 className="text-sm font-semibold text-orange-800 mb-3 flex items-center gap-2">
                                <Percent className="h-4 w-4" />
                                Detalhamento de Taxas
                            </h3>
                            <div className="grid gap-2 sm:grid-cols-2">
                                {automaticDeductions.cardFees > 0 && (
                                    <div className="bg-white rounded-lg p-2.5 border border-orange-100 flex items-center justify-between">
                                        <div className="flex items-center gap-2">
                                            <div className="h-7 w-7 bg-blue-100 rounded flex items-center justify-center">
                                                <CreditCard className="h-3.5 w-3.5 text-blue-600" />
                                            </div>
                                            <div>
                                                <p className="text-xs font-medium text-foreground">Taxa de Cartão</p>
                                            </div>
                                        </div>
                                        <span className="text-sm font-bold text-red-600">- {formatCurrency(automaticDeductions.cardFees)}</span>
                                    </div>
                                )}

                                {automaticDeductions.taxes > 0 && (
                                    <div className="bg-white rounded-lg p-2.5 border border-orange-100 flex items-center justify-between">
                                        <div className="flex items-center gap-2">
                                            <div className="h-7 w-7 bg-purple-100 rounded flex items-center justify-center">
                                                <Receipt className="h-3.5 w-3.5 text-purple-600" />
                                            </div>
                                            <div>
                                                <p className="text-xs font-medium text-foreground">Impostos</p>
                                            </div>
                                        </div>
                                        <span className="text-sm font-bold text-red-600">- {formatCurrency(automaticDeductions.taxes)}</span>
                                    </div>
                                )}

                                {Object.entries(automaticDeductions.locationBreakdown).map(([location, amount]) => (
                                    <div key={location} className="bg-white rounded-lg p-2.5 border border-orange-100 flex items-center justify-between">
                                        <div className="flex items-center gap-2">
                                            <div className="h-7 w-7 bg-red-100 rounded flex items-center justify-center">
                                                <MapPin className="h-3.5 w-3.5 text-[#a03f3d]" />
                                            </div>
                                            <div>
                                                <p className="text-xs font-medium text-foreground truncate max-w-[100px]" title={location}>{location}</p>
                                            </div>
                                        </div>
                                        <span className="text-sm font-bold text-red-600">- {formatCurrency(amount)}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Pending Expenses */}
                    {pendingExpenses.length > 0 && (
                        <div className="space-y-2">
                            <h3 className="text-sm font-medium text-amber-700 flex items-center gap-1.5">
                                <Clock className="h-3.5 w-3.5" />
                                A Pagar ({pendingExpenses.length})
                            </h3>
                            <div className="bg-amber-50/50 rounded-lg border border-amber-100 divide-y divide-amber-100 max-h-[300px] overflow-y-auto">
                                {pendingExpenses.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()).map((t) => (
                                    <div
                                        key={t.id}
                                        className="p-4 flex items-center justify-between hover:bg-amber-50 transition-colors cursor-pointer group"
                                        onClick={() => openExpenseDetail(t)}
                                    >
                                        <div className="flex items-start gap-4 flex-1 min-w-0">
                                            <div className="h-10 w-10 rounded-lg flex items-center justify-center flex-shrink-0 bg-amber-100">
                                                <Clock className="h-5 w-5 text-amber-600" />
                                            </div>
                                            <div className="min-w-0">
                                                <p className="font-medium text-foreground truncate">{t.description}</p>
                                                <div className="flex items-center gap-2 mt-1 flex-wrap">
                                                    <span className="text-xs text-slate-400">{new Date(t.date + 'T00:00:00').toLocaleDateString('pt-BR')}</span>
                                                    {t.category && (
                                                        <Badge variant="outline" className="text-[10px] h-5 px-1.5 font-normal text-slate-500">
                                                            {t.category}
                                                        </Badge>
                                                    )}
                                                    <Badge className="text-[10px] h-5 px-1.5 bg-amber-100 text-amber-700 hover:bg-amber-100">
                                                        Pendente
                                                    </Badge>
                                                    <ReceiptIndicator url={(t as any).receipt_attachment_url} />
                                                </div>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-3 flex-shrink-0">
                                            <span className="font-bold text-amber-700">
                                                {formatCurrency(t.amount)}
                                            </span>
                                            <Button
                                                size="icon"
                                                variant="ghost"
                                                className="h-8 w-8 text-slate-500 hover:text-slate-700"
                                                title="Editar despesa"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    setEditingTransaction(t);
                                                    setNewExpenseOpen(true);
                                                }}
                                            >
                                                <Pencil className="h-4 w-4" />
                                            </Button>
                                            <Button
                                                size="icon"
                                                variant="ghost"
                                                className="h-8 w-8 text-red-500 hover:text-red-700 hover:bg-red-50"
                                                title="Excluir despesa"
                                                disabled={deleting}
                                                onClick={async (e) => {
                                                    e.stopPropagation();
                                                    await handleDeleteExpense(t);
                                                }}
                                            >
                                                {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                                            </Button>
                                            <Button
                                                size="sm"
                                                className="bg-emerald-600 hover:bg-emerald-700 h-8 text-xs"
                                                onClick={async (e) => {
                                                    e.stopPropagation();
                                                    try {
                                                        await financialService.confirmExpense(t.id);
                                                        toast.success('Despesa confirmada como paga!');
                                                        onRefresh?.();
                                                    } catch {
                                                        toast.error('Erro ao confirmar despesa');
                                                    }
                                                }}
                                            >
                                                <CheckCircle className="w-3 h-3 mr-1" />
                                                Pagar
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Paid Expenses */}
                    <div className="space-y-2">
                        <h3 className="text-sm font-medium text-muted-foreground">Despesas Pagas ({paidExpenses.length})</h3>
                        <div className="bg-white rounded-lg border divide-y max-h-[400px] overflow-y-auto">
                {paidExpenses.length === 0 ? (
                    <div className="p-8 text-center text-muted-foreground italic">
                        Nenhuma despesa paga no período.
                    </div>
                ) : (
                    paidExpenses.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()).map((t) => (
                        <div
                            key={t.id}
                            className="p-4 flex items-center justify-between hover:bg-slate-50 transition-colors cursor-pointer group"
                            onClick={async () => {
                                await openExpenseDetail(t);
                            }}
                        >
                            <div className="flex items-start gap-4">
                                <div className={`h-10 w-10 rounded-lg flex items-center justify-center flex-shrink-0 ${t.category === 'Materiais' ? 'bg-orange-100' : 'bg-red-100'}`}>
                                    {t.category === 'Materiais' ? <Package className="h-5 w-5 text-orange-600" /> : <CreditCard className="h-5 w-5 text-red-600" />}
                                </div>
                                <div>
                                    <p className="font-medium text-foreground">
                                        {t.category === 'Materiais' && t.description.includes('|')
                                            ? 'Compra de materiais'
                                            : t.category === 'Materiais' && t.description.startsWith('Compra Materiais:')
                                                ? 'Compra de materiais'
                                                : t.description}
                                    </p>
                                    <div className="flex items-center gap-2 mt-1 flex-wrap">
                                        <span className="text-xs text-slate-400">{new Date(t.date.split('T')[0] + 'T00:00:00').toLocaleDateString('pt-BR')}</span>
                                        {t.category && (
                                            <Badge variant="outline" className="text-[10px] h-5 px-1.5 font-normal text-slate-500">
                                                {t.category}
                                            </Badge>
                                        )}
                                        {(t as any).created_by_name && (
                                            <span className="text-xs text-slate-400 flex items-center gap-1">
                                                <User className="h-3 w-3" />
                                                {(t as any).created_by_name}
                                            </span>
                                        )}
                                        <ReceiptIndicator url={(t as any).receipt_attachment_url} />
                                    </div>
                                </div>
                            </div>
                            <div className="flex items-center gap-4">
                                <span className="font-bold text-red-600">
                                    - {formatCurrency(t.amount)}
                                </span>
                                <Eye className="h-4 w-4 text-slate-400 group-hover:text-slate-600 transition-colors" />
                            </div>
                        </div>
                    ))
                )}
                        </div>
                    </div>
                </div>

                {/* Coluna Direita: Insights */}
                <div className="lg:col-span-2">
                    <FinancialInsights transactions={transactions} />
                </div>
            </div>

            {/* Expense Detail Modal */}
            <Dialog open={detailModalOpen} onOpenChange={(open) => {
                setDetailModalOpen(open);
                if (!open) {
                    setSelectedExpense(null);
                    setMaterialItems([]);
                }
            }}>
                <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Detalhes da Despesa</DialogTitle>
                    </DialogHeader>
                    {selectedExpense && (
                        <div className="space-y-4 py-4">
                            {/* Expense Info */}
                            <div className="bg-muted/30 rounded-lg p-4 space-y-3">
                                <div className="flex items-center gap-3">
                                    <Calendar className="h-4 w-4 text-muted-foreground" />
                                    <span className="text-sm">{new Date(selectedExpense.date.split('T')[0] + 'T00:00:00').toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' })}</span>
                                </div>
                                {selectedExpense.category && (
                                    <div className="flex items-center gap-3">
                                        <Tag className="h-4 w-4 text-muted-foreground" />
                                        <Badge variant="outline">{selectedExpense.category}</Badge>
                                    </div>
                                )}
                                <div className="flex items-center gap-3">
                                    <Receipt className="h-4 w-4 text-muted-foreground" />
                                    <span className="text-sm flex-1">
                                        {selectedExpense.category === 'Materiais' && (selectedExpense as any).related_entity_id
                                            ? `Compra de ${materialItems.length || '?'} materiais`
                                            : selectedExpense.category === 'Materiais' && selectedExpense.description.includes('|')
                                                ? 'Compra de materiais'
                                                : selectedExpense.description}
                                    </span>
                                </div>
                            </div>

                            {/* Pending Banner */}
                            {(selectedExpense as any).payment_status === 'pending' && (
                                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex items-center justify-between">
                                    <div className="flex items-center gap-2">
                                        <Clock className="h-4 w-4 text-amber-600" />
                                        <span className="text-sm font-medium text-amber-800">Despesa pendente de pagamento</span>
                                    </div>
                                    <Button
                                        size="sm"
                                        className="bg-emerald-600 hover:bg-emerald-700 h-8"
                                        disabled={confirming}
                                        onClick={async () => {
                                            setConfirming(true);
                                            try {
                                                await financialService.confirmExpense(selectedExpense.id);
                                                toast.success('Despesa confirmada como paga!');
                                                onRefresh?.();
                                                setDetailModalOpen(false);
                                            } catch {
                                                toast.error('Erro ao confirmar despesa');
                                            } finally {
                                                setConfirming(false);
                                            }
                                        }}
                                    >
                                        {confirming ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : <CheckCircle className="h-3 w-3 mr-1" />}
                                        Confirmar Pagamento
                                    </Button>
                                </div>
                            )}

                            {/* Amount */}
                            <div className={`text-center py-4 rounded-lg ${(selectedExpense as any).payment_status === 'pending' ? 'bg-amber-50' : 'bg-red-50'}`}>
                                <p className="text-sm text-muted-foreground mb-1">Valor da Despesa</p>
                                <p className={`text-3xl font-bold ${(selectedExpense as any).payment_status === 'pending' ? 'text-amber-700' : 'text-red-600'}`}>- {formatCurrency(selectedExpense.amount)}</p>
                            </div>

                            {/* Material Items */}
                            {selectedExpense.category === 'Materiais' && (
                                <div className="space-y-2">
                                    <h4 className="font-semibold flex items-center gap-2">
                                        <Package className="h-4 w-4" />
                                        Itens Comprados
                                    </h4>
                                    {loadingMaterialItems ? (
                                        <div className="flex items-center justify-center py-4">
                                            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                                        </div>
                                    ) : materialItems.length > 0 ? (
                                        <div className="space-y-2 max-h-48 overflow-y-auto">
                                            {materialItems.map((item: any, index: number) => (
                                                <div key={index} className="flex justify-between items-center p-3 bg-muted/30 rounded-lg">
                                                    <div>
                                                        <p className="font-medium text-sm">{item.name}</p>
                                                        <p className="text-xs text-muted-foreground">{item.quantity}x {formatCurrency(item.unitPrice)} • {item.supplier}</p>
                                                    </div>
                                                    <span className="font-semibold text-red-600">{formatCurrency(item.totalPrice)}</span>
                                                </div>
                                            ))}
                                        </div>
                                    ) : selectedExpense.description.includes('|') ? (
                                        // Parse legacy format: "Compra Materiais: Item1 (2x R$10) Forn: X | Item2..."
                                        <div className="space-y-2 max-h-48 overflow-y-auto">
                                            {selectedExpense.description
                                                .replace(/^Compra\s+Materiais:\s*/i, '')
                                                .split(' | ')
                                                .filter((s: string) => s.trim())
                                                .map((itemStr: string, index: number) => {
                                                    const match = itemStr.match(/^(.+?)\s*\((\d+)x\s*R\$\s*([\d.,]+)\)\s*Forn:\s*(.+)$/);
                                                    if (match) {
                                                        const [, name, qty, price, supplier] = match;
                                                        return (
                                                            <div key={index} className="flex justify-between items-center p-3 bg-muted/30 rounded-lg">
                                                                <div>
                                                                    <p className="font-medium text-sm">{name.trim()}</p>
                                                                    <p className="text-xs text-muted-foreground">{qty}x R$ {price} • {supplier.trim()}</p>
                                                                </div>
                                                            </div>
                                                        );
                                                    }
                                                    return (
                                                        <div key={index} className="p-3 bg-muted/30 rounded-lg">
                                                            <p className="text-sm">{itemStr.trim()}</p>
                                                        </div>
                                                    );
                                                })}
                                        </div>
                                    ) : (selectedExpense as any).related_entity_id ? (
                                        <p className="text-sm text-muted-foreground italic">Itens não encontrados</p>
                                    ) : (
                                        <p className="text-sm text-muted-foreground italic">Despesa sem lista de materiais vinculada</p>
                                    )}
                                </div>
                            )}

                            {/* Warning for Materials */}
                            {selectedExpense.category === 'Materiais' && (selectedExpense as any).related_entity_id && (
                                <div className="bg-orange-50 border border-orange-100 rounded-lg p-3 text-sm text-orange-700">
                                    <strong>Atenção:</strong> Ao excluir esta despesa, a lista de materiais voltará para "Pendente" podendo ser comprada novamente.
                                </div>
                            )}

                            {(selectedExpense as any).recurrence_id && (
                                <div className="bg-amber-50 border border-amber-100 rounded-lg p-3 text-sm text-amber-700">
                                    <strong>Atenção:</strong> Ao excluir esta parcela, todas as parcelas posteriores também serão excluídas.
                                </div>
                            )}

                            {/* Action Buttons */}
                            <div className="flex gap-2 pt-4 border-t">
                                <Button
                                    variant="outline"
                                    className="flex-1 gap-2"
                                    onClick={() => {
                                        setDetailModalOpen(false);
                                        setEditingTransaction(selectedExpense);
                                        setNewExpenseOpen(true);
                                    }}
                                >
                                    <Pencil className="h-4 w-4" />
                                    Editar
                                </Button>
                                <Button
                                    variant="destructive"
                                    className="flex-1 gap-2"
                                    disabled={deleting}
                                    onClick={async () => {
                                        if (!selectedExpense) return;
                                        await handleDeleteExpense(selectedExpense);
                                    }}
                                >
                                    {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                                    Excluir
                                </Button>
                            </div>
                        </div>
                    )}
                </DialogContent>
            </Dialog>

            {/* New Expense Dialog */}
            <Dialog open={newExpenseOpen} onOpenChange={(open) => {
                if (!open) setEditingTransaction(null);
                setNewExpenseOpen(open);
            }}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{editingTransaction ? 'Editar Despesa' : 'Nova Despesa'}</DialogTitle>
                    </DialogHeader>
                    <NewExpenseForm
                        onSuccess={() => {
                            setNewExpenseOpen(false);
                            onRefresh?.();
                        }}
                        transactionToEdit={editingTransaction}
                    />
                </DialogContent>
            </Dialog>

            {/* Filter Dialog */}
            <Dialog open={filterOpen} onOpenChange={setFilterOpen}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Filtrar Despesas</DialogTitle>
                    </DialogHeader>
                    <div className="grid gap-4 py-4">
                        <div className="space-y-2">
                            <label className="text-sm font-medium">Local de Atendimento</label>
                            <Select value={locationFilter} onValueChange={setLocationFilter}>
                                <SelectTrigger>
                                    <SelectValue placeholder="Todos" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Todos</SelectItem>
                                    {locations.map(l => (
                                        <SelectItem key={l.id} value={l.name}>{l.name}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>

                        <div className="space-y-2">
                            <label className="text-sm font-medium">Categoria</label>
                            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
                                <SelectTrigger>
                                    <SelectValue placeholder="Todas" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Todas</SelectItem>
                                    {uniqueCategories.map(c => (
                                        <SelectItem key={c} value={c}>{c}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                    <div className="flex justify-end gap-2">
                        <Button variant="outline" onClick={() => {
                            setLocationFilter('all');
                            setCategoryFilter('all');
                            setFilterOpen(false);
                        }}>
                            Limpar
                        </Button>
                        <Button onClick={() => setFilterOpen(false)}>
                            Aplicar
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>

            {/* Delete Confirmation */}
            <AlertDialog open={!!deleteId} onOpenChange={(open) => !open && setDeleteId(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Excluir Despesa</AlertDialogTitle>
                        <AlertDialogDescription>
                            Tem certeza que deseja excluir esta despesa? Esta ação não pode ser desfeita.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancelar</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={() => deleteId && deleteMutation.mutate(deleteId)}
                            className="bg-red-600 hover:bg-red-700"
                        >
                            Excluir
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}
