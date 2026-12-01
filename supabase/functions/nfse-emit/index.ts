// POST { issuer_id, environment: "test", taker: { cpf, name }, description, amount, competence }
// → emite NFS-e de teste (produção restrita). Produção desabilitada na fase 1.
// verify_jwt padrão (true). Lógica em handler.ts.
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
    makeClient: (o) => createNfseClient(o),
  });

  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(getCorsHeaders(req))) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
});
