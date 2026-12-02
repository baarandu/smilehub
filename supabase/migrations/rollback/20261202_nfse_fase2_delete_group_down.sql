-- ============================================================
-- Reversão de 20261202_nfse_fase2_delete_group.sql.
-- Remove as funções de exclusão em transação única e o trigger R10. Nenhum
-- dado é alterado: marcações que o R10 já deixou inertes continuam como
-- estão. ATENÇÃO: o front da Task 10 chama delete_income_group e
-- hard_delete_budget; reverter isto exige voltar o front junto.
-- ============================================================

BEGIN;

DROP TRIGGER IF EXISTS trg_nfse_unlink_external_mark ON public.financial_transactions;
DROP FUNCTION IF EXISTS public.nfse_unlink_external_mark_on_payment_delete();
DROP FUNCTION IF EXISTS public.delete_income_group(uuid, text);
DROP FUNCTION IF EXISTS public.hard_delete_budget(uuid);

COMMIT;
