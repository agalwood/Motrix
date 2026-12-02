import { createDecipheriv } from 'node:crypto'
import { admitHttpSource } from '@core/task/source-admission'
import { cancelResponseBody, fetchSource } from './fetch-source'
import {
  admitMediaRequest,
  type MediaRequestPolicy,
} from './media-request-policy'

interface KeyRequestContext {
  headers?: Record<string, string>
  policy?: MediaRequestPolicy
}

export class SegmentDecryptor {
  private keyCache: Map<string, Promise<Uint8Array>>
  private readonly scopedKeyCaches = new WeakMap<
    MediaRequestPolicy,
    Map<string, Promise<Uint8Array>>
  >()

  private defaultFetchKey: (
    uri: string,
    context?: KeyRequestContext
  ) => Promise<Uint8Array>

  constructor(
    fetchKey?: (uri: string, context?: KeyRequestContext) => Promise<Uint8Array>
  ) {
    this.keyCache = new Map()

    if (fetchKey) {
      this.defaultFetchKey = fetchKey
    } else {
      this.defaultFetchKey = async (
        uri: string,
        context?: KeyRequestContext
      ) => {
        // Plugin input không cho phép redirect ngoài host policy đã kiểm tra.
        const response = context?.policy
          ? await fetch(admitMediaRequest(uri, context.policy), {
              headers: context.headers,
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000),
            })
          : await fetchSource(uri, { headers: context?.headers })
        if (!response.ok) {
          await cancelResponseBody(response)
          throw new Error(`Key request failed: HTTP ${response.status}`)
        }
        const reader = response.body?.getReader()
        if (!reader) throw new Error('Key must be 16 bytes')
        const key = new Uint8Array(16)
        let size = 0
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (size + value.byteLength > key.length)
              throw new Error('Key must be 16 bytes')
            key.set(value, size)
            size += value.byteLength
          }
          if (size !== key.length) throw new Error('Key must be 16 bytes')
          return key
        } finally {
          await reader.cancel().catch(() => undefined)
          reader.releaseLock()
        }
      }
    }
  }

  decrypt(ciphertext: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
    // Validate key and IV lengths
    if (key.length !== 16) {
      throw new Error(`Key must be 16 bytes, got ${key.length}`)
    }
    if (iv.length !== 16) {
      throw new Error(`IV must be 16 bytes, got ${iv.length}`)
    }

    // Convert Uint8Array to Buffer for crypto operations
    const keyBuffer = Buffer.from(key)
    const ivBuffer = Buffer.from(iv)
    const ciphertextBuffer = Buffer.from(ciphertext)

    // Try with PKCS7 auto-padding first
    try {
      const decipher = createDecipheriv('aes-128-cbc', keyBuffer, ivBuffer)
      const plaintext = Buffer.concat([
        decipher.update(ciphertextBuffer),
        decipher.final(),
      ])
      return new Uint8Array(plaintext)
    } catch (err) {
      // Only fall back if error is PKCS7-padding related
      const msg = err instanceof Error ? err.message.toLowerCase() : ''
      const isPaddingError =
        msg.includes('bad decrypt') || msg.includes('final block')
      if (!isPaddingError) {
        throw err
      }

      // PKCS7 padding error, retry with no auto-padding
      const decipher = createDecipheriv('aes-128-cbc', keyBuffer, ivBuffer)
      decipher.setAutoPadding(false)
      const plaintext = Buffer.concat([
        decipher.update(ciphertextBuffer),
        decipher.final(),
      ])
      return new Uint8Array(plaintext)
    }
  }

  async getKey(
    uri: string,
    headers?: Record<string, string>,
    policy?: MediaRequestPolicy
  ): Promise<Uint8Array> {
    uri = admitHttpSource(uri)
    if (policy) uri = admitMediaRequest(uri, policy)
    let cache = this.keyCache
    if (policy) {
      let scoped = this.scopedKeyCaches.get(policy)
      if (!scoped) {
        scoped = new Map()
        this.scopedKeyCaches.set(policy, scoped)
      }
      cache = scoped
    }
    const cacheKey = headers
      ? JSON.stringify([
          uri,
          Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)),
        ])
      : uri
    // Return cached promise if available (concurrent-safe)
    const cached = cache.get(cacheKey)
    if (cached) {
      return cached
    }

    // Store the promise immediately to handle concurrent calls
    const keyPromise =
      headers || policy
        ? this.defaultFetchKey(uri, { headers, policy })
        : this.defaultFetchKey(uri)
    cache.set(cacheKey, keyPromise)
    void keyPromise.catch(() => {
      if (cache.get(cacheKey) === keyPromise) cache.delete(cacheKey)
    })

    return keyPromise
  }
}
