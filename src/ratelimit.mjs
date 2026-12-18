// Sliding-window rate limiter (in-memory; resets on restart — documented limit).
export class RateLimiter {
  constructor({ limit = 10, windowMs = 10 * 60_000, maxKeys = 10_000, now = () => Date.now() } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.now = now;
    this.hits = new Map(); // key -> number[] timestamps
  }
  // Consumes one attempt. Returns {ok, remaining, retryAfterSeconds}.
  check(key) {
    const t = this.now();
    const cutoff = t - this.windowMs;
    let arr = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (arr.length >= this.limit) {
      this.hits.set(key, arr);
      const retryAfterSeconds = Math.max(1, Math.ceil((arr[0] + this.windowMs - t) / 1000));
      return { ok: false, remaining: 0, retryAfterSeconds };
    }
    arr.push(t);
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) {
      // Evict oldest-inserted key to bound memory under key-spraying.
      this.hits.delete(this.hits.keys().next().value);
    }
    this.hits.set(key, arr);
    return { ok: true, remaining: this.limit - arr.length, retryAfterSeconds: 0 };
  }
}
