// Carrega o emissor, confere papel owner/admin na clínica DO EMISSOR e decifra a credencial.
// Compartilhado por nfse-verify e pelas funções de emissão. Nunca inclui PEM/exceção em erros.
import { decryptCredential } from "./crypto.ts";

export class IssuerAccessError extends Error {
  constructor() {
    super("issuer_access");
    this.name = "IssuerAccessError";
  }
}
export class NoCertificateError extends Error {
  constructor() {
    super("no_certificate");
    this.name = "NoCertificateError";
  }
}

export type IssuerRow = {
  id: string;
  clinic_id: string;
  status: string;
  city_ibge_code: string | null;
  document: string;
  document_type: string;
  person_kind: "pj" | "pfae" | "pf";
  holder_cpf: string | null;
  // deno-lint-ignore no-explicit-any
  [k: string]: any;
};

const ADMIN_ROLES = ["owner", "admin"];

/** Carrega o emissor e exige owner/admin na clínica DO EMISSOR. Inexistente, alheio ou sem papel: mesmo erro. */
export async function loadIssuerForAdmin(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  issuerId: string,
  userId: string,
): Promise<IssuerRow> {
  const { data: issuer, error: issuerError } = await supabase
    .from("nfse_issuers")
    .select("*")
    .eq("id", issuerId)
    .maybeSingle();
  if (issuerError || !issuer) throw new IssuerAccessError();

  const { data: membership, error: memberError } = await supabase
    .from("clinic_users")
    .select("role, roles")
    .eq("user_id", userId)
    .eq("clinic_id", issuer.clinic_id)
    .maybeSingle();
  if (memberError || !membership) throw new IssuerAccessError();
  const roles: string[] = membership.roles || (membership.role ? [membership.role] : []);
  if (!roles.some((r) => ADMIN_ROLES.includes(r))) throw new IssuerAccessError();
  return issuer as IssuerRow;
}

export async function loadIssuerContext(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  issuerId: string,
  userId: string,
  keyB64: string,
): Promise<{ issuer: IssuerRow; certPem: string; keyPem: string }> {
  const issuer = await loadIssuerForAdmin(supabase, issuerId, userId);
  const { data: cred, error: credError } = await supabase
    .from("nfse_issuer_credentials")
    .select("key_ciphertext, key_iv, cert_chain_ciphertext, chain_iv")
    .eq("issuer_id", issuer.id)
    .maybeSingle();
  if (credError) throw new Error("credential_load_failed");
  if (!cred) throw new NoCertificateError();

  const keyPem = await decryptCredential(cred.key_ciphertext, cred.key_iv, issuer.id, "key", keyB64);
  const certPem = await decryptCredential(cred.cert_chain_ciphertext, cred.chain_iv, issuer.id, "chain", keyB64);
  return { issuer, certPem, keyPem };
}
