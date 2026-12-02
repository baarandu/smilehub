-- ============================================================
-- Verificação de 20261202_nfse_fase2_cutoff_lock.sql (SQL Editor, DEPOIS de aplicar).
-- Tudo em BEGIN … ROLLBACK: nada fica gravado (a chave de produção e o status
-- do emissor são mexidos só dentro da transação). Termina com
-- 'NFS-e cutoff lock check OK' ou para no primeiro RAISE EXCEPTION.
-- Rodado ANTES da migration falha no item 0.
--
-- Casos:
--  1) chave desligada: authenticated → hoje/futuro ok, passado NFSE_CUTOFF_PAST
--  2) chave LIGADA, emissor NÃO em produção, corte vazio → definir hoje/futuro ok
--     (passado → NFSE_CUTOFF_PAST); com corte já definido segue só hoje/futuro
--  3) emissor EM produção com corte definido: authenticated e service_role →
--     NFSE_CUTOFF_LOCKED (inclusive limpar); SQL direto (sem claims) passa
--  5) NFSE_CUTOFF_REQUIRED: produção sem data (inclusive SQL direto) recusada;
--     com data libera; em produção, zerar a data → REQUIRED
--  4) INSERT com corte no passado via authenticated → NFSE_CUTOFF_PAST
-- Os UPDATEs de authenticated dependem de RLS: o usuário usado é owner/admin.
-- ============================================================
BEGIN;

DO $check$
DECLARE
  v_clinic uuid; v_user uuid; v_issuer uuid;
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_claims text;
  v_err text;
BEGIN
  IF position('session_user' IN pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) = 0
     OR to_regprocedure('public.nfse_issuers_cutoff_insert_guard()') IS NULL THEN
    RAISE EXCEPTION 'FALHA 0: migration 20261202_nfse_fase2_cutoff_lock.sql não aplicada';
  END IF;

  SELECT c.clinic_id, c.user_id INTO v_clinic, v_user
  FROM public.clinic_users c
  ORDER BY (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = c.clinic_id)) DESC,
           (c.role IN ('admin', 'owner')) DESC, c.clinic_id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro';
  END IF;
  v_claims := json_build_object('sub', v_user, 'role', 'authenticated')::text;
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', v_claims, true);

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK CUTOFF LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_runtime_flags SET enabled = false WHERE key = 'production_emission';
  UPDATE public.nfse_issuers SET status = 'verified', app_emission_start_date = NULL WHERE id = v_issuer;

  -- ---- 1) chave desligada ----
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 10 WHERE id = v_issuer;
  SET LOCAL ROLE authenticated;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 30 WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 30 WHERE id = v_issuer;  -- igual: ok
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 1 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 1: authenticated mudou a data de corte para o passado';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_PAST%' THEN RAISE EXCEPTION 'FALHA 1: %', v_err; END IF;
  END;
  RESET ROLE;
  -- passado gravado por postgres (consciente) + authenticated sem mudar a data: ok; outro passado: barrado
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 60 WHERE id = v_issuer;
  SET LOCAL ROLE authenticated;
  UPDATE public.nfse_issuers SET legal_name = legal_name WHERE id = v_issuer;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 30 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 1b: authenticated mudou de um passado para outro';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_PAST%' THEN RAISE EXCEPTION 'FALHA 1b: %', v_err; END IF;
  END;
  RESET ROLE;

  -- ---- 2) chave global LIGADA, emissor NÃO em produção, corte vazio ----
  UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
  UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  SET LOCAL ROLE authenticated;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today - 1 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 2: primeira definição no passado passou';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_PAST%' THEN RAISE EXCEPTION 'FALHA 2: %', v_err; END IF;
  END;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 7 WHERE id = v_issuer;  -- ainda não em produção
  RESET ROLE;
  IF (SELECT app_emission_start_date FROM public.nfse_issuers WHERE id = v_issuer) <> v_today + 7 THEN
    RAISE EXCEPTION 'FALHA 2: emissor fora de produção não conseguiu definir a data com a chave global ligada';
  END IF;

  -- ---- 5) liberar produção exige corte (chave ligada simulada) ----
  UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  PERFORM set_config('request.jwt.claims', '', true);   -- caminho de SQL direto
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 5a: produção liberada sem data de corte (SQL direto)';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_REQUIRED%' THEN RAISE EXCEPTION 'FALHA 5a: %', v_err; END IF;
  END;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 7 WHERE id = v_issuer;
  PERFORM set_config('request.jwt.claims', v_claims, true);
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);

  -- ---- 3) emissor EM produção com corte definido ----
  UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;  -- postgres; chave ligada; com data: libera
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) <> 'production' THEN
    RAISE EXCEPTION 'FALHA 5b: emissor com data de corte não foi liberado';
  END IF;
  SET LOCAL ROLE authenticated;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 8 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 3a: authenticated mudou o corte de emissor em produção';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_LOCKED%' THEN RAISE EXCEPTION 'FALHA 3a: %', v_err; END IF;
  END;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 3b: authenticated limpou o corte de emissor em produção';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_REQUIRED%' THEN RAISE EXCEPTION 'FALHA 3b: %', v_err; END IF;
  END;
  RESET ROLE;
  SET LOCAL ROLE service_role;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 8 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 3c: service_role mudou o corte de emissor em produção';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_LOCKED%' THEN RAISE EXCEPTION 'FALHA 3c: %', v_err; END IF;
  END;
  RESET ROLE;
  -- postgres COM claims de usuário setadas não é caminho direto
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 8 WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 3d: sessão com claims JWT foi tratada como SQL direto';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_LOCKED%' THEN RAISE EXCEPTION 'FALHA 3d: %', v_err; END IF;
  END;
  -- SQL direto (sem claims, papel postgres): passa
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  UPDATE public.nfse_issuers SET app_emission_start_date = v_today + 9 WHERE id = v_issuer;
  IF (SELECT app_emission_start_date FROM public.nfse_issuers WHERE id = v_issuer) <> v_today + 9 THEN
    RAISE EXCEPTION 'FALHA 3e: SQL direto não conseguiu alterar a data de corte';
  END IF;
  PERFORM set_config('request.jwt.claims', v_claims, true);
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);

  -- ---- 5c) em produção: zerar a data → REQUIRED (qualquer caminho) ----
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
    RAISE EXCEPTION 'FALHA 5c: zerou o corte de emissor em produção (SQL direto)';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_REQUIRED%' THEN RAISE EXCEPTION 'FALHA 5c: %', v_err; END IF;
  END;
  PERFORM set_config('request.jwt.claims', v_claims, true);
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);

  -- ---- 4) INSERT com corte no passado via authenticated ----
  SET LOCAL ROLE authenticated;
  BEGIN
    INSERT INTO public.nfse_issuers (clinic_id, kind, document_type, document, person_kind, legal_name,
                                     city_ibge_code, municipal_registration, tax_regime, app_emission_start_date)
    VALUES (v_clinic, 'account', 'cnpj', '11222333000181', 'pj', 'X', '3106200', '1', 'simples', v_today - 1);
    RAISE EXCEPTION 'FALHA 4: INSERT com corte no passado passou';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err NOT LIKE 'NFSE_CUTOFF_PAST%' THEN RAISE EXCEPTION 'FALHA 4: %', v_err; END IF;
  END;
  RESET ROLE;
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor; se o bloco acima falhar, nada depois dele roda.
SELECT 'NFS-e cutoff lock check OK' AS resultado;
