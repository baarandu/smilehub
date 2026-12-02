import { useEffect, useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { Calculator, Plus, Calendar, Banknote, Clock, CheckCircle2, CreditCard, User, MapPin, Wrench, ExternalLink, FileText, Trash2, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { useConfirmDialog } from '@/hooks/useConfirmDialog';
import { budgetsService } from '@/services/budgets';
import { getToothDisplayName, formatCurrency, formatMoney, formatDisplayDate, type ToothEntry } from '@/utils/budgetUtils';
import type { BudgetWithItems } from '@/types/database';
import { BudgetViewDialog } from './BudgetViewDialog';
import { NewBudgetDialog } from './NewBudgetDialog';
import { isProstheticTreatment, hasLabTreatment, getStatusLabel, getKanbanColumn } from '@/utils/prosthesis';
import { useProstheticBudgetItems } from '@/hooks/useProstheticBudgetItems';
import { MultiBudgetPdfDialog } from './budget/MultiBudgetPdfDialog';
import { checkPaymentsNfse, nfseBlockingMessage, nfseDeleteErrorMessage, NFSE_EXTERNAL_DELETE_WARNING } from '@/services/nfsePaymentGuard';


interface BudgetsTabProps {
    patientId: string;
    patientName?: string;
    onNavigateToPayments?: () => void;
}

export function BudgetsTab({ patientId, patientName, onNavigateToPayments }: BudgetsTabProps) {
    const { toast } = useToast();
    const { confirm, ConfirmDialog } = useConfirmDialog();
    const navigate = useNavigate();
    const [budgets, setBudgets] = useState<BudgetWithItems[]>([]);
    const [loading, setLoading] = useState(true);
    const [selectedBudget, setSelectedBudget] = useState<BudgetWithItems | null>(null);
    const [viewDialogOpen, setViewDialogOpen] = useState(false);
    const [newDialogOpen, setNewDialogOpen] = useState(false);
    const [editingBudget, setEditingBudget] = useState<BudgetWithItems | null>(null);
    const [consolidatedPdfOpen, setConsolidatedPdfOpen] = useState(false);
    const [trashOpen, setTrashOpen] = useState(false);
    const [deletedBudgets, setDeletedBudgets] = useState<BudgetWithItems[]>([]);
    const [trashLoading, setTrashLoading] = useState(false);

    const prostheticItems = useProstheticBudgetItems(patientId);

    // Sort budgets by date descending
    const sortedBudgets = useMemo(() => {
        return [...budgets].sort((a, b) =>
            new Date(b.date).getTime() - new Date(a.date).getTime()
        );
    }, [budgets]);

    useEffect(() => {
        loadBudgets();
    }, [patientId]);

    const loadBudgets = async () => {
        try {
            setLoading(true);
            const data = await budgetsService.getByPatient(patientId);
            setBudgets(data);

            // If a budget is currently selected, update it with fresh data
            if (selectedBudget) {
                const updated = data.find(b => b.id === selectedBudget.id);
                if (updated) {
                    setSelectedBudget(updated);
                }
            }
        } catch (error) {
            console.error('Error loading budgets:', error);
            toast({
                variant: "destructive",
                title: "Erro",
                description: "Não foi possível carregar os orçamentos.",
            });
        } finally {
            setLoading(false);
        }
    };

    const loadDeleted = async () => {
        try {
            setTrashLoading(true);
            const data = await budgetsService.listDeletedByPatient(patientId);
            setDeletedBudgets(data);
        } catch (error) {
            console.error('Error loading deleted budgets:', error);
            toast({ variant: "destructive", title: "Erro", description: "Não foi possível carregar a lixeira." });
        } finally {
            setTrashLoading(false);
        }
    };

    const handleOpenTrash = () => {
        setTrashOpen(true);
        loadDeleted();
    };

    const handleRestore = async (id: string) => {
        try {
            await budgetsService.restore(id);
            setDeletedBudgets(prev => prev.filter(b => b.id !== id));
            toast({ title: "Restaurado", description: "Orçamento restaurado com sucesso." });
            loadBudgets();
        } catch (error) {
            console.error('Error restoring budget:', error);
            toast({ variant: "destructive", title: "Erro", description: "Não foi possível restaurar o orçamento." });
        }
    };

    const handleHardDelete = async (id: string) => {
        let impactMsg = '';
        let nfseWarning = '';
        try {
            const impact = await budgetsService.getHardDeleteImpact(id);
            // Nota do app ativa numa receita do orçamento: nada é excluído
            const nfse = await checkPaymentsNfse(impact.txIds);
            if (nfse.blocking.length > 0) {
                toast({ variant: "destructive", title: "Não é possível excluir", description: nfseBlockingMessage(nfse.blocking) });
                return;
            }
            if (nfse.externalWarnings.length > 0) nfseWarning = ` ${NFSE_EXTERNAL_DELETE_WARNING}`;
            const parts: string[] = [];
            if (impact.txCount > 0) {
                parts.push(`${impact.txCount} receita(s) no Financeiro (R$ ${impact.txTotal.toFixed(2).replace('.', ',')})`);
            }
            if (parts.length > 0) {
                impactMsg = ` ATENÇÃO: também serão apagadas ${parts.join(' e ')} deste orçamento.`;
            }
            // Marcações "emitida fora do sistema" não são apagadas: registram nota
            // real emitida no portal (ficam como histórico, sem orçamento).
            if (impact.nfseCount > 0) {
                impactMsg += ` ${impact.nfseCount} marcação(ões) de nota fiscal emitida ficam guardadas como histórico.`;
            }
        } catch {
            // Sem o resumo de impacto, o aviso genérico abaixo ainda vale.
        }
        if (!await confirm({
            description: `Excluir definitivamente este orçamento? Esta ação é IRREVERSÍVEL e também apaga as parcelas e recebimentos vinculados.${impactMsg}${nfseWarning} Não há backup para recuperar.`,
            variant: 'destructive',
            confirmLabel: 'Excluir definitivamente',
        })) return;
        try {
            await budgetsService.hardDelete(id);
            setDeletedBudgets(prev => prev.filter(b => b.id !== id));
            toast({ title: "Excluído", description: "Orçamento excluído definitivamente." });
        } catch (error) {
            console.error('Error hard-deleting budget:', error);
            toast({ variant: "destructive", title: "Erro", description: nfseDeleteErrorMessage(error, "Não foi possível excluir o orçamento.") });
        }
    };

    const handleAddBudget = () => {
        setNewDialogOpen(true);
    };

    const handleBudgetClick = (budget: BudgetWithItems) => {
        setSelectedBudget(budget);
        setViewDialogOpen(true);
    };

    const handleEditBudget = (budget: BudgetWithItems) => {
        setEditingBudget(budget);
        setNewDialogOpen(true);
    };

    const getStatusColor = (status: string) => {
        switch (status) {
            case 'approved': return 'bg-emerald-100 text-emerald-800 border-emerald-200';
            case 'completed': return 'bg-blue-100 text-blue-800 border-blue-200'; // Using completed as 'Paid' visual equivalent
            case 'rejected': return 'bg-red-100 text-red-800 border-red-200';
            default: return 'bg-amber-100 text-amber-800 border-amber-200'; // Pending
        }
    };

    const getItemStatusColor = (status: string) => {
        switch (status) {
            case 'approved': return 'bg-emerald-50 text-emerald-700 border-emerald-200';
            case 'partially_paid': return 'bg-orange-50 text-orange-700 border-orange-200';
            case 'paid':
            case 'completed': return 'bg-blue-50 text-blue-700 border-blue-200';
            default: return 'bg-amber-50 text-amber-700 border-amber-200';
        }
    };

    // Sum the discount granted and the amount actually received across paid items of a budget.
    const getBudgetDiscountInfo = (budget: BudgetWithItems) => {
        try {
            const parsed = JSON.parse(budget.notes || '{}');
            if (!parsed.teeth || !Array.isArray(parsed.teeth)) return { discount: 0, received: 0 };
            let discount = 0;
            let received = 0;
            parsed.teeth.forEach((t: ToothEntry) => {
                if (t.status !== 'paid' && t.status !== 'completed') return;
                const fb = (t as any).financialBreakdown;
                const itemReceived = fb && typeof fb.grossAmount === 'number'
                    ? fb.grossAmount + (fb.creditUsed || 0)
                    : Object.values(t.values || {}).reduce((a: number, b: any) => a + (parseInt(b) || 0) / 100, 0);
                const itemDiscount = (fb && typeof fb.discountAmount === 'number')
                    ? fb.discountAmount
                    : ((t as any).discountAmount || 0);
                received += itemReceived;
                discount += itemDiscount;
            });
            return { discount, received };
        } catch {
            return { discount: 0, received: 0 };
        }
    };

    const renderToothBadges = (budget: BudgetWithItems) => {
        try {
            const parsed = JSON.parse(budget.notes || '{}');
            if (parsed.teeth && Array.isArray(parsed.teeth)) {
                // Group teeth by status
                const teethByStatus = {
                    pending: parsed.teeth.filter((t: ToothEntry) => !t.status || t.status === 'pending'),
                    approved: parsed.teeth.filter((t: ToothEntry) => t.status === 'approved' || t.status === 'partially_paid'),
                    completed: parsed.teeth.filter((t: ToothEntry) => t.status === 'paid' || t.status === 'completed')
                };

                const getHintText = (key: string, count: number) => {
                    if (key === 'pending') return `Clique para aprovar ${count === 1 ? 'o orçamento' : 'os orçamentos'}`;
                    if (key === 'approved') return `Clique para pagar ${count === 1 ? 'o orçamento' : 'os orçamentos'}`;
                    return '';
                };

                const statusConfig = [
                    { key: 'pending', label: 'Pendentes', icon: <Clock className="w-4 h-4" />, color: 'text-amber-700' },
                    { key: 'approved', label: 'Aprovados', icon: <CheckCircle2 className="w-4 h-4" />, color: 'text-emerald-700' },
                    { key: 'completed', label: 'Pagos', icon: <CreditCard className="w-4 h-4" />, color: 'text-blue-700' }
                ];

                return (
                    <div className="mt-4 space-y-4">
                        {statusConfig.map(({ key, label, icon, color }) => {
                            const teeth = teethByStatus[key as keyof typeof teethByStatus];
                            if (teeth.length === 0) return null;
                            const hint = getHintText(key, teeth.length);

                            return (
                                <div key={key}>
                                    <div className={`flex items-center gap-2 text-sm font-medium ${color} mb-3`}>
                                        {icon}
                                        <span>{label}:</span>
                                        {hint && <span className="text-gray-900 font-normal ml-1">{hint}</span>}
                                    </div>
                                    <div className="flex flex-wrap gap-3">
                                        {parsed.teeth.map((tooth: ToothEntry, originalIndex: number) => {
                                            // Only show teeth that belong to this status group
                                            const belongsToGroup = key === 'pending'
                                                ? (!tooth.status || tooth.status === 'pending')
                                                : key === 'approved'
                                                    ? (tooth.status === 'approved' || tooth.status === 'partially_paid')
                                                    : (tooth.status === 'paid' || tooth.status === 'completed');
                                            if (!belongsToGroup) return null;

                                            const isProsthetic = (tooth.status === 'paid' || tooth.status === 'completed') && isProstheticTreatment(tooth.treatments) && hasLabTreatment(tooth);
                                            const prostheticItem = isProsthetic
                                                ? prostheticItems.items.find(pi => pi.budgetId === budget.id && pi.toothIndex === originalIndex)
                                                : undefined;

                                            return (
                                            <div
                                                key={originalIndex}
                                                className={`flex flex-col px-4 py-3 rounded-lg border ${getItemStatusColor(tooth.status)}`}
                                            >
                                                <span className="font-semibold text-base">{getToothDisplayName(tooth.tooth)}</span>
                                                <span className="text-sm opacity-90">{tooth.treatments.join(', ')}</span>
                                                {isProsthetic && prostheticItem && prostheticItem.existingOrderId && (
                                                    <Badge
                                                        variant="outline"
                                                        className={`mt-1 text-[10px] w-fit cursor-pointer hover:opacity-80 transition-opacity ${getKanbanColumn(prostheticItem.existingOrderStatus!)?.color || ''} ${getKanbanColumn(prostheticItem.existingOrderStatus!)?.bgColor || ''} ${getKanbanColumn(prostheticItem.existingOrderStatus!)?.borderColor || ''}`}
                                                        onClick={(e) => { e.stopPropagation(); navigate('/protese'); }}
                                                    >
                                                        <Wrench className="w-3 h-3 mr-0.5" />
                                                        {getStatusLabel(prostheticItem.existingOrderStatus!)}
                                                        <ExternalLink className="w-2.5 h-2.5 ml-1 opacity-60" />
                                                    </Badge>
                                                )}
                                                {isProsthetic && !prostheticItem?.existingOrderId && (
                                                    <Badge
                                                        variant="outline"
                                                        className="mt-1 text-[10px] w-fit cursor-pointer hover:opacity-80 transition-opacity text-amber-600 bg-amber-50 border-amber-200"
                                                        onClick={(e) => { e.stopPropagation(); navigate('/protese'); }}
                                                    >
                                                        <Wrench className="w-3 h-3 mr-0.5" />
                                                        Aguardando envio
                                                        <ExternalLink className="w-2.5 h-2.5 ml-1 opacity-60" />
                                                    </Badge>
                                                )}
                                            </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                );
            }
        } catch (e) {
            return null;
        }
        return null;
    };

    if (loading) {
        return <div className="p-8 text-center text-muted-foreground">Carregando orçamentos...</div>;
    }

    return (
        <>
            <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-4 border-b">
                    <div className="space-y-1">
                        <CardTitle className="text-lg font-semibold">Orçamentos</CardTitle>
                        <div className="flex items-center gap-4 text-xs text-muted-foreground">
                            <div className="flex items-center gap-1">
                                <div className="w-2 h-2 rounded-full bg-amber-400" />
                                <span>Pendente</span>
                            </div>
                            <div className="flex items-center gap-1">
                                <div className="w-2 h-2 rounded-full bg-emerald-400" />
                                <span>Aprovado</span>
                            </div>
                            <div className="flex items-center gap-1">
                                <div className="w-2 h-2 rounded-full bg-blue-400" />
                                <span>Pago</span>
                            </div>
                        </div>
                    </div>
                    <div className="flex gap-2">
                        <Button onClick={handleOpenTrash} size="sm" variant="outline" className="gap-2" title="Lixeira de orçamentos">
                            <Trash2 className="w-4 h-4" />
                            <span className="hidden sm:inline">Lixeira</span>
                        </Button>
                        {budgets.length >= 2 && (
                            <Button onClick={() => setConsolidatedPdfOpen(true)} size="sm" variant="outline" className="gap-2">
                                <FileText className="w-4 h-4" />
                                <span className="hidden sm:inline">Gerar Orçamento PDF</span>
                            </Button>
                        )}
                        <Button onClick={handleAddBudget} size="sm" className="gap-2 bg-[#a03f3d] hover:bg-[#8b3634]">
                            <Plus className="w-4 h-4" />
                            <span className="hidden sm:inline">Adicionar</span>
                        </Button>
                    </div>
                </CardHeader>
                <CardContent className="p-0">
                    {budgets.length === 0 ? (
                        <div className="flex flex-col items-center justify-center py-12 text-center">
                            <div className="w-16 h-16 bg-muted rounded-full flex items-center justify-center mb-4">
                                <Calculator className="w-8 h-8 text-muted-foreground" />
                            </div>
                            <p className="text-muted-foreground">Nenhum orçamento registrado</p>
                        </div>
                    ) : (
                        <div className="py-4 space-y-4">
                            {sortedBudgets.map((budget) => (
                                <div
                                    key={budget.id}
                                    className="p-5 mx-4 bg-white border border-gray-100 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer shadow-sm"
                                    onClick={() => handleBudgetClick(budget)}
                                >
                                    <div className="flex items-center gap-6 mb-3 flex-wrap">
                                        <div className="flex items-center gap-2 text-gray-600">
                                            <Calendar className="w-4 h-4" />
                                            <span className="text-base">{formatDisplayDate(budget.date)}</span>
                                        </div>
                                        <div className="flex items-center gap-2 font-semibold text-gray-900">
                                            <Banknote className="w-4 h-4" />
                                            <span className="text-lg">R$ {formatMoney(budget.value)}</span>
                                        </div>
                                        {(() => {
                                            const { discount, received } = getBudgetDiscountInfo(budget);
                                            if (discount <= 0) return null;
                                            return (
                                                <>
                                                    <div className="flex items-center gap-1.5 text-emerald-700">
                                                        <span className="text-sm font-medium">Desconto: - R$ {formatMoney(discount)}</span>
                                                    </div>
                                                    <div className="flex items-center gap-1.5 text-blue-700">
                                                        <span className="text-sm font-semibold">Recebido: R$ {formatMoney(received)}</span>
                                                    </div>
                                                </>
                                            );
                                        })()}
                                        {((budget as any).responsible_dentist_name || budget.created_by_name) && (
                                            <div className="flex items-center gap-2 text-gray-600">
                                                <User className="w-4 h-4" />
                                                <span className="text-sm">{(budget as any).responsible_dentist_name || budget.created_by_name}</span>
                                            </div>
                                        )}
                                        {budget.location && (
                                            <div className="flex items-center gap-2 text-gray-600">
                                                <MapPin className="w-4 h-4" />
                                                <span className="text-sm">{budget.location}</span>
                                            </div>
                                        )}
                                    </div>

                                    {renderToothBadges(budget)}
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            <BudgetViewDialog
                budget={selectedBudget}
                open={viewDialogOpen}
                onClose={() => setViewDialogOpen(false)}
                onUpdate={loadBudgets}
                onDelete={(id) => setBudgets(prev => prev.filter(b => b.id !== id))}
                onEdit={handleEditBudget}
                patientName={patientName}
                patientId={patientId}
                onNavigateToPayments={onNavigateToPayments}
            />

            <NewBudgetDialog
                patientId={patientId}
                open={newDialogOpen}
                onClose={() => { setNewDialogOpen(false); setEditingBudget(null); }}
                onSuccess={loadBudgets}
                budget={editingBudget}
            />

            <MultiBudgetPdfDialog
                open={consolidatedPdfOpen}
                onClose={() => setConsolidatedPdfOpen(false)}
                budgets={sortedBudgets}
                patientName={patientName || 'Paciente'}
            />

            {/* Lixeira de orçamentos */}
            <Dialog open={trashOpen} onOpenChange={setTrashOpen}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <Trash2 className="w-5 h-5" /> Lixeira de orçamentos
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-3 max-h-[60vh] overflow-y-auto">
                        {trashLoading ? (
                            <p className="text-sm text-muted-foreground text-center py-8">Carregando...</p>
                        ) : deletedBudgets.length === 0 ? (
                            <p className="text-sm text-muted-foreground text-center py-8">A lixeira está vazia.</p>
                        ) : (
                            deletedBudgets.map(budget => {
                                const total = (() => {
                                    try {
                                        const parsed = JSON.parse(budget.notes || '{}');
                                        if (Array.isArray(parsed.teeth)) {
                                            return parsed.teeth.reduce((sum: number, t: ToothEntry) =>
                                                sum + Object.values(t.values || {}).reduce((a: number, b: any) => a + (parseInt(b) || 0) / 100, 0), 0);
                                        }
                                    } catch { /* ignore */ }
                                    return 0;
                                })();
                                return (
                                    <div key={budget.id} className="flex items-center justify-between gap-3 p-3 rounded-lg border bg-white">
                                        <div className="min-w-0">
                                            <p className="font-medium text-sm">{formatDisplayDate(budget.date)}</p>
                                            <p className="text-sm text-muted-foreground">{formatCurrency(total)}</p>
                                        </div>
                                        <div className="flex gap-2 shrink-0">
                                            <Button size="sm" variant="outline" className="gap-1.5" onClick={() => handleRestore(budget.id)}>
                                                <RotateCcw className="w-3.5 h-3.5" /> Restaurar
                                            </Button>
                                            <Button size="sm" variant="ghost" className="text-red-500 hover:text-red-600 hover:bg-red-50" onClick={() => handleHardDelete(budget.id)} title="Excluir definitivamente">
                                                <Trash2 className="w-3.5 h-3.5" />
                                            </Button>
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            {ConfirmDialog}
        </>
    );
}
