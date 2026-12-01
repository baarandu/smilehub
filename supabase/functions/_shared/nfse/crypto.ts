import { decodeBase64, encodeBase64 } from "@std/encoding/base64";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function importKey(keyB64: string, usage: KeyUsage): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = decodeBase64(keyB64);
  } catch {
    throw new Error("Chave de cifra inválida: base64 malformado");
  }
  if (raw.length !== 32) {
    throw new Error("Chave de cifra inválida: deve ter 32 bytes");
  }
  return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [usage]);
}

export async function encryptCredential(
  plain: string,
  issuerId: string,
  keyB64: string,
): Promise<{ ciphertext: string; iv: string; keyVersion: 1 }> {
  const key = await importKey(keyB64, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const buf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(issuerId) },
    key,
    enc.encode(plain),
  );
  return { ciphertext: encodeBase64(new Uint8Array(buf)), iv: encodeBase64(iv), keyVersion: 1 };
}

export async function decryptCredential(
  ciphertext: string,
  iv: string,
  issuerId: string,
  keyB64: string,
): Promise<string> {
  const key = await importKey(keyB64, "decrypt");
  try {
    const buf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decodeBase64(iv), additionalData: enc.encode(issuerId) },
      key,
      decodeBase64(ciphertext),
    );
    return dec.decode(buf);
  } catch {
    throw new Error("Falha ao decifrar credencial (chave, emissor ou dados inválidos)");
  }
}
