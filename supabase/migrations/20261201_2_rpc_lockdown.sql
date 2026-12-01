-- =====================================================================
-- Correção de segurança URGENTE (pré-existente, encontrada em 01/12/2026):
-- no Supabase, toda função nasce executável por PUBLIC/anon/authenticated.
-- Dezenas de funções SECURITY DEFINER (ignoram RLS) do schema public podiam
-- ser chamadas SEM LOGIN com a chave pública do site, incluindo:
--   _get_encryption_key()  → devolvia a chave de criptografia de CPF/RG/e-mail
--   soft_delete_patient, anonymize_patient_data, seed_*, cleanup_*  → alteram dados
--   get_user_id_by_email / get_user_email_by_id  → enumeração de usuários
--   ai_*  → criar paciente / marcar / cancelar / listar consultas de qualquer clínica
--
-- PARTE 1: nenhuma função SECURITY DEFINER do schema public é executável por
--   PUBLIC ou anon. Quem já podia executar como authenticated / service_role
--   continua podendo (re-GRANT explícito), para o app não quebrar.
-- PARTE 2: funções usadas SÓ pelo servidor (edge functions com service_role,
--   cron, ou chamadas apenas de dentro de outras funções SECURITY DEFINER)
--   deixam de ser executáveis também por authenticated.
--
-- NÃO faz aqui (precisa revisão função a função): checagem de clínica nas
-- funções que o app chama logado e recebem clinic_id (soft_delete_patient,
-- seed_*, get_patient_receivables, get_overdue_summary, …).
--
-- Depois: rodar tests/20261201_2_rpc_lockdown_check.sql.
-- Reverter: rollback/20261201_2_rpc_lockdown_down.sql (REABRE o acesso).
-- =====================================================================
BEGIN;

-- ---------- PARTE 1 ----------
DO $$
DECLARE
  r       record;
  had_auth boolean;
  had_srv  boolean;
BEGIN
  FOR r IN
    SELECT p.oid, p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef
      AND p.prokind = 'f'
  LOOP
    had_auth := has_function_privilege('authenticated', r.oid, 'EXECUTE');
    had_srv  := has_function_privilege('service_role',  r.oid, 'EXECUTE');
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', r.sig);
    IF had_auth THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.sig); END IF;
    IF had_srv  THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',  r.sig); END IF;
  END LOOP;
END $$;

-- ---------- Exceção: precisa rodar ANTES do login ----------
-- check_login_lockout só LÊ o estado de bloqueio de um e-mail e foi liberada
-- para anon de propósito (20260414_login_rate_limit.sql). Sem ela a checagem
-- de bloqueio antes do login falha silenciosamente (o app é fail-open).
GRANT EXECUTE ON FUNCTION public.check_login_lockout(text) TO anon;

-- ---------- PARTE 2: só servidor ----------
DO $$
DECLARE
  f   text;
  sig regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    -- chave/cripto e usuários
    'public._get_encryption_key()',
    'public.get_user_id_by_email(text)',
    'public.get_user_email_by_id(uuid)',
    -- LGPD / manutenção (edge functions e cron)
    'public.anonymize_patient_data(uuid,uuid,boolean,text)',
    'public.cleanup_expired_data()',
    'public.cleanup_rate_limits()',
    'public.mark_overdue_receivables()',
    'public.encrypt_voice_transcription(uuid,text)',
    -- agente contábil (edge function com service_role)
    'public.calculate_simples_tax(uuid,date,integer)',
    'public.validate_bookkeeping(uuid,date)',
    'public.get_monthly_summary(uuid,date)',
    -- consentimento de IA (lido pelas edge functions)
    'public.check_patient_ai_consent(uuid,uuid)',
    -- secretária de IA / WhatsApp (edge functions com service_role)
    'public.is_phone_blocked(uuid,text)',
    'public.log_ai_message(uuid,text,text)',
    'public.transfer_to_human(uuid)',
    'public.start_ai_conversation(uuid,text,text)',
    'public.generate_ai_secretary_prompt(uuid)',
    'public.get_ai_secretary_config(uuid)',
    'public.get_ai_secretary_behavior(uuid)',
    'public.upsert_ai_secretary_behavior(uuid,jsonb)',
    'public.upsert_ai_secretary_behavior(uuid,text,text,text,text,jsonb,jsonb,boolean)',
    'public.get_clinic_schedule(uuid)',
    'public.get_appointments_by_date(uuid,text)',
    'public.get_available_slots(uuid,text,integer)',
    'public.check_availability(uuid,text,text,uuid)',
    'public.ai_get_professionals(uuid)',
    'public.ai_list_professionals(uuid)',
    'public.ai_find_patient_by_phone(uuid,text)',
    'public.ai_find_or_create_patient(uuid,text,text)',
    'public.ai_find_or_create_patient(uuid,text,text,date,text)',
    'public.ai_create_patient(uuid,text,text)',
    'public.ai_create_patient(uuid,text,text,date,text,text)',
    'public.ai_create_appointment(uuid,text,text,date,time without time zone,uuid,text,text)',
    'public.ai_create_appointment(uuid,uuid,date,time without time zone,uuid,text)',
    'public.ai_create_appointment(uuid,uuid,uuid,date,time without time zone,text,text)',
    'public.ai_cancel_appointment(uuid,text,date)',
    'public.ai_cancel_appointment(uuid,uuid)',
    'public.ai_cancel_appointment(uuid,uuid,text)',
    'public.ai_get_patient_appointments(uuid,text)',
    'public.ai_get_patient_appointments(uuid,uuid)',
    'public.ai_get_patient_appointments(uuid,uuid,boolean)',
    'public.ai_reschedule_appointment(uuid,text,date,time without time zone,date)',
    'public.ai_reschedule_appointment(uuid,uuid,date,time without time zone)',
    'public.ai_reschedule_appointment(uuid,uuid,date,time without time zone,text)',
    'public.ai_get_available_slots(uuid,date,uuid)',
    'public.ai_get_available_slots(uuid,uuid,date,integer)',
    'public.ai_get_next_appointment(uuid,uuid)',
    'public.ai_get_next_appointment(uuid,text)',
    'public.ai_confirm_appointment(uuid,uuid)',
    'public.ai_get_tomorrow_appointments(uuid)',
    -- lembretes / recuperação de leads (edge functions com service_role)
    'public.ai_get_due_reminders(integer)',
    'public.ai_get_stale_leads(integer)',
    'public.ai_mark_awaiting_followup(uuid)'
  ] LOOP
    sig := to_regprocedure(f);
    IF sig IS NULL THEN
      RAISE NOTICE 'não existe (ignorado): %', f;
      CONTINUE;
    END IF;
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', sig);
  END LOOP;
END $$;

COMMIT;
