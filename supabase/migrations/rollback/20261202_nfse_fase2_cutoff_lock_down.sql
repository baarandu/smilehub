-- ============================================================
-- REVERSÃO de 20261202_nfse_fase2_cutoff_lock.sql (rodar à mão no SQL Editor).
-- Volta nfse_issuers_status_guard ao texto exato de 20261202_nfse_fase2.sql §3
-- (sem o bloco da data de corte) e remove o trigger/função de INSERT. Nada é gravado ou apagado.
-- Conferir: md5 de pg_get_functiondef('public.nfse_issuers_status_guard()'::regprocedure)
-- tem que voltar ao def_guard_md5 mostrado pelo preflight.
-- ============================================================
BEGIN;

DROP TRIGGER IF EXISTS nfse_issuers_cutoff_insert_guard ON public.nfse_issuers;
DROP FUNCTION IF EXISTS public.nfse_issuers_cutoff_insert_guard();

CREATE OR REPLACE FUNCTION public.nfse_issuers_status_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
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
