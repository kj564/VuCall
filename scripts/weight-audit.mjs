#!/usr/bin/env node
/**
 * Audit bobot static export VuCall.
 *
 * Fokus utama proyek: SUPER RINGAN + basis Rust. Script ini adalah pagar
 * anggarannya: ukur initial load browser modern (script nomodule tidak
 * dihitung karena browser modern tidak mengunduhnya), chunk lazy, WASM,
 * dan total deploy. Ikon/manifest dilaporkan terpisah karena browser
 * tidak mengunduh semua varian ikon pada initial load. Jalankan setelah `next build`:
 *
 *   node scripts/weight-audit.mjs [outDir] [--json] [--budget-initial-gzip=N]
 *
 * Exit 1 bila initial gzip melewati anggaran (default 150_000 byte).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { gzipSync } from 'node:zlib'

const args = process.argv.slice(2)
const json = args.includes('--json')
const budgetArg = args.find((arg) => arg.startsWith('--budget-initial-gzip='))
const budgetInitialGzip = budgetArg ? Number(budgetArg.split('=')[1]) : 150_000
const outDir = args.find((arg) => !arg.startsWith('--')) || 'out'

if (!existsSync(join(outDir, 'index.html'))) {
  console.error(`weight-audit: ${outDir}/index.html tidak ditemukan; build dulu.`)
  process.exit(2)
}

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

function measure(path) {
  const data = readFileSync(path)
  return { raw: data.length, gzip: gzipSync(data, { level: 9 }).length }
}

const files = walk(outDir).map((path) => ({
  path: relative(outDir, path),
  ...measure(path),
}))
const byPath = new Map(files.map((file) => [file.path, file]))

const html = readFileSync(join(outDir, 'index.html'), 'utf8')
const scriptTags = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)].map(
  (match) => ({ src: match[1], nomodule: /\bnomodule\b/i.test(match[0]) }),
)
const linkTags = [...html.matchAll(/<link\b[^>]*\bhref="([^"]+)"[^>]*>/g)].map(
  (match) => match[1],
)

function toRelative(ref) {
  let rel = ref.split('?')[0].replace(/^\//, '')
  // basePath GitHub Pages project site: /VuCall/_next/... -> _next/...
  if (!byPath.has(rel) && rel.includes('/')) rel = rel.slice(rel.indexOf('/') + 1)
  return rel
}

const initialPaths = new Set(['index.html'])
const nomodulePaths = new Set()
const iconPaths = new Set()
for (const tag of scriptTags) {
  const rel = toRelative(tag.src)
  if (!byPath.has(rel)) continue
  if (tag.nomodule) nomodulePaths.add(rel)
  else initialPaths.add(rel)
}
for (const href of linkTags) {
  const rel = toRelative(href)
  if (!byPath.has(rel)) continue
  if (rel.endsWith('.css')) initialPaths.add(rel)
  else if (/\.(svg|png|ico|webmanifest)$/.test(rel)) iconPaths.add(rel)
}

function sum(paths) {
  let raw = 0
  let gzip = 0
  for (const path of paths) {
    const file = byPath.get(path)
    if (!file) continue
    raw += file.raw
    gzip += file.gzip
  }
  return { raw, gzip, files: [...paths].sort() }
}

function sumExt(ext, exclude = new Set()) {
  return sum(files.filter((f) => f.path.endsWith(ext) && !exclude.has(f.path)).map((f) => f.path))
}

const initial = sum(initialPaths)
const initialJs = sum([...initialPaths].filter((path) => path.endsWith('.js')))
const initialCss = sum([...initialPaths].filter((path) => path.endsWith('.css')))
const lazyJs = sum(
  files
    .filter((f) => f.path.endsWith('.js') && !initialPaths.has(f.path) && !nomodulePaths.has(f.path))
    .map((f) => f.path),
)
const wasm = sumExt('.wasm')
const iconsAndManifest = sum(iconPaths)
const total = sum(files.map((f) => f.path))
const totalNoMaps = sum(files.filter((f) => !f.path.endsWith('.map')).map((f) => f.path))
const chunks = files
  .filter((f) => /\.(js|css|wasm)$/.test(f.path))
  .sort((a, b) => b.gzip - a.gzip)
  .map((f) => ({
    ...f,
    role: initialPaths.has(f.path)
      ? 'initial'
      : nomodulePaths.has(f.path)
        ? 'nomodule'
        : f.path.endsWith('.wasm')
          ? 'lazy-wasm'
          : 'lazy',
  }))

const report = {
  outDir,
  budgetInitialGzip,
  initial,
  initialJs,
  initialCss,
  lazyJs,
  wasm,
  iconsAndManifest,
  nomodule: sum(nomodulePaths),
  total,
  totalNoMaps,
  chunks,
  overBudgetBy: Math.max(0, initial.gzip - budgetInitialGzip),
}

if (json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const fmt = (n) => n.toLocaleString('id-ID')
  console.log(`VuCall weight audit — ${outDir}`)
  console.log(
    `Initial modern : ${fmt(initial.raw)} raw / ${fmt(initial.gzip)} gzip ` +
      `(anggaran ${fmt(budgetInitialGzip)} gzip${report.overBudgetBy ? `, LEWAT ${fmt(report.overBudgetBy)}` : ', OK'})`,
  )
  console.log(`  JS initial   : ${fmt(initialJs.raw)} raw / ${fmt(initialJs.gzip)} gzip`)
  console.log(`  CSS initial  : ${fmt(initialCss.raw)} raw / ${fmt(initialCss.gzip)} gzip`)
  console.log(`  JS lazy      : ${fmt(lazyJs.raw)} raw / ${fmt(lazyJs.gzip)} gzip`)
  console.log(`  WASM (lazy)  : ${fmt(wasm.raw)} raw / ${fmt(wasm.gzip)} gzip`)
  console.log(`  Ikon/manifest: ${fmt(iconsAndManifest.raw)} raw / ${fmt(iconsAndManifest.gzip)} gzip (tidak semua diunduh initial)`)
  console.log(`  nomodule     : ${fmt(report.nomodule.raw)} raw / ${fmt(report.nomodule.gzip)} gzip (browser modern tidak unduh)`)
  console.log(`Total deploy   : ${fmt(total.raw)} raw / ${fmt(total.gzip)} gzip; tanpa .map ${fmt(totalNoMaps.raw)} raw / ${fmt(totalNoMaps.gzip)} gzip`)
  console.log('\nChunk terbesar (gzip):')
  for (const chunk of chunks.slice(0, 20)) {
    console.log(
      `  ${chunk.role.padEnd(9)} ${fmt(chunk.raw).padStart(9)} raw ${fmt(chunk.gzip).padStart(8)} gzip  ${chunk.path}`,
    )
  }
}

process.exit(report.overBudgetBy > 0 ? 1 : 0)
