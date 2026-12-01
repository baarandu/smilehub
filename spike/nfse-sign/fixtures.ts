// Gera em tempo de teste um certificado AUTOASSINADO (nada real, nada versionado).
// @deno-types="npm:@types/node-forge@1.3.11"
import forge from "node-forge";

export const FIXTURE_PASSWORD = "teste123";
export const FIXTURE_CN = "CLINICA TESTE LTDA:12345678000195";

export type Fixture = { pfx: Uint8Array; password: string; certPemPath: string };

let cached: Promise<Fixture> | undefined;

async function generate(): Promise<Fixture> {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 3600_000);
  const attrs = [{ name: "countryName", value: "BR" }, { name: "organizationName", value: "ICP-Brasil" }, { name: "commonName", value: FIXTURE_CN }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const der = forge.asn1.toDer(
    forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], FIXTURE_PASSWORD, { algorithm: "3des" }),
  ).getBytes();
  const pfx = Uint8Array.from(der, (c) => c.charCodeAt(0));

  const certPemPath = await Deno.makeTempFile({ suffix: ".pem" });
  await Deno.writeTextFile(certPemPath, forge.pki.certificateToPem(cert));
  return { pfx, password: FIXTURE_PASSWORD, certPemPath };
}

export function getFixture(): Promise<Fixture> {
  return cached ??= generate();
}
