// Empacota o XML assinado para envio (UTF-8 → gzip → base64) e o inverso.
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";

async function pipe(
  bytes: Uint8Array<ArrayBuffer>,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

export async function packXml(xml: string): Promise<string> {
  return encodeBase64(await pipe(new TextEncoder().encode(xml), new CompressionStream("gzip")));
}

export async function unpackXml(b64: string): Promise<string> {
  return new TextDecoder().decode(await pipe(decodeBase64(b64), new DecompressionStream("gzip")));
}
