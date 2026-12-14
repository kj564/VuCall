// Rate limit fixed-window in-memory per isolate.
//
// Keterbatasan (disengaja untuk fondasi, didokumentasikan di README):
// state hidup di memori satu isolate Worker — tidak dibagi antar-isolate /
// antar-datacenter, dan hilang saat isolate di-recycle. Ini cukup untuk
// meredam brute-force kasar dari satu sumber, BUKAN pengganti rate limiting
// sungguhan (Cloudflare Rate Limiting rules / Turnstile) di produksi.

interface Bucket {
  count: number;
  windowStart: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000; // jaga memori isolate tetap kecil

/**
 * Catat satu hit untuk `key`. Return true bila masih di bawah limit,
 * false bila limit terlampaui dalam jendela berjalan.
 */
export function hitRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): boolean {
  const existing = buckets.get(key);
  if (!existing || now - existing.windowStart >= windowMs) {
    if (buckets.size >= MAX_BUCKETS) buckets.clear();
    buckets.set(key, { count: 1, windowStart: now });
    return true;
  }
  existing.count += 1;
  return existing.count <= limit;
}
