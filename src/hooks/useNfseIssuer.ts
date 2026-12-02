import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { nfseIssuersService } from '@/services/nfseIssuers';
import type { NfseIssuerInput, NfseTestNoteInput } from '@/types/nfseIssuer';

const key = (clinicId: string | null | undefined) => ['nfse-issuer', clinicId];

export function useNfseIssuer(clinicId: string | null | undefined) {
  return useQuery({
    queryKey: key(clinicId),
    queryFn: () => nfseIssuersService.get(clinicId!),
    enabled: !!clinicId,
  });
}

export function useSaveNfseIssuer(clinicId: string | null | undefined, issuerId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: NfseIssuerInput) =>
      issuerId ? nfseIssuersService.update(issuerId, input) : nfseIssuersService.create(clinicId!, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: key(clinicId) }),
  });
}

export function useUploadNfseCertificate(clinicId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { issuerId: string; file: File; password: string }) =>
      nfseIssuersService.uploadCertificate(v.issuerId, v.file, v.password),
    onSettled: () => qc.invalidateQueries({ queryKey: key(clinicId) }),
  });
}

export function useVerifyNfseIssuer(clinicId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (issuerId: string) => nfseIssuersService.verify(issuerId),
    // A tela mostra a mensagem específica; sem isto o onError global também mostraria "Erro inesperado".
    onError: () => {},
    onSettled: () => qc.invalidateQueries({ queryKey: key(clinicId) }),
  });
}

export function useEmitNfseTest(clinicId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: NfseTestNoteInput) => nfseIssuersService.emitTest(input),
    // A tela mostra a mensagem específica; sem isto o onError global também mostraria "Erro inesperado".
    onError: () => {},
    onSettled: () => qc.invalidateQueries({ queryKey: key(clinicId) }),
  });
}

export function useCancelNfseTest(clinicId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { documentId: string; justificativa: string }) =>
      nfseIssuersService.cancelTest(v.documentId, v.justificativa),
    // A tela mostra a mensagem específica; sem isto o onError global também mostraria "Erro inesperado".
    onError: () => {},
    onSettled: () => qc.invalidateQueries({ queryKey: key(clinicId) }),
  });
}

export function useNfseTestNotes(clinicId: string | null | undefined, issuerId: string | undefined) {
  return useQuery({
    // sob o prefixo de key(): o invalidate das mutações também recarrega a lista
    queryKey: [...key(clinicId), 'test-notes', issuerId],
    queryFn: () => nfseIssuersService.listTestNotes(issuerId!),
    enabled: !!issuerId,
  });
}

export function useNfseProductionEnabled() {
  return useQuery({
    queryKey: ['nfse-production-enabled'],
    queryFn: () => nfseIssuersService.productionEnabled(),
    staleTime: 60_000,
  });
}
