import type { SetOptions, Store } from './index.ts'

const KEY_BYTES = 32
const IV_BYTES = 12

/**
 * Decodes a base64-encoded 256-bit AES key, such as one made with
 * `openssl rand -base64 32`. Throws if the input is not valid base64 or does
 * not decode to exactly 32 bytes.
 */
export function decodeEncryptionKey(base64: string): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = fromBase64(base64.trim())
  } catch {
    throw new Error('Encryption key is not valid base64')
  }
  if (bytes.length !== KEY_BYTES) {
    throw new Error(`Encryption key must be ${KEY_BYTES} bytes, got ${bytes.length}`)
  }
  return bytes
}

/**
 * Wraps a Store so values are encrypted at rest with AES-256-GCM, using
 * WebCrypto, which is available on both Node and Workers.
 *
 * Each value is stored as `<iv>.<ciphertext>`, both base64, with a fresh random
 * IV per write. The entry's key is bound to it as additional authenticated
 * data, so a ciphertext copied to a different key does not decrypt.
 *
 * TTLs are passed to the inner store unchanged, so it still enforces the Store
 * contract.
 *
 * An entry that cannot be decrypted is treated as missing, with a warning.
 * This covers a rotated key, a tampered entry, and plaintext written before
 * encryption was turned on. The caller then writes a new entry over it.
 */
export function createEncryptedStore<V>(
  inner: Store<string>,
  rawKey: Uint8Array<ArrayBuffer>,
): Store<V> {
  const cryptoKey = crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  async function decrypt(key: string, stored: string): Promise<V> {
    const parts = stored.split('.')
    if (parts.length !== 2) {
      throw new Error('not in <iv>.<ciphertext> form')
    }
    const [iv, ciphertext] = parts
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(iv), additionalData: encoder.encode(key) },
      await cryptoKey,
      fromBase64(ciphertext),
    )
    return JSON.parse(decoder.decode(plaintext)) as V
  }

  return {
    async get(key) {
      const stored = await inner.get(key)
      if (stored === undefined) {
        return undefined
      }
      try {
        return await decrypt(key, stored)
      } catch (err) {
        console.warn(
          `Could not decrypt stored value for key "${key}"; treating it as missing:`,
          err,
        )
        return undefined
      }
    },
    async set(key, value, options?: SetOptions) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(key) },
        await cryptoKey,
        encoder.encode(JSON.stringify(value)),
      )
      await inner.set(key, `${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`, options)
    },
    async delete(key) {
      await inner.delete(key)
    },
  }
}

// atob and btoa rather than Uint8Array.fromBase64, which not every runtime
// supports yet.
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function fromBase64(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}
