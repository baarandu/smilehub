import { assert, assertFalse, assertStringIncludes } from "@std/assert";
import { pfxToPem } from "./pem.ts";
import { buildDpsXml, dpsId, SAMPLE } from "./dps.ts";
import { signDps } from "./sign.ts";
import { validateXsd } from "./xsd_helper.ts";
import { verifyXmlsec } from "./xmlsec_helper.ts";

const CERT = new URL("./fixtures/test-cert.pem", import.meta.url).pathname;
const { keyPem, certPem } = pfxToPem(await Deno.readFile(new URL("./fixtures/test.pfx", import.meta.url)), "teste123");
const signed = signDps(buildDpsXml(SAMPLE), keyPem, certPem);

Deno.test("DPS assinada continua válida no XSD", async () => {
  const r = await validateXsd(signed);
  assert(r.ok, r.stderr);
});

Deno.test("xmlsec1 aceita a assinatura (com acentos e ç na descrição)", async () => {
  const r = await verifyXmlsec(signed, CERT);
  assert(r.ok, r.stderr);
});

Deno.test("assinatura usa RSA-SHA256, referencia o Id e leva o certificado", () => {
  assertStringIncludes(signed, 'Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"');
  assertStringIncludes(signed, `URI="#${dpsId(SAMPLE)}"`);
  assertStringIncludes(signed, "<X509Certificate>");
});

Deno.test("tomador com & < \" assinado é aceito pelo xmlsec1", async () => {
  const xml = signDps(buildDpsXml({ ...SAMPLE, taker: { ...SAMPLE.taker, name: 'Silva & Filhos <Ltda> "X"' } }), keyPem, certPem);
  const r = await verifyXmlsec(xml, CERT);
  assert(r.ok, r.stderr);
});

Deno.test("valor adulterado invalida a assinatura", async () => {
  const tampered = signed.replace("<vServ>150.00</vServ>", "<vServ>151.00</vServ>");
  assert(tampered !== signed);
  assertFalse((await verifyXmlsec(tampered, CERT)).ok);
});

Deno.test("quebra de linha dentro de infDPS invalida a assinatura (nunca reformatar)", async () => {
  const tampered = signed.replace("</tpAmb>", "</tpAmb>\n");
  assert(tampered !== signed);
  assertFalse((await verifyXmlsec(tampered, CERT)).ok);
});
