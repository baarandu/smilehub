-- ============================================================
-- NFS-e nacional — fase 2: data de corte (app_emission_start_date) travada.
--
-- Decisão do usuário (02/12/2026): mudar a data de corte depois de definida
-- causa problema nos dois sentidos. Antecipar arrisca nota em dobro (pagamentos
-- antigos já marcados voltam como pendentes); adiar deixa os pagamentos entre a
-- data antiga e a nova sem como receber nota pelo app. Regras, no SERVIDOR:
--   1) chave de produção desligada: a data só muda para HOJE ou futuro
--      (data de São Paulo); qualquer mudança para o passado → NFSE_CUTOFF_PAST;
--   2) chave de produção ligada: o usuário final não muda a data
--      → NFSE_CUTOFF_LOCKED (alteração só pelo suporte, via SQL).
-- Manter o valor atual (sem mudança) sempre passa.
--
-- Quem é "usuário final": o papel da sessão é authenticated/anon
-- (current_setting('role'): a PostgREST faz SET ROLE para o papel do JWT).
-- service_role (edge functions), postgres (SQL Editor) e o próprio backend
-- seguem podendo alterar de forma consciente. Não usamos current_user como em
-- nfse_documents_server_fields_guard porque este guard é SECURITY DEFINER
-- (precisa apagar nfse_issuer_credentials): ali current_user vira o dono da
-- função para todo mundo; o GUC 'role' continua sendo o papel de quem chamou.
--
-- Só recria nfse_issuers_status_guard (corpo de 20261202_nfse_fase2.sql §3
-- inalterado, mais o bloco da data de corte no início). O trigger não muda.
--
-- Antes: tests/20261202_nfse_fase2_cutoff_lock_preflight.sql.
-- Depois: tests/20261202_nfse_fase2_cutoff_lock_check.sql.
-- Reversão: rollback/20261202_nfse_fase2_cutoff_lock_down.sql.
-- ============================================================

BEGIN;

DO $guard$
BEGIN
  IF to_regprocedure('public.nfse_production_enabled()') IS NULL
     OR to_regprocedure('public.nfse_issuers_status_guard()') IS NULL
     OR position('nfse_production_enabled' IN
                 pg_get_functiondef('public.nfse_issuers_status_lock()'::regprocedure)) = 0
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'nfse_issuers'
                      AND column_name = 'app_emission_start_date')
     OR position('approx_tax_rate' IN
                 pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'NFSE_MIGRATION_ORDER: aplique 20261202_nfse_fase2.sql antes de 20261202_nfse_fase2_cutoff_lock.sql';
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION public.nfse_issuers_status_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Data de corte: ver o cabeçalho da migration. Só o usuário final (JWT) é barrado.
  IF NEW.app_emission_start_date IS DISTINCT FROM OLD.app_emission_start_date
     AND COALESCE(current_setting('role', true), '') IN ('authenticated', 'anon') THEN
    IF public.nfse_production_enabled() THEN
      RAISE EXCEPTION 'NFSE_CUTOFF_LOCKED: data de corte travada após a liberação da produção'
        USING ERRCODE = 'P0001';
    ELSIF NEW.app_emission_start_date < (now() AT TIME ZONE 'America/Sao_Paulo')::date THEN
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
  ELSIF (NEW.tax_regime, NEW.simples_anexo, NEW.simples_apuracao, NEW.service_code, NEW.iss_rate,
         NEW.ibs_cbs_cst, NEW.ibs_cbs_class_code, NEW.default_description, NEW.special_regime,
         NEW.approx_tax_rate, NEW.send_patient_as_dest)
     IS DISTINCT FROM (OLD.tax_regime, OLD.simples_anexo, OLD.simples_apuracao, OLD.service_code, OLD.iss_rate,
         OLD.ibs_cbs_cst, OLD.ibs_cbs_class_code, OLD.default_description, OLD.special_regime,
         OLD.approx_tax_rate, OLD.send_patient_as_dest) THEN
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
