// Gera em tempo de teste um certificado AUTOASSINADO (nada real, nada versionado).
// Só deve ser importado por testes.
// @deno-types="npm:@types/node-forge@1.3.14"
import forge from "node-forge";

export const FIXTURE_PASSWORD = "teste123";

export type TestCertOpts = {
  cn: string;
  cnpj?: string; // OtherName 2.16.76.1.3.3
  cpf?: string; // OtherName 2.16.76.1.3.1 (e-CPF)
  clientAuth?: boolean; // default true; false → extKeyUsage só com serverAuth
  validDays?: number; // default 365
  notBefore?: Date; // default: ontem
  withCa?: boolean; // inclui no pfx um 2º certificado (AC intermediária fictícia) depois do titular
  foreignKey?: boolean; // pfx com chave privada que NÃO corresponde a nenhum certificado do pfx
};

export type Fixture = { pfx: Uint8Array; password: string; certPemPath: string };

let keys: forge.pki.rsa.KeyPair | undefined;
let otherKeys: forge.pki.rsa.KeyPair | undefined;

const asn1 = forge.asn1;

function otherName(oid: string, valueAsn1: forge.asn1.Asn1): forge.asn1.Asn1 {
  return asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(oid).getBytes()),
    asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [valueAsn1]),
  ]);
}

function sanValue(opts: TestCertOpts): string | null {
  const names: forge.asn1.Asn1[] = [];
  if (opts.cnpj) {
    names.push(otherName("2.16.76.1.3.3", asn1.create(asn1.Class.UNIVERSAL, asn1.Type.UTF8, false, opts.cnpj)));
  }
  if (opts.cpf) {
    // data de nascimento (8) + CPF (11) + NIS (11) + RG (15) + órgão/UF (6)
    const v = "01011980" + opts.cpf + "0".repeat(11) + "0".repeat(15) + "SSPSP ";
    names.push(otherName("2.16.76.1.3.1", asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OCTETSTRING, false, v)));
  }
  if (names.length === 0) return null;
  return asn1.toDer(asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, names)).getBytes();
}

// AC fictícia (autoassinada com outra chave): só para ter uma cadeia no pfx.
function makeCa(): forge.pki.Certificate {
  otherKeys ??= forge.pki.rsa.generateKeyPair(2048);
  const ca = forge.pki.createCertificate();
  ca.publicKey = otherKeys.publicKey;
  ca.serialNumber = "02";
  ca.validity.notBefore = new Date(Date.now() - 24 * 3600_000);
  ca.validity.notAfter = new Date(Date.now() + 365 * 24 * 3600_000);
  const attrs = [{ name: "countryName", value: "BR" }, { name: "commonName", value: "AC TESTE" }];
  ca.setSubject(attrs);
  ca.setIssuer(attrs);
  ca.sign(otherKeys.privateKey, forge.md.sha256.create());
  return ca;
}

export async function makeTestCert(opts: TestCertOpts): Promise<Fixture> {
  keys ??= forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  const notBefore = opts.notBefore ?? new Date(Date.now() - 24 * 3600_000);
  cert.validity.notBefore = notBefore;
  cert.validity.notAfter = new Date(notBefore.getTime() + (opts.validDays ?? 365) * 24 * 3600_000);
  const attrs = [
    { name: "countryName", value: "BR" },
    { name: "organizationName", value: "ICP-Brasil" },
    { name: "commonName", value: opts.cn },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);

  const extensions: Record<string, unknown>[] = [
    opts.clientAuth === false
      ? { name: "extKeyUsage", serverAuth: true }
      : { name: "extKeyUsage", clientAuth: true },
  ];
  const san = sanValue(opts);
  if (san) extensions.push({ id: "2.5.29.17", critical: false, value: san });
  cert.setExtensions(extensions);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const der = forge.asn1.toDer(
    forge.pkcs12.toPkcs12Asn1(
      opts.foreignKey ? (otherKeys ??= forge.pki.rsa.generateKeyPair(2048)).privateKey : keys.privateKey,
      opts.withCa ? [cert, makeCa()] : [cert],
      FIXTURE_PASSWORD,
      { algorithm: "3des" },
    ),
  ).getBytes();
  const pfx = Uint8Array.from(der, (c) => c.charCodeAt(0));

  const certPemPath = await Deno.makeTempFile({ suffix: ".pem" });
  await Deno.writeTextFile(certPemPath, forge.pki.certificateToPem(cert));
  return { pfx, password: FIXTURE_PASSWORD, certPemPath };
}
