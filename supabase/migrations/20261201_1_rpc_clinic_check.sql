-- =====================================================================
-- Correção de segurança URGENTE (pré-existente, encontrada em 01/12/2026):
-- get_nfse_report_by_dentist e get_payments_without_nfse são SECURITY
-- DEFINER (ignoram RLS) e não conferiam se quem chama é membro da clínica
-- passada em p_clinic_id:
--   - get_nfse_report_by_dentist devolvia nomes de pacientes, valores e
--     descrições de QUALQUER clínica a qualquer usuário logado;
--   - get_payments_without_nfse devolvia as receitas sem paciente de
--     qualquer clínica.
-- Além disso, as 3 funções do módulo (incl. get_accountant_checklist, que já
-- confere a clínica) estavam executáveis por PUBLIC e anon (sem login).
--
-- Esta migration muda SÓ a checagem de acesso e as permissões. A lógica de
-- cálculo é idêntica à de produção (20260709 / 20260604). A migration da
-- NFS-e (20261201_nfse_issuers.sql) recria essas funções depois e mantém a
-- mesma checagem.
--
-- Depois: rodar tests/20261201_1_rpc_clinic_check_check.sql.
-- Reverter: rollback/20261201_1_rpc_clinic_check_down.sql (reabre o acesso!).
-- =====================================================================
BEGIN;

-- ---------- get_payments_without_nfse ----------
CREATE OR REPLACE FUNCTION public.get_payments_without_nfse(
  p_clinic_id uuid,
  p_year int,
  p_month int
)
RETURNS TABLE (
  transaction_id uuid,
  transaction_date date,
  amount numeric,
  patient_id uuid,
  patient_name text,
  dentist_id uuid,
  description text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    ft.id AS transaction_id,
    ft.date AS transaction_date,
    ft.amount,
    ft.patient_id,
    p.name AS patient_name,
    ft.dentist_id,
    ft.description
  FROM public.financial_transactions ft
  LEFT JOIN public.patients p ON p.id = ft.patient_id
  WHERE ft.clinic_id = p_clinic_id
    -- Acesso: só membros da clínica (antes valia só para linhas com paciente)
    AND EXISTS (
      SELECT 1 FROM public.clinic_users cu
      WHERE cu.clinic_id = p_clinic_id
        AND cu.user_id = auth.uid()
    )
    AND ft.type = 'income'
    AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
    AND ft.date >= make_date(p_year, p_month, 1)
    AND ft.date < (make_date(p_year, p_month, 1) + interval '1 month')::date
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        AND n.status != 'canceled'
        AND (
          -- Vínculo direto com a transação
          n.financial_transaction_id = ft.id
          OR (
            -- Vínculo por orçamento + item
            n.budget_id = ft.related_entity_id
            AND (
              (n.tooth_index IS NOT NULL AND ft.tooth_index IS NOT NULL AND n.tooth_index = ft.tooth_index)
              OR
              -- Fallback para transações legadas sem tooth_index: casa a marcação
              -- externa pelo nome do dente presente na descrição da transação
              (
                n.issued_externally = true
                AND n.service_description IS NOT NULL
                AND ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%'
              )
            )
          )
        )
    )
  ORDER BY ft.date DESC;
$$;

-- ---------- get_nfse_report_by_dentist ----------
CREATE OR REPLACE FUNCTION public.get_nfse_report_by_dentist(
  p_clinic_id  uuid,
  p_year       int,
  p_month      int DEFAULT NULL
)
RETURNS TABLE (
  dentist_id          uuid,
  dentist_name        text,
  note_count          bigint,
  total_service_value numeric,
  notes               jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  WITH filtered AS (
    SELECT
      n.id,
      n.dentist_id,
      n.patient_id,
      n.service_value,
      n.service_description,
      n.issue_date,
      n.issued_externally,
      p.name AS patient_name
    FROM public.nfse_documents n
    LEFT JOIN public.patients p ON p.id = n.patient_id
    WHERE n.clinic_id = p_clinic_id
      -- Acesso: só membros da clínica
      AND EXISTS (
        SELECT 1 FROM public.clinic_users cu
        WHERE cu.clinic_id = p_clinic_id
          AND cu.user_id = auth.uid()
      )
      AND n.status != 'canceled'
      AND EXTRACT(YEAR FROM n.issue_date) = p_year
      AND (p_month IS NULL OR EXTRACT(MONTH FROM n.issue_date) = p_month)
      AND n.dentist_id IS NOT NULL
  )
  SELECT
    f.dentist_id,
    COALESCE(pr.full_name, au.email, 'Dentista') AS dentist_name,
    COUNT(f.id)::bigint AS note_count,
    SUM(f.service_value) AS total_service_value,
    jsonb_agg(
      jsonb_build_object(
        'id',            f.id,
        'patient_name',  COALESCE(f.patient_name, 'Avulso'),
        'issue_date',    f.issue_date,
        'service_value', f.service_value,
        'description',   f.service_description
      )
      ORDER BY f.issue_date DESC
    ) AS notes
  FROM filtered f
  LEFT JOIN public.profiles pr ON pr.id = f.dentist_id
  LEFT JOIN auth.users au      ON au.id = f.dentist_id
  GROUP BY f.dentist_id, pr.full_name, au.email
  ORDER BY total_service_value DESC;
$$;

-- ---------- permissões: só logados (e servidor) ----------
REVOKE EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int)  FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_nfse_report_by_dentist(uuid, int, int) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int)   FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int)  TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.get_nfse_report_by_dentist(uuid, int, int) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int)   TO authenticated, service_role;

COMMIT;
