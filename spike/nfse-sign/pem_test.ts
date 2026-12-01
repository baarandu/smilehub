import { assert, assertEquals, assertThrows } from "@std/assert";
import { pfxToPem } from "./pem.ts";
import { getFixture } from "./fixtures.ts";

const fx = await getFixture();
const pfx = fx.pfx;

Deno.test("pfxToPem extrai chave, certificado e CNPJ do CN ICP-Brasil", () => {
  const r = pfxToPem(pfx, fx.password);
  assertEquals(r.document, "12345678000195");
  assert(/^-----BEGIN (RSA )?PRIVATE KEY-----/.test(r.keyPem));
  assert(r.certPem.startsWith("-----BEGIN CERTIFICATE-----"));
});

Deno.test("pfxToPem com senha errada lança erro", () => {
  assertThrows(() => pfxToPem(pfx, "errada"));
});

Deno.test("pfxToPem abre pfx no formato moderno do OpenSSL 3 (AES-256/PBKDF2)", async () => {
  const dir = await Deno.makeTempDir();
  const out = `${dir}/modern.pfx`;
  // nova chave+cert no formato padrão do OpenSSL 3 (sem flags legadas)
  const run = (args: string[]) => new Deno.Command("openssl", { args, stderr: "null" }).outputSync();
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`,
    "-days", "1", "-subj", "/CN=DENTISTA TESTE:12345678909"]);
  run(["pkcs12", "-export", "-inkey", `${dir}/k.pem`, "-in", `${dir}/c.pem`, "-out", out, "-passout", "pass:x"]);
  const r = pfxToPem(await Deno.readFile(out), "x");
  assertEquals(r.document, "12345678909");
});
