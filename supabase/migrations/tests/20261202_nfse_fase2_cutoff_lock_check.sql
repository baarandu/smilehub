-- ============================================================
-- Verificação de 20261202_nfse_fase2_cutoff_lock.sql (SQL Editor, DEPOIS de aplicar).
-- Tudo em BEGIN … ROLLBACK: nada fica gravado (inclusive a chave de produção,
-- que o teste liga e desliga dentro da transação). Termina com
-- 'NFS-e cutoff lock check OK' ou para no primeiro RAISE EXCEPTION.
-- Rodado ANTES da migration falha no item 0.
-- ============================================================
BEGIN;

DO $check$
DECLARE
  v_clinic uuid; v_user uuid; v_issuer uuid;
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_err text;
BEGIN
  IF position('NFSE_CUTOFF_LOCKED' IN pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'FALHA 0: migration 20261202_nfse_fase2_cutoff_lock.sql não aplicada';
  END IF;

  SELECT c.clinic_id, c.user_id INTO v_clinic, v_user
  FROM public.clinic_users c
  ORDER BY (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = c.clinic_id)) DESC, c.clinic_id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK CUTOFF LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 10 WHERE id = v_issuer;
  UPDATE public.nfse_runtime_flags SET enabled = false WHERE key = 'production_emission';

  -- ---- produção DESLIGADA, authenticated ----
  SET LOCAL ROLE authenticated;
  -- hoje / futuro: ok
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 30 WHERE id = v_issuer;
  -- mesmo valor: ok
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 30 WHERE id = v_issuer;
  -- passado: NFSE_CUTOFF_PAST
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 1 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 1: authenticated mudou a data de corte para o passado';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_PAST%' THEN RAISE EXCEPTION 'FALHA 1: erro inesperado: %', v_err; END IF;
  END;
  RESET ROLE;

  -- ---- passado já gravado + mantido (por postgres) continua editável sem mudar a data ----
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 60 WHERE id = v_issuer;  -- postgres: consciente
  SET LOCAL ROLE authenticated;
  UPDATE public.nfse_issuers SET legal_name = legal_name WHERE id = v_issuer;                   -- sem mudar a data: ok
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 30 WHERE id = v_issuer;  -- outro passado: barrado
    RAISE EXCEPTION 'FALHA 1b: authenticated mudou de um passado para outro';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_PAST%' THEN RAISE EXCEPTION 'FALHA 1b: erro inesperado: %', v_err; END IF;
  END;
  RESET ROLE;

  -- ---- produção LIGADA ----
  UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 5 WHERE id = v_issuer;
  SET LOCAL ROLE authenticated;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 6 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 2: authenticated mudou a data de corte com a produção ligada';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_LOCKED%' THEN RAISE EXCEPTION 'FALHA 2: erro inesperado: %', v_err; END IF;
  END;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 2b: authenticated apagou a data de corte com a produção ligada';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_LOCKED%' THEN RAISE EXCEPTION 'FALHA 2b: erro inesperado: %', v_err; END IF;
  END;
  RESET ROLE;

  -- ---- service_role ainda altera (caminho consciente), ligada ou desligada ----
  SET LOCAL ROLE service_role;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 100 WHERE id = v_issuer;
  RESET ROLE;
  UPDATE public.nfse_runtime_flags SET enabled = false WHERE key = 'production_emission';
  SET LOCAL ROLE service_role;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 200 WHERE id = v_issuer;
  RESET ROLE;
  IF (SELECT app_emission_start_date FROM public.nfse_issuers WHERE id = v_issuer) <> v_today - 200 THEN
    RAISE EXCEPTION 'FALHA 3: service_role não conseguiu alterar a data de corte';
  END IF;
END
$check$;

SELECT 'NFS-e cutoff lock check OK' AS resultado;

ROLLBACK;
