// SPIKE — converte .pfx (A1) em PEM e extrai o documento do titular.
// @deno-types="npm:@types/node-forge@1.3.11"
import forge from "node-forge";

export type PemBundle = {
  keyPem: string;
  certPem: string;
  chainPem: string[];
  subject: string;
  document: string | null;
};

function toBinaryString(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return s;
}

export function pfxToPem(pfx: Uint8Array, password: string): PemBundle {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(toBinaryString(pfx)), password);
  const oids = forge.pki.oids;
  const keyBag =
    p12.getBags({ bagType: oids.pkcs8ShroudedKeyBag })[oids.pkcs8ShroudedKeyBag]?.[0] ??
    p12.getBags({ bagType: oids.keyBag })[oids.keyBag]?.[0];
  const certs = (p12.getBags({ bagType: oids.certBag })[oids.certBag] ?? [])
    .map((b) => b.cert)
    .filter((c): c is forge.pki.Certificate => !!c);
  if (!keyBag?.key || certs.length === 0) throw new Error("pfx sem chave ou certificado");

  // Certificado do titular = o que corresponde à chave privada
  const pub = forge.pki.setRsaPublicKey(
    (keyBag.key as forge.pki.rsa.PrivateKey).n,
    (keyBag.key as forge.pki.rsa.PrivateKey).e,
  );
  const pubPem = forge.pki.publicKeyToPem(pub);
  const leaf = certs.find((c) => forge.pki.publicKeyToPem(c.publicKey) === pubPem) ?? certs[0];
  const cn = String(leaf.subject.getField("CN")?.value ?? "");
  const doc = cn.match(/:(\d{11}|\d{14})$/)?.[1] ?? null;

  return {
    keyPem: forge.pki.privateKeyToPem(keyBag.key),
    certPem: forge.pki.certificateToPem(leaf),
    chainPem: certs.filter((c) => c !== leaf).map((c) => forge.pki.certificateToPem(c)),
    subject: leaf.subject.attributes.map((a) => `${a.shortName}=${a.value}`).join(", "),
    document: doc,
  };
}
