import { assertEquals, assertThrows } from "@std/assert";
import { firstCertPem } from "./pem.ts";

const A = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
const B = "-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----";

Deno.test("firstCertPem devolve só o primeiro bloco (o titular) de uma cadeia", () => {
  assertEquals(firstCertPem(`${A}\n${B}`), A);
  assertEquals(firstCertPem(`\n${A}\r\n${B}\n`), A);
  assertEquals(firstCertPem(A), A);
});

Deno.test("firstCertPem sem bloco de certificado lança erro (sem ecoar o conteúdo)", () => {
  const e = assertThrows(() => firstCertPem("lixo-SECRETO"));
  assertEquals((e as Error).message, "no_certificate_pem");
});
