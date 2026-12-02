-- ============================================================
-- NFS-e — exclusão de pagamento tudo-ou-nada (Task 10 do plano
-- docs/superpowers/plans/2026-12-02-nfse-fase2-emissao.md).
--
-- 1) delete_income_group(p_transaction_id, p_ortho_action)
--    Excluir uma receita no Financeiro apaga todas as parcelas do mesmo
--    pagamento (fdf5d70) e desfaz, antes, o que o front fazia em várias
--    chamadas: parcela de pagamento dividido volta a pendente (e o dente é
--    ressincronizado), ou o dente pago volta a pendente no orçamento; o caso
--    ortodôntico ligado é excluído/pausado/mantido. Tudo numa transação: se o
--    trigger NFSE_ACTIVE_NOTE barrar QUALQUER parcela, nada é apagado nem
--    revertido. Espelha src/services/financial.ts (deleteIncomeAndRevertBudget,
--    getInstallmentGroup), src/utils/installmentGroup.ts e
--    receivablesService._syncBudgetToothStatus — nada além do que o front
--    apagava é apagado.
--
-- 2) hard_delete_budget(p_budget_id)
--    "Excluir definitivamente" na lixeira de orçamentos (só orçamento já na
--    lixeira — BUDGET_NOT_IN_TRASH): receitas, itens e o orçamento, numa
--    transação (antes o front ignorava o erro da exclusão das receitas e
--    seguia, deixando pagamento órfão). Marcações "emitida fora do sistema"
--    NÃO são apagadas (decisão do usuário, 02/12: registram nota real emitida
--    no portal): ficam sem orçamento/dente, como no R10, e não casam com nada.
--
--    Ambas: SECURITY INVOKER (a RLS de quem chama vale), search_path vazio,
--    sem EXECUTE para PUBLIC/anon. A RLS que nega DELETE/UPDATE afeta 0
--    linhas SEM erro (ft_delete é só admin/manager): cada passo confere o
--    número de linhas e, se faltar alguma, NFSE_DELETE_INCOMPLETE desfaz tudo.
--    O orçamento é travado (FOR UPDATE) antes de ler/regravar notes.
--
-- 3) R10 — trigger BEFORE DELETE em financial_transactions
--    A FK nfse_documents.financial_transaction_id é ON DELETE SET NULL: sem
--    isto, a marcação externa POR PAGAMENTO de uma parcela excluída perderia o
--    pagamento e, mantendo orçamento + dente, viraria marcação antiga (ampla)
--    cobrindo as parcelas irmãs. O trigger zera budget_id e tooth_index dessas
--    marcações (issued_externally): a linha fica como registro histórico
--    inerte, nada é apagado. Ordem: os triggers BEFORE da mesma tabela rodam
--    por nome; trg_nfse_unlink_external_mark roda depois de
--    trg_nfse_block_payment_delete (e, se aquele levantar NFSE_ACTIVE_NOTE, a
--    instrução inteira é desfeita).
--    Marcação órfã (pagamento, orçamento e dente nulos) não casa com nada nas
--    regras de existência: o vínculo amplo (dente e fallback por descrição)
--    exige n.budget_id = ft.related_entity_id, falso com NULL. Coberto no
--    check ("marcação órfã não casa com nada").
--
-- Ordem: depois de 20261202_nfse_fase2.sql (trigger NFSE_ACTIVE_NOTE; a
-- guarda abaixo aborta sem ele). Não toca nas funções de lista/bloqueio.
-- Antes: supabase/migrations/tests/20261202_nfse_fase2_delete_group_preflight.sql
-- Depois: supabase/migrations/tests/20261202_nfse_fase2_delete_group_check.sql
-- Reversão: supabase/migrations/rollback/20261202_nfse_fase2_delete_group_down.sql
-- ============================================================

BEGIN;

-- 0) Guarda de ordem: o trigger da fase 2 precisa existir
DO $guard$
BEGIN
  IF to_regprocedure('public.nfse_block_payment_delete()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                    WHERE tgrelid = 'public.financial_transactions'::regclass
                      AND tgname = 'trg_nfse_block_payment_delete' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'NFSE_MIGRATION_ORDER: aplique 20261202_nfse_fase2.sql antes de 20261202_nfse_fase2_delete_group.sql';
  END IF;
END
$guard$;

-- ------------------------------------------------------------
-- 1) delete_income_group
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_income_group(
  p_transaction_id uuid,
  p_ortho_action text DEFAULT 'delete'
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  c_suffix constant text := '\s*\((\d+)/(\d+)\)\s*$';
  v_ft record;
  v_rec record;
  v_rec_count int;
  v_notes text;
  v_parsed jsonb;
  v_teeth jsonb;
  v_tooth jsonb;
  v_new_teeth jsonb;
  v_changed boolean;
  v_abort boolean;
  v_status text;
  v_split jsonb;
  v_active int;
  v_active_confirmed int;
  v_any_pending boolean;
  v_confirmed numeric;
  v_credit_txt text;
  v_credit numeric;
  v_credit_nan boolean;
  v_tooth_value numeric;
  v_last_paid date;
  v_ortho_count int;
  v_ortho_id uuid;
  v_m text[];
  v_base text;
  v_total numeric;
  v_index numeric;
  v_ids uuid[];
  v_deleted int;
  v_rows int;
BEGIN
  IF p_ortho_action IS NULL OR p_ortho_action NOT IN ('delete', 'pause', 'keep') THEN
    RAISE EXCEPTION 'delete_income_group: ação de ortodontia inválida';
  END IF;

  -- 0. trava o(s) orçamento(s) antes de ler notes/recebíveis: duas exclusões
  --    no mesmo orçamento (grupos diferentes) não sobrescrevem a reversão uma
  --    da outra
  PERFORM 1 FROM public.budgets b
  WHERE b.id IN (
    SELECT ft.related_entity_id FROM public.financial_transactions ft WHERE ft.id = p_transaction_id
    UNION
    SELECT r.budget_id FROM public.payment_receivables r WHERE r.financial_transaction_id = p_transaction_id
  )
  ORDER BY b.id
  FOR UPDATE;

  -- 1. a receita (RLS de quem chama; relida depois da trava)
  SELECT ft.id, ft.clinic_id, ft.description, ft.related_entity_id, ft.patient_id,
         ft.tooth_index, ft.payment_method
    INTO v_ft
  FROM public.financial_transactions ft
  WHERE ft.id = p_transaction_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaction not found';
  END IF;

  -- 1b. parcela de pagamento dividido (payment_receivables): volta a pendente
  --     e o dente é ressincronizado. Como o front (.maybeSingle): só com
  --     exatamente um recebível ligado.
  SELECT count(*) INTO v_rec_count
  FROM public.payment_receivables r
  WHERE r.financial_transaction_id = v_ft.id AND r.clinic_id = v_ft.clinic_id;

  IF v_rec_count = 1 THEN
    SELECT r.id, r.split_group_id, r.budget_id, r.tooth_index INTO v_rec
    FROM public.payment_receivables r
    WHERE r.financial_transaction_id = v_ft.id AND r.clinic_id = v_ft.clinic_id;

    UPDATE public.payment_receivables
       SET status = 'pending', confirmed_at = NULL, confirmed_by = NULL, financial_transaction_id = NULL
     WHERE id = v_rec.id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'NFSE_DELETE_INCOMPLETE: recebível não revertido (sem permissão?); nada foi alterado';
    END IF;

    -- receivablesService._syncBudgetToothStatus
    SELECT b.notes INTO v_notes FROM public.budgets b WHERE b.id = v_rec.budget_id;
    IF FOUND THEN
      -- JSON.parse(notes || '{}'): JSON inválido lança no front também
      v_parsed := COALESCE(NULLIF(v_notes, ''), '{}')::jsonb;
      v_teeth := CASE WHEN jsonb_typeof(v_parsed) = 'object' THEN v_parsed -> 'teeth' END;
      v_tooth := CASE WHEN jsonb_typeof(v_teeth) = 'array' AND v_rec.tooth_index >= 0
                      THEN v_teeth -> v_rec.tooth_index END;
      IF v_tooth IS NOT NULL AND v_tooth NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb) THEN
        SELECT COALESCE(jsonb_agg(
                 jsonb_build_object('receivableId', r.id, 'amount', r.amount, 'method', r.payment_method,
                                    'dueDate', r.due_date, 'status', r.status)
                 || CASE WHEN t.id IS NOT NULL THEN jsonb_build_object('paidDate', t.date) ELSE '{}'::jsonb END
                 ORDER BY r.split_index), '[]'::jsonb),
               count(*) FILTER (WHERE r.status <> 'cancelled'),
               count(*) FILTER (WHERE r.status = 'confirmed'),
               COALESCE(bool_or(r.status IN ('pending', 'overdue')), false),
               COALESCE(sum(r.amount) FILTER (WHERE r.status = 'confirmed'), 0),
               max(t.date)
          INTO v_split, v_active, v_active_confirmed, v_any_pending, v_confirmed, v_last_paid
        FROM public.payment_receivables r
        LEFT JOIN public.financial_transactions t ON t.id = r.financial_transaction_id
        WHERE r.split_group_id = v_rec.split_group_id;

        -- Number(tooth.financialBreakdown?.creditUsed || 0)
        v_credit_txt := v_tooth -> 'financialBreakdown' ->> 'creditUsed';
        v_credit_nan := false;
        IF v_credit_txt IS NULL OR v_credit_txt IN ('', '0', 'false') THEN
          v_credit := 0;
        ELSIF v_credit_txt ~ '^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$' THEN
          v_credit := v_credit_txt::numeric;
        ELSIF v_credit_txt = 'true' THEN
          v_credit := 1;
        ELSE
          v_credit_nan := true;  -- NaN: "coberto" nunca é verdadeiro
        END IF;

        -- soma de parseInt(valor) || 0, em centavos
        SELECT COALESCE(sum(COALESCE(substring(v.val FROM '^\s*([+-]?\d+)')::numeric, 0)), 0) / 100
          INTO v_tooth_value
        FROM (
          SELECT e.value AS val FROM jsonb_each_text(
            CASE WHEN jsonb_typeof(v_tooth -> 'values') = 'object' THEN v_tooth -> 'values' ELSE '{}'::jsonb END) e
          UNION ALL
          SELECT a.value FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(v_tooth -> 'values') = 'array' THEN v_tooth -> 'values' ELSE '[]'::jsonb END) a
        ) v;

        v_tooth := v_tooth || jsonb_build_object('splitPayments', v_split);
        IF v_active > 0 AND v_active_confirmed = v_active AND NOT v_credit_nan
           AND round((v_confirmed + v_credit) * 100) >= round(v_tooth_value * 100) THEN
          v_tooth := v_tooth || jsonb_build_object(
            'status', 'paid',
            'paymentDate', COALESCE(v_last_paid, (now() AT TIME ZONE 'America/Sao_Paulo')::date));
        ELSIF v_any_pending OR v_confirmed > 0 THEN
          v_tooth := v_tooth || jsonb_build_object('status', 'partially_paid');
        END IF;
        v_teeth := jsonb_set(v_teeth, ARRAY[v_rec.tooth_index::text], v_tooth);

        -- calculateBudgetStatus
        SELECT CASE
                 WHEN count(*) = 0 THEN 'pending'
                 -- status ausente/nulo = não pago (JS: every(...) é falso)
                 WHEN bool_and(COALESCE(e.t ->> 'status' IN ('paid', 'completed'), false)) THEN 'completed'
                 WHEN bool_or(COALESCE(e.t ->> 'status' IN ('approved', 'paid', 'completed', 'partially_paid'), false)) THEN 'approved'
                 ELSE 'pending'
               END
          INTO v_status
        FROM jsonb_array_elements(v_teeth) AS e(t);

        UPDATE public.budgets
           SET notes = (v_parsed || jsonb_build_object('teeth', v_teeth))::text,
               status = v_status
         WHERE id = v_rec.budget_id;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows <> 1 THEN
          RAISE EXCEPTION 'NFSE_DELETE_INCOMPLETE: orçamento não atualizado (sem permissão?); nada foi alterado';
        END IF;
      END IF;
    END IF;

  -- 2. receita de orçamento (sem recebível): o dente pago volta a pendente
  ELSIF v_ft.related_entity_id IS NOT NULL THEN
    SELECT b.notes INTO v_notes FROM public.budgets b WHERE b.id = v_ft.related_entity_id;
    IF FOUND AND v_notes IS NOT NULL AND v_notes <> '' THEN
      -- o front faz JSON.parse dentro de try/catch: erro = registra e segue
      BEGIN
        v_parsed := v_notes::jsonb;
      EXCEPTION WHEN OTHERS THEN
        v_parsed := NULL;
      END;
      IF jsonb_typeof(v_parsed) = 'object' AND jsonb_typeof(v_parsed -> 'teeth') = 'array' THEN
        WITH teeth AS (
          SELECT e.t, e.ord,
                 (e.t ->> 'status') IN ('paid', 'completed') AS paid
          FROM jsonb_array_elements(v_parsed -> 'teeth') WITH ORDINALITY AS e(t, ord)
        ), named AS (
          SELECT t, ord, paid,
                 -- tooth.tooth / tooth.treatments que fariam o map lançar (TypeError) no front
                 paid AND (jsonb_typeof(t -> 'tooth') IS DISTINCT FROM 'string'
                           OR jsonb_typeof(t -> 'treatments') IN ('string', 'number', 'boolean', 'object')) AS bad,
                 CASE t ->> 'tooth'
                   WHEN 'ARC_SUP' THEN 'Arcada Superior'
                   WHEN 'ARC_INF' THEN 'Arcada Inferior'
                   WHEN 'ARC_AMBAS' THEN 'Ambas Arcadas'
                   ELSE CASE WHEN strpos(t ->> 'tooth', 'Arcada') > 0 THEN t ->> 'tooth'
                             ELSE 'Dente ' || (t ->> 'tooth') END
                 END AS tooth_name,
                 CASE WHEN jsonb_typeof(t -> 'treatments') = 'array' THEN
                   (SELECT COALESCE(string_agg(COALESCE(x.v, ''), ', ' ORDER BY x.o), '')
                    FROM jsonb_array_elements_text(t -> 'treatments') WITH ORDINALITY AS x(v, o))
                 ELSE '' END AS treatments
          FROM teeth
        ), marked AS (
          SELECT t, ord,
                 paid AND strpos(COALESCE(v_ft.description, ''), tooth_name) > 0
                      AND treatments <> '' AND strpos(COALESCE(v_ft.description, ''), treatments) > 0 AS hit,
                 bad
          FROM named
        )
        SELECT jsonb_agg(CASE WHEN hit THEN t || '{"status":"pending"}'::jsonb ELSE t END ORDER BY ord),
               COALESCE(bool_or(hit), false),
               COALESCE(bool_or(bad), false)
          INTO v_new_teeth, v_changed, v_abort
        FROM marked;

        IF v_changed AND NOT v_abort THEN
          SELECT CASE
                   WHEN bool_and(COALESCE(e.t ->> 'status' IN ('paid', 'completed'), false)) THEN 'completed'
                   WHEN bool_or(COALESCE(e.t ->> 'status' IN ('approved', 'paid', 'completed'), false)) THEN 'approved'
                   ELSE 'pending'
                 END
            INTO v_status
          FROM jsonb_array_elements(v_new_teeth) AS e(t);

          UPDATE public.budgets
             SET notes = jsonb_set(v_parsed, '{teeth}', v_new_teeth)::text,
                 status = v_status
           WHERE id = v_ft.related_entity_id;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows <> 1 THEN
            RAISE EXCEPTION 'NFSE_DELETE_INCOMPLETE: orçamento não atualizado (sem permissão?); nada foi alterado';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  -- 3. caso ortodôntico do orçamento (receita de aparelho)
  IF v_ft.related_entity_id IS NOT NULL AND p_ortho_action <> 'keep'
     AND (strpos(COALESCE(v_ft.description, ''), 'Aparelho Ortodôntico') > 0
          OR strpos(COALESCE(v_ft.description, ''), 'Aparelho ortopédico') > 0) THEN
    SELECT count(*), (array_agg(o.id))[1] INTO v_ortho_count, v_ortho_id
    FROM public.orthodontic_cases o
    WHERE o.budget_id = v_ft.related_entity_id;
    IF v_ortho_count = 1 THEN
      IF p_ortho_action = 'delete' THEN
        DELETE FROM public.orthodontic_cases WHERE id = v_ortho_id;
      ELSE
        UPDATE public.orthodontic_cases SET status = 'paused' WHERE id = v_ortho_id;
      END IF;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> 1 THEN
        -- RLS de orthodontic_cases (update/delete: role admin|dentist) negou:
        -- antes o front seguia sem mexer no caso; agora recusa e nada muda
        RAISE EXCEPTION 'ORTHO_CASE_NOT_CHANGED: sem permissão para alterar o caso ortodôntico; nada foi alterado';
      END IF;
    END IF;
  END IF;

  -- 4. parcelas do mesmo pagamento (getInstallmentGroup / findInstallmentGroup)
  v_m := regexp_match(v_ft.description, c_suffix);
  IF v_m IS NOT NULL THEN
    v_index := v_m[1]::numeric;
    v_total := v_m[2]::numeric;
    IF v_total < 2 OR v_index < 1 OR v_index > v_total THEN
      v_m := NULL;
    END IF;
  END IF;

  -- pagamento dividido (recebível ligado), sem sufixo (i/N) ou sem paciente: só ela
  IF v_rec_count = 1 OR v_m IS NULL OR v_ft.patient_id IS NULL THEN
    v_ids := ARRAY[v_ft.id];
  ELSE
    v_base := regexp_replace(regexp_replace(v_ft.description, c_suffix, ''), '^\s+|\s+$', '', 'g');
    SELECT array_agg(c.id) INTO v_ids
    FROM public.financial_transactions c
    CROSS JOIN LATERAL (SELECT regexp_match(c.description, c_suffix) AS m) cm
    WHERE c.clinic_id = v_ft.clinic_id
      AND c.type = 'income'
      AND c.patient_id = v_ft.patient_id
      AND c.related_entity_id IS NOT DISTINCT FROM v_ft.related_entity_id
      AND (
        c.id = v_ft.id
        OR (
          cm.m IS NOT NULL
          AND cm.m[2]::numeric >= 2 AND cm.m[1]::numeric >= 1 AND cm.m[1]::numeric <= cm.m[2]::numeric
          AND cm.m[2]::numeric = v_total
          AND regexp_replace(regexp_replace(c.description, c_suffix, ''), '^\s+|\s+$', '', 'g') = v_base
          AND c.tooth_index IS NOT DISTINCT FROM v_ft.tooth_index
          AND c.payment_method IS NOT DISTINCT FROM v_ft.payment_method
        )
      );
    IF v_ids IS NULL OR NOT (v_ft.id = ANY (v_ids)) THEN
      v_ids := array_append(COALESCE(v_ids, ARRAY[]::uuid[]), v_ft.id);
    END IF;
  END IF;

  -- trigger NFSE_ACTIVE_NOTE em qualquer parcela desfaz tudo acima; a RLS
  -- (ft_delete: só admin/manager) apaga 0 linhas SEM erro — conferido aqui
  DELETE FROM public.financial_transactions
  WHERE id = ANY (v_ids) AND clinic_id = v_ft.clinic_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'NFSE_DELETE_INCOMPLETE: % de % pagamentos excluídos (sem permissão?); nada foi alterado',
      v_deleted, cardinality(v_ids);
  END IF;
  RETURN v_deleted;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_income_group(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_income_group(uuid, text) TO authenticated, service_role;

-- ------------------------------------------------------------
-- 2) hard_delete_budget
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hard_delete_budget(p_budget_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_budget record;
  v_expected int;
  v_rows int;
  v_deleted int;
BEGIN
  -- trava o orçamento (exclusões de receita concorrentes esperam)
  SELECT b.id, b.clinic_id, b.deleted_at INTO v_budget
  FROM public.budgets b WHERE b.id = p_budget_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BUDGET_NOT_DELETED: orçamento não encontrado ou sem permissão';
  END IF;
  -- só "excluir definitivamente" dentro da lixeira
  IF v_budget.deleted_at IS NULL THEN
    RAISE EXCEPTION 'BUDGET_NOT_IN_TRASH: mova o orçamento para a lixeira antes de excluir definitivamente';
  END IF;

  -- I1 (decisão do usuário, 02/12): marcações "emitida fora do sistema" NÃO
  -- são apagadas — registram nota real emitida no portal. Ficam como histórico
  -- sem orçamento/dente (como o R10), sem casar com nenhum pagamento.
  SELECT count(*) INTO v_expected FROM public.nfse_documents
  WHERE budget_id = p_budget_id AND issued_externally = true;
  UPDATE public.nfse_documents
     SET budget_id = NULL, tooth_index = NULL
   WHERE budget_id = p_budget_id AND issued_externally = true;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> v_expected THEN
    RAISE EXCEPTION 'NFSE_DELETE_INCOMPLETE: % de % marcações preservadas (sem permissão?); nada foi alterado',
      v_rows, v_expected;
  END IF;

  -- receitas do orçamento: NFSE_ACTIVE_NOTE em qualquer uma desfaz tudo; a RLS
  -- (ft_delete: só admin/manager) apaga 0 linhas sem erro — conferido aqui
  SELECT count(*) INTO v_expected FROM public.financial_transactions
  WHERE clinic_id = v_budget.clinic_id AND type = 'income' AND related_entity_id = p_budget_id;
  DELETE FROM public.financial_transactions
  WHERE clinic_id = v_budget.clinic_id AND type = 'income' AND related_entity_id = p_budget_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> v_expected THEN
    RAISE EXCEPTION 'NFSE_DELETE_INCOMPLETE: % de % receitas excluídas (sem permissão?); nada foi alterado',
      v_deleted, v_expected;
  END IF;

  SELECT count(*) INTO v_expected FROM public.budget_items WHERE budget_id = p_budget_id;
  DELETE FROM public.budget_items WHERE budget_id = p_budget_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> v_expected THEN
    RAISE EXCEPTION 'NFSE_DELETE_INCOMPLETE: itens do orçamento não excluídos (sem permissão?); nada foi alterado';
  END IF;

  DELETE FROM public.budgets WHERE id = p_budget_id AND clinic_id = v_budget.clinic_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BUDGET_NOT_DELETED: orçamento não encontrado ou sem permissão';
  END IF;

  RETURN v_deleted;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.hard_delete_budget(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hard_delete_budget(uuid) TO authenticated, service_role;

-- ------------------------------------------------------------
-- 3) R10 — marcação externa por pagamento não vira marcação ampla
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_unlink_external_mark_on_payment_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- SECURITY DEFINER: precisa valer mesmo sem UPDATE em nfse_documents pela
  -- RLS de quem apaga (senão a marcação viraria ampla em silêncio)
  UPDATE public.nfse_documents
     SET budget_id = NULL, tooth_index = NULL
   WHERE financial_transaction_id = OLD.id
     AND issued_externally = true
     AND (budget_id IS NOT NULL OR tooth_index IS NOT NULL);
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_unlink_external_mark_on_payment_delete() FROM PUBLIC, anon, authenticated;

-- nome ordena depois de trg_nfse_block_payment_delete (mesmo momento: ordem alfabética)
DROP TRIGGER IF EXISTS trg_nfse_unlink_external_mark ON public.financial_transactions;
CREATE TRIGGER trg_nfse_unlink_external_mark
  BEFORE DELETE ON public.financial_transactions
  FOR EACH ROW EXECUTE FUNCTION public.nfse_unlink_external_mark_on_payment_delete();

COMMIT;
