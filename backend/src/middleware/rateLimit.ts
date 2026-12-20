import type { MiddlewareHandler } from 'hono';

type Bucket = { count: number; resetAt: number };
const MAX_KEYS = 2000;

/** Best-effort per-isolate sliding-window rate limiter.
 * Pair with Cloudflare Dashboard WAF Rate Limiting rules for global enforcement. */
export function rateLimit(limit: number, windowMs: number, prefix: string): MiddlewareHandler {
  const buckets = new Map<string, Bucket>();
  return async (c, next) => {
    const ip = c.req.header('CF-Connecting-IP') ?? 'local';
    const key = `${prefix}:${ip}`;
    const now = Date.now();
    if (buckets.size > MAX_KEYS) {
      for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
    }
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return c.json({ error: 'Too many requests' }, 429);
    }
    await next();
  };
}
