import { assert, assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { decryptCredential, encryptCredential } from "./crypto.ts";

const key = () => encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
const PEM = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";

Deno.test("ida e volta devolve o texto original", async () => {
  const k = key();
  const enc = await encryptCredential(PEM, "issuer-1", k);
  assertEquals(enc.keyVersion, 1);
  assertNotEquals(enc.ciphertext, PEM);
  assertEquals(await decryptCredential(enc.ciphertext, enc.iv, "issuer-1", k), PEM);
});

Deno.test("decifrar com outro issuerId lança", async () => {
  const k = key();
  const enc = await encryptCredential(PEM, "issuer-1", k);
  await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "issuer-2", k));
});

Deno.test("IV difere entre duas cifras do mesmo texto", async () => {
  const k = key();
  const a = await encryptCredential(PEM, "issuer-1", k);
  const b = await encryptCredential(PEM, "issuer-1", k);
  assertNotEquals(a.iv, b.iv);
  assertNotEquals(a.ciphertext, b.ciphertext);
  assertEquals(atob(a.iv).length, 12);
});

Deno.test("chave com tamanho diferente de 32 bytes lança", async () => {
  const bad = encodeBase64(new Uint8Array(16));
  await assertRejects(() => encryptCredential(PEM, "i", bad), Error, "32");
  const enc = await encryptCredential(PEM, "i", key());
  await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "i", bad), Error, "32");
});

Deno.test("chave errada lança sem vazar conteúdo", async () => {
  const enc = await encryptCredential(PEM, "i", key());
  const err = await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "i", key()));
  assert(!String((err as Error).message).includes("PRIVATE"));
});
