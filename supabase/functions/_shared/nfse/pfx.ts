// Converte .pfx (A1 ICP-Brasil) em PEM e extrai o documento do titular (OtherName, com fallback ao CN).
// @deno-types="npm:@types/node-forge@1.3.14"
import forge from "node-forge";

export type CertBundle = {
  keyPem: string;
  certPem: string;
  chainPem: string[];
  subject: string;
  cnpj: string | null;
  cpf: string | null;
  validFrom: Date;
  validUntil: Date;
  clientAuth: boolean;
};

export type CertErrorCode = "expired" | "not_yet_valid" | "no_client_auth";

export class CertError extends Error {
  code: CertErrorCode;
  constructor(code: CertErrorCode, message: string) {
    super(message);
    this.name = "CertError";
    this.code = code;
  }
}

/** O pfx não tem certificado correspondente à chave privada: arquivo inválido (não é senha errada). */
export class PfxKeyMismatchError extends Error {
  constructor() {
    super("pfx_key_mismatch");
    this.name = "PfxKeyMismatchError";
  }
}

const OID_SAN = "2.5.29.17";
const OID_OTHER_CNPJ = "2.16.76.1.3.3";
const OID_OTHER_CPF = "2.16.76.1.3.1";

function toBinaryString(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return s;
}

// Lê os OtherName do subjectAltName: GeneralName [0] { OID, [0] EXPLICIT valor }.
function readOtherNames(cert: forge.pki.Certificate): Map<string, string> {
  const out = new Map<string, string>();
  const ext = cert.extensions.find((e: { id?: string }) => e.id === OID_SAN);
  if (!ext || typeof ext.value !== "string") return out;
  try {
    const seq = forge.asn1.fromDer(ext.value);
    if (!Array.isArray(seq.value)) return out;
    for (const gn of seq.value as forge.asn1.Asn1[]) {
      if (gn.tagClass !== forge.asn1.Class.CONTEXT_SPECIFIC || gn.type !== 0) continue;
      const parts = gn.value as forge.asn1.Asn1[];
      if (!Array.isArray(parts) || parts.length < 2) continue;
      const oid = forge.asn1.derToOid(parts[0].value as string);
      const wrapper = parts[1];
      const inner = Array.isArray(wrapper.value) ? (wrapper.value[0] as forge.asn1.Asn1) : undefined;
      // aceita OCTET STRING, PrintableString, UTF8String etc.
      if (inner && typeof inner.value === "string") out.set(oid, inner.value);
    }
  } catch {
    // extensão malformada: segue sem OtherName
  }
  return out;
}

// true se os bytes formam um DER bem formado cuja raiz é SEQUENCE (forma de um PFX).
// Usado para separar "arquivo inválido" (não conta tentativa) de "senha errada".
export function isPkcs12Der(pfx: Uint8Array): boolean {
  if (pfx.length === 0) return false;
  try {
    const root = forge.asn1.fromDer(toBinaryString(pfx));
    return root.tagClass === forge.asn1.Class.UNIVERSAL && root.type === forge.asn1.Type.SEQUENCE &&
      Array.isArray(root.value);
  } catch {
    return false;
  }
}

export function parsePfx(pfx: Uint8Array, password: string): CertBundle {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(toBinaryString(pfx)), password);
  const oids = forge.pki.oids;
  const keyBag = p12.getBags({ bagType: oids.pkcs8ShroudedKeyBag })[oids.pkcs8ShroudedKeyBag]?.[0] ??
    p12.getBags({ bagType: oids.keyBag })[oids.keyBag]?.[0];
  const certs = (p12.getBags({ bagType: oids.certBag })[oids.certBag] ?? [])
    .map((b) => b.cert)
    .filter((c): c is forge.pki.Certificate => !!c);
  if (!keyBag?.key || certs.length === 0) throw new Error("pfx sem chave ou certificado");

  // Certificado do titular = o que corresponde à chave privada
  const priv = keyBag.key as forge.pki.rsa.PrivateKey;
  const pubPem = forge.pki.publicKeyToPem(forge.pki.setRsaPublicKey(priv.n, priv.e));
  // Sem correspondência: recusar (nunca usar outro certificado do pfx como se fosse do titular).
  const leaf = certs.find((c) => forge.pki.publicKeyToPem(c.publicKey) === pubPem);
  if (!leaf) throw new PfxKeyMismatchError();

  const other = readOtherNames(leaf);
  let cnpj: string | null = null;
  let cpf: string | null = null;
  const cnpjRaw = other.get(OID_OTHER_CNPJ);
  if (cnpjRaw && /^\d{14}$/.test(cnpjRaw.trim())) cnpj = cnpjRaw.trim();
  // e-CPF: 8 primeiros = data de nascimento, posições 9–19 = CPF
  const cpfRaw = other.get(OID_OTHER_CPF);
  if (cpfRaw && /^\d{11}$/.test(cpfRaw.substring(8, 19))) cpf = cpfRaw.substring(8, 19);

  if (!cnpj && !cpf) {
    const cn = String(leaf.subject.getField("CN")?.value ?? "");
    const m = cn.match(/:(\d{11}|\d{14})$/)?.[1];
    if (m) {
      if (m.length === 14) cnpj = m;
      else cpf = m;
    }
  }

  const eku = leaf.extensions.find((e: { name?: string }) => e.name === "extKeyUsage") as
    | { clientAuth?: boolean }
    | undefined;

  return {
    keyPem: forge.pki.privateKeyToPem(priv),
    certPem: forge.pki.certificateToPem(leaf),
    chainPem: certs.filter((c) => c !== leaf).map((c) => forge.pki.certificateToPem(c)),
    subject: leaf.subject.attributes.map((a) => `${a.shortName}=${a.value}`).join(", "),
    cnpj,
    cpf,
    validFrom: leaf.validity.notBefore,
    validUntil: leaf.validity.notAfter,
    clientAuth: eku?.clientAuth === true,
  };
}

export function assertCertUsable(c: CertBundle, now: Date): void {
  if (now < c.validFrom) throw new CertError("not_yet_valid", "certificado ainda não é válido");
  if (now > c.validUntil) throw new CertError("expired", "certificado vencido");
  if (!c.clientAuth) {
    throw new CertError("no_client_auth", "certificado sem finalidade de Autenticação de Cliente");
  }
}

// Spec §6.1.3: pj → CNPJ = document; pfae → também aceita e-CPF com CPF = holder_cpf; pf → CPF = document.
export function certMatchesIssuer(
  c: CertBundle,
  issuer: { document: string; person_kind: "pj" | "pfae" | "pf"; holder_cpf: string | null },
): boolean {
  switch (issuer.person_kind) {
    case "pj":
      return c.cnpj !== null && c.cnpj === issuer.document;
    case "pfae":
      return (c.cnpj !== null && c.cnpj === issuer.document) ||
        (c.cpf !== null && issuer.holder_cpf !== null && c.cpf === issuer.holder_cpf);
    case "pf":
      return c.cpf !== null && c.cpf === issuer.document;
    default:
      return false;
  }
}
