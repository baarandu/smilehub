import { isExistingNote } from '@/components/nfse/nfseDocumentState';
import { useState, useEffect, useRef } from 'react';
import { CreditCard, CheckCircle, Calculator, Clock, Calendar, AlertCircle, Banknote, Smartphone, MoreHorizontal, X, FilePlus2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { useToast } from '@/hooks/use-toast';
import { budgetsService } from '@/services/budgets';
import { formatMoney, getToothDisplayName, formatDisplayDate, calculateBudgetStatus, getToothNetValue, type ToothEntry } from '@/utils/budgetUtils';
import type { BudgetWithItems } from '@/types/database';
import { PaymentMethodDialog, type PayerData } from './PaymentMethodDialog';
import { financialService } from '@/services/financial';
import { cashAmount, createsIncome, paidToothEntry } from './paymentAmounts';
import { getPatientById } from '@/services/patients';
import { incomeTaxService } from '@/services/incomeTaxService';
import type { PJSource } from '@/types/incomeTax';
import { usePatientReceivables, useConfirmReceivable, useCancelReceivable } from '@/hooks/useReceivables';
import { receivablesService } from '@/services/receivables';
import { ConfirmReceivableDialog } from './ConfirmReceivableDialog';
import type { PaymentReceivable } from '@/types/receivables';
import { useNfseByPatient, useMarkExternalNfse, useMarkExternalToothNfse, useUnmarkExternalNfse, usePatientMarkablePayments, useDeleteNfse } from '@/hooks/useNfseDocuments';
import { useConfirmDialog } from '@/hooks/useConfirmDialog';
import {
  creditItemCheckbox, creditItemMark, isCreditOnlyPayment, itemHasNoIncome, itemMarkMode, markStateForPayment, paymentEmitButton,
  noIncomeAttachState, paymentCheckbox, paymentsForTooth, unmarkTarget, type MarkablePayment,
} from './nfseMarkRows';
import { PATIENT_CREDIT_CATEGORY } from '@/services/nfseDocuments';
import { NfseUploadDialog } from '@/components/nfse/NfseUploadDialog';
import { NfseStatusBadge } from '@/components/nfse/NfseStatusBadge';
import { usePatientCredits } from '@/hooks/usePatientCredits';
import { patientCreditsService } from '@/services/patientCredits';
import { AddCreditDialog } from './AddCreditDialog';
import { Coins } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { toLocalDateString } from '@/utils/formatters';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useClinic } from '@/contexts/ClinicContext';
import { useClinicFeature } from '@/hooks/useClinicFeature';
import { useNfseIssuer, useNfseProductionEnabled } from '@/hooks/useNfseIssuer';
import { IssueNfseDialog } from '@/components/nfse/IssueNfseDialog';
import { NfseAppNoteActions } from '@/components/nfse/NfseAppNoteActions';
import { canEmitNfse } from '@/components/nfse/nfseRoles';

interface PaymentsTabProps {
  patientId: string;
}

interface ItemToPay {
  budgetId: string;
  toothIndex: number;
  tooth: ToothEntry;
  budgetDate: string;
  locationRate?: number;
  budgetCreatedBy?: string | null;
  responsibleDentistId?: string | null;
}

export function PaymentsTab({ patientId }: PaymentsTabProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({ approved: 0, paid: 0, total: 0, discount: 0 });
  const [paymentItems, setPaymentItems] = useState<ItemToPay[]>([]); // Approved items logic pending payment
  const [paidHistory, setPaidHistory] = useState<ItemToPay[]>([]);

  const [selectedItem, setSelectedItem] = useState<ItemToPay | null>(null);
  const [budgets, setBudgets] = useState<BudgetWithItems[]>([]);

  // Real payment date per receivable (splitPayments saved before paidDate
  // existed only carry the scheduled due_date, which can differ from when
  // the money actually came in).
  const [splitPaidDates, setSplitPaidDates] = useState<Record<string, string>>({});

  type SplitPayment = NonNullable<ToothEntry['splitPayments']>[number];
  const getSplitPaidDate = (sp: SplitPayment): string | null => {
    if (sp.status !== 'confirmed') return null;
    return sp.paidDate || splitPaidDates[sp.receivableId] || sp.dueDate || null;
  };

  // Patient and PJ data for payer selection
  const [patientData, setPatientData] = useState<{ name: string; cpf: string | null } | null>(null);
  const [pjSources, setPjSources] = useState<PJSource[]>([]);

  // Receivables (scheduled installments)
  const { data: receivables = [], refetch: refetchReceivables } = usePatientReceivables(patientId);
  const confirmReceivable = useConfirmReceivable();
  const cancelReceivable = useCancelReceivable();
  const [confirmingReceivable, setConfirmingReceivable] = useState<PaymentReceivable | null>(null);

  // NFS-e do paciente. Marcação "emitida fora do sistema" é por pagamento (Task 7b);
  // as antigas (só orçamento+dente) cobrem as parcelas do dente anteriores ao corte (R12).
  const { data: nfseDocs = [] } = useNfseByPatient(patientId);
  const { data: markable } = usePatientMarkablePayments(patientId);
  const markablePayments = markable?.payments ?? [];
  const emissionCutoff = markable?.cutoff ?? null;
  // Emitir pela ficha (03/12/2026): a secretária não acessa o Financeiro. Só com a produção ligada e o emissor em
  // produção (nota de teste não aparece nesta ficha) e para papéis que emitem; o servidor decide de novo.
  const { clinicId, roles } = useClinic();
  const { enabled: nfseFeatureOn } = useClinicFeature('nfse');
  const { data: nfseIssuer } = useNfseIssuer(nfseFeatureOn ? clinicId : null);
  const { data: nfseProductionOn } = useNfseProductionEnabled();
  const canEmitHere = nfseFeatureOn && nfseProductionOn === true && nfseIssuer?.status === 'production'
    && canEmitNfse(roles ?? []);
  const [issueNfseFor, setIssueNfseFor] = useState<string | null>(null);
  const creditDeposits = markablePayments.filter((p) => p.category === PATIENT_CREDIT_CATEGORY);
  const markExternalNfse = useMarkExternalNfse();
  const markExternalToothNfse = useMarkExternalToothNfse();
  const unmarkExternalNfse = useUnmarkExternalNfse();
  const deleteNfse = useDeleteNfse();
  const { confirm, ConfirmDialog } = useConfirmDialog();
  const [nfseTarget, setNfseTarget] = useState<ItemToPay | null>(null);
  const [togglingNfseKey, setTogglingNfseKey] = useState<string | null>(null);
  // togglingNfseKey só bloqueia após o re-render; um duplo clique/toggle rápido
  // dispara o fluxo duas vezes e cria nota fiscal duplicada. O ref bloqueia de
  // forma síncrona, como em submittingRef (handleConfirmPayment).
  const togglingNfseKeysRef = useRef<Set<string>>(new Set());

  // Item sem receita com tooth_index (checkbox por item, como antes): nota anexada do dente.
  const findFullNfseForItem = (item: ItemToPay) =>
    nfseDocs.find(
      (n) =>
        n.budget_id === item.budgetId &&
        n.tooth_index === item.toothIndex &&
        isExistingNote(n) &&
        !n.issued_externally,
    );

  // Marcação antiga do dente (sem pagamento): desmarcável pelo caminho de antes.
  const findLegacyExternalForItem = (item: ItemToPay) =>
    nfseDocs.find(
      (n) =>
        n.budget_id === item.budgetId &&
        n.tooth_index === item.toothIndex &&
        !n.financial_transaction_id &&
        isExistingNote(n) &&
        n.issued_externally,
    );

  // Crédito do Paciente
  const [showAddCredit, setShowAddCredit] = useState(false);
  const { data: creditsData } = usePatientCredits(patientId);
  const creditBalance = creditsData?.balance || 0;

  useEffect(() => {
    loadData();
  }, [patientId]);

  const loadData = async () => {
    try {
      setLoading(true);

      // Load budgets, patient data and PJ sources in parallel
      const [data, patient, sources] = await Promise.all([
        budgetsService.getByPatient(patientId),
        getPatientById(patientId),
        incomeTaxService.getPJSources().catch(() => [] as PJSource[])
      ]);

      setBudgets(data);
      queryClient.invalidateQueries({ queryKey: ['nfse', 'markable-payments', patientId] });
      const missingPaidDateIds = processItems(data);
      if (missingPaidDateIds.length > 0) {
        receivablesService.getPaidDatesForReceivables(missingPaidDateIds)
          .then(setSplitPaidDates)
          .catch(() => { /* keeps due_date fallback */ });
      }

      if (patient) {
        setPatientData({ name: patient.name, cpf: patient.cpf || null });
      }
      setPjSources(sources);
    } catch (error) {
      console.error(error);
      toast({ variant: "destructive", title: "Erro", description: "Erro ao carregar pagamentos." });
    } finally {
      setLoading(false);
    }
  };

  const processItems = (data: BudgetWithItems[]): string[] => {
    const toPay: ItemToPay[] = [];
    const history: ItemToPay[] = [];
    let paidTotal = 0;
    let grandTotal = 0;
    let discountTotal = 0;

    data.forEach(budget => {
      try {
        const parsed = JSON.parse(budget.notes || '{}');
        if (parsed.teeth && Array.isArray(parsed.teeth)) {
          parsed.teeth.forEach((tooth: ToothEntry, index: number) => {
            const itemVal = getToothNetValue(tooth);

            const item: ItemToPay = {
              budgetId: budget.id,
              toothIndex: index,
              tooth,
              budgetDate: budget.date,
              locationRate: (tooth as any).locationRate ?? (budget as any).location_rate ?? (parsed.locationRate ? parseFloat(parsed.locationRate) : 0),
              budgetCreatedBy: budget.created_by,
              responsibleDentistId: parsed.responsibleDentistId || budget.created_by,
            };

            if (tooth.status === 'approved') {
              toPay.push(item);
              grandTotal += itemVal;
            } else if (tooth.status === 'partially_paid') {
              history.push(item);
              const confirmedAmount = (tooth.splitPayments || [])
                .filter(sp => sp.status === 'confirmed')
                .reduce((sum, sp) => sum + sp.amount, 0);
              paidTotal += confirmedAmount;
              grandTotal += itemVal;
            } else if (tooth.status === 'paid' || tooth.status === 'completed') {
              history.push(item);
              // "Recebido" must reflect the amount actually charged (net of discount applied at payment).
              const fb = (tooth as any).financialBreakdown;
              const paidAmount = fb && typeof fb.grossAmount === 'number'
                ? fb.grossAmount + (fb.creditUsed || 0)
                : itemVal;
              const itemDiscount = (fb && typeof fb.discountAmount === 'number')
                ? fb.discountAmount
                : ((tooth as any).discountAmount || 0);
              paidTotal += paidAmount;
              discountTotal += itemDiscount;
              grandTotal += itemVal;
            }
          });
        }
      } catch (e) {
        console.error("Error parsing budget notes", e);
      }
    });

    // Sort paid history by payment date (most recent first)
    history.sort((a, b) => {
      const dateA = a.tooth.paymentDate || a.budgetDate;
      const dateB = b.tooth.paymentDate || b.budgetDate;
      return new Date(dateB).getTime() - new Date(dateA).getTime();
    });

    setPaymentItems(toPay);
    setPaidHistory(history);
    setStats({
      approved: 0,
      paid: paidTotal,
      total: grandTotal,
      discount: discountTotal
    });

    // Confirmed splits recorded before paidDate existed need the real payment
    // date fetched from their linked financial transaction.
    const missingPaidDateIds: string[] = [];
    history.forEach(item => {
      (item.tooth.splitPayments || []).forEach(sp => {
        if (sp.status === 'confirmed' && !sp.paidDate) {
          missingPaidDateIds.push(sp.receivableId);
        }
      });
    });
    return missingPaidDateIds;
  };

  const handlePaymentClick = (item: ItemToPay) => {
    setSelectedItem(item);
  };

  const [isSubmitting, setIsSubmitting] = useState(false);
  // isSubmitting só bloqueia após o re-render; um duplo clique dispara o fluxo
  // duas vezes e duplica a receita. O ref bloqueia de forma síncrona.
  const submittingRef = useRef(false);

  // ... (existing code)

  const handleConfirmPayment = async (method: string, installments: number, brand?: string, breakdown?: any, payerData?: PayerData, cardMachineId?: string | null, creditUsed: number = 0, paymentDate?: string) => {
    if (!selectedItem || submittingRef.current) return;

    try {
      submittingRef.current = true;
      setIsSubmitting(true);
      // Busca fresca: o estado local pode estar defasado e reconfirmar um item
      // já pago duplicaria a receita.
      const budget = await budgetsService.getById(selectedItem.budgetId);
      if (!budget) return;

      const parsed = JSON.parse(budget.notes || '{}');
      const teeth = parsed.teeth as ToothEntry[];

      if (!teeth) return;

      const currentStatus = teeth[selectedItem.toothIndex]?.status;
      if (currentStatus === 'paid' || currentStatus === 'completed') {
        toast({ title: "Item já pago", description: "Este item já consta como pago — nenhum novo lançamento foi feito." });
        loadData();
        return;
      }

      // 1. Log Credit Usage (if any)
      if (creditUsed > 0) {
        await patientCreditsService.addTransaction({
          patientId: patientId,
          type: 'debit',
          amount: creditUsed,
          description: `Pagamento do procedimento: ${selectedItem.tooth.treatments.join(', ')}`,
        });
        queryClient.invalidateQueries({ queryKey: ['patient-credits', patientId] });
      }

      // Data efetiva do recebimento — declarada fora do bloco abaixo porque
      // também é usada ao marcar o item como pago (mais adiante).
      const effectivePaymentDate = paymentDate || toLocalDateString(new Date());

      // 2. Create Financial Transactions só para a parte em dinheiro: pago 100%
      //    com crédito (qualquer método escolhido) não cria receita (Task 7d)
      const discountAmount = breakdown?.discountAmount || 0;
      const totalAmount = cashAmount(getItemValue(selectedItem), discountAmount, creditUsed);
      const incomeCreated = createsIncome(method, totalAmount);
      if (incomeCreated) {

        // When anticipated (toggle on, or "antecipar automaticamente" enabled in settings),
        // the whole payment is a single revenue entry in the registration month.
        // Otherwise credit installments are split across the following months.
        const isAnticipated = breakdown?.isAnticipated || false;
        const numTransactions = isAnticipated ? 1 : (installments || 1);
        const txAmount = totalAmount / numTransactions;

      // Calculate Deductions (Per Transaction)
      let netAmountPerTx = txAmount;
      let taxAmountPerTx = 0;
      let cardFeeAmountPerTx = 0;
      let anticipationAmountPerTx = 0;
      let locationAmountPerTx = 0;

      const targetLocationRate = selectedItem.locationRate || 0;

      if (breakdown) {
        netAmountPerTx = breakdown.netAmount / numTransactions;
        taxAmountPerTx = breakdown.taxAmount / numTransactions;
        cardFeeAmountPerTx = breakdown.cardFeeAmount / numTransactions;
        anticipationAmountPerTx = breakdown.anticipationAmount ? (breakdown.anticipationAmount / numTransactions) : 0;

        if (breakdown.locationAmount) {
          locationAmountPerTx = breakdown.locationAmount / numTransactions;
        } else if (targetLocationRate > 0) {
          // Fallback if breakdown existed but missed location
          // Calculate on (txAmount - cardFee) to be consistent with PaymentMethodDialog
          const baseForLocation = txAmount - cardFeeAmountPerTx;
          locationAmountPerTx = (baseForLocation * targetLocationRate) / 100;
          netAmountPerTx -= locationAmountPerTx;
        }
      } else {
        // No breakdown (Cash/Transfer/Pix without fees explicitly loaded?)
        // Deduct Location Rate
        if (targetLocationRate > 0) {
          locationAmountPerTx = (txAmount * targetLocationRate) / 100;
          netAmountPerTx = txAmount - locationAmountPerTx;
        }
      }

      // Ensure selected payment date is valid YYYY-MM-DD
      let paymentDateStr = effectivePaymentDate;
      // Handle potential DD/MM/YYYY format just in case
      if (paymentDateStr && paymentDateStr.includes('/')) {
        const [d, m, y] = paymentDateStr.split('/');
        paymentDateStr = `${y}-${m}-${d}`;
      }

      const paymentDateObj = new Date(paymentDateStr + 'T12:00:00');
      const startDate = isNaN(paymentDateObj.getTime()) ? new Date() : paymentDateObj;

      // Helper to format date as local YYYY-MM-DD
      const formatLocalDate = (d: Date) => {
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
      };

      // Get location from budget
      const budgetLocation = parsed.location || null;

      // Method labels
      const methodLabels: Record<string, string> = {
        credit: 'Crédito', debit: 'Débito', pix: 'PIX', cash: 'Dinheiro', transfer: 'Transf.'
      };
      const methodLabel = methodLabels[method] || method;

      const isCard = method === 'credit' || method === 'debit';
      const displayBrand = isCard && brand ? brand : null;

      const paymentTag = displayBrand ? `(${methodLabel} - ${displayBrand.toUpperCase()})` : `(${methodLabel})`;

      for (let i = 0; i < numTransactions; i++) {
        const date = new Date(startDate);
        if (!isAnticipated) {
          date.setMonth(date.getMonth() + i);
        }

        await financialService.createTransaction({
          type: 'income',
          amount: txAmount, // Store GROSS
          description: `${selectedItem.tooth.treatments.join(', ')} ${paymentTag} - ${getToothDisplayName(selectedItem.tooth.tooth)}${numTransactions > 1 ? ` (${i + 1}/${numTransactions})` : ''}`,
          category: 'Tratamento',
          date: formatLocalDate(date),
          patient_id: patientId,
          related_entity_id: budget.id,
          location: budgetLocation,
          payment_method: method,
          // Deductions
          net_amount: netAmountPerTx,
          tax_rate: breakdown?.taxRate,
          tax_amount: taxAmountPerTx,
          card_fee_rate: breakdown?.cardFeeRate,
          card_fee_amount: cardFeeAmountPerTx,
          anticipation_rate: breakdown?.anticipationRate,
          anticipation_amount: anticipationAmountPerTx,
          location_rate: targetLocationRate,
          location_amount: locationAmountPerTx,
          discount_amount: discountAmount / numTransactions,
          credit_used: creditUsed / numTransactions,
          // Payer data
          revenue_type: payerData?.revenue_type || 'individual',
          payer_is_patient: payerData?.payer_is_patient ?? true,
          payer_type: payerData?.payer_type || 'PF',
          payer_name: payerData?.payer_name || null,
          payer_cpf: payerData?.payer_cpf || null,
          pj_source_id: payerData?.pj_source_id || null,
          card_machine_id: cardMachineId || null,
          tooth_index: selectedItem.toothIndex,
          installments: method === 'credit' ? (installments || 1) : 1,
        } as any);
      }
      } // End of incomeCreated

      // Update item status
      // (com ou sem receita: crédito/desconto total continuam "pago" no orçamento)
      teeth[selectedItem.toothIndex] = paidToothEntry(teeth[selectedItem.toothIndex], {
        method,
        installments,
        creditUsed,
        cash: totalAmount,
        paymentDate: effectivePaymentDate,
        breakdown,
      }) as ToothEntry;

      // Check overall status
      const newBudgetStatus = calculateBudgetStatus(teeth);

      const updatedNotes = JSON.stringify({ ...parsed, teeth });

      await budgetsService.update(budget.id, {
        notes: updatedNotes,
        status: newBudgetStatus
      });

      toast({
        title: "Pagamento Registrado",
        description: incomeCreated
          ? "O item foi marcado como pago e lançado no financeiro."
          : "O item foi marcado como pago com o crédito do paciente.",
      });
      loadData(); // Reload to refresh lists
    } catch (error) {
      console.error(error);
      toast({ variant: "destructive", title: "Erro", description: "Falha ao registrar pagamento." });
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
      setSelectedItem(null);
    }
  };

  const getItemValue = (item: ItemToPay) => {
    return getToothNetValue(item.tooth);
  };

  const normalizeIssueDate = (dateStr: string) => {
    if (dateStr.includes('/')) {
      const [d, m, y] = dateStr.split('/');
      return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
    return dateStr;
  };

  const runNfseToggle = async (key: string, action: () => Promise<void>) => {
    if (togglingNfseKeysRef.current.has(key)) return;
    togglingNfseKeysRef.current.add(key);
    setTogglingNfseKey(key);
    try {
      await action();
    } catch (error: any) {
      console.error(error);
      toast({
        variant: 'destructive',
        title: 'Erro',
        description: error?.message || 'Erro ao atualizar status da nota fiscal',
      });
    } finally {
      togglingNfseKeysRef.current.delete(key);
      setTogglingNfseKey(null);
    }
  };

  // Um checkbox por pagamento: marca/desmarca só aquele pagamento.
  const handleTogglePaymentNfse = (payment: MarkablePayment, checked: boolean, item?: ItemToPay) =>
    runNfseToggle(payment.id, async () => {
      if (checked) {
        await markExternalNfse.mutateAsync({
          financial_transaction_id: payment.id,
          patient_id: patientId,
          budget_id: item?.budgetId ?? null,
          tooth_index: item?.toothIndex ?? null,
          service_value: payment.amount,
          issue_date: normalizeIssueDate(payment.date),
          service_description: item
            ? `${item.tooth.treatments.join(', ')} - ${getToothDisplayName(item.tooth.tooth)}`
            : (payment.description || 'Crédito do paciente'),
          dentist_id: item ? (item.responsibleDentistId || item.budgetCreatedBy) : null,
        });
        toast({ title: 'Nota fiscal marcada como emitida' });
      } else {
        await unmarkExternalNfse.mutateAsync({ financialTransactionId: payment.id });
        toast({ title: 'Marcação removida' });
      }
    });

  // Checkbox por item (orçamento + dente), como antes: item sem receita com tooth_index.
  const handleToggleItemNfse = (item: ItemToPay, checked: boolean) =>
    runNfseToggle(`${item.budgetId}-${item.toothIndex}`, async () => {
      if (checked) {
        await markExternalToothNfse.mutateAsync({
          patient_id: patientId,
          budget_id: item.budgetId,
          tooth_index: item.toothIndex,
          service_value: getItemValue(item),
          issue_date: normalizeIssueDate(item.tooth.paymentDate || item.budgetDate),
          service_description: `${item.tooth.treatments.join(', ')} - ${getToothDisplayName(item.tooth.tooth)}`,
          dentist_id: item.responsibleDentistId || item.budgetCreatedBy,
        });
        toast({ title: 'Nota fiscal marcada como emitida' });
      } else {
        await unmarkExternalNfse.mutateAsync({ budgetId: item.budgetId, toothIndex: item.toothIndex });
        toast({ title: 'Marcação removida' });
      }
    });

  // R13/R14: item sem receita (crédito ou desconto total) não aceita marcação nem
  // anexo novos; o que já existe aparece como "registro antigo" e só pode ser removido.
  const handleUnmarkCreditItemNfse = (item: ItemToPay, mark: NonNullable<ReturnType<typeof creditItemMark>>) =>
    runNfseToggle(`${item.budgetId}-${item.toothIndex}`, async () => {
      await unmarkExternalNfse.mutateAsync(unmarkTarget(mark));
      toast({ title: 'Marcação removida' });
    });

  const handleRemoveNoIncomeAttachment = async (item: ItemToPay, docId: string) => {
    const ok = await confirm({
      title: 'Remover nota anexada?',
      description: 'Este item foi pago sem receita (crédito ou desconto total) e não recebe nota. A nota anexada e seus arquivos serão removidos.',
      confirmLabel: 'Remover',
      variant: 'destructive',
    });
    if (!ok) return;
    await runNfseToggle(`${item.budgetId}-${item.toothIndex}`, async () => {
      await deleteNfse.mutateAsync(docId);
      toast({ title: 'Nota anexada removida' });
    });
  };

  const renderPaymentNfseRow = (payment: MarkablePayment, item?: ItemToPay) => {
    const state = markStateForPayment(payment, nfseDocs, emissionCutoff);
    // R13: receita de R$ 0 (legado do 100% crédito) ou item pago com crédito
    const creditOnly = isCreditOnlyPayment(payment, item?.tooth);
    const box = paymentCheckbox(state, { creditOnly });
    const checkboxId = `nfse-issued-${payment.id}`;
    const showEmit = paymentEmitButton(state, { canEmitHere, cutoff: emissionCutoff, paymentDate: payment.date, creditOnly });
    return (
      <div key={payment.id} className="flex flex-wrap items-center gap-2">
        <span className="text-[10px] text-slate-500 whitespace-nowrap">
          {formatDisplayDate(payment.date)} · R$ {formatMoney(payment.amount)}
        </span>
        {state.kind === 'note' ? (
          <>
            <NfseStatusBadge status={state.doc.status} invoiceNumber={state.doc.invoice_number} />
            {state.doc.issuer_id && state.doc.financial_transaction_id === payment.id && (
              <NfseAppNoteActions doc={state.doc} />
            )}
          </>
        ) : showEmit ? (
          <Button
            size="sm" variant="outline" className="h-6 text-[10px] px-2"
            onClick={() => setIssueNfseFor(payment.id)}
          >
            Emitir NFS-e
          </Button>
        ) : !box.show ? null : (
          <>
            <Checkbox
              id={checkboxId}
              checked={box.checked}
              disabled={box.disabled || togglingNfseKey === payment.id}
              onCheckedChange={(checked) => handleTogglePaymentNfse(payment, checked === true, item)}
            />
            <Label htmlFor={checkboxId} className="text-[10px] text-slate-500 font-normal cursor-pointer">
              {box.label}
            </Label>
          </>
        )}
      </div>
    );
  };

  if (loading) {
    return <div className="p-8 text-center text-muted-foreground">Carregando pagamentos...</div>;
  }

  return (
    <div className="space-y-6">
      {/* Saldo de Crédito */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between bg-emerald-50 border border-emerald-100 rounded-xl p-4 gap-4">
        <div className="flex items-center gap-4">
          <div className="h-12 w-12 rounded-full bg-emerald-100 flex items-center justify-center">
            <Coins className="w-6 h-6 text-emerald-600" />
          </div>
          <div>
            <p className="text-sm font-medium text-emerald-800 mb-0.5">Saldo de Crédito Disponível</p>
            <h3 className="text-2xl font-bold text-emerald-700">R$ {formatMoney(creditBalance)}</h3>
          </div>
        </div>
        <Button
          variant="outline"
          className="w-full sm:w-auto border-emerald-200 text-emerald-700 hover:bg-emerald-100"
          onClick={() => setShowAddCredit(true)}
        >
          <FilePlus2 className="w-4 h-4 mr-2" />
          Adicionar Crédito
        </Button>
      </div>

      {/* Stats Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card>
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-slate-500">Total</p>
              <h3 className="text-2xl font-bold text-slate-700">R$ {formatMoney(stats.total)}</h3>
            </div>
            <Calculator className="w-8 h-8 text-slate-200" />
          </CardContent>
        </Card>
        <Card className="bg-blue-50 border-blue-100">
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-blue-600">Recebido</p>
              <h3 className="text-2xl font-bold text-blue-700">R$ {formatMoney(stats.paid)}</h3>
            </div>
            <CreditCard className="w-8 h-8 text-blue-300" />
          </CardContent>
        </Card>
        {stats.discount > 0 && (
          <Card className="bg-emerald-50 border-emerald-100">
            <CardContent className="p-4 flex items-center justify-between">
              <div>
                <p className="text-sm font-medium text-emerald-600">Desconto</p>
                <h3 className="text-2xl font-bold text-emerald-700">- R$ {formatMoney(stats.discount)}</h3>
              </div>
              <Banknote className="w-8 h-8 text-emerald-300" />
            </CardContent>
          </Card>
        )}
        {receivables.filter(r => r.status === 'pending').length > 0 && (
          <Card className="bg-amber-50 border-amber-100">
            <CardContent className="p-4 flex items-center justify-between">
              <div>
                <p className="text-sm font-medium text-amber-600">Agendado</p>
                <h3 className="text-2xl font-bold text-amber-700">
                  R$ {formatMoney(receivables.filter(r => r.status === 'pending').reduce((s, r) => s + r.amount, 0))}
                </h3>
              </div>
              <Clock className="w-8 h-8 text-amber-300" />
            </CardContent>
          </Card>
        )}
        {receivables.filter(r => r.status === 'overdue').length > 0 && (
          <Card className="bg-red-50 border-red-100">
            <CardContent className="p-4 flex items-center justify-between">
              <div>
                <p className="text-sm font-medium text-red-600">Em Atraso</p>
                <h3 className="text-2xl font-bold text-red-700">
                  R$ {formatMoney(receivables.filter(r => r.status === 'overdue').reduce((s, r) => s + r.amount, 0))}
                </h3>
              </div>
              <AlertCircle className="w-8 h-8 text-red-300" />
            </CardContent>
          </Card>
        )}
      </div>

      {/* Scheduled Receivables Section */}
      {receivables.length > 0 && (
        <Card>
          <CardHeader className="bg-amber-50/50 border-b pb-3">
            <CardTitle className="text-lg flex items-center gap-2 text-amber-800">
              <Calendar className="w-5 h-5" />
              Parcelas Agendadas ({receivables.length})
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y">
              {receivables.map(r => {
                const isOverdue = r.status === 'overdue';
                const daysOverdue = isOverdue
                  ? Math.ceil((new Date().getTime() - new Date(r.due_date + 'T00:00:00').getTime()) / (1000 * 60 * 60 * 24))
                  : 0;

                const methodLabels: Record<string, string> = {
                  credit: 'Crédito', debit: 'Débito', pix: 'PIX', cash: 'Dinheiro',
                };
                const MethodIcon = r.payment_method === 'pix' ? Smartphone
                  : r.payment_method === 'cash' ? Banknote
                  : CreditCard;

                return (
                  <div key={r.id} className={`p-4 flex items-center justify-between hover:bg-slate-50 transition-colors ${isOverdue ? 'bg-red-50/50' : ''}`}>
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-slate-800 truncate">{r.tooth_description}</p>
                      <div className="flex items-center gap-2 mt-1">
                        <MethodIcon className="w-3.5 h-3.5 text-slate-400" />
                        <span className="text-xs text-slate-500">{methodLabels[r.payment_method] || r.payment_method}</span>
                        <span className="text-xs text-slate-400">|</span>
                        <Calendar className="w-3 h-3 text-slate-400" />
                        <span className="text-xs text-slate-500">{formatDisplayDate(r.due_date)}</span>
                      </div>
                      <div className="mt-1">
                        {isOverdue ? (
                          <Badge variant="destructive" className="text-[10px] h-5">
                            Em atraso ({daysOverdue} dia{daysOverdue !== 1 ? 's' : ''})
                          </Badge>
                        ) : (
                          <Badge className="text-[10px] h-5 bg-emerald-100 text-emerald-700 hover:bg-emerald-100">
                            A vencer
                          </Badge>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 ml-4">
                      <span className={`font-bold text-lg ${isOverdue ? 'text-red-600' : 'text-amber-600'}`}>
                        R$ {formatMoney(r.amount)}
                      </span>
                      <Button
                        size="sm"
                        className="bg-emerald-600 hover:bg-emerald-700 h-8 text-xs"
                        onClick={() => setConfirmingReceivable(r)}
                      >
                        <CheckCircle className="w-3 h-3 mr-1" />
                        Confirmar
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-8 w-8">
                            <MoreHorizontal className="w-4 h-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            className="text-red-600"
                            onClick={async () => {
                              try {
                                await cancelReceivable.mutateAsync(r.id);
                                toast({ title: "Parcela cancelada", description: "A parcela foi cancelada." });
                                refetchReceivables();
                              } catch {
                                toast({ variant: "destructive", title: "Erro", description: "Falha ao cancelar parcela." });
                              }
                            }}
                          >
                            <X className="w-4 h-4 mr-2" />
                            Cancelar parcela
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Depósitos de crédito a partir do corte: também geram nota (uma vez, no depósito) */}
      {creditDeposits.length > 0 && (
        <Card>
          <CardHeader className="bg-emerald-50/50 border-b pb-3">
            <CardTitle className="text-lg flex items-center gap-2 text-emerald-800">
              <Coins className="w-5 h-5" />
              Depósitos de Crédito
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4 space-y-1.5">
            {creditDeposits.map((deposit) => renderPaymentNfseRow(deposit))}
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* To Pay List */}
        <Card className="h-fit">
          <CardHeader className="bg-emerald-50/50 border-b pb-3">
            <CardTitle className="text-lg flex items-center gap-2 text-emerald-800">
              <Clock className="w-5 h-5" />
              Itens Aprovados (A Receber)
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {paymentItems.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">
                Nenhum item aprovado pendente de pagamento
              </div>
            ) : (
              <div className="divide-y">
                {paymentItems.map((item, idx) => (
                  <div key={idx} className="p-4 flex items-center justify-between hover:bg-slate-50 transition-colors">
                    <div>
                      <div className="font-semibold text-slate-800">
                        {getToothDisplayName(item.tooth.tooth)}
                      </div>
                      <div className="text-sm text-slate-500">
                        {item.tooth.treatments.join(', ')}
                      </div>
                      <div className="text-xs text-slate-400 mt-1 flex items-center gap-1">
                        <Calendar className="w-3 h-3" />
                        Orc. {formatDisplayDate(item.budgetDate)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-bold text-lg text-emerald-600">
                        R$ {formatMoney(getItemValue(item))}
                      </div>
                      <Button
                        size="sm"
                        className="mt-2 bg-emerald-600 hover:bg-emerald-700 h-8 text-xs"
                        onClick={() => handlePaymentClick(item)}
                      >
                        <CreditCard className="w-3 h-3 mr-1.5" />
                        Receber
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Paid History */}
        <Card className="h-fit opacity-80 hover:opacity-100 transition-opacity">
          <CardHeader className="bg-slate-50 border-b pb-3">
            <CardTitle className="text-lg flex items-center gap-2 text-slate-800">
              <CheckCircle className="w-5 h-5" />
              Histórico de Pagamentos
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {paidHistory.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">
                Nenhum pagamento histórico
              </div>
            ) : (
              <div className="divide-y">
                {paidHistory.map((item, idx) => {
                  const isPartial = item.tooth.status === 'partially_paid';
                  const splits = item.tooth.splitPayments || [];
                  const confirmedSplits = splits.filter(sp => sp.status === 'confirmed');
                  const activeSplits = splits.filter(sp => sp.status !== 'cancelled');
                  const confirmedAmount = confirmedSplits.reduce((s, sp) => s + sp.amount, 0);
                  const totalAmount = activeSplits.reduce((s, sp) => s + sp.amount, 0);

                  return (
                    <div key={idx} className={`p-4 flex items-center justify-between ${isPartial ? 'bg-amber-50/30' : 'bg-slate-50/50'}`}>
                      <div>
                        <div className="font-medium text-slate-700">
                          {getToothDisplayName(item.tooth.tooth)}
                        </div>
                        <div className="text-xs text-slate-500">
                          {item.tooth.treatments.join(', ')}
                        </div>
                        <div className="flex flex-wrap gap-2 mt-1">
                          {isPartial ? (
                            <>
                              <Badge className="text-[10px] h-5 bg-amber-100 text-amber-700 hover:bg-amber-100">
                                {confirmedSplits.length}/{activeSplits.length} parcelas recebidas
                              </Badge>
                              {confirmedSplits.map((sp, spIdx) => {
                                const methodLabels: Record<string, string> = {
                                  credit: 'Crédito', debit: 'Débito', pix: 'PIX', cash: 'Dinheiro',
                                };
                                const paidDate = getSplitPaidDate(sp);
                                return (
                                  <div key={spIdx} className="w-full">
                                    <Badge variant="secondary" className="text-[10px] h-5">
                                      R$ {formatMoney(sp.amount)} - {methodLabels[sp.method] || sp.method}
                                      {paidDate ? ` - ${formatDisplayDate(paidDate)}` : ''}
                                    </Badge>
                                  </div>
                                );
                              })}
                            </>
                          ) : (
                            <>
                              {splits.length > 0 ? (
                                splits.filter(sp => sp.status !== 'cancelled').map((sp, spIdx) => {
                                  const methodLabels: Record<string, string> = {
                                    credit: 'Crédito', debit: 'Débito', pix: 'PIX', cash: 'Dinheiro',
                                  };
                                  const paidDate = getSplitPaidDate(sp);
                                  return (
                                    <div key={spIdx} className="w-full">
                                      <Badge variant="secondary" className="text-[10px] h-5">
                                        R$ {formatMoney(sp.amount)} - {methodLabels[sp.method] || sp.method}
                                        {paidDate ? ` - ${formatDisplayDate(paidDate)}` : ''}
                                      </Badge>
                                    </div>
                                  );
                                })
                              ) : (
                                <Badge variant="secondary" className="text-[10px] h-5">
                                  {item.tooth.paymentMethod === 'credit' ? 'Crédito' :
                                    item.tooth.paymentMethod === 'debit' ? 'Débito' :
                                      item.tooth.paymentMethod === 'pix' ? 'PIX' :
                                        item.tooth.paymentMethod === 'credit_balance' ? 'Crédito do paciente' : 'Dinheiro'}
                                </Badge>
                              )}
                              {/* With splits, each payment already shows its own date;
                                  the tooth-level date would repeat the last one. */}
                              {splits.length === 0 && item.tooth.paymentDate && (
                                <span className="text-xs text-slate-400 flex items-center gap-1">
                                  <CheckCircle className="w-3 h-3" />
                                  {formatDisplayDate(item.tooth.paymentDate)}
                                </span>
                              )}
                            </>
                          )}
                        </div>
                        {/* NFS-e: badge if attached, else upload + external issued checkbox */}
                        <div className="mt-1.5 space-y-1">
                          {(() => {
                            const itemKey = `${item.budgetId}-${item.toothIndex}`;
                            const itemCheckboxId = `nfse-issued-${itemKey}`;
                            const legacyExternal = findLegacyExternalForItem(item);
                            const attachButton = (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 text-[10px] px-2 text-slate-500 hover:text-emerald-700 hover:bg-emerald-50"
                                onClick={() => setNfseTarget(item)}
                              >
                                <FilePlus2 className="w-3 h-3 mr-1" />
                                Anexar nota fiscal
                              </Button>
                            );

                            // R14: item sem receita → nada novo; anexo antigo visível e removível
                            const noIncome = itemHasNoIncome(item.tooth);
                            const noIncomeAttach = noIncome
                              ? noIncomeAttachState(nfseDocs, item.budgetId, item.toothIndex)
                              : null;
                            const noIncomeAttachment = (showBadge: boolean) =>
                              noIncomeAttach?.attachment ? (
                                <div className="flex items-center gap-2">
                                  {showBadge && (
                                    <NfseStatusBadge
                                      status={noIncomeAttach.attachment.status}
                                      invoiceNumber={noIncomeAttach.attachment.invoice_number}
                                    />
                                  )}
                                  {noIncomeAttach.removable && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-6 text-[10px] px-2 text-slate-500"
                                      disabled={togglingNfseKey === itemKey}
                                      onClick={() => handleRemoveNoIncomeAttachment(item, noIncomeAttach.attachment!.id)}
                                    >
                                      Remover nota anexada (registro antigo)
                                    </Button>
                                  )}
                                </div>
                              ) : null;

                            // Receitas antigas sem tooth_index: checkbox por item, como antes.
                            if (itemMarkMode(markablePayments, item.budgetId, item.toothIndex) === 'per-item') {
                              // R13/R14: sem receita → sem checkbox nem Anexar, salvo o que já existe
                              if (noIncome) {
                                const mark = creditItemMark(nfseDocs, item.budgetId, item.toothIndex);
                                const box = creditItemCheckbox(mark);
                                return (
                                  <>
                                    {noIncomeAttachment(true)}
                                    {mark && box.show && (
                                      <div className="flex items-center gap-2">
                                        <Checkbox
                                          id={itemCheckboxId}
                                          checked={box.checked}
                                          disabled={box.disabled || togglingNfseKey === itemKey}
                                          onCheckedChange={(checked) => {
                                            if (checked !== true) handleUnmarkCreditItemNfse(item, mark);
                                          }}
                                        />
                                        <Label
                                          htmlFor={itemCheckboxId}
                                          className="text-[10px] text-slate-500 font-normal cursor-pointer"
                                        >
                                          {box.label}
                                        </Label>
                                      </div>
                                    )}
                                  </>
                                );
                              }
                              const fullNfse = findFullNfseForItem(item);
                              if (fullNfse) {
                                return (
                                  <NfseStatusBadge
                                    status={fullNfse.status}
                                    invoiceNumber={fullNfse.invoice_number}
                                  />
                                );
                              }
                              return (
                                <>
                                  {attachButton}
                                  <div className="flex items-center gap-2">
                                    <Checkbox
                                      id={itemCheckboxId}
                                      checked={!!legacyExternal}
                                      disabled={togglingNfseKey === itemKey}
                                      onCheckedChange={(checked) => handleToggleItemNfse(item, checked === true)}
                                    />
                                    <Label
                                      htmlFor={itemCheckboxId}
                                      className="text-[10px] text-slate-500 font-normal cursor-pointer"
                                    >
                                      Nota fiscal emitida
                                    </Label>
                                  </div>
                                </>
                              );
                            }

                            // Um checkbox por pagamento (parcela). A marcação antiga do dente
                            // cobre só as parcelas antes do corte (R12).
                            const toothPayments = paymentsForTooth(markablePayments, item.budgetId, item.toothIndex);
                            const legacyCoversSome = toothPayments.some(
                              (p) => markStateForPayment(p, nfseDocs, emissionCutoff).kind === 'legacy',
                            );
                            // nota anexada já aparece na linha do pagamento que ela cobre
                            const attachmentShownInRows = !!noIncomeAttach?.attachment && toothPayments.some((p) => {
                              const st = markStateForPayment(p, nfseDocs, emissionCutoff);
                              return st.kind === 'note' && st.doc.id === noIncomeAttach.attachment!.id;
                            });
                            return (
                              <>
                                {noIncome ? noIncomeAttachment(!attachmentShownInRows) : attachButton}
                                {toothPayments.map((payment) => renderPaymentNfseRow(payment, item))}
                                {legacyExternal && legacyCoversSome && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 text-[10px] px-2 text-slate-500"
                                    disabled={togglingNfseKey === itemKey}
                                    onClick={() => handleToggleItemNfse(item, false)}
                                  >
                                    Desmarcar registro antigo
                                  </Button>
                                )}
                              </>
                            );
                          })()}
                        </div>
                        {isPartial && totalAmount > 0 && (
                          <div className="mt-2 w-48">
                            <div className="flex justify-between text-[10px] text-slate-500 mb-0.5">
                              <span>R$ {formatMoney(confirmedAmount)} recebido</span>
                              <span>R$ {formatMoney(totalAmount)}</span>
                            </div>
                            <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-emerald-500 rounded-full transition-all"
                                style={{ width: `${Math.round((confirmedAmount / totalAmount) * 100)}%` }}
                              />
                            </div>
                          </div>
                        )}
                      </div>
                      <div className="text-right">
                        {isPartial ? (
                          <div>
                            <div className="font-semibold text-emerald-600">
                              R$ {formatMoney(confirmedAmount)}
                            </div>
                            <div className="text-xs text-slate-400">
                              de R$ {formatMoney(totalAmount)}
                            </div>
                          </div>
                        ) : (
                          <div className="font-semibold text-slate-600">
                            R$ {formatMoney((() => {
                              const fb = (item.tooth as any).financialBreakdown;
                              return fb && typeof fb.grossAmount === 'number'
                                ? fb.grossAmount + (fb.creditUsed || 0)
                                : getItemValue(item);
                            })())}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {selectedItem && (
        <PaymentMethodDialog
          open={!!selectedItem}
          onClose={() => setSelectedItem(null)}
          onConfirm={handleConfirmPayment}
          itemName={getToothDisplayName(selectedItem.tooth.tooth)}
          value={getItemValue(selectedItem)}
          locationRate={selectedItem.locationRate || 0}
          loading={isSubmitting}
          patientName={patientData?.name}
          patientCpf={patientData?.cpf || undefined}
          pjSources={pjSources}
          creditBalance={creditBalance}
        />
      )}

      {confirmingReceivable && (
        <ConfirmReceivableDialog
          open={!!confirmingReceivable}
          onClose={() => setConfirmingReceivable(null)}
          receivable={confirmingReceivable}
          loading={confirmReceivable.isPending}
          onConfirm={async (id, date, receivedAmount, remainderDueDate, paymentOverride) => {
            try {
              await confirmReceivable.mutateAsync({ receivableId: id, confirmationDate: date, receivedAmount, remainderDueDate, paymentOverride });
              const isPartial = receivedAmount < confirmingReceivable.amount;
              toast({
                title: "Recebimento Confirmado",
                description: isPartial
                  ? "Valor parcial confirmado. O restante ficou agendado como nova parcela."
                  : "Parcela confirmada e lançada no financeiro.",
              });
              setConfirmingReceivable(null);
              refetchReceivables();
              loadData();
            } catch {
              toast({ variant: "destructive", title: "Erro", description: "Falha ao confirmar recebimento." });
            }
          }}
        />
      )}

      {ConfirmDialog}

      {issueNfseFor && (
        <IssueNfseDialog transactionId={issueNfseFor} open onClose={() => setIssueNfseFor(null)} />
      )}
      {nfseTarget && (
        <NfseUploadDialog
          open={!!nfseTarget}
          onClose={() => setNfseTarget(null)}
          defaultPatientId={patientId}
          defaultBudgetId={nfseTarget.budgetId}
          defaultToothIndex={nfseTarget.toothIndex}
          defaultDentistId={nfseTarget.responsibleDentistId || nfseTarget.budgetCreatedBy}
          defaultServiceValue={getItemValue(nfseTarget)}
          defaultDescription={`${nfseTarget.tooth.treatments.join(', ')} - ${getToothDisplayName(nfseTarget.tooth.tooth)}`}
          contextLabel={`${getToothDisplayName(nfseTarget.tooth.tooth)} — ${nfseTarget.tooth.treatments.join(', ')}`}
        />
      )}

      {showAddCredit && (
        <AddCreditDialog
          open={showAddCredit}
          onClose={() => {
            setShowAddCredit(false);
            queryClient.invalidateQueries({ queryKey: ['nfse', 'markable-payments', patientId] });
          }}
          patientId={patientId}
        />
      )}
    </div>
  );
}
