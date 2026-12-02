// POST { document_id } + JWT de membro → "Verificar" uma nota (processing | pending_check | queued, ou
//   issued com cancelamento pedido).
// POST { batch: true } + header x-nfse-cron → job periódico (pg_cron + pg_net; segredo no Vault).
// verify_jwt = false (config.toml): o cron não tem JWT; o handler autentica os dois modos antes de tudo.
// Nunca reserva número. Lógica em handler.ts.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { getCorsHeaders, handleCorsOptions } from "../_shared/cors.ts";
import { createNfseClient } from "../_shared/nfse/client.ts";
import { handler } from "./handler.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions(req);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );

  const res = await handler(req, {
    supabase,
    keyB64: Deno.env.get("NFSE_CERT_KEY") ?? "",
    cronSecret: Deno.env.get("NFSE_CRON_SECRET") ?? "",
    makeClient: (o) => createNfseClient(o),
  });

  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(getCorsHeaders(req))) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
});
