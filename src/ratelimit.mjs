// Sliding-window rate limiter (in-memory; resets on restart — documented limit).
import crypto from "node:crypto";

// Keys are hashed before storage: callers build keys from untrusted input
// (IPs, campaign/recipient ids), and a multi-KB key must not become a
// multi-KB Map entry retained for the whole window.
function hashKey(key) {
  return crypto.createHash("sha256").update(String(key), "utf8").digest("hex");
}

export class RateLimiter {
  constructor({ limit = 10, windowMs = 10 * 60_000, maxKeys = 10_000, now = () => Date.now() } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.now = now;
    this.hits = new Map(); // sha256(key) -> number[] timestamps
    this._lastSweep = 0;
  }

  _fresh(arr, t) {
    const cutoff = t - this.windowMs;
    return (arr ?? []).filter((ts) => ts > cutoff);
  }

  // Drop keys whose hits have all aged out. Throttled: under a key spray this
  // runs at most once per sweep interval, not once per sprayed key.
  _sweep(t) {
    const interval = Math.min(this.windowMs / 4, 60_000);
    if (t - this._lastSweep < interval) return;
    this._lastSweep = t;
    for (const [k, arr] of this.hits) {
      const fresh = this._fresh(arr, t);
      if (fresh.length) this.hits.set(k, fresh);
      else this.hits.delete(k);
    }
  }

  // Resolve the storage key for `key`, applying the spray defence: when the
  // map is full of still-active keys we never evict one (eviction would reset
  // a victim's limit — e.g. a guessing bucket or the global cap). New keys
  // instead share one overflow bucket, so sprayed keys collectively hit the
  // limit while established keys keep theirs.
  _storageKey(key, t) {
    const hashed = hashKey(key);
    if (this.hits.has(hashed)) return hashed;
    if (this.hits.size >= this.maxKeys) {
      this._sweep(t);
      if (this.hits.size >= this.maxKeys && !this.hits.has(hashed)) {
        return hashKey("__overflow__");
      }
    }
    return hashed;
  }

  // Would check(key) be allowed right now? Does not consume an attempt.
  peek(key) {
    const t = this.now();
    const arr = this._fresh(this.hits.get(this._storageKey(key, t)), t);
    if (arr.length >= this.limit) {
      return { ok: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((arr[0] + this.windowMs - t) / 1000)) };
    }
    return { ok: true, remaining: this.limit - arr.length, retryAfterSeconds: 0 };
  }

  // Consumes one attempt. Returns {ok, remaining, retryAfterSeconds}.
  check(key) {
    const t = this.now();
    const storageKey = this._storageKey(key, t);
    const arr = this._fresh(this.hits.get(storageKey), t);
    if (arr.length >= this.limit) {
      this.hits.set(storageKey, arr);
      const retryAfterSeconds = Math.max(1, Math.ceil((arr[0] + this.windowMs - t) / 1000));
      return { ok: false, remaining: 0, retryAfterSeconds };
    }
    arr.push(t);
    this.hits.set(storageKey, arr);
    return { ok: true, remaining: this.limit - arr.length, retryAfterSeconds: 0 };
  }
}
