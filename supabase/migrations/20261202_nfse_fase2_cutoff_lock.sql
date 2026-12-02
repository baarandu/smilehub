-- ============================================================
-- NFS-e nacional — fase 2: data de corte (app_emission_start_date) travada.
--
-- Decisão do usuário (02/12/2026): mudar a data de corte depois de definida
-- causa problema nos dois sentidos. Antecipar arrisca nota em dobro (pagamentos
-- antigos já marcados voltam como pendentes); adiar deixa os pagamentos entre a
-- data antiga e a nova sem como receber nota pelo app. Regras, no SERVIDOR:
--   1) a data só pode ser definida/mudada para HOJE ou futuro (data de São
--      Paulo); qualquer outra → NFSE_CUTOFF_PAST. Vale no UPDATE e no INSERT.
--      Manter o valor atual passa.
--   2) trava por EMISSOR (a chave de produção é global, mas só o emissor que já
--      está em 'production' congela): com nfse_production_enabled() E
--      OLD.status = 'production' E data já definida (OLD não nulo), qualquer
--      mudança → NFSE_CUTOFF_LOCKED, inclusive limpar. A PRIMEIRA definição
--      (OLD nulo) e emissores que ainda não estão em produção seguem a regra 1,
--      mesmo depois da liberação global: uma clínica nova nunca fica sem poder
--      definir o corte.
--   3) NFSE_CUTOFF_REQUIRED: emissor em 'production' nunca fica sem data de
--      corte. Ir para 'production' com a data NULL, ou zerar a data de quem
--      já está em produção, é recusado para TODOS os papéis (SQL direto
--      incluído). Só vale com a chave ligada; com ela desligada quem recusa é
--      NFSE_PRODUCTION_LOCKED (nfse_issuers_status_lock), que segue mandando.
--      Consequência: definir a data pela UI só é possível antes da produção.
--
-- Quem pode mudar uma data travada: SÓ o caminho de SQL direto (SQL Editor /
-- psql do suporte). Todo papel de API é recusado, service_role incluído:
--   direto = role GUC em (NULL, '', 'none', 'postgres')
--            E request.jwt.claims vazio
--            E session_user <> 'authenticator' (toda requisição PostgREST,
--            inclusive com a chave service, conecta como authenticator).
-- A regra 1 (passado) usa só o primeiro critério (papel): scripts de
-- verificação rodam no SQL Editor com claims setadas e precisam poder gravar
-- datas antigas de fixture; nenhum papel de API passa por ele.
-- Atenção ao testar a trava no SQL Editor: com claims JWT setadas na sessão a
-- chamada NÃO é "direta" (limpe request.jwt.claims antes).
--
-- Por que current_setting('role') e não current_user: o guard é SECURITY
-- DEFINER (precisa apagar nfse_issuer_credentials), então current_user vira o
-- dono da função para todo mundo; o GUC 'role' continua sendo o de quem chamou.
--
-- Recria nfse_issuers_status_guard (corpo de 20261202_nfse_fase2.sql §3
-- inalterado, mais o bloco da data de corte no início; o trigger não muda) e
-- cria um trigger BEFORE INSERT só para a regra 1.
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

-- INSERT: mesma regra 1 (o emissor da conta nasce com a data, ou sem ela).
CREATE OR REPLACE FUNCTION public.nfse_issuers_cutoff_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.status = 'production' AND NEW.app_emission_start_date IS NULL
     AND public.nfse_production_enabled() THEN
    RAISE EXCEPTION 'NFSE_CUTOFF_REQUIRED: defina a data de corte antes de liberar a produção do emissor'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.app_emission_start_date IS NOT NULL
     AND NOT (COALESCE(current_setting('role', true), 'none') IN ('none', '', 'postgres'))
     AND NEW.app_emission_start_date < (now() AT TIME ZONE 'America/Sao_Paulo')::date THEN
    RAISE EXCEPTION 'NFSE_CUTOFF_PAST: a data de corte não pode ser anterior a hoje'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_issuers_cutoff_insert_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS nfse_issuers_cutoff_insert_guard ON public.nfse_issuers;
CREATE TRIGGER nfse_issuers_cutoff_insert_guard
  BEFORE INSERT ON public.nfse_issuers
  FOR EACH ROW EXECUTE FUNCTION public.nfse_issuers_cutoff_insert_guard();

COMMIT;
