// Versioned chunk geometry shared by the server, web and native clients.
// The key and random prefix are unique per attachment; the part index is bound
// into the XSalsa20-Poly1305 nonce. The manifest travels inside the sealed message.
export const PART_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const PART_FORMAT = 'secretbox-parts-v1';
export const AUTH_BYTES = 16;

export function partCount(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > DOCUMENT_MAX_BYTES) throw new Error('Geçersiz dosya boyutu.');
  return Math.ceil(size / PART_BYTES);
}
export function partLength(size, index) {
  const count = partCount(size);
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error('Geçersiz parça sırası.');
  return Math.min(PART_BYTES, size - index * PART_BYTES);
}
export function partNonce(prefix,index) {
  if (!(prefix instanceof Uint8Array) || prefix.length !== 16 || !Number.isInteger(index) || index < 0 || index >= DOCUMENT_MAX_BYTES / PART_BYTES) throw new Error('Geçersiz parça anahtarı.');
  const nonce = new Uint8Array(24);
  nonce.set(prefix);
  // Upper 32 bits are zero. The fixed 512-part maximum is below 2^32.
  new DataView(nonce.buffer).setUint32(20,index,false);
  return nonce;
}
export function checkManifest(payload, metadata) {
  if (payload?.format !== PART_FORMAT || metadata?.format !== PART_FORMAT || payload?.type !== 'document' || metadata?.mediaType !== 'document' ||
      !Number.isSafeInteger(payload.size) || Number(metadata.sizeBytes) !== payload.size || payload.partBytes !== PART_BYTES ||
      metadata.partBytes !== PART_BYTES || payload.partCount !== partCount(payload.size) || metadata.partCount !== payload.partCount)
    throw new Error('Şifreli dosya bilgileri doğrulanamadı.');
}
