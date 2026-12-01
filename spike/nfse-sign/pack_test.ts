import { assert, assertEquals } from "@std/assert";
import { pfxToPem } from "./pem.ts";
import { buildDpsXml, SAMPLE } from "./dps.ts";
import { signDps } from "./sign.ts";
import { packDps, unpackDps } from "./pack.ts";
import { verifyXmlsec } from "./xmlsec_helper.ts";

const CERT = new URL("./fixtures/test-cert.pem", import.meta.url).pathname;
const { keyPem, certPem } = pfxToPem(await Deno.readFile(new URL("./fixtures/test.pfx", import.meta.url)), "teste123");
const signed = signDps(buildDpsXml(SAMPLE), keyPem, certPem);

Deno.test("gzip+base64 e volta devolve exatamente o mesmo XML e a assinatura verifica", async () => {
  const b64 = await packDps(signed);
  assert(/^[A-Za-z0-9+/]+=*$/.test(b64));
  const back = await unpackDps(b64);
  assertEquals(back, signed);
  const r = await verifyXmlsec(back, CERT);
  assert(r.ok, r.stderr);
});
