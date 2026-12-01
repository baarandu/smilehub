import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { parsePfx } from "./pfx.ts";
import { makeTestCert } from "./testing/fixtures.ts";
import { buildDpsXml, dpsId, SAMPLE } from "./dps.ts";
import { signXml } from "./sign.ts";
import { validateXsd } from "./testing/xsd.ts";
import { verifyXmlsec } from "./testing/xmlsec.ts";

const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
const CERT = fx.certPemPath;
const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);
const signed = signXml(buildDpsXml(SAMPLE), "infDPS", keyPem, certPem);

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
  const xml = signXml(
    buildDpsXml({ ...SAMPLE, taker: { ...SAMPLE.taker, name: 'Silva & Filhos <Ltda> "X"' } }),
    "infDPS",
    keyPem,
    certPem,
  );
  const r = await verifyXmlsec(xml, CERT);
  assert(r.ok, r.stderr);
});

Deno.test("valor adulterado invalida a assinatura (falha na REFERENCE)", async () => {
  const tampered = signed.replace("<vServ>150.00</vServ>", "<vServ>151.00</vServ>");
  assert(tampered !== signed);
  const r = await verifyXmlsec(tampered, CERT);
  assertFalse(r.ok);
  assertStringIncludes(r.stderr, "REFERENCE");
});

Deno.test("quebra de linha dentro de infDPS invalida a assinatura (nunca reformatar)", async () => {
  const tampered = signed.replace("</tpAmb>", "</tpAmb>\n");
  assert(tampered !== signed);
  const r = await verifyXmlsec(tampered, CERT);
  assertFalse(r.ok);
  assertStringIncludes(r.stderr, "REFERENCE");
});

Deno.test("signXml generaliza para o evento: assina infPedReg", async () => {
  const evento =
    `<?xml version="1.0" encoding="UTF-8"?><pedRegEvento xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01">` +
    `<infPedReg Id="PRE12345"><tpAmb>2</tpAmb></infPedReg></pedRegEvento>`;
  const s = signXml(evento, "infPedReg", keyPem, certPem);
  assertStringIncludes(s, 'URI="#PRE12345"');
  const r = await verifyXmlsec(s, CERT, "infPedReg");
  assert(r.ok, r.stderr);
  assertEquals(s.includes("<Signature"), true);
});

Deno.test("cadeia (titular + AC) no publicCert: KeyInfo leva SÓ o titular (um único X509Certificate)", async () => {
  const fc = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195", withCa: true });
  const p = parsePfx(fc.pfx, fc.password);
  const chain = [p.certPem, ...p.chainPem].join("\n");
  const s = signXml(buildDpsXml(SAMPLE), "infDPS", p.keyPem, chain);
  assertEquals(s.match(/<X509Certificate>/g)?.length, 1);
  const r = await verifyXmlsec(s, fc.certPemPath);
  assert(r.ok, r.stderr);
});
