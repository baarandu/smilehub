// Assinatura XMLDSig enveloped (referência ao Id de infDPS ou infPedReg).
// KeyInfo leva só o certificado do titular: se vier uma cadeia, usa o primeiro bloco.
import { SignedXml } from "xml-crypto";
import { firstCertPem } from "./pem.ts";

export function signXml(
  xml: string,
  refLocalName: "infDPS" | "infPedReg",
  keyPem: string,
  certPem: string,
): string {
  const xpath = `//*[local-name(.)='${refLocalName}']`;
  const sig = new SignedXml({
    privateKey: keyPem,
    publicCert: firstCertPem(certPem),
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    canonicalizationAlgorithm: "http://www.w3.org/TR/2001/REC-xml-c14n-20010315",
  });
  sig.addReference({
    xpath,
    transforms: [
      "http://www.w3.org/2000/09/xmldsig#enveloped-signature",
      "http://www.w3.org/TR/2001/REC-xml-c14n-20010315",
    ],
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
  });
  sig.computeSignature(xml, { location: { reference: xpath, action: "after" } });
  return sig.getSignedXml();
}
