-- ============================================================
-- NFS-e — agenda do job de recuperação (nfse-recover, modo lote).
-- Plano: docs/superpowers/plans/2026-12-02-nfse-fase2-emissao.md (Task 5).
--
-- Rodado PELO USUÁRIO no SQL Editor, depois do deploy de nfse-recover e de
-- configurar o segredo NFSE_CRON_SECRET na função (Edge Functions → Secrets).
-- Requer as extensões pg_cron e pg_net.
--
-- O segredo NUNCA entra neste arquivo: é lido do Supabase Vault na hora da
-- chamada. Antes de agendar, guardar o MESMO valor de NFSE_CRON_SECRET no Vault
-- (uma vez, no SQL Editor, digitando o valor ali — não versionar):
--   SELECT vault.create_secret('<valor de NFSE_CRON_SECRET>', 'nfse_cron_secret',
--                              'Header x-nfse-cron do job nfse-recover');
-- Para trocar depois: vault.update_secret(<id>, '<novo valor>').
--
-- A função pede até 5 notas por chamada (nfse_claim_due) e as processa em série,
-- sem iniciar nenhuma depois de 60 s (as restantes ficam para a próxima execução):
-- pending_check/processing órfãs, fila vencida e cancelamentos a confirmar.
-- Nunca reserva número nem marca cancelada sem confirmação do governo.
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Reagendar sem duplicar: remove o job anterior com o mesmo nome (se existir).
SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'nfse-recover';

-- A cada 5 minutos (o ritmo da fila é 5/15/30/60 min; a claim só devolve o que venceu).
SELECT cron.schedule(
  'nfse-recover',
  '*/5 * * * *',
  $job$
  SELECT net.http_post(
    url := 'https://pakusdbmpgrfhjouiniz.supabase.co/functions/v1/nfse-recover',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-nfse-cron', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'nfse_cron_secret' LIMIT 1)
    ),
    body := '{"batch": true}'::jsonb,
    timeout_milliseconds := 300000
  );
  $job$
);

-- Para DESLIGAR o job:
--   SELECT cron.unschedule('nfse-recover');
--
-- Diagnóstico (últimas execuções e respostas HTTP; o corpo só traz contagens):
--   SELECT * FROM cron.job_run_details WHERE jobid = (SELECT jobid FROM cron.job WHERE jobname = 'nfse-recover')
--   ORDER BY start_time DESC LIMIT 10;
--   SELECT id, status_code, content, created FROM net._http_response ORDER BY created DESC LIMIT 10;

-- Resumo (o SQL Editor mostra só o último resultado):
SELECT jobname, schedule, active,
       EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'nfse_cron_secret') AS segredo_no_vault
FROM cron.job
WHERE jobname = 'nfse-recover';
