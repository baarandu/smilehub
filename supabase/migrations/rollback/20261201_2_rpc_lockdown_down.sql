-- Reverte 20261201_2_rpc_lockdown.sql: devolve EXECUTE a PUBLIC, anon e
-- authenticated nas 100 funções que estavam assim em produção em 01/12/2026
-- (lista lida de prod). REABRE OS ACESSOS SEM LOGIN (inclusive a chave de
-- criptografia) — usar só em emergência e reaplicar a correção em seguida.
BEGIN;
DO $$
DECLARE f text; sig regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.invite_or_add_user(uuid,text,text)',
    'public.ai_find_or_create_patient(uuid,text,text,date,text)',
    'public.ai_create_appointment(uuid,text,text,date,time without time zone,uuid,text,text)',
    'public.ai_cancel_appointment(uuid,text,date)',
    'public.ai_get_patient_appointments(uuid,text)',
    'public.ai_reschedule_appointment(uuid,text,date,time without time zone,date)',
    'public.seed_default_tax_rates(uuid)',
    'public.get_clinic_schedule(uuid)',
    'public.get_appointments_by_date(uuid,text)',
    'public.get_available_slots(uuid,text,integer)',
    'public.ai_get_professionals(uuid)',
    'public.generate_ai_secretary_prompt(uuid)',
    'public.is_phone_blocked(uuid,text)',
    'public.get_ai_secretary_config(uuid)',
    'public.start_ai_conversation(uuid,text,text)',
    'public.ai_find_or_create_patient(uuid,text,text)',
    'public.ai_create_patient(uuid,text,text)',
    'public.ai_create_appointment(uuid,uuid,date,time without time zone,uuid,text)',
    'public.ai_get_patient_appointments(uuid,uuid)',
    'public.ai_cancel_appointment(uuid,uuid)',
    'public.ai_reschedule_appointment(uuid,uuid,date,time without time zone)',
    'public.ai_get_available_slots(uuid,date,uuid)',
    'public.ai_get_next_appointment(uuid,uuid)',
    'public.upsert_ai_secretary_behavior(uuid,text,text,text,text,jsonb,jsonb,boolean)',
    'public.check_availability(uuid,text,text,uuid)',
    'public.calculate_factor_r(uuid,date,date)',
    'public.calculate_simples_tax(uuid,date,integer)',
    'public.validate_bookkeeping(uuid,date)',
    'public.get_monthly_summary(uuid,date)',
    'public.check_patient_ai_consent(uuid,uuid)',
    'public.user_has_any_role(uuid,uuid,text[])',
    'public.user_is_clinic_member(uuid,uuid)',
    'public.update_user_roles(uuid,text[])',
    'public.check_minor_consent(uuid,uuid)',
    'public.get_unsigned_clinical_records(uuid,uuid)',
    'public.seed_crm_default_stages(uuid)',
    'public.get_overdue_summary(uuid)',
    'public.get_receivables_due_today(uuid)',
    'public.ai_find_patient_by_phone(uuid,text)',
    'public.ai_create_patient(uuid,text,text,date,text,text)',
    'public.ai_list_professionals(uuid)',
    'public.ai_get_available_slots(uuid,uuid,date,integer)',
    'public.ai_create_appointment(uuid,uuid,uuid,date,time without time zone,text,text)',
    'public.ai_get_patient_appointments(uuid,uuid,boolean)',
    'public.ai_get_next_appointment(uuid,text)',
    'public.ai_reschedule_appointment(uuid,uuid,date,time without time zone,text)',
    'public.ai_cancel_appointment(uuid,uuid,text)',
    'public.ai_confirm_appointment(uuid,uuid)',
    'public.ai_get_tomorrow_appointments(uuid)',
    'public.get_ai_secretary_behavior(uuid)',
    'public.upsert_ai_secretary_behavior(uuid,jsonb)',
    'public.get_prolabore_summary(uuid,integer)',
    'public.generate_deadline_occurrences(uuid,date,date)',
    'public.seed_default_tax_deadlines(uuid)',
    'public.get_production_by_dentist(uuid,integer,integer)',
    'public.log_audit_event(uuid,text,text,text,jsonb)',
    'public.remove_clinic_member(uuid)',
    'public.admin_set_clinic_plan(uuid,uuid,text,text)',
    'public.admin_clear_clinic_plan_override(uuid)',
    'public.handle_new_user()',
    'public.get_user_clinic_ids()',
    'public.get_user_clinic_id()',
    'public.user_is_admin()',
    'public.user_can_edit()',
    'public.get_user_role()',
    'public.set_clinic_id()',
    'public.log_audit_action()',
    'public.get_user_id_by_email(text)',
    'public.get_user_email_by_id(uuid)',
    'public.check_patient_access(uuid)',
    'public.log_ai_message(uuid,text,text)',
    'public.transfer_to_human(uuid)',
    'public.admin_get_overview_metrics(timestamp with time zone,timestamp with time zone)',
    'public.admin_get_recent_clinics(integer)',
    'public.admin_get_all_users_with_subscriptions()',
    'public.update_conversation_metadata()',
    'public.update_dentist_conversation_metadata()',
    'public.cleanup_rate_limits()',
    'public.encrypt_pii(text)',
    'public.decrypt_pii(text)',
    'public.trigger_encrypt_patient_pii()',
    'public.cleanup_expired_data()',
    'public._get_encryption_key()',
    'public.admin_get_security_metrics(timestamp with time zone,timestamp with time zone)',
    'public.encrypt_voice_transcription(uuid,text)',
    'public.update_member_cro(uuid,text)',
    'public._audit_resolve_clinic_id(text,jsonb)',
    'public._audit_trigger_fn()',
    'public.admin_get_security_audit_logs(integer,integer,text,text,text,timestamp with time zone,timestamp with time zone,text,uuid)',
    'public.accept_terms(text,text,text,text)',
    'public.check_terms_accepted(text)',
    'public.soft_delete_patient(uuid,uuid)',
    'public.anonymize_patient_data(uuid,uuid,boolean,text)',
    'public._version_on_signed_record_edit()',
    'public.get_profiles_for_users(uuid[])',
    'public.create_clinic_for_user(text,text,text,text,text,text)',
    'public.mark_overdue_receivables()',
    'public.get_patient_receivables(uuid)',
    'public.trigger_encrypt_financial_pii()',
    'public.trigger_encrypt_receivable_pii()'
  ] LOOP
    sig := to_regprocedure(f);
    IF sig IS NULL THEN CONTINUE; END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC, anon, authenticated, service_role', sig);
  END LOOP;
  -- estas 3 estavam fechadas para anon em prod (só authenticated + service_role)
  FOREACH f IN ARRAY ARRAY[
    'public.ai_get_due_reminders(integer)',
    'public.ai_get_stale_leads(integer)',
    'public.ai_mark_awaiting_followup(uuid)'
  ] LOOP
    sig := to_regprocedure(f);
    IF sig IS NULL THEN CONTINUE; END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', sig);
  ] LOOP
    sig := to_regprocedure(f);
    IF sig IS NULL THEN CONTINUE; END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC, anon, authenticated, service_role', sig);
  END LOOP;
END $$;
COMMIT;
