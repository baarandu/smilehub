-- Preflight de 20261202_nfse_fase2_cutoff_lock.sql (somente leitura, um SELECT-resumo).
-- Rodar ANTES de aplicar. Anote def_guard_md5: a reversão tem que devolver este valor.
-- fase2_aplicada tem que ser true; o guard atual ainda não conhece NFSE_CUTOFF_*.
SELECT
  to_regprocedure('public.nfse_issuers_status_guard()') IS NOT NULL
    AND position('approx_tax_rate' IN pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) > 0
    AS fase2_aplicada,
  position('NFSE_CUTOFF' IN pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) > 0
    AS ja_aplicada,
  md5(pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) AS def_guard_md5,
  public.nfse_production_enabled() AS producao_ligada,
  (SELECT count(*) FROM public.nfse_issuers WHERE app_emission_start_date IS NOT NULL) AS emissores_com_corte;
