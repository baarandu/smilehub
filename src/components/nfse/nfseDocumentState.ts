import type { NfseDocument } from '@/types/nfseDocument';

type Doc = Pick<NfseDocument, 'status'> & Partial<Pick<
  NfseDocument,
  'issuer_id' | 'issued_externally' | 'last_attempt_at' | 'next_attempt_at' | 'queued_since'
>>;

const ACTIVE = ['processing', 'pending_check', 'queued', 'issued'];
const IN_FLIGHT = ['processing', 'pending_check', 'queued'];
/** Alerta "precisa de ação": fila há mais de 24 h (governo fora do ar por algumas horas é normal). */
export const QUEUE_ALERT_MS = 24 * 60 * 60 * 1000;
/** Alerta "precisa de ação": verificando há mais de 2 h (a recuperação automática resolve em minutos). */
export const PENDING_CHECK_ALERT_MS = 2 * 60 * 60 * 1000;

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
  return now.getTime() - Date.parse(d.queued_since) > QUEUE_ALERT_MS;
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

/**
 * Bloqueio de corte do botão "Emitir" da lista "sem NFS-e" (o diálogo confere o resto pelo preview).
 * Mesma regra de nfse_payment_blocks: o corte só vale em PRODUÇÃO; em teste nunca bloqueia
 * (revisão final, decisão de 02/12/2026). Datas YYYY-MM-DD.
 */
export function emitCutoffBlock(
  cutoff: string | null | undefined,
  paymentDate: string,
  environment: NfseEnvironment,
): 'before_cutoff' | 'cutoff_not_set' | null {
  if (environment !== 'production') return null;
  if (!cutoff) return 'cutoff_not_set';
  if (paymentDate < cutoff) return 'before_cutoff';
  return null;
}

type ActionDoc = Pick<NfseDocument, 'id' | 'status' | 'issuer_id' | 'financial_transaction_id' | 'environment' | 'created_at'>
  & Partial<Pick<NfseDocument, 'queued_since' | 'rejection_code' | 'rejection_message' | 'last_attempt_at' | 'next_attempt_at'>>;

export type NfseActionReason = 'rejected' | 'queue_stale' | 'queue_error' | 'pending_check_stale';
export type NfseEnvironment = NfseDocument['environment'];

/** Rejeição só alerta por 30 dias (sem coluna "dispensar"; depois disso só aparece no histórico). */
export const REJECTION_ALERT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Ambiente em que o servidor emite hoje: produção só com a chave ligada E o emissor em produção (resolveEnvironment). */
export function emissionEnvironment(productionEnabled: boolean | undefined, issuerStatus: string | undefined): NfseEnvironment {
  return productionEnabled === true && issuerStatus === 'production' ? 'production' : 'test';
}

/**
 * Por pagamento, no ambiente atual: a última nota do APP, se for rejeitada dentro de `windowMs` (padrão: a janela do
 * ALERTA, 30 dias; o motivo na lista "sem NFS-e" passa Infinity — a janela nunca tira pagamento da lista)
 * e nenhuma nota (de qualquer origem) estiver ativa no mesmo pagamento/ambiente. Reemitida, retirada depois,
 * marcada como externa, pagamento excluído (financial_transaction_id nulo) ou de outro ambiente → sai.
 */
export function latestRejectedByPayment<T extends ActionDoc>(
  docs: T[], now: Date, environment: NfseEnvironment, windowMs: number = REJECTION_ALERT_WINDOW_MS,
): Map<string, T> {
  const groups = new Map<string, T[]>();
  for (const d of docs) {
    if (!d.financial_transaction_id || d.environment !== environment) continue;
    const g = groups.get(d.financial_transaction_id);
    if (g) g.push(d); else groups.set(d.financial_transaction_id, [d]);
  }
  const out = new Map<string, T>();
  for (const [ft, g] of groups) {
    if (g.some(isActive)) continue;
    const latestApp = g
      .filter((d) => !!d.issuer_id)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    if (latestApp?.status !== 'rejected') continue;
    if (now.getTime() - Date.parse(latestApp.created_at) > windowMs) continue;
    out.set(ft, latestApp);
  }
  return out;
}

/**
 * Notas do ambiente atual que precisam de alguém: (a) pagamento com a última nota do app rejeitada (até 30 dias)
 * e sem nota ativa; (b) na fila há mais de QUEUE_ALERT_MS; (c) na fila com erro gravado (ex.: certificado
 * recusado); (d) verificando há mais de PENDING_CHECK_ALERT_MS. A idade de (d) conta de created_at: last_attempt_at
 * muda a cada passada da recuperação; nota que veio da fila para a verificação já alerta (está presa há tempo).
 */
export function notesNeedingAction<T extends ActionDoc>(
  docs: T[], now: Date, environment: NfseEnvironment,
): { doc: T; reasons: NfseActionReason[] }[] {
  const rejected = new Set<T>(latestRejectedByPayment(docs, now, environment).values());
  const out: { doc: T; reasons: NfseActionReason[] }[] = [];
  for (const d of docs) {
    if (d.environment !== environment) continue;
    const reasons: NfseActionReason[] = [];
    if (rejected.has(d)) reasons.push('rejected');
    if (d.status === 'queued') {
      if (isQueueStale(d, now)) reasons.push('queue_stale');
      if (d.rejection_code || d.rejection_message) reasons.push('queue_error');
    }
    if (d.status === 'pending_check' && now.getTime() - Date.parse(d.created_at) > PENDING_CHECK_ALERT_MS) {
      reasons.push('pending_check_stale');
    }
    if (reasons.length > 0) out.push({ doc: d, reasons });
  }
  return out;
}
