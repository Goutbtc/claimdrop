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

  // Resolve the storage key for `key`, applying the spray defence. The old
  // shared overflow bucket was itself a DoS: once spray filled the map, every
  // NEW legitimate key shared one bucket and was locked out after `limit`
  // collective hits. Instead, when full we evict the least-valuable entry
  // among the oldest keys: fewest fresh hits, never a bucket currently AT the
  // limit (evicting a blocked bucket would reset a victim's guessing limit or
  // the global cap). Spray keys (1 hit each) are exactly what gets evicted, so
  // a new legitimate key gets its own bucket. Only if every scanned oldest
  // bucket is blocked do new keys share a sharded overflow bucket.
  _storageKey(key, t, { evict = true } = {}) {
    const hashed = hashKey(key);
    if (this.hits.has(hashed)) return hashed;
    if (this.hits.size >= this.maxKeys) {
      this._sweep(t);
      if (this.hits.has(hashed)) return hashed;
      if (this.hits.size >= this.maxKeys) {
        let candidate = null;
        let candidateHits = Infinity;
        let scanned = 0;
        for (const [k, arr] of this.hits) {
          if (++scanned > 256) break; // bounded scan: spray must not cost O(n) each
          const fresh = this._fresh(arr, t).length;
          if (fresh >= this.limit) continue; // blocked bucket: never evict
          if (fresh < candidateHits) { candidate = k; candidateHits = fresh; }
          if (candidateHits <= 1) break; // can't do better than a 1-hit spray key
        }
        if (candidate !== null && evict) {
          this.hits.delete(candidate);
          return hashed;
        }
        if (candidate !== null && !evict) return hashed; // peek: would get own bucket
        // All oldest buckets blocked: shard overflow by key hash so one
        // sprayed shard does not lock out every new key.
        const shard = parseInt(hashed.slice(0, 2), 16) % 64;
        return hashKey(`__overflow__:${shard}`);
      }
    }
    return hashed;
  }

  // Would check(key) be allowed right now? Does not consume an attempt.
  peek(key) {
    const t = this.now();
    const arr = this._fresh(this.hits.get(this._storageKey(key, t, { evict: false })), t);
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
