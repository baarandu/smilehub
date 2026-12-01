-- ============================================================
-- NFS-e nacional — fase 1: emissor, credenciais, numeração de DPS, notas
--
-- Spec: docs/superpowers/specs/2026-12-01-nfse-nacional-design.md §4
--
-- Antes de aplicar: rodar supabase/migrations/tests/20261201_nfse_preflight.sql
-- e conferir com as premissas abaixo. Reversão:
-- supabase/migrations/rollback/20261201_nfse_issuers_down.sql.
-- Depois de aplicar: supabase/migrations/tests/20261201_nfse_issuers_check.sql.
-- Para liberar o recurso a uma clínica: supabase/migrations/tests/20261201_nfse_enable_clinic.sql.
--
-- Só aditiva para os dados existentes: toda nota atual recebe
-- environment='production' pelo default e nenhuma muda de categoria.
--
-- Nota substituída (status 'substituted') e a sua substituta ('issued') são
-- duas linhas para um único serviço. Por isso, a regra tem dois usos:
--  * EXISTÊNCIA ("este pagamento tem nota?": get_payments_without_nfse e a
--    contagem de pagamentos sem NFS-e do checklist) = environment='production'
--    AND status IN ('issued','substituted').
--  * CONTAGEM e SOMA de notas/valores (note_count e total_service_value do
--    relatório por dentista, contagem de NFS-e do checklist) =
--    environment='production' AND status = 'issued' — a substituída não conta
--    nem soma, senão o serviço apareceria em dobro.
-- Hoje (antes desta migration) a regra é status != 'canceled', e os únicos
-- status possíveis são issued/canceled/substituted — então a existência não
-- muda para os dados existentes (a contagem/soma passa a ignorar as
-- substituídas, que antes entravam em dobro). Os status novos (processing,
-- pending_check, rejected) e as notas de teste não contam em nenhum dos usos.
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1) nfse_issuers — o prestador da conta (§4.1)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.nfse_issuers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- sempre explícito: sem DEFAULT (o default legado get_user_clinic_id()
  -- devolve a clínica mais antiga do usuário, não a ativa)
  clinic_id uuid NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,

  kind text NOT NULL DEFAULT 'account',
  dentist_id uuid REFERENCES auth.users(id),           -- reservado para kind='dentist'

  document_type text NOT NULL,                          -- cnpj | cpf
  document text NOT NULL,                               -- só dígitos
  person_kind text NOT NULL,                            -- pj | pfae | pf
  holder_cpf text,                                      -- obrigatório se pfae

  legal_name text NOT NULL,
  municipal_registration text,
  city_ibge_code text,
  address_street text,
  address_number text,
  address_complement text,
  address_district text,
  address_zip text,
  address_uf text,

  tax_regime text NOT NULL,
  simples_anexo text,
  simples_apuracao text,
  special_regime text NOT NULL DEFAULT '0',             -- regEspTrib; '5' = profissional autônomo
  service_code text NOT NULL DEFAULT '041201',          -- código nacional (item 4.12 LC 116)
  iss_rate numeric(5,2),                                -- nulo permitido (regra por regime em dps.ts)
  ibs_cbs_cst text,                                     -- reforma tributária — ver spec §10
  ibs_cbs_class_code text,                              -- idem (cClassTrib)
  default_description text,

  status text NOT NULL DEFAULT 'draft',
  production_approved_by uuid REFERENCES auth.users(id),
  production_approved_at timestamptz,

  -- metadados do certificado (nunca o certificado)
  cert_subject text,
  cert_document text,
  cert_document_type text,
  cert_valid_until timestamptz,
  cert_uploaded_by uuid REFERENCES auth.users(id),
  cert_uploaded_at timestamptz,

  created_by uuid DEFAULT auth.uid() REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT nfse_issuers_kind_check CHECK (kind = 'account'),
  CONSTRAINT nfse_issuers_dentist_check CHECK (dentist_id IS NULL),
  CONSTRAINT nfse_issuers_document_type_check CHECK (document_type IN ('cnpj', 'cpf')),
  CONSTRAINT nfse_issuers_document_check CHECK (
    (document_type = 'cnpj' AND document ~ '^[0-9]{14}$')
    OR (document_type = 'cpf' AND document ~ '^[0-9]{11}$')
  ),
  CONSTRAINT nfse_issuers_person_kind_check CHECK (person_kind IN ('pj', 'pfae', 'pf')),
  CONSTRAINT nfse_issuers_person_document_check CHECK (
    (person_kind IN ('pj', 'pfae') AND document_type = 'cnpj')
    OR (person_kind = 'pf' AND document_type = 'cpf')
  ),
  CONSTRAINT nfse_issuers_holder_cpf_check CHECK (holder_cpf IS NULL OR holder_cpf ~ '^[0-9]{11}$'),
  CONSTRAINT nfse_issuers_pfae_holder_check CHECK (person_kind <> 'pfae' OR holder_cpf IS NOT NULL),
  CONSTRAINT nfse_issuers_tax_regime_check CHECK (
    tax_regime IN ('simples', 'mei', 'presumido', 'real', 'pf_contribuinte', 'pf_nao_contribuinte')
  ),
  CONSTRAINT nfse_issuers_pf_regime_check CHECK (person_kind <> 'pf' OR tax_regime = 'pf_nao_contribuinte'),
  CONSTRAINT nfse_issuers_pfae_regime_check CHECK (person_kind <> 'pfae' OR tax_regime = 'pf_contribuinte'),
  CONSTRAINT nfse_issuers_pj_regime_check CHECK (
    person_kind <> 'pj' OR tax_regime IN ('simples', 'mei', 'presumido', 'real')
  ),
  CONSTRAINT nfse_issuers_simples_fields_check CHECK (
    tax_regime = 'simples' OR (simples_anexo IS NULL AND simples_apuracao IS NULL)
  ),
  CONSTRAINT nfse_issuers_simples_anexo_check CHECK (
    simples_anexo IS NULL OR simples_anexo IN ('I', 'II', 'III', 'IV', 'V')
  ),
  CONSTRAINT nfse_issuers_city_check CHECK (city_ibge_code IS NULL OR city_ibge_code ~ '^[0-9]{7}$'),
  CONSTRAINT nfse_issuers_zip_check CHECK (address_zip IS NULL OR address_zip ~ '^[0-9]{8}$'),
  CONSTRAINT nfse_issuers_uf_check CHECK (address_uf IS NULL OR address_uf ~ '^[A-Z]{2}$'),
  CONSTRAINT nfse_issuers_special_regime_check CHECK (special_regime ~ '^[0-9]$'),
  CONSTRAINT nfse_issuers_service_code_check CHECK (service_code ~ '^[0-9]{6}$'),
  CONSTRAINT nfse_issuers_iss_rate_check CHECK (iss_rate IS NULL OR (iss_rate >= 0 AND iss_rate <= 100)),
  CONSTRAINT nfse_issuers_status_check CHECK (
    status IN ('draft', 'verified', 'test_ok', 'production', 'inactive')
  ),
  CONSTRAINT nfse_issuers_cert_document_type_check CHECK (
    cert_document_type IS NULL OR cert_document_type IN ('cnpj', 'cpf')
  )
);

-- garante que nenhum default de clinic_id foi herdado
ALTER TABLE public.nfse_issuers ALTER COLUMN clinic_id DROP DEFAULT;

-- exatamente um emissor da conta por clínica
CREATE UNIQUE INDEX IF NOT EXISTS nfse_issuers_one_account_per_clinic
  ON public.nfse_issuers (clinic_id)
  WHERE kind = 'account';

DROP TRIGGER IF EXISTS handle_nfse_issuers_updated_at ON public.nfse_issuers;
CREATE TRIGGER handle_nfse_issuers_updated_at
  BEFORE UPDATE ON public.nfse_issuers
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

COMMENT ON TABLE public.nfse_issuers IS
  'Prestador (emissor) da NFS-e nacional da conta. status e cert_* só mudam pelo servidor (service role).';

-- ------------------------------------------------------------
-- 2) nfse_issuer_credentials — certificado cifrado (§4.2)
--    RLS ligada e NENHUMA policy: só service role lê/escreve.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.nfse_issuer_credentials (
  issuer_id uuid PRIMARY KEY REFERENCES public.nfse_issuers(id) ON DELETE CASCADE,
  key_ciphertext text NOT NULL,         -- base64, AES-256-GCM, AAD = issuer_id
  key_iv text NOT NULL,                 -- base64
  cert_chain_ciphertext text NOT NULL,  -- base64, AES-256-GCM, AAD = issuer_id
  chain_iv text NOT NULL,               -- base64
  key_version int NOT NULL,             -- versão de NFSE_CERT_KEY
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id)
);

ALTER TABLE public.nfse_issuer_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.nfse_issuer_credentials FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.nfse_issuer_credentials TO service_role;

COMMENT ON TABLE public.nfse_issuer_credentials IS
  'Chave privada e cadeia do A1 em PEM cifrado. RLS sem policies: acesso só via service role.';

-- ------------------------------------------------------------
-- 3) nfse_cert_attempts — tentativas de senha (limite 5 / 15 min)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.nfse_cert_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issuer_id uuid NOT NULL REFERENCES public.nfse_issuers(id) ON DELETE CASCADE,
  attempted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS nfse_cert_attempts_issuer_time
  ON public.nfse_cert_attempts (issuer_id, attempted_at DESC);

ALTER TABLE public.nfse_cert_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.nfse_cert_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.nfse_cert_attempts TO service_role;

-- ------------------------------------------------------------
-- 4) nfse_dps_sequences (§4.3) — teste e produção separados
--    Numeração do EMITENTE (tipo + documento), não da linha do emissor:
--    o Id da DPS não tem o emissor, só IBGE + documento + série + número.
--    Dois emissores com o mesmo CNPJ/CPF (clínicas diferentes, ou emissor
--    apagado e recriado) compartilham a sequência e nunca repetem número.
--    Sem FK para nfse_issuers: a sequência sobrevive ao emissor.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.nfse_dps_sequences (
  document_type text NOT NULL,
  document text NOT NULL,
  environment text NOT NULL,
  series text NOT NULL,
  last_number bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (document_type, document, environment, series),
  CONSTRAINT nfse_dps_sequences_document_check CHECK (
    (document_type = 'cnpj' AND document ~ '^[0-9]{14}$')
    OR (document_type = 'cpf' AND document ~ '^[0-9]{11}$')
  ),
  CONSTRAINT nfse_dps_sequences_environment_check CHECK (environment IN ('test', 'production')),
  CONSTRAINT nfse_dps_sequences_series_check CHECK (series ~ '^[0-9]{5}$'),  -- canônica: 5 dígitos
  CONSTRAINT nfse_dps_sequences_last_number_check CHECK (last_number >= 0 AND last_number <= 999999999999999)
);

ALTER TABLE public.nfse_dps_sequences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.nfse_dps_sequences FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.nfse_dps_sequences TO service_role;

-- ------------------------------------------------------------
-- 5) RLS e privilégios de nfse_issuers
--    Membros leem; só owner/admin inserem/alteram. Status e metadados do
--    certificado ficam fora dos privilégios de coluna do authenticated.
--    Sem DELETE para o app: o emissor é o histórico das notas emitidas
--    (nfse_documents.issuer_id) e não há fluxo de exclusão; desativar é
--    status 'inactive'. A numeração da DPS não depende da linha (seção 4).
-- ------------------------------------------------------------
ALTER TABLE public.nfse_issuers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS nfse_issuers_select_member ON public.nfse_issuers;
CREATE POLICY nfse_issuers_select_member
  ON public.nfse_issuers FOR SELECT
  TO authenticated
  USING (public.user_is_clinic_member(auth.uid(), clinic_id));

DROP POLICY IF EXISTS nfse_issuers_insert_admin ON public.nfse_issuers;
CREATE POLICY nfse_issuers_insert_admin
  ON public.nfse_issuers FOR INSERT
  TO authenticated
  WITH CHECK (public.user_is_clinic_owner_or_admin(clinic_id));

DROP POLICY IF EXISTS nfse_issuers_update_admin ON public.nfse_issuers;
CREATE POLICY nfse_issuers_update_admin
  ON public.nfse_issuers FOR UPDATE
  TO authenticated
  USING (public.user_is_clinic_owner_or_admin(clinic_id))
  WITH CHECK (public.user_is_clinic_owner_or_admin(clinic_id));

-- sem policy/privilégio de DELETE (ver acima)
DROP POLICY IF EXISTS nfse_issuers_delete_admin ON public.nfse_issuers;

REVOKE ALL ON public.nfse_issuers FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.nfse_issuers TO authenticated;
-- INSERT: status cai no default 'draft'; cert_*, production_approved_*,
-- dentist_id e created_by não podem ser informados pelo cliente.
GRANT INSERT (
  clinic_id, kind,
  document_type, document, person_kind, holder_cpf,
  legal_name, municipal_registration, city_ibge_code,
  address_street, address_number, address_complement, address_district, address_zip, address_uf,
  tax_regime, simples_anexo, simples_apuracao, special_regime, service_code, iss_rate,
  ibs_cbs_cst, ibs_cbs_class_code, default_description
) ON public.nfse_issuers TO authenticated;
-- UPDATE: só dados fiscais (clinic_id e kind também ficam de fora)
GRANT UPDATE (
  document_type, document, person_kind, holder_cpf,
  legal_name, municipal_registration, city_ibge_code,
  address_street, address_number, address_complement, address_district, address_zip, address_uf,
  tax_regime, simples_anexo, simples_apuracao, special_regime, service_code, iss_rate,
  ibs_cbs_cst, ibs_cbs_class_code, default_description
) ON public.nfse_issuers TO authenticated;
GRANT ALL ON public.nfse_issuers TO service_role;

-- ------------------------------------------------------------
-- 6) Trigger nfse_issuers_status_guard
--    documento/tipo/pessoa/titular → draft + apaga credencial e cert_*
--    município/inscrição municipal  → draft (mantém credencial)
--    dados fiscais                  → production→test_ok, test_ok→verified
--    Em todos os casos a aprovação de produção é zerada.
--    SECURITY DEFINER: precisa apagar nfse_issuer_credentials, que o
--    authenticated não enxerga.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_issuers_status_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
         NEW.ibs_cbs_cst, NEW.ibs_cbs_class_code, NEW.default_description, NEW.special_regime)
     IS DISTINCT FROM (OLD.tax_regime, OLD.simples_anexo, OLD.simples_apuracao, OLD.service_code, OLD.iss_rate,
         OLD.ibs_cbs_cst, OLD.ibs_cbs_class_code, OLD.default_description, OLD.special_regime) THEN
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

DROP TRIGGER IF EXISTS nfse_issuers_status_guard ON public.nfse_issuers;
CREATE TRIGGER nfse_issuers_status_guard
  BEFORE UPDATE ON public.nfse_issuers
  FOR EACH ROW EXECUTE FUNCTION public.nfse_issuers_status_guard();

-- ------------------------------------------------------------
-- 7) nfse_documents (§4.4)
-- ------------------------------------------------------------
ALTER TABLE public.nfse_documents
  ADD COLUMN IF NOT EXISTS issuer_id uuid REFERENCES public.nfse_issuers(id),
  ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'production',
  ADD COLUMN IF NOT EXISTS dps_id text,
  ADD COLUMN IF NOT EXISTS dps_number bigint,
  ADD COLUMN IF NOT EXISTS access_key text,
  ADD COLUMN IF NOT EXISTS taker_name text,
  ADD COLUMN IF NOT EXISTS taker_document text,
  ADD COLUMN IF NOT EXISTS rejection_code text,
  ADD COLUMN IF NOT EXISTS rejection_message text,
  ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;

ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_environment_check;
ALTER TABLE public.nfse_documents
  ADD CONSTRAINT nfse_documents_environment_check CHECK (environment IN ('test', 'production'));

-- status += processing, pending_check, rejected
ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_status_check;
ALTER TABLE public.nfse_documents
  ADD CONSTRAINT nfse_documents_status_check CHECK (
    status IN ('issued', 'canceled', 'substituted', 'processing', 'pending_check', 'rejected')
  );

CREATE UNIQUE INDEX IF NOT EXISTS nfse_documents_environment_dps_id_key
  ON public.nfse_documents (environment, dps_id);

CREATE UNIQUE INDEX IF NOT EXISTS nfse_documents_access_key_key
  ON public.nfse_documents (access_key)
  WHERE access_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_nfse_issuer
  ON public.nfse_documents (issuer_id)
  WHERE issuer_id IS NOT NULL;

-- Número da nota único por clínica E ambiente: a numeração da produção
-- restrita é do governo e pode repetir números de notas reais. Para os dados
-- existentes (todos production) é a mesma regra de antes.
DROP INDEX IF EXISTS public.idx_nfse_invoice_number_per_clinic;
CREATE UNIQUE INDEX IF NOT EXISTS idx_nfse_invoice_number_per_clinic_env
  ON public.nfse_documents (clinic_id, environment, invoice_number)
  WHERE status != 'substituted';

COMMENT ON COLUMN public.nfse_documents.environment IS
  'test = produção restrita (sem validade fiscal, nunca vai ao contador); production = nota real. Decidido pela URL usada, nunca pela resposta.';

-- Ambiente e campos da emissão só pelo servidor. A policy
-- nfse_update_own_clinic deixa qualquer membro alterar qualquer coluna; sem
-- esta trava um cliente forjado transformaria nota de teste em produção.
--
-- Quem é "usuário final": a PostgREST faz SET ROLE para o papel do JWT, então
-- chamadas do app chegam como authenticated/anon. service_role (edge
-- functions), postgres (SQL Editor) e funções SECURITY DEFINER (ex.:
-- nfse_reserve_dps) passam. SECURITY INVOKER de propósito: em DEFINER o
-- current_user viraria o dono da função para todo mundo (ver
-- 20260414_fix_prevent_super_admin_escalation.sql). Não usamos auth.uid() IS
-- NULL porque o SQL Editor/funções DEFINER podem rodar com claims de usuário
-- setadas (o script de verificação faz isso) e ainda assim são servidor.
-- Fluxos manuais atuais (upload, marcar emitida externamente, cancelar,
-- substituir, ajustar tooth_index) não tocam nesses campos.
--
-- Nota emitida pelo servidor (issuer_id NOT NULL): o app não altera NENHUMA
-- coluna nem apaga a linha — é o registro do que foi enviado ao governo
-- (cancelamento só pela edge function, com o evento). Notas manuais
-- (issuer_id NULL) seguem como antes.
CREATE OR REPLACE FUNCTION public.nfse_documents_server_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.issuer_id IS NOT NULL THEN
      RAISE EXCEPTION 'nfse_documents: nota emitida pelo sistema só pode ser alterada ou excluída pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.environment IS DISTINCT FROM 'production'
       OR NEW.issuer_id IS NOT NULL
       OR NEW.dps_id IS NOT NULL
       OR NEW.dps_number IS NOT NULL
       OR NEW.access_key IS NOT NULL
       OR NEW.status IN ('processing', 'pending_check', 'rejected') THEN
      RAISE EXCEPTION 'nfse_documents: ambiente e campos da emissão só podem ser definidos pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF (NEW.environment, NEW.issuer_id, NEW.dps_id, NEW.dps_number, NEW.access_key,
        NEW.last_attempt_at, NEW.rejection_code, NEW.rejection_message)
       IS DISTINCT FROM
       (OLD.environment, OLD.issuer_id, OLD.dps_id, OLD.dps_number, OLD.access_key,
        OLD.last_attempt_at, OLD.rejection_code, OLD.rejection_message)
       OR (NEW.status IS DISTINCT FROM OLD.status
           AND (OLD.status IN ('processing', 'pending_check', 'rejected')
                OR NEW.status IN ('processing', 'pending_check', 'rejected'))) THEN
      RAISE EXCEPTION 'nfse_documents: ambiente e campos da emissão só podem ser alterados pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_nfse_documents_server_fields_guard ON public.nfse_documents;
CREATE TRIGGER trg_nfse_documents_server_fields_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.nfse_documents
  FOR EACH ROW EXECUTE FUNCTION public.nfse_documents_server_fields_guard();

-- ------------------------------------------------------------
-- 8) nfse_reserve_dps — reserva o próximo número de DPS e cria a nota
--    em 'processing'. Só service role (edge function nfse-emit).
--    Os campos de valor/data/tomador são preenchidos pelo chamador depois;
--    aqui ficam placeholders (service_value 0, issue_date hoje em Brasília,
--    invoice_number = dps_id até o governo devolver o nNFSe).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_reserve_dps(
  p_issuer_id uuid,
  p_environment text,
  p_financial_transaction_id uuid,
  p_city_ibge text,
  p_doc_type text,
  p_doc text,
  p_series text
)
RETURNS TABLE (document_id uuid, dps_id text, dps_number bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_issuer public.nfse_issuers%ROWTYPE;
  v_series text;
  v_number bigint;
  v_dps_id text;
  v_doc_id uuid;
BEGIN
  IF p_environment IS NULL OR p_environment NOT IN ('test', 'production') THEN
    RAISE EXCEPTION 'nfse_reserve_dps: ambiente inválido';
  END IF;
  IF p_doc_type IS NULL OR p_doc_type NOT IN ('cnpj', 'cpf') THEN
    RAISE EXCEPTION 'nfse_reserve_dps: tipo de documento inválido';
  END IF;
  IF p_city_ibge IS NULL OR p_city_ibge !~ '^[0-9]{7}$' THEN
    RAISE EXCEPTION 'nfse_reserve_dps: código IBGE deve ter 7 dígitos';
  END IF;
  IF p_doc IS NULL OR (p_doc_type = 'cnpj' AND p_doc !~ '^[0-9]{14}$')
     OR (p_doc_type = 'cpf' AND p_doc !~ '^[0-9]{11}$') THEN
    RAISE EXCEPTION 'nfse_reserve_dps: documento do emitente inválido';
  END IF;
  IF p_series IS NULL OR p_series !~ '^[0-9]{1,5}$' THEN
    RAISE EXCEPTION 'nfse_reserve_dps: série deve ter de 1 a 5 dígitos';
  END IF;

  SELECT * INTO v_issuer FROM public.nfse_issuers WHERE id = p_issuer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nfse_reserve_dps: emissor não encontrado';
  END IF;
  -- o Id da DPS tem que ser o do emissor cadastrado
  IF v_issuer.document_type <> p_doc_type OR v_issuer.document <> p_doc
     OR v_issuer.city_ibge_code IS DISTINCT FROM p_city_ibge THEN
    RAISE EXCEPTION 'nfse_reserve_dps: documento/município não conferem com o emissor';
  END IF;
  IF p_environment = 'production' AND v_issuer.status <> 'production' THEN
    RAISE EXCEPTION 'nfse_reserve_dps: emissor não liberado para produção';
  END IF;
  IF p_financial_transaction_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.financial_transactions ft
    WHERE ft.id = p_financial_transaction_id AND ft.clinic_id = v_issuer.clinic_id
  ) THEN
    RAISE EXCEPTION 'nfse_reserve_dps: pagamento não pertence à clínica do emissor';
  END IF;

  -- série canônica com 5 dígitos: '1' e '00001' geram o mesmo Id de DPS,
  -- então precisam compartilhar a mesma sequência
  v_series := lpad(p_series, 5, '0');

  -- trava a linha da sequência do EMITENTE (cria se faltar) e incrementa.
  -- Chave = tipo + documento + ambiente + série (o que forma o Id da DPS),
  -- não a linha do emissor: outro emissor com o mesmo documento continua a
  -- mesma numeração em vez de recomeçar em 1 (Id duplicado).
  INSERT INTO public.nfse_dps_sequences AS s (document_type, document, environment, series, last_number)
  VALUES (v_issuer.document_type, v_issuer.document, p_environment, v_series, 0)
  ON CONFLICT (document_type, document, environment, series) DO NOTHING;

  UPDATE public.nfse_dps_sequences AS s
     SET last_number = s.last_number + 1
   WHERE s.document_type = v_issuer.document_type
     AND s.document = v_issuer.document
     AND s.environment = p_environment
     AND s.series = v_series
  RETURNING s.last_number INTO v_number;

  -- DPS + IBGE(7) + tipo inscrição (1=CPF, 2=CNPJ) + doc(14) + série(5) + número(15)
  v_dps_id := 'DPS' || p_city_ibge
           || CASE WHEN p_doc_type = 'cnpj' THEN '2' ELSE '1' END
           || lpad(p_doc, 14, '0')
           || v_series
           || lpad(v_number::text, 15, '0');

  INSERT INTO public.nfse_documents AS d (
    clinic_id, financial_transaction_id, invoice_number, issue_date, service_value,
    status, environment, issuer_id, dps_id, dps_number, last_attempt_at, issued_externally
  ) VALUES (
    v_issuer.clinic_id, p_financial_transaction_id, v_dps_id,
    (now() AT TIME ZONE 'America/Sao_Paulo')::date, 0,
    'processing', p_environment, p_issuer_id, v_dps_id, v_number, now(), false
  )
  RETURNING d.id INTO v_doc_id;

  RETURN QUERY SELECT v_doc_id, v_dps_id, v_number;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text)
  TO service_role;

-- ------------------------------------------------------------
-- 9) Consumidores existentes: só notas de produção emitidas contam.
--    Recriadas a partir da última versão no repo; mesmas propriedades
--    (SECURITY DEFINER, search_path=public, GRANT EXECUTE a authenticated).
-- ------------------------------------------------------------

-- 9.1) get_payments_without_nfse — base: 20260709_exclude_patient_credit_from_nfse_pending.sql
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
    AND ft.type = 'income'
    AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
    AND ft.date >= make_date(p_year, p_month, 1)
    AND ft.date < (make_date(p_year, p_month, 1) + interval '1 month')::date
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        -- só nota real emitida conta (teste, rejeitada, em emissão e cancelada não)
        AND n.environment = 'production'
        AND n.status IN ('issued', 'substituted')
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
    -- só membro da clínica (antes só valia para linhas com paciente; agora é
    -- incondicional: sem auth.uid() ou de outra clínica devolve 0 linhas)
    AND EXISTS (
      SELECT 1 FROM public.clinic_users cu
      WHERE cu.clinic_id = p_clinic_id
        AND cu.user_id = auth.uid()
    )
  ORDER BY ft.date DESC;
$$;

-- em prod o EXECUTE estava aberto a PUBLIC/anon; fecha (idempotente)
REVOKE EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int) TO authenticated, service_role;

-- 9.2) get_accountant_checklist — base: 20260709_exclude_patient_credit_from_nfse_pending.sql
CREATE OR REPLACE FUNCTION public.get_accountant_checklist(
  p_clinic_id uuid,
  p_year int,
  p_month int
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref_month date;
  v_start date;
  v_end date;
  v_nfse_count int;
  v_payments_without_nfse_count int;
  v_expenses_count int;
  v_expenses_total numeric;
  v_income_count int;
  v_income_total numeric;
  v_dentists_with_revenue int;
  v_prolabore_paid int;
  v_prolabore_planned int;
  v_card_machine_tx int;
  v_bank_pdf_count int;
  v_bank_ofx_count int;
  v_card_report_count int;
  v_submission jsonb;
BEGIN
  -- 1) Access check
  IF NOT EXISTS (
    SELECT 1 FROM public.clinic_users WHERE user_id = auth.uid() AND clinic_id = p_clinic_id
  ) THEN
    RAISE EXCEPTION 'Acesso negado: você não pertence a esta clínica.';
  END IF;

  v_ref_month := make_date(p_year, p_month, 1);
  v_start := v_ref_month;
  v_end := (v_ref_month + interval '1 month' - interval '1 day')::date;

  -- 2) NFS-e count (notas reais emitidas no mês; teste/rejeitada/em emissão não contam)
  SELECT COUNT(*) INTO v_nfse_count
  FROM public.nfse_documents
  WHERE clinic_id = p_clinic_id
    AND issue_date BETWEEN v_start AND v_end
    AND environment = 'production'
    AND status = 'issued';

  -- 3) Payments WITHOUT NFS-e (sincronizado com get_payments_without_nfse)
  SELECT COUNT(*) INTO v_payments_without_nfse_count
  FROM public.financial_transactions ft
  WHERE ft.clinic_id = p_clinic_id
    AND ft.type = 'income'
    AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
    AND ft.date >= v_start AND ft.date <= v_end
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        AND n.environment = 'production'
        AND n.status IN ('issued', 'substituted')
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
    );

  -- 4) Expenses
  SELECT COUNT(*), COALESCE(SUM(amount), 0)
    INTO v_expenses_count, v_expenses_total
  FROM public.financial_transactions
  WHERE clinic_id = p_clinic_id
    AND type = 'expense'
    AND date >= v_start AND date <= v_end;

  -- 5) Revenue
  SELECT COUNT(*), COALESCE(SUM(amount), 0), COUNT(DISTINCT dentist_id) FILTER (WHERE dentist_id IS NOT NULL)
    INTO v_income_count, v_income_total, v_dentists_with_revenue
  FROM public.financial_transactions
  WHERE clinic_id = p_clinic_id
    AND type = 'income'
    AND date >= v_start AND date <= v_end;

  -- 6) Pro-labore
  SELECT
    COUNT(*) FILTER (WHERE status = 'paid'),
    COUNT(*) FILTER (WHERE status = 'planned')
    INTO v_prolabore_paid, v_prolabore_planned
  FROM public.prolabore_withdrawals
  WHERE clinic_id = p_clinic_id
    AND reference_month = v_ref_month;

  -- 7) Card machine
  SELECT COUNT(*) INTO v_card_machine_tx
  FROM public.financial_transactions
  WHERE clinic_id = p_clinic_id
    AND type = 'income'
    AND card_machine_id IS NOT NULL
    AND date >= v_start AND date <= v_end;

  -- 8) Manual uploads
  SELECT
    COUNT(*) FILTER (WHERE file_type = 'bank_statement_pdf'),
    COUNT(*) FILTER (WHERE file_type = 'bank_statement_ofx'),
    COUNT(*) FILTER (WHERE file_type = 'card_machine_report')
    INTO v_bank_pdf_count, v_bank_ofx_count, v_card_report_count
  FROM public.accountant_submission_files
  WHERE clinic_id = p_clinic_id
    AND reference_month = v_ref_month;

  -- 9) Submission summary
  SELECT to_jsonb(s) INTO v_submission
  FROM public.accountant_submissions s
  WHERE s.clinic_id = p_clinic_id AND s.reference_month = v_ref_month;

  RETURN jsonb_build_object(
    'reference_month', v_ref_month,
    'submission', COALESCE(v_submission, jsonb_build_object('status', 'draft')),
    'items', jsonb_build_object(
      'nfse', jsonb_build_object(
        'count', v_nfse_count,
        'payments_without_nfse', v_payments_without_nfse_count,
        'status', CASE
          WHEN v_payments_without_nfse_count = 0 AND v_nfse_count > 0 THEN 'complete'
          WHEN v_payments_without_nfse_count > 0 THEN 'incomplete'
          ELSE 'empty'
        END
      ),
      'expenses', jsonb_build_object(
        'count', v_expenses_count,
        'total', v_expenses_total,
        'status', CASE WHEN v_expenses_count > 0 THEN 'complete' ELSE 'empty' END
      ),
      'income', jsonb_build_object(
        'count', v_income_count,
        'total', v_income_total,
        'dentists_with_revenue', v_dentists_with_revenue,
        'status', CASE WHEN v_income_count > 0 THEN 'complete' ELSE 'empty' END
      ),
      'prolabore', jsonb_build_object(
        'paid', v_prolabore_paid,
        'planned', v_prolabore_planned,
        'status', CASE
          WHEN v_prolabore_paid > 0 THEN 'complete'
          WHEN v_prolabore_planned > 0 THEN 'incomplete'
          ELSE 'empty'
        END
      ),
      'card_machine', jsonb_build_object(
        'transactions', v_card_machine_tx,
        'report_uploaded', v_card_report_count,
        'status', CASE
          WHEN v_card_machine_tx = 0 THEN 'not_applicable'
          WHEN v_card_report_count > 0 THEN 'complete'
          ELSE 'incomplete'
        END
      ),
      'bank_statement', jsonb_build_object(
        'pdf_count', v_bank_pdf_count,
        'ofx_count', v_bank_ofx_count,
        'status', CASE
          WHEN v_bank_pdf_count > 0 AND v_bank_ofx_count > 0 THEN 'complete'
          WHEN v_bank_pdf_count > 0 OR v_bank_ofx_count > 0 THEN 'incomplete'
          ELSE 'empty'
        END
      )
    )
  );
END;
$$;

-- em prod o EXECUTE estava aberto a PUBLIC/anon; fecha (idempotente)
REVOKE EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int) TO authenticated, service_role;

-- 9.3) get_nfse_report_by_dentist — base: 20260604_nfse_dentist_report.sql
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
      -- só nota real emitida conta e soma (teste, rejeitada, em emissão, cancelada
      -- e substituída não: a substituta já representa o serviço)
      AND n.environment = 'production'
      AND n.status = 'issued'
      AND EXTRACT(YEAR FROM n.issue_date) = p_year
      AND (p_month IS NULL OR EXTRACT(MONTH FROM n.issue_date) = p_month)
      AND n.dentist_id IS NOT NULL
      -- só membro da clínica (sem auth.uid() ou de outra clínica: 0 linhas)
      AND EXISTS (
        SELECT 1 FROM public.clinic_users cu
        WHERE cu.clinic_id = p_clinic_id
          AND cu.user_id = auth.uid()
      )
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

-- em prod o EXECUTE estava aberto a PUBLIC/anon; fecha (idempotente)
REVOKE EXECUTE ON FUNCTION public.get_nfse_report_by_dentist(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_nfse_report_by_dentist(uuid, int, int) TO authenticated, service_role;

-- ------------------------------------------------------------
-- 10) clinic_features — recursos liberados por clínica
--     Fase 1: a seção "Emissão de NFS-e" e as edge functions nfse-*
--     só funcionam para clínicas com a flag 'nfse'. Liberar outra
--     clínica = inserir uma linha (SQL Editor; ver
--     tests/20261201_nfse_enable_clinic.sql), sem deploy.
--     RLS ligada: membros só LEEM a flag da própria clínica. NENHUMA
--     policy de escrita e sem INSERT/UPDATE/DELETE para anon/authenticated:
--     só o SQL Editor (postgres) e o service_role gravam.
--     clinic_id sem DEFAULT (ver default legado get_user_clinic_id()).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.clinic_features (
  clinic_id uuid NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
  feature text NOT NULL CHECK (feature IN ('nfse')),
  enabled_at timestamptz NOT NULL DEFAULT now(),
  enabled_by uuid NULL,
  PRIMARY KEY (clinic_id, feature)
);

-- garante que nenhum default de clinic_id foi herdado
ALTER TABLE public.clinic_features ALTER COLUMN clinic_id DROP DEFAULT;

ALTER TABLE public.clinic_features ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS clinic_features_select_member ON public.clinic_features;
CREATE POLICY clinic_features_select_member
  ON public.clinic_features FOR SELECT
  TO authenticated
  USING (public.user_is_clinic_member(auth.uid(), clinic_id));

REVOKE ALL ON public.clinic_features FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.clinic_features TO authenticated;
GRANT ALL ON public.clinic_features TO service_role;

COMMENT ON TABLE public.clinic_features IS
  'Recursos liberados por clínica (ex.: nfse). Escrita só via SQL Editor/service role.';
-- Sem função SECURITY DEFINER de consulta: o app lê a tabela (RLS: só a
-- própria clínica) e as edge functions leem com service role.

COMMIT;
