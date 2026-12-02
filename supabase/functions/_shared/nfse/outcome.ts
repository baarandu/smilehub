import type { ApiResult } from './client.ts';
import type { ErrorCode } from './errors.ts';

export type Outcome = 'issued' | 'rejected' | 'queued' | 'pending_check' | 'cert_rejected' | 'client_config';

/** Classifica a resposta do POST /nfse. Incerto nunca vira número novo (pending_check). */
export function classifyPost(r: ApiResult<{ chaveAcesso?: string }>): Outcome {
  if (r.ok) return r.data?.chaveAcesso ? 'issued' : 'pending_check';
  switch (r.kind) {
    case 'rejected': return 'rejected';
    case 'unavailable': return 'queued';
    case 'auth': return 'cert_rejected';
    case 'client_config': return 'client_config';
    default: return 'pending_check'; // timeout | network | uncertain
  }
}

/** > 40 s do relé + montagem/assinatura/gravação. */
export const ORPHAN_AFTER_MS = 120_000;
/** Após 24 h em fila: destaque na UI (continua tentando). */
export const QUEUE_STALE_MS = 24 * 3600_000;

const BACKOFF_MIN = [5, 15, 30];

/** Atraso 5/15/30/60 min por tentativa; Retry-After maior prevalece. */
export function nextAttemptAt(now: Date, attemptCount: number, retryAfterSeconds?: number): Date {
  const min = BACKOFF_MIN[attemptCount - 1] ?? 60;
  const ms = Math.max(min * 60_000, (retryAfterSeconds ?? 0) * 1000);
  return new Date(now.getTime() + ms);
}

// Códigos de recusa por DPS já existente: confirmar no 1º teste real.
export const DUPLICATE_DPS_CODES: readonly string[] = ['E0014'];

export function isDuplicateDpsRejection(codes: ErrorCode[]): boolean {
  return codes.some((c) => DUPLICATE_DPS_CODES.includes(c.code));
}
