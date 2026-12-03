// Mesmas listas do servidor (supabase/functions/_shared/nfse/issuerContext.ts). O servidor decide; isto só esconde
// botões que voltariam 403. O owner legado vale como admin, como lá.
export const EMIT_ROLES = ['admin', 'manager', 'assistant', 'editor'] as const;
// A secretária (assistant) é quem cancela notas na clínica (03/12/2026).
export const CANCEL_ROLES = ['admin', 'manager', 'assistant'] as const;

const has = (roles: readonly string[], allowed: readonly string[]) =>
  roles.some((r) => r === 'owner' || allowed.includes(r));

/** Emitir nota de pagamento e "Verificar". */
export const canEmitNfse = (roles: readonly string[]) => has(roles, EMIT_ROLES);
/** Cancelar, retirar da fila e registrar cancelamento feito no portal. */
export const canCancelNfse = (roles: readonly string[]) => has(roles, CANCEL_ROLES);

/** Status do emissor que permitem emitir por pagamento (servidor: PAYMENT_ALLOWED do ambiente de teste). */
export const EMIT_ISSUER_STATUSES = ['verified', 'test_ok', 'production'];
