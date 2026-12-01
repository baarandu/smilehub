import { assert, assertEquals, assertThrows } from "@std/assert";
import { assertCertUsable, CertError, certMatchesIssuer, isPkcs12Der, parsePfx } from "./pfx.ts";
import { makeTestCert } from "./testing/fixtures.ts";

const NOW = new Date();

Deno.test("parsePfx lê o CNPJ do OtherName quando o CN não tem :DOC", async () => {
  const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
  const r = parsePfx(fx.pfx, fx.password);
  assertEquals(r.cnpj, "12345678000195");
  assertEquals(r.cpf, null);
  assert(/^-----BEGIN (RSA )?PRIVATE KEY-----/.test(r.keyPem));
  assert(r.certPem.startsWith("-----BEGIN CERTIFICATE-----"));
  assert(r.clientAuth);
  assert(r.validFrom < r.validUntil);
});

Deno.test("parsePfx lê o CPF do e-CPF (posições 9–19 do OtherName 2.16.76.1.3.1)", async () => {
  const fx = await makeTestCert({ cn: "FULANO", cpf: "12345678909" });
  const r = parsePfx(fx.pfx, fx.password);
  assertEquals(r.cpf, "12345678909");
  assertEquals(r.cnpj, null);
});

Deno.test("parsePfx cai no CN NOME:DOC quando não há OtherName", async () => {
  const pj = parsePfx((await makeTestCert({ cn: "CLINICA LTDA:12345678000195" })).pfx, "teste123");
  assertEquals(pj.cnpj, "12345678000195");
  const pf = parsePfx((await makeTestCert({ cn: "FULANO:12345678909" })).pfx, "teste123");
  assertEquals(pf.cpf, "12345678909");
  assertEquals(pf.cnpj, null);
});

Deno.test("parsePfx com senha errada lança erro", async () => {
  const fx = await makeTestCert({ cn: "X", cnpj: "12345678000195" });
  assertThrows(() => parsePfx(fx.pfx, "errada"));
});

Deno.test("parsePfx abre pfx no formato moderno do OpenSSL 3 (AES-256/PBKDF2)", async () => {
  const dir = await Deno.makeTempDir();
  const run = (args: string[]) => new Deno.Command("openssl", { args, stderr: "null" }).outputSync();
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`,
    "-days", "1", "-subj", "/CN=DENTISTA TESTE:12345678909"]);
  run(["pkcs12", "-export", "-inkey", `${dir}/k.pem`, "-in", `${dir}/c.pem`, "-out", `${dir}/modern.pfx`, "-passout", "pass:x"]);
  const r = parsePfx(await Deno.readFile(`${dir}/modern.pfx`), "x");
  assertEquals(r.cpf, "12345678909");
  assertEquals(r.clientAuth, false); // sem extKeyUsage → false
});

Deno.test("assertCertUsable aceita certificado válido com clientAuth", async () => {
  const c = parsePfx((await makeTestCert({ cn: "X", cnpj: "12345678000195" })).pfx, "teste123");
  assertCertUsable(c, NOW);
});

Deno.test("assertCertUsable lança expired / not_yet_valid / no_client_auth", async () => {
  const code = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      assert(e instanceof CertError);
      return e.code;
    }
  };
  const expired = parsePfx(
    (await makeTestCert({ cn: "X", cnpj: "12345678000195", notBefore: new Date(Date.now() - 10 * 86400_000), validDays: 1 })).pfx,
    "teste123",
  );
  assertEquals(code(() => assertCertUsable(expired, NOW)), "expired");
  const future = parsePfx(
    (await makeTestCert({ cn: "X", cnpj: "12345678000195", notBefore: new Date(Date.now() + 10 * 86400_000) })).pfx,
    "teste123",
  );
  assertEquals(code(() => assertCertUsable(future, NOW)), "not_yet_valid");
  const noAuth = parsePfx((await makeTestCert({ cn: "X", cnpj: "12345678000195", clientAuth: false })).pfx, "teste123");
  assertEquals(code(() => assertCertUsable(noAuth, NOW)), "no_client_auth");
});

Deno.test("certMatchesIssuer segue a regra do spec §6.1.3", async () => {
  const ecnpj = parsePfx((await makeTestCert({ cn: "C", cnpj: "12345678000195" })).pfx, "teste123");
  const ecpf = parsePfx((await makeTestCert({ cn: "F", cpf: "12345678909" })).pfx, "teste123");
  const pj = (document: string) => ({ document, person_kind: "pj" as const, holder_cpf: null });
  assert(certMatchesIssuer(ecnpj, pj("12345678000195")));
  assert(!certMatchesIssuer(ecnpj, pj("99999999000191")));
  assert(!certMatchesIssuer(ecpf, pj("12345678000195")));
  const pfae = (holder_cpf: string) => ({ document: "12345678000195", person_kind: "pfae" as const, holder_cpf });
  assert(certMatchesIssuer(ecpf, pfae("12345678909")));
  assert(!certMatchesIssuer(ecpf, pfae("11144477735")));
  assert(certMatchesIssuer(ecnpj, pfae("11144477735")));
  assert(certMatchesIssuer(ecpf, { document: "12345678909", person_kind: "pf", holder_cpf: null }));
  assert(!certMatchesIssuer(ecpf, { document: "11144477735", person_kind: "pf", holder_cpf: null }));
});

Deno.test("isPkcs12Der distingue arquivo malformado de pfx com senha errada", async () => {
  const fx = await makeTestCert({ cn: "X", cnpj: "12345678000195" });
  assert(isPkcs12Der(fx.pfx)); // estrutura válida: falha de parse = senha errada
  assertEquals(isPkcs12Der(new TextEncoder().encode("não sou um pfx")), false);
  assertEquals(isPkcs12Der(new Uint8Array(0)), false);
  assertEquals(isPkcs12Der(fx.pfx.subarray(0, fx.pfx.length - 10)), false); // truncado
  // DER válido mas não SEQUENCE (INTEGER 5)
  assertEquals(isPkcs12Der(Uint8Array.of(0x02, 0x01, 0x05)), false);
});

Deno.test("parsePfx: nenhum certificado corresponde à chave → PfxKeyMismatchError (sem cair no 1º cert)", async () => {
  const { PfxKeyMismatchError } = await import("./pfx.ts");
  const fx = await makeTestCert({ cn: "ALHEIO", cnpj: "12345678000195", foreignKey: true });
  const e = assertThrows(() => parsePfx(fx.pfx, fx.password));
  assert(e instanceof PfxKeyMismatchError);
});

Deno.test("parsePfx com cadeia: certPem é só o titular, a AC vai em chainPem", async () => {
  const fx = await makeTestCert({ cn: "CLINICA", cnpj: "12345678000195", withCa: true });
  const r = parsePfx(fx.pfx, fx.password);
  assertEquals(r.cnpj, "12345678000195");
  assertEquals(r.certPem.match(/BEGIN CERTIFICATE/g)?.length, 1);
  assertEquals(r.chainPem.length, 1);
  assert(r.chainPem[0] !== r.certPem);
});
