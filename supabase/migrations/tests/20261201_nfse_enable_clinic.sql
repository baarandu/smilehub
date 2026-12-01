-- ============================================================
-- Liberar a emissão de NFS-e para UMA clínica (rodar à mão no SQL Editor
-- de prod, depois de aplicar 20261201_nfse_issuers.sql).
--
-- Na fase 1 a seção "Emissão de NFS-e" (Configurações financeiras) e as
-- edge functions nfse-certificate/verify/emit/cancel só funcionam para
-- clínicas com a flag 'nfse' em public.clinic_features. Liberar outra
-- clínica é só inserir a linha — sem deploy. Para bloquear de novo:
--   DELETE FROM public.clinic_features
--   WHERE clinic_id = '<uuid>' AND feature = 'nfse';
--
-- Passo 1: localizar a clínica pelo nome (confira que é exatamente uma).
-- Passo 2: trocar o nome em v_name abaixo e rodar o bloco. Ele aborta se
--          o nome achar zero ou mais de uma clínica, e não duplica a flag.
-- ============================================================

-- Passo 1 — conferência (só leitura)
SELECT c.id, c.name, c.created_at,
       EXISTS (SELECT 1 FROM public.clinic_features f
               WHERE f.clinic_id = c.id AND f.feature = 'nfse') AS nfse_liberada
FROM public.clinics c
WHERE c.name ILIKE '%Essência%'
ORDER BY c.created_at;

-- Passo 2 — liberação
DO $$
DECLARE
  v_name text := '%Essência%';  -- padrão ILIKE do nome da clínica
  v_count int;
  v_clinic uuid;
BEGIN
  SELECT count(*), min(id::text)::uuid INTO v_count, v_clinic
  FROM public.clinics WHERE name ILIKE v_name;

  IF v_count = 0 THEN
    RAISE EXCEPTION 'Nenhuma clínica com nome %', v_name;
  ELSIF v_count > 1 THEN
    RAISE EXCEPTION '% clínicas com nome % — use um padrão mais específico (ou o id)', v_count, v_name;
  END IF;

  INSERT INTO public.clinic_features (clinic_id, feature, enabled_by)
  VALUES (v_clinic, 'nfse', NULL)  -- enabled_by: uuid de quem liberou, se quiser registrar
  ON CONFLICT (clinic_id, feature) DO NOTHING;

  RAISE NOTICE 'NFS-e liberada para a clínica % (%)', v_clinic, v_name;
END $$;

-- Passo 3 — confirmação
SELECT f.clinic_id, c.name, f.feature, f.enabled_at, f.enabled_by,
       public.clinic_has_feature(f.clinic_id, 'nfse') AS clinic_has_feature
FROM public.clinic_features f
JOIN public.clinics c ON c.id = f.clinic_id
WHERE f.feature = 'nfse'
ORDER BY f.enabled_at;
