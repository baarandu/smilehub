-- Chave do leiaute de produção da DPS (NT009 Releases 1 e 2, previstas para a produção em 07/12/2026).
-- Desligada (ou ausente) = leiaute de 09/02/2026; ligada = leiaute da produção restrita (já provado em teste).
-- Lida pelas funções nfse-emit e nfse-recover a cada envio: ligar/desligar vale sem deploy.
-- Ausência da linha = desligada, então aplicar esta migration é opcional (só deixa a chave visível).
INSERT INTO public.nfse_runtime_flags (key, enabled)
VALUES ('production_layout_v2', false)
ON CONFLICT (key) DO NOTHING;

-- Ligar (depois de 07/12 e de o governo estabilizar):
--   UPDATE public.nfse_runtime_flags SET enabled = true,  updated_at = now() WHERE key = 'production_layout_v2';
-- Voltar ao leiaute antigo (se a produção recusar com E1235):
--   UPDATE public.nfse_runtime_flags SET enabled = false, updated_at = now() WHERE key = 'production_layout_v2';
