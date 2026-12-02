import type { NfseIssuer } from '@/types/nfseIssuer';

export type NfseNextStep = 'create' | 'upload_cert' | 'verify' | 'test_note' | 'done' | 'cert_expired';

export function nextStepFor(issuer: NfseIssuer | null, now: Date = new Date()): NfseNextStep {
  if (!issuer) return 'create';
  if (!issuer.cert_valid_until) return 'upload_cert';
  if (new Date(issuer.cert_valid_until).getTime() < now.getTime()) return 'cert_expired';
  if (issuer.status === 'draft' || issuer.status === 'inactive') return 'verify';
  if (issuer.status === 'verified') return 'test_note';
  return 'done';
}

const LABELS: Record<string, string> = {
  draft: 'Rascunho',
  verified: 'Verificado',
  test_ok: 'Teste concluído',
  production: 'Produção',
  inactive: 'Inativo',
};

export function statusLabel(status: string): string {
  return LABELS[status] ?? status;
}

export function certDaysLeft(validUntil: string | null, now: Date = new Date()): number | null {
  if (!validUntil) return null;
  return Math.ceil((new Date(validUntil).getTime() - now.getTime()) / 86_400_000);
}

/** Aviso fixo enquanto a chave de produção estiver desligada (não há botão para liberar produção na tela). */
export function productionLockMessage(enabled: boolean): string | null {
  return enabled ? null : 'Emissão com validade fiscal ainda bloqueada';
}
