import type { NfseDocument } from '@/types/nfseDocument';

type Doc = Pick<NfseDocument, 'status'> & Partial<Pick<
  NfseDocument,
  'issuer_id' | 'issued_externally' | 'last_attempt_at' | 'next_attempt_at' | 'queued_since'
>>;

const ACTIVE = ['processing', 'pending_check', 'queued', 'issued'];
const IN_FLIGHT = ['processing', 'pending_check', 'queued'];
const QUEUE_STALE_MS = 24 * 60 * 60 * 1000;

/** Quem criou a nota: o app (emissão), o cadastro "emitida fora do sistema" ou um upload manual. */
export function nfseOrigin(d: Pick<NfseDocument, 'issuer_id' | 'issued_externally'>): 'app' | 'external' | 'manual' {
  if (d.issuer_id) return 'app';
  if (d.issued_externally) return 'external';
  return 'manual';
}

/** Mesma lista do índice "uma nota ativa por pagamento". */
export function isActive(d: Pick<Doc, 'status'>): boolean {
  return ACTIVE.includes(d.status);
}

/** Ainda sem resultado definitivo do governo. */
export function isInFlight(d: Pick<Doc, 'status'>): boolean {
  return IN_FLIGHT.includes(d.status);
}

/** Quando o botão "verificar agora" passa a valer (null = não se aplica). */
export function verifyAvailableAt(d: Doc, orphanAfterMs = 120_000): Date | null {
  if (d.status === 'pending_check') {
    return d.last_attempt_at ? new Date(Date.parse(d.last_attempt_at) + orphanAfterMs) : null;
  }
  if (d.status === 'queued') {
    return d.next_attempt_at ? new Date(d.next_attempt_at) : null;
  }
  return null;
}

/** Em fila há mais de 24 h: destaque "governo fora do ar". */
export function isQueueStale(d: Doc, now: Date): boolean {
  if (d.status !== 'queued' || !d.queued_since) return false;
  return now.getTime() - Date.parse(d.queued_since) > QUEUE_STALE_MS;
}

/** Notas do app não são editadas nem excluídas pela tela de notas manuais. */
export function canDeleteFromApp(d: Pick<NfseDocument, 'issuer_id'>): boolean {
  return d.issuer_id === null || d.issuer_id === undefined;
}

/**
 * Nota que "existe" para o pagamento/dente e entra em exportação e contagem de existência: mesma regra do SQL
 * (issued/substituted). Em andamento, rejeitada e retirada ficam de fora; cancelada também.
 */
export function isExistingNote(d: Pick<Doc, 'status'>): boolean {
  return d.status === 'issued' || d.status === 'substituted';
}

/** Entra no pacote mensal e nos totais (emitida, substituída ou cancelada). Em andamento/rejeitada/retirada não. */
export function isCountedNote(d: Pick<Doc, 'status'>): boolean {
  return d.status === 'issued' || d.status === 'substituted' || d.status === 'canceled';
}

/**
 * R12: nota antiga do dente (orçamento + dente, sem pagamento) cobre um
 * pagamento só se ele é ANTERIOR ao corte do emissor; sem corte, cobre como
 * antes. Mesma regra de get_payments_without_nfse / nfse_payment_blocks.
 * Datas YYYY-MM-DD (comparação de texto = comparação de data).
 */
export function coveredByToothWide(paymentDate: string | null | undefined, cutoff: string | null | undefined): boolean {
  if (!cutoff || !paymentDate) return true;
  return paymentDate < cutoff;
}
