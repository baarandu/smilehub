// Carrega o emissor, confere papel na clínica DO EMISSOR e decifra a credencial.
// Compartilhado por nfse-verify e pelas funções de emissão. Nunca inclui PEM/exceção em erros.
import { decryptCredential } from "./crypto.ts";
import { firstCertPem } from "./pem.ts";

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
  cert_valid_until?: string | null;
  // deno-lint-ignore no-explicit-any
  [k: string]: any;
};

const ADMIN_ROLES = ["owner", "admin"];
const NFSE_FEATURE = "nfse";

/**
 * Carrega o emissor, exige owner/admin na clínica DO EMISSOR e o recurso "nfse" liberado para essa clínica.
 * Inexistente, alheio, sem papel ou clínica sem o recurso: mesmo erro.
 */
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

  // Recurso liberado por clínica (clinic_features). Sem a flag — ou erro ao lê-la — é o mesmo 403 de
  // emissor alheio: não revela que o emissor existe. Roda antes de qualquer leitura de credencial,
  // parse de arquivo, escrita ou chamada ao governo nas 4 funções (todas passam por aqui).
  const { data: feature, error: featureError } = await supabase
    .from("clinic_features")
    .select("clinic_id")
    .eq("clinic_id", issuer.clinic_id)
    .eq("feature", NFSE_FEATURE)
    .maybeSingle();
  if (featureError || !feature) throw new IssuerAccessError();
  return issuer as IssuerRow;
}

export type IssuerContext = {
  issuer: IssuerRow;
  keyPem: string;
  /** titular + cadeia: só para o cliente mTLS */
  chainPem: string;
  /** só o titular (1º bloco): para a assinatura XML */
  leafPem: string;
};

async function decryptContext(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  issuer: IssuerRow,
  keyB64: string,
): Promise<IssuerContext> {
  const { data: cred, error: credError } = await supabase
    .from("nfse_issuer_credentials")
    .select("key_ciphertext, key_iv, cert_chain_ciphertext, chain_iv")
    .eq("issuer_id", issuer.id)
    .maybeSingle();
  if (credError) throw new Error("credential_load_failed");
  if (!cred) throw new NoCertificateError();

  const keyPem = await decryptCredential(cred.key_ciphertext, cred.key_iv, issuer.id, "key", keyB64);
  const chainPem = await decryptCredential(cred.cert_chain_ciphertext, cred.chain_iv, issuer.id, "chain", keyB64);
  return { issuer, keyPem, chainPem, leafPem: firstCertPem(chainPem) };
}

export async function loadIssuerContext(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  issuerId: string,
  userId: string,
  keyB64: string,
): Promise<IssuerContext> {
  const issuer = await loadIssuerForAdmin(supabase, issuerId, userId);
  return decryptContext(supabase, issuer, keyB64);
}

/** Emitir/verificar nota de pagamento: não dentista-só, não viewer. O owner legado vale como admin. */
export const EMIT_ROLES = ["admin", "manager", "assistant", "editor"] as const;
/** Cancelar / retirar da fila / registrar cancelamento. A secretária (assistant) cancela na clínica (03/12/2026). */
export const CANCEL_ROLES = ["admin", "manager", "assistant"] as const;

function hasRole(roles: string[], allowed: readonly string[]): boolean {
  return roles.some((r) => allowed.includes(r) || r === "owner");
}

/**
 * Emissor da conta (kind='account') da clínica, para um membro com papel em `roles` e a clínica com o
 * recurso "nfse". Sem emissor, não membro, sem papel ou sem o recurso: o mesmo IssuerAccessError.
 * Não lê a credencial (a prévia não precisa dela).
 */
export async function loadIssuerForMember(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  clinicId: string,
  userId: string,
  roles: readonly string[],
): Promise<IssuerRow> {
  const { data: membership, error: memberError } = await supabase
    .from("clinic_users")
    .select("role, roles")
    .eq("user_id", userId)
    .eq("clinic_id", clinicId)
    .maybeSingle();
  if (memberError || !membership) throw new IssuerAccessError();
  const userRoles: string[] = membership.roles || (membership.role ? [membership.role] : []);
  if (!hasRole(userRoles, roles)) throw new IssuerAccessError();

  const { data: feature, error: featureError } = await supabase
    .from("clinic_features")
    .select("clinic_id")
    .eq("clinic_id", clinicId)
    .eq("feature", NFSE_FEATURE)
    .maybeSingle();
  if (featureError || !feature) throw new IssuerAccessError();

  const { data: issuer, error: issuerError } = await supabase
    .from("nfse_issuers")
    .select("*")
    .eq("clinic_id", clinicId)
    .eq("kind", "account")
    .maybeSingle();
  if (issuerError || !issuer) throw new IssuerAccessError();
  return issuer as IssuerRow;
}

export async function loadIssuerContextForMember(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  clinicId: string,
  userId: string,
  keyB64: string,
  roles: readonly string[],
): Promise<IssuerContext> {
  const issuer = await loadIssuerForMember(supabase, clinicId, userId, roles);
  return decryptContext(supabase, issuer, keyB64);
}

/** Sem usuário: só para o job da fila/verificação (service role). */
export async function loadIssuerContextForServer(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  issuerId: string,
  keyB64: string,
): Promise<IssuerContext> {
  const { data: issuer, error } = await supabase.from("nfse_issuers").select("*").eq("id", issuerId).maybeSingle();
  if (error || !issuer) throw new IssuerAccessError();
  return decryptContext(supabase, issuer as IssuerRow, keyB64);
}
