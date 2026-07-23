// Per-IP token bucket guarding `create`. A 6-digit pairing code is only a
// 1M-key space, so without this an attacker can mint codes (or enumerate
// them) as fast as the network allows.

export class TokenBucketLimiter {
  #buckets = new Map();

  /**
   * @param {number} capacity   burst size
   * @param {number} refillPerSec  sustained rate
   */
  constructor(capacity, refillPerSec) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
  }

  tryConsume(key) {
    const now = Date.now();
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefill: now };
      this.#buckets.set(key, bucket);
    }

    const elapsedSec = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSec);
    bucket.lastRefill = now;

    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  // Stops unbounded growth from one-off IPs.
  sweep(maxAgeMs) {
    const now = Date.now();
    for (const [key, bucket] of this.#buckets) {
      if (now - bucket.lastRefill > maxAgeMs) this.#buckets.delete(key);
    }
  }
}
