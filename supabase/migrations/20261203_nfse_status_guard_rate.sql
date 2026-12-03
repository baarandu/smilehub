-- ============================================================
-- NFS-e: alíquota aproximada e anexo do Simples deixam de rebaixar o emissor
--
-- A alíquota aproximada (pTotTribSN = alíquota efetiva do DAS) muda todo mês e o anexo do Simples pode mudar
-- com o fator R. Em produção, cada mudança rebaixava o emissor (production → test_ok) e parava a emissão até
-- uma nova aprovação. Esses dois campos saem da lista: não alteram a validade da nota (o anexo nem vai para o
-- XML). Os demais continuam: documento/titular → draft (apaga credenciais); município/IM → draft; regime,
-- apuração, código de serviço, ISS, IBS/CBS, descrição padrão, regime especial e destinatário → um degrau.
--
-- Recria nfse_issuers_status_guard com o corpo de 20261202_nfse_fase2_cutoff_lock.sql, mudando só essa lista.
-- Depois: tests/20261203_nfse_status_guard_rate_check.sql. Reversão: rollback/20261203_nfse_status_guard_rate_down.sql.
-- ============================================================

BEGIN;

DO $guard$
BEGIN
  IF to_regprocedure('public.nfse_issuers_status_guard()') IS NULL
     OR position('session_user' IN pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'NFSE_MIGRATION_ORDER: aplique 20261202_nfse_fase2_cutoff_lock.sql antes de 20261203_nfse_status_guard_rate.sql';
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION public.nfse_issuers_status_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role_direct boolean;
  v_direct boolean;
BEGIN
  -- Corte obrigatório em produção (todos os papéis). Ver o cabeçalho.
  IF NEW.status = 'production' AND NEW.app_emission_start_date IS NULL
     AND public.nfse_production_enabled() THEN
    RAISE EXCEPTION 'NFSE_CUTOFF_REQUIRED: defina a data de corte antes de liberar a produção do emissor'
      USING ERRCODE = 'P0001';
  END IF;

  -- Data de corte: ver o cabeçalho da migration.
  IF NEW.app_emission_start_date IS DISTINCT FROM OLD.app_emission_start_date THEN
    v_role_direct := COALESCE(current_setting('role', true), 'none') IN ('none', '', 'postgres');
    v_direct := v_role_direct
      AND COALESCE(current_setting('request.jwt.claims', true), '') = ''
      AND session_user <> 'authenticator';
    IF OLD.app_emission_start_date IS NOT NULL AND OLD.status = 'production'
       AND public.nfse_production_enabled() THEN
      IF NOT v_direct THEN
        RAISE EXCEPTION 'NFSE_CUTOFF_LOCKED: data de corte travada após a liberação da produção'
          USING ERRCODE = 'P0001';
      END IF;
    ELSIF NOT v_role_direct
          AND NEW.app_emission_start_date < (now() AT TIME ZONE 'America/Sao_Paulo')::date THEN
      RAISE EXCEPTION 'NFSE_CUTOFF_PAST: a data de corte não pode ser anterior a hoje'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF (NEW.document, NEW.document_type, NEW.person_kind, NEW.holder_cpf)
     IS DISTINCT FROM (OLD.document, OLD.document_type, OLD.person_kind, OLD.holder_cpf) THEN
    NEW.status := 'draft';
    NEW.production_approved_by := NULL;
    NEW.production_approved_at := NULL;
    NEW.cert_subject := NULL;
    NEW.cert_document := NULL;
    NEW.cert_document_type := NULL;
    NEW.cert_valid_until := NULL;
    NEW.cert_uploaded_by := NULL;
    NEW.cert_uploaded_at := NULL;
    DELETE FROM public.nfse_issuer_credentials WHERE issuer_id = OLD.id;
  ELSIF (NEW.city_ibge_code, NEW.municipal_registration)
     IS DISTINCT FROM (OLD.city_ibge_code, OLD.municipal_registration) THEN
    NEW.status := 'draft';
    NEW.production_approved_by := NULL;
    NEW.production_approved_at := NULL;
  -- Alíquota aproximada (approx_tax_rate) e anexo do Simples (simples_anexo) NÃO rebaixam (20261203): mudam
  -- todo mês com o DAS/fator R e não alteram a validade da nota (só o percentual em pTotTribSN; o anexo nem vai
  -- para o XML). Rebaixar pararia a produção todo mês.
  ELSIF (NEW.tax_regime, NEW.simples_apuracao, NEW.service_code, NEW.iss_rate,
         NEW.ibs_cbs_cst, NEW.ibs_cbs_class_code, NEW.default_description, NEW.special_regime,
         NEW.send_patient_as_dest)
     IS DISTINCT FROM (OLD.tax_regime, OLD.simples_apuracao, OLD.service_code, OLD.iss_rate,
         OLD.ibs_cbs_cst, OLD.ibs_cbs_class_code, OLD.default_description, OLD.special_regime,
         OLD.send_patient_as_dest) THEN
    IF OLD.status = 'production' THEN
      NEW.status := 'test_ok';
    ELSIF OLD.status = 'test_ok' THEN
      NEW.status := 'verified';
    END IF;
    NEW.production_approved_by := NULL;
    NEW.production_approved_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_issuers_status_guard() FROM PUBLIC, anon, authenticated;

COMMIT;
