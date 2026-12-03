-- ============================================================
-- Verificação de 20261203_nfse_status_guard_rate.sql (SQL Editor, DEPOIS de aplicar).
-- Tudo em BEGIN … ROLLBACK: nada fica gravado (a chave de produção e o status do emissor
-- são mexidos só dentro da transação). Termina com 'NFS-e status guard (alíquota) check OK'
-- ou para no primeiro RAISE EXCEPTION. Rodado ANTES da migration falha no item 0.
--
-- Casos:
--  1) emissor EM produção: mudar a alíquota aproximada ou o anexo do Simples (pela tela =
--     authenticated, e por SQL direto) mantém 'production'
--  2) emissor em produção: mudar o código de serviço continua rebaixando (→ test_ok)
--  3) emissor em test_ok: alíquota/anexo mantêm test_ok; regime de apuração rebaixa (→ verified)
-- ============================================================
BEGIN;

DO $check$
DECLARE
  v_clinic uuid; v_user uuid; v_issuer uuid;
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_claims text;
  v_status text;
BEGIN
  IF position('NEW.approx_tax_rate' IN pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) > 0
     OR position('NEW.simples_anexo' IN pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) > 0 THEN
    RAISE EXCEPTION 'FALHA 0: migration 20261203_nfse_status_guard_rate.sql não aplicada';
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

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK GUARD LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;

  -- produção simulada (SQL direto, dentro da transação): chave ligada, corte definido, emissor em production
  UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
  UPDATE public.nfse_issuers
     SET status = 'verified', app_emission_start_date = v_today + 1,
         approx_tax_rate = 7.98, simples_anexo = 'III', simples_apuracao = '1', service_code = '041201'
   WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) <> 'production' THEN
    RAISE EXCEPTION 'FALHA interna do script: não conseguiu simular a produção';
  END IF;

  -- ---- 1) em produção: alíquota e anexo pela tela (authenticated) ----
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', v_claims, true);
  SET LOCAL ROLE authenticated;
  UPDATE public.nfse_issuers SET approx_tax_rate = 8.45 WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET simples_anexo = 'V' WHERE id = v_issuer;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'production' THEN
    RAISE EXCEPTION 'FALHA 1: alíquota/anexo pela tela tirou o emissor de produção (status %)', v_status;
  END IF;
  IF (SELECT approx_tax_rate FROM public.nfse_issuers WHERE id = v_issuer) <> 8.45 THEN
    RAISE EXCEPTION 'FALHA 1: a tela não conseguiu gravar a alíquota (RLS?)';
  END IF;
  -- e por SQL direto
  UPDATE public.nfse_issuers SET approx_tax_rate = 7.10, simples_anexo = 'III' WHERE id = v_issuer;
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) <> 'production' THEN
    RAISE EXCEPTION 'FALHA 1b: alíquota/anexo por SQL direto tirou o emissor de produção';
  END IF;

  -- ---- 2) em produção: código de serviço continua rebaixando ----
  UPDATE public.nfse_issuers SET service_code = '041202' WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'test_ok' THEN
    RAISE EXCEPTION 'FALHA 2: mudar o código de serviço em produção deveria rebaixar para test_ok (status %)', v_status;
  END IF;

  -- ---- 3) em test_ok: alíquota/anexo mantêm; apuração rebaixa ----
  UPDATE public.nfse_issuers SET approx_tax_rate = 6.00, simples_anexo = 'V' WHERE id = v_issuer;
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) <> 'test_ok' THEN
    RAISE EXCEPTION 'FALHA 3: alíquota/anexo rebaixaram um emissor em test_ok';
  END IF;
  UPDATE public.nfse_issuers SET simples_apuracao = '2' WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'verified' THEN
    RAISE EXCEPTION 'FALHA 3b: mudar o regime de apuração deveria rebaixar test_ok → verified (status %)', v_status;
  END IF;
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor; se o bloco acima falhar, nada depois dele roda.
SELECT 'NFS-e status guard (alíquota) check OK' AS resultado;
