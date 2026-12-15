// Service worker unit tests: push payload sanitization, notification click
// routing (never navigate away from an active call), update flow.
// Run: node tests/sw.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const listeners = {}
const notifications = []
let skipWaitingCalls = 0
const clientsList = []
const cacheStore = new Map()

const self = {
  location: { origin: 'https://kj564.github.io' },
  registration: {
    scope: 'https://kj564.github.io/VuCall/',
    showNotification: async (title, options) => notifications.push({ title, options }),
    pushManager: { subscribe: async () => ({}) },
  },
  clients: {
    claim: async () => {},
    matchAll: async () => clientsList,
    openWindow: async (url) => ({ url, opened: true }),
  },
  addEventListener: (type, fn) => { listeners[type] = fn },
  skipWaiting: () => { skipWaitingCalls++ },
}
const sandbox = {
  self,
  console,
  URL,
  Date,
  Response,
  fetch: async () => { throw new Error('offline') },
  caches: {
    open: async () => ({
      addAll: async () => {},
      put: async (key, value) => cacheStore.set(String(key), value),
      match: async () => undefined,
    }),
    keys: async () => [...cacheStore.keys()],
    delete: async (key) => cacheStore.delete(key),
    match: async () => undefined,
  },
}
vm.createContext(sandbox)
vm.runInContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), sandbox)

let assertions = 0
const check = (fn) => { assertions++; fn() }
const event = (extra = {}) => ({
  ...extra,
  waitUntil(promise) { this.promise = promise },
})

// Install must NOT skipWaiting (update waits for user consent).
listeners.install(event())
check(() => assert.equal(skipWaitingCalls, 0))
listeners.message({ data: { type: 'SKIP_WAITING' } })
check(() => assert.equal(skipWaitingCalls, 1))

// Push with hostile external URL is clamped into app scope.
let ev = event({ data: { json: () => ({ kind: 'call', title: 'Panggilan masuk', body: 'x'.repeat(300), url: 'https://evil.example/phish' }) } })
listeners.push(ev)
await ev.promise
check(() => assert.equal(notifications.at(-1).options.data.url, 'https://kj564.github.io/VuCall/'))
check(() => assert.equal(notifications.at(-1).options.body.length, 160))
check(() => assert.equal(notifications.at(-1).options.requireInteraction, true))

// Push with in-scope relative URL keeps it.
ev = event({ data: { json: () => ({ kind: 'message', title: 'VuCall', body: 'Pesan baru', url: './?chat=abc' }) } })
listeners.push(ev)
await ev.promise
check(() => assert.equal(notifications.at(-1).options.data.url, 'https://kj564.github.io/VuCall/?chat=abc'))

// Click while in a call: focus only, never navigate away.
let navigated = null
let focused = false
clientsList.length = 0
clientsList.push({
  url: 'https://kj564.github.io/VuCall/?room=pair:x',
  focus: async () => { focused = true },
  navigate: async (url) => { navigated = url },
})
ev = event({ notification: { close() {}, data: { url: './?chat=abc' } } })
listeners.notificationclick(ev)
await ev.promise
check(() => assert.equal(focused, true))
check(() => assert.equal(navigated, null))

// Click outside a call navigates the existing window.
clientsList[0].url = 'https://kj564.github.io/VuCall/'
focused = false
ev = event({ notification: { close() {}, data: { url: './?tab=calls' } } })
listeners.notificationclick(ev)
await ev.promise
check(() => assert.equal(navigated, 'https://kj564.github.io/VuCall/?tab=calls'))
check(() => assert.equal(focused, true))

console.log(`sw: ${assertions} assertions passed`)
