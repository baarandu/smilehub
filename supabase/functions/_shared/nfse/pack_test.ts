import { assert, assertEquals } from "@std/assert";
import { parsePfx } from "./pfx.ts";
import { makeTestCert } from "./testing/fixtures.ts";
import { buildDpsXml, SAMPLE } from "./dps.ts";
import { signXml } from "./sign.ts";
import { packXml, unpackXml } from "./pack.ts";
import { verifyXmlsec } from "./testing/xmlsec.ts";

const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);
const signed = signXml(buildDpsXml(SAMPLE), "infDPS", keyPem, certPem);

Deno.test("gzip+base64 e volta devolve exatamente o mesmo XML e a assinatura verifica", async () => {
  const b64 = await packXml(signed);
  assert(/^[A-Za-z0-9+/]+=*$/.test(b64));
  const back = await unpackXml(b64);
  assertEquals(back, signed);
  const r = await verifyXmlsec(back, fx.certPemPath);
  assert(r.ok, r.stderr);
});
