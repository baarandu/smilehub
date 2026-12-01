import { assert, assertEquals } from "@std/assert";
import { sanitizeXmlText } from "./sanitize.ts";
import { buildDpsXml, SAMPLE } from "./dps.ts";
import { signXml } from "./sign.ts";
import { parsePfx } from "./pfx.ts";
import { makeTestCert } from "./testing/fixtures.ts";
import { validateXsd } from "./testing/xsd.ts";
import { verifyXmlsec } from "./testing/xmlsec.ts";

Deno.test("sanitizeXmlText remove controles, normaliza CRLF e faz trim", () => {
  assertEquals(sanitizeXmlText("a\u0001b\r\nc "), "ab\nc");
});

Deno.test("sanitizeXmlText remove surrogates órfãos e preserva emoji válido", () => {
  assertEquals(sanitizeXmlText("a\uD800b\uDC00c"), "abc");
  assertEquals(sanitizeXmlText("ok 😀"), "ok 😀");
});

Deno.test("DPS com \\u0001 na descrição valida no XSD e verifica no xmlsec1", async () => {
  const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
  const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);
  const xml = buildDpsXml({ ...SAMPLE, service: { ...SAMPLE.service, description: "Limpeza\u0001 dental" } });
  const signed = signXml(xml, "infDPS", keyPem, certPem);
  const v = await validateXsd(signed);
  assert(v.ok, v.stderr);
  const r = await verifyXmlsec(signed, fx.certPemPath);
  assert(r.ok, r.stderr);
});
