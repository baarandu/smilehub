-- =====================================================================
-- VERIFICAÇÃO — rodar depois de 20261201_2_rpc_lockdown.sql. Só lê.
-- Rode os blocos e confira:
--  1) deve vir VAZIO: nenhuma função SECURITY DEFINER executável sem login
--  2) deve vir VAZIO: funções "só servidor" ainda executáveis por logados
--  3) as funções que o APP chama logado continuam com logado = true
--     (se alguma vier false, o app quebra nessa tela — avisar)
-- =====================================================================

-- 1) executáveis sem login (deve vir vazio; check_login_lockout é a exceção intencional)
SELECT p.oid::regprocedure AS funcao
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.prosecdef
  AND p.proname <> 'check_login_lockout'
  AND (has_function_privilege('anon', p.oid, 'EXECUTE')
       OR has_function_privilege('public', p.oid, 'EXECUTE'))
ORDER BY 1;

-- 2) "só servidor" ainda executáveis por logados (deve vir vazio)
SELECT p.oid::regprocedure AS funcao
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.prosecdef
  AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
  AND (p.proname LIKE 'ai\_%'
       OR p.proname IN ('_get_encryption_key','get_user_id_by_email','get_user_email_by_id',
                        'anonymize_patient_data','cleanup_expired_data','cleanup_rate_limits',
                        'mark_overdue_receivables','encrypt_voice_transcription',
                        'calculate_simples_tax','validate_bookkeeping','get_monthly_summary',
                        'check_patient_ai_consent','is_phone_blocked','log_ai_message',
                        'transfer_to_human','start_ai_conversation','generate_ai_secretary_prompt',
                        'get_ai_secretary_config','get_ai_secretary_behavior',
                        'upsert_ai_secretary_behavior','get_clinic_schedule',
                        'get_appointments_by_date','get_available_slots','check_availability'))
ORDER BY 1;

-- 3) funções que o app chama logado: logado deve ser true em todas
SELECT f AS funcao,
       to_regprocedure(f) IS NOT NULL AS existe,
       CASE WHEN to_regprocedure(f) IS NULL THEN NULL
            ELSE has_function_privilege('authenticated', to_regprocedure(f), 'EXECUTE') END AS logado
FROM unnest(ARRAY[
  'public.get_profiles_for_users(uuid[])',
  'public.seed_default_tax_rates(uuid)',
  'public.accept_terms(text,text,text,text)',
  'public.check_terms_accepted(text)',
  'public.update_user_roles(uuid,text[])',
  'public.update_member_cro(uuid,text)',
  'public.soft_delete_patient(uuid,uuid)',
  'public.seed_default_tax_deadlines(uuid)',
  'public.seed_crm_default_stages(uuid)',
  'public.remove_clinic_member(uuid)',
  'public.log_audit_event(uuid,text,text,text,jsonb)',
  'public.invite_or_add_user(uuid,text,text)',
  'public.get_unsigned_clinical_records(uuid,uuid)',
  'public.get_receivables_due_today(uuid)',
  'public.get_prolabore_summary(uuid,integer)',
  'public.get_production_by_dentist(uuid,integer,integer)',
  'public.get_payments_without_nfse(uuid,integer,integer)',
  'public.get_patient_receivables(uuid)',
  'public.get_overdue_summary(uuid)',
  'public.get_nfse_report_by_dentist(uuid,integer,integer)',
  'public.get_accountant_checklist(uuid,integer,integer)',
  'public.generate_deadline_occurrences(uuid,date,date)',
  'public.calculate_factor_r(uuid,date,date)',
  'public.admin_set_clinic_plan(uuid,uuid,text,text)',
  'public.admin_clear_clinic_plan_override(uuid)',
  'public.admin_get_security_metrics(timestamp with time zone,timestamp with time zone)',
  'public.admin_get_security_audit_logs(integer,integer,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid)',
  'public.admin_get_recent_clinics(integer)',
  'public.admin_get_overview_metrics(timestamp with time zone,timestamp with time zone)',
  'public.admin_get_all_users_with_subscriptions()',
  'public.decrypt_pii(text)',
  'public.user_is_clinic_member(uuid,uuid)',
  'public.create_clinic_for_user(text,text,text,text,text,text)'
]) AS f
ORDER BY logado NULLS FIRST, funcao;
