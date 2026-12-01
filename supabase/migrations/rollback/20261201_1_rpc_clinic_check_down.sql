-- Reverte 20261201_1_rpc_clinic_check.sql: volta as definições de
-- produção de 01/12/2026 (SEM checagem de clínica) e devolve EXECUTE a
-- PUBLIC e anon. REABRE O VAZAMENTO — usar só em emergência e corrigir logo.
BEGIN;

CREATE OR REPLACE FUNCTION public.get_payments_without_nfse(
  p_clinic_id uuid, p_year int, p_month int
)
RETURNS TABLE (
  transaction_id uuid, transaction_date date, amount numeric,
  patient_id uuid, patient_name text, dentist_id uuid, description text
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
    AND ft.type = 'income'
    AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
    AND ft.date >= make_date(p_year, p_month, 1)
    AND ft.date < (make_date(p_year, p_month, 1) + interval '1 month')::date
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        AND n.status != 'canceled'
        AND (
          n.financial_transaction_id = ft.id
          OR (
            n.budget_id = ft.related_entity_id
            AND (
              (n.tooth_index IS NOT NULL AND ft.tooth_index IS NOT NULL AND n.tooth_index = ft.tooth_index)
              OR
              (
                n.issued_externally = true
                AND n.service_description IS NOT NULL
                AND ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%'
              )
            )
          )
        )
    )
    AND (
      ft.patient_id IS NULL OR
      EXISTS (
        SELECT 1 FROM public.clinic_users cu
        WHERE cu.clinic_id = p_clinic_id
          AND cu.user_id = auth.uid()
      )
    )
  ORDER BY ft.date DESC;
$$;

CREATE OR REPLACE FUNCTION public.get_nfse_report_by_dentist(
  p_clinic_id uuid, p_year int, p_month int DEFAULT NULL
)
RETURNS TABLE (
  dentist_id uuid, dentist_name text, note_count bigint,
  total_service_value numeric, notes jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  WITH filtered AS (
    SELECT
      n.id, n.dentist_id, n.patient_id, n.service_value,
      n.service_description, n.issue_date, n.issued_externally,
      p.name AS patient_name
    FROM public.nfse_documents n
    LEFT JOIN public.patients p ON p.id = n.patient_id
    WHERE n.clinic_id = p_clinic_id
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
        'id', f.id,
        'patient_name', COALESCE(f.patient_name, 'Avulso'),
        'issue_date', f.issue_date,
        'service_value', f.service_value,
        'description', f.service_description
      )
      ORDER BY f.issue_date DESC
    ) AS notes
  FROM filtered f
  LEFT JOIN public.profiles pr ON pr.id = f.dentist_id
  LEFT JOIN auth.users au      ON au.id = f.dentist_id
  GROUP BY f.dentist_id, pr.full_name, au.email
  ORDER BY total_service_value DESC;
$$;

GRANT EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int)  TO PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_nfse_report_by_dentist(uuid, int, int) TO PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int)   TO PUBLIC, anon, authenticated, service_role;

COMMIT;
