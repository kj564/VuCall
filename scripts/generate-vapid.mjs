#!/usr/bin/env node
/**
 * Generate pasangan kunci VAPID P-256 untuk Web Push VuCall.
 *
 * Output private key adalah SECRET: pasang sebagai Worker secret
 * (`npx wrangler secret put VAPID_PRIVATE_KEY`), jangan commit, jangan
 * tempel ke chat/log. Public key + subject dipasang sebagai Worker vars.
 */
import { generateKeyPairSync } from 'node:crypto'

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const publicJwk = publicKey.export({ format: 'jwk' })
const privateJwk = privateKey.export({ format: 'jwk' })

function b64urlToBytes(value) {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}
function bytesToB64url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

const x = b64urlToBytes(publicJwk.x)
const y = b64urlToBytes(publicJwk.y)
const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y])

console.log('VAPID_PUBLIC_KEY=' + bytesToB64url(uncompressed))
console.log('VAPID_SUBJECT=mailto:operator@example.com')
console.log('VAPID_PRIVATE_KEY=' + privateJwk.d)
console.error('\nPERINGATAN: VAPID_PRIVATE_KEY di atas adalah secret. Pasang via wrangler secret put, jangan commit.')
