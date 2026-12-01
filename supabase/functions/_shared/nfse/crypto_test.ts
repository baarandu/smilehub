import { assert, assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { decryptCredential, encryptCredential } from "./crypto.ts";

const key = () => encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
const PEM = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
const GENERIC = "Falha ao decifrar credencial (chave, emissor ou dados inválidos)";

Deno.test("ida e volta devolve o texto original", async () => {
  const k = key();
  const enc = await encryptCredential(PEM, "issuer-1", "key", k);
  assertEquals(enc.keyVersion, 1);
  assertNotEquals(enc.ciphertext, PEM);
  assertEquals(await decryptCredential(enc.ciphertext, enc.iv, "issuer-1", "key", k), PEM);
});

Deno.test("decifrar com outro issuerId lança erro genérico", async () => {
  const k = key();
  const enc = await encryptCredential(PEM, "issuer-1", "key", k);
  const err = await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "issuer-2", "key", k));
  assertEquals((err as Error).message, GENERIC);
  assert(!(err as Error).message.includes("PRIVATE"));
  assert(!(err as Error).message.includes(k));
});

Deno.test("ciphertext de 'key' não decifra como 'chain' (mesmo emissor)", async () => {
  const k = key();
  const enc = await encryptCredential(PEM, "issuer-1", "key", k);
  const err = await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "issuer-1", "chain", k));
  assertEquals((err as Error).message, GENERIC);
});

Deno.test("issuerId vazio lança em cifrar e decifrar", async () => {
  const k = key();
  await assertRejects(() => encryptCredential(PEM, "", "key", k), Error, "issuerId");
  const enc = await encryptCredential(PEM, "i", "key", k);
  await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "", "key", k), Error, "issuerId");
});

Deno.test("field inválido lança em runtime", async () => {
  const k = key();
  // deno-lint-ignore no-explicit-any
  await assertRejects(() => encryptCredential(PEM, "i", "cert" as any, k), Error, "field");
  const enc = await encryptCredential(PEM, "i", "key", k);
  // deno-lint-ignore no-explicit-any
  await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "i", "" as any, k), Error, "field");
});

Deno.test("IV difere entre duas cifras do mesmo texto", async () => {
  const k = key();
  const a = await encryptCredential(PEM, "issuer-1", "key", k);
  const b = await encryptCredential(PEM, "issuer-1", "key", k);
  assertNotEquals(a.iv, b.iv);
  assertNotEquals(a.ciphertext, b.ciphertext);
  assertEquals(atob(a.iv).length, 12);
});

Deno.test("chave com tamanho diferente de 32 bytes lança", async () => {
  const bad = encodeBase64(new Uint8Array(16));
  await assertRejects(() => encryptCredential(PEM, "i", "key", bad), Error, "32");
  const enc = await encryptCredential(PEM, "i", "key", key());
  await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "i", "key", bad), Error, "32");
});

Deno.test("chave errada lança sem vazar conteúdo", async () => {
  const enc = await encryptCredential(PEM, "i", "chain", key());
  const err = await assertRejects(() => decryptCredential(enc.ciphertext, enc.iv, "i", "chain", key()));
  assert(!String((err as Error).message).includes("PRIVATE"));
});
