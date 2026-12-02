import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { nfseDocumentsService } from '@/services/nfseDocuments';
import { useClinicFeature } from '@/hooks/useClinicFeature';
import {
  emissionEnvironment, notesNeedingAction, REJECTION_ALERT_WINDOW_MS,
} from '@/components/nfse/nfseDocumentState';
import { useClinic } from '@/contexts/ClinicContext';
import { useNfseIssuer, useNfseProductionEnabled } from '@/hooks/useNfseIssuer';
import type {
  NfseUploadInput, NfseStatus, MarkExternalNfseInput, MarkExternalToothInput, NfseEmitInput, NfseCancelAppInput,
} from '@/types/nfseDocument';

export function useNfseByPatient(patientId: string | undefined) {
  return useQuery({
    queryKey: ['nfse', 'patient', patientId],
    queryFn: () => nfseDocumentsService.listByPatient(patientId!),
    enabled: !!patientId,
  });
}

/** Receitas do paciente com checkbox "nota emitida" (uma linha por pagamento) e o corte do emissor. */
export function usePatientMarkablePayments(patientId: string | undefined) {
  return useQuery({
    queryKey: ['nfse', 'markable-payments', patientId],
    queryFn: () => nfseDocumentsService.listMarkablePayments(patientId!),
    enabled: !!patientId,
  });
}

export function useNfseByMonth(year: number, month: number) {
  return useQuery({
    queryKey: ['nfse', 'month', year, month],
    queryFn: () => nfseDocumentsService.listByMonth(year, month),
  });
}

export function usePaymentsWithoutNfse(year: number, month: number) {
  return useQuery({
    queryKey: ['nfse', 'payments-without', year, month],
    queryFn: () => nfseDocumentsService.getPaymentsWithoutNfse(year, month),
  });
}

export function useUnlinkedPaymentsByPatient(patientId: string | null | undefined) {
  return useQuery({
    queryKey: ['nfse', 'unlinked-by-patient', patientId],
    queryFn: () => nfseDocumentsService.getUnlinkedPaymentsByPatient(patientId!),
    enabled: !!patientId,
  });
}

export function useCreateNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: NfseUploadInput) => nfseDocumentsService.create(input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nfse'] });
      qc.invalidateQueries({ queryKey: ['nfse-report-by-dentist'] });
    },
  });
}

export function useUpdateNfseStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: {
      id: string;
      status: NfseStatus;
      cancellation_reason?: string;
      substituted_by_id?: string;
    }) =>
      nfseDocumentsService.updateStatus(params.id, params.status, {
        cancellation_reason: params.cancellation_reason,
        substituted_by_id: params.substituted_by_id,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nfse'] });
      qc.invalidateQueries({ queryKey: ['nfse-report-by-dentist'] });
    },
  });
}

export function useDeleteNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => nfseDocumentsService.delete(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nfse'] });
      qc.invalidateQueries({ queryKey: ['nfse-report-by-dentist'] });
    },
  });
}

export function useMarkExternalNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MarkExternalNfseInput) => nfseDocumentsService.markIssuedExternally(input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nfse'] });
      qc.invalidateQueries({ queryKey: ['nfse-report-by-dentist'] });
    },
  });
}

/** Marcação por item (orçamento + dente), só para item sem receita com tooth_index. */
export function useMarkExternalToothNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MarkExternalToothInput) => nfseDocumentsService.markToothIssuedExternally(input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nfse'] });
      qc.invalidateQueries({ queryKey: ['nfse-report-by-dentist'] });
    },
  });
}

export function useUnmarkExternalNfse() {
  const qc = useQueryClient();
  return useMutation({
    // Por pagamento; marcação antiga (só orçamento+dente) pelo caminho de antes.
    mutationFn: (params: { financialTransactionId: string } | { budgetId: string; toothIndex: number }) =>
      'financialTransactionId' in params
        ? nfseDocumentsService.unmarkIssuedExternally(params.financialTransactionId)
        : nfseDocumentsService.unmarkLegacyIssuedExternally(params.budgetId, params.toothIndex),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nfse'] });
      qc.invalidateQueries({ queryKey: ['nfse-report-by-dentist'] });
    },
  });
}

// ---- Emissão pelo app. A tela mostra a mensagem específica (nfseErrorMessage): sem toast global de erro. ----

const invalidateNfse = (qc: ReturnType<typeof useQueryClient>) => {
  qc.invalidateQueries({ queryKey: ['nfse'] });
  qc.invalidateQueries({ queryKey: ['nfse-report-by-dentist'] });
};

export function useNfsePreview(financialTransactionId: string | null | undefined) {
  return useQuery({
    queryKey: ['nfse', 'preview', financialTransactionId],
    queryFn: () => nfseDocumentsService.preview(financialTransactionId!),
    enabled: !!financialTransactionId,
    retry: false,
    staleTime: 0,
  });
}

export function useEmitNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: NfseEmitInput) => nfseDocumentsService.emit(input),
    onError: () => {},
    onSettled: () => invalidateNfse(qc),
  });
}

export function useRecoverNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (documentId: string) => nfseDocumentsService.recover(documentId),
    onError: () => {},
    onSettled: () => invalidateNfse(qc),
  });
}

export function useCancelAppNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: NfseCancelAppInput) => nfseDocumentsService.cancelAppNote(input),
    onError: () => {},
    onSettled: () => invalidateNfse(qc),
  });
}

export function useWithdrawNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (documentId: string) => nfseDocumentsService.withdraw(documentId),
    onError: () => {},
    onSettled: () => invalidateNfse(qc),
  });
}

export function useConfirmPortalCancelNfse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (documentId: string) => nfseDocumentsService.confirmPortalCancel(documentId),
    onError: () => {},
    onSettled: () => invalidateNfse(qc),
  });
}

/** Ambiente em que o servidor emite hoje (teste enquanto a chave de produção estiver desligada). */
export function useNfseEmissionEnvironment() {
  const { clinicId } = useClinic();
  const { enabled } = useClinicFeature('nfse');
  const issuer = useNfseIssuer(enabled ? clinicId : null);
  const prod = useNfseProductionEnabled();
  return emissionEnvironment(prod.data, issuer.data?.status);
}

/** Candidatas ao alerta "precisa de ação" (filtrar com notesNeedingAction). Só com o recurso nfse. */
export function useNfseNeedingActionCandidates(environment: 'test' | 'production') {
  const { enabled } = useClinicFeature('nfse');
  return useQuery({
    queryKey: ['nfse', 'needing-action', environment],
    queryFn: () => nfseDocumentsService.listNeedingActionCandidates(
      environment, new Date(Date.now() - REJECTION_ALERT_WINDOW_MS).toISOString(),
    ),
    enabled,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}

/** Alerta "precisa de ação" (contagem no cabeçalho do Financeiro e lista na aba Notas Fiscais). */
export function useNfseNeedingAction() {
  const environment = useNfseEmissionEnvironment();
  const q = useNfseNeedingActionCandidates(environment);
  const docs = q.data ?? [];
  const now = new Date();
  return {
    environment,
    items: notesNeedingAction(docs, now, environment),
    isLoading: q.isLoading,
  };
}

/** Notas do app do mês num ambiente (seção de teste da aba). */
export function useAppNotesByMonth(year: number, month: number, environment: 'test' | 'production', enabled: boolean) {
  return useQuery({
    queryKey: ['nfse', 'app-month', environment, year, month],
    queryFn: () => nfseDocumentsService.listAppNotesByMonth(year, month, environment),
    enabled,
  });
}

/** Notas dos pagamentos da lista "sem NFS-e" (no ambiente atual): nota do app ativa ou motivo da última rejeição. */
export function useNotesForPayments(ftIds: string[], environment: 'test' | 'production', enabled: boolean) {
  return useQuery({
    queryKey: ['nfse', 'payment-notes', environment, [...ftIds].sort().join(',')],
    queryFn: () => nfseDocumentsService.listNotesForPayments(ftIds, environment),
    enabled: enabled && ftIds.length > 0,
  });
}
