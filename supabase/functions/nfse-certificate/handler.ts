// Upload do certificado A1 do emissor NFS-e: valida o .pfx, cifra chave e cadeia e grava.
// Toda a lógica fica aqui com dependências injetáveis; index.ts só liga serve + CORS.
// Nunca devolve nem loga PEM, senha ou mensagem de exceção.
import { assertCertUsable, CertError, certMatchesIssuer, isPkcs12Der, parsePfx } from "../_shared/nfse/pfx.ts";
import type { CertBundle } from "../_shared/nfse/pfx.ts";
import { encryptCredential } from "../_shared/nfse/crypto.ts";
import { createLogger } from "../_shared/logger.ts";

export type Deps = {
  // deno-lint-ignore no-explicit-any
  supabase: any; // client service role
  now: () => Date;
  keyB64: string;
};

const FN = "nfse-certificate";
const MAX_FILE_BYTES = 50 * 1024;
const MAX_BODY_BYTES = 200 * 1024;
const ATTEMPT_WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5;
const ADMIN_ROLES = ["owner", "admin"];

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const forbidden = () => json(403, { code: "forbidden" });
const badFile = () => json(400, { code: "bad_file" });
const internal = () => json(500, { code: "internal_error" });

export async function handler(req: Request, deps: Deps): Promise<Response> {
  const log = createLogger(FN, req);
  const { supabase } = deps;

  if (req.method !== "POST") return json(405, { code: "method_not_allowed" });

  try {
    // 1) Autenticação
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) return json(401, { code: "unauthorized" });
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) return json(401, { code: "unauthorized" });

    // 2) Segredo de cifra configurado (nunca ecoar o env)
    if (!deps.keyB64) {
      log.error("NFSE_CERT_KEY ausente");
      return internal();
    }

    // 3) Corpo multipart
    const contentLength = Number(req.headers.get("content-length") ?? "0");
    if (contentLength > MAX_BODY_BYTES) return badFile();
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return json(400, { code: "bad_request" });
    }
    const issuerId = form.get("issuer_id");
    const file = form.get("file");
    const password = form.get("password");
    if (typeof issuerId !== "string" || !issuerId || typeof password !== "string") {
      return json(400, { code: "bad_request" });
    }

    // 4) Emissor + papel owner/admin na clínica do emissor (inexistente ou alheio → mesmo 403)
    const { data: issuer, error: issuerError } = await supabase
      .from("nfse_issuers")
      .select("id, clinic_id, document, document_type, person_kind, holder_cpf, status")
      .eq("id", issuerId)
      .maybeSingle();
    if (issuerError || !issuer) return forbidden();

    const { data: membership, error: memberError } = await supabase
      .from("clinic_users")
      .select("role, roles")
      .eq("user_id", user.id)
      .eq("clinic_id", issuer.clinic_id)
      .maybeSingle();
    if (memberError || !membership) return forbidden();
    const roles: string[] = membership.roles || (membership.role ? [membership.role] : []);
    if (!roles.some((r) => ADMIN_ROLES.includes(r))) return forbidden();

    // 5) Arquivo: ≤ 50 KB e extensão .pfx/.p12
    if (!(file instanceof File)) return badFile();
    if (file.size === 0 || file.size > MAX_FILE_BYTES) return badFile();
    if (!/\.(pfx|p12)$/i.test(file.name)) return badFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isPkcs12Der(bytes)) return badFile(); // malformado: não conta como tentativa de senha

    // 6) Limite de tentativas de senha (antes de tentar abrir o pfx)
    const since = new Date(deps.now().getTime() - ATTEMPT_WINDOW_MS).toISOString();
    const { count, error: countError } = await supabase
      .from("nfse_cert_attempts")
      .select("id", { count: "exact", head: true })
      .eq("issuer_id", issuer.id)
      .gte("attempted_at", since);
    if (countError) throw new Error("attempts_count_failed");
    if ((count ?? 0) >= MAX_ATTEMPTS) return json(429, { code: "too_many_attempts" });

    // 7) Abre o pfx
    let cert: CertBundle;
    try {
      cert = parsePfx(bytes, password);
    } catch {
      const { error: attemptError } = await supabase
        .from("nfse_cert_attempts")
        .insert({ issuer_id: issuer.id, attempted_at: deps.now().toISOString() });
      if (attemptError) throw new Error("attempt_insert_failed");
      log.warn("senha do certificado incorreta", { issuer_id: issuer.id });
      return json(400, { code: "wrong_password" });
    }

    // 8) Validade, finalidade e titular
    try {
      assertCertUsable(cert, deps.now());
    } catch (e) {
      if (e instanceof CertError) return json(400, { code: e.code });
      throw new Error("cert_check_failed");
    }
    if (!certMatchesIssuer(cert, issuer)) return json(400, { code: "document_mismatch" });

    // 9) Cifra e grava (upsert por emissor)
    const now = deps.now().toISOString();
    const key = await encryptCredential(cert.keyPem, issuer.id, "key", deps.keyB64);
    const chain = await encryptCredential(
      [cert.certPem, ...cert.chainPem].join("\n"),
      issuer.id,
      "chain",
      deps.keyB64,
    );
    const { error: credError } = await supabase
      .from("nfse_issuer_credentials")
      .upsert({
        issuer_id: issuer.id,
        key_ciphertext: key.ciphertext,
        key_iv: key.iv,
        cert_chain_ciphertext: chain.ciphertext,
        chain_iv: chain.iv,
        key_version: key.keyVersion,
        updated_at: now,
        updated_by: user.id,
      }, { onConflict: "issuer_id" });
    if (credError) throw new Error("credential_upsert_failed");

    const certDocument = cert.cnpj ?? cert.cpf;
    const certDocumentType = cert.cnpj ? "cnpj" : cert.cpf ? "cpf" : null;
    const meta = {
      cert_subject: cert.subject,
      cert_document: certDocument,
      cert_document_type: certDocumentType,
      cert_valid_until: cert.validUntil.toISOString(),
    };
    const patch: Record<string, unknown> = { ...meta, cert_uploaded_by: user.id, cert_uploaded_at: now };
    if (issuer.status === "inactive") patch.status = "draft";
    const { error: updError } = await supabase.from("nfse_issuers").update(patch).eq("id", issuer.id);
    if (updError) throw new Error("issuer_update_failed");

    log.audit(supabase, {
      action: "NFSE_CERT_UPLOAD",
      table_name: "nfse_issuers",
      record_id: issuer.id,
      user_id: user.id,
      clinic_id: issuer.clinic_id,
    });

    return json(200, meta);
  } catch (e) {
    // Só mensagens fixas nossas; nunca a de bibliotecas (podem carregar dados do certificado)
    const stage = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "unexpected";
    log.error("falha no upload do certificado", { stage });
    return internal();
  }
}
