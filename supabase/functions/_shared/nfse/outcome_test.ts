import { assertEquals } from '@std/assert';
import type { ApiResult } from './client.ts';
import {
  classifyPost, DUPLICATE_DPS_CODES, isDuplicateDpsRejection, nextAttemptAt, ORPHAN_AFTER_MS, QUEUE_STALE_MS,
} from './outcome.ts';

const fail = (kind: Extract<ApiResult<never>, { ok: false }>['kind'], status = 0): ApiResult<{ chaveAcesso?: string }> =>
  ({ ok: false, status, kind, codes: [] });

Deno.test('classifyPost: sucesso', () => {
  assertEquals(classifyPost({ ok: true, status: 201, data: { chaveAcesso: 'K' } }), 'issued');
  assertEquals(classifyPost({ ok: true, status: 201, data: {} }), 'pending_check');
});

Deno.test('classifyPost: falhas por kind', () => {
  assertEquals(classifyPost(fail('rejected', 400)), 'rejected');
  assertEquals(classifyPost(fail('unavailable', 503)), 'queued');
  assertEquals(classifyPost(fail('unavailable', 429)), 'queued');
  assertEquals(classifyPost(fail('timeout')), 'pending_check');
  assertEquals(classifyPost(fail('network')), 'pending_check');
  assertEquals(classifyPost(fail('uncertain', 502)), 'pending_check');
  assertEquals(classifyPost(fail('uncertain', 504)), 'pending_check');
  assertEquals(classifyPost(fail('auth', 403)), 'cert_rejected');
  assertEquals(classifyPost(fail('client_config')), 'client_config');
});

Deno.test('nextAttemptAt: 5/15/30/60/60 min e Retry-After maior prevalece', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  const min = (n: number) => now.getTime() + n * 60_000;
  for (const [c, m] of [[1, 5], [2, 15], [3, 30], [4, 60], [9, 60]] as const) {
    assertEquals(nextAttemptAt(now, c).getTime(), min(m));
  }
  assertEquals(nextAttemptAt(now, 1, 7200).getTime(), min(120));
  assertEquals(nextAttemptAt(now, 4, 60).getTime(), min(60));
});

Deno.test('constantes de tempo', () => {
  assertEquals(ORPHAN_AFTER_MS, 120_000);
  assertEquals(QUEUE_STALE_MS, 24 * 3600_000);
});

Deno.test('isDuplicateDpsRejection', () => {
  assertEquals(DUPLICATE_DPS_CODES.length > 0, true);
  assertEquals(isDuplicateDpsRejection([{ code: DUPLICATE_DPS_CODES[0], message: '' }]), true);
  assertEquals(isDuplicateDpsRejection([{ code: 'E9999', message: '' }]), false);
  assertEquals(isDuplicateDpsRejection([]), false);
});
