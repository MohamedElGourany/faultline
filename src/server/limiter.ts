/** Lets through a number of events per minute, also in bursts, and refills steadily. */
export class RateLimiter {
  readonly #buckets = new Map<number, { left: number; at: number }>();

  /** Returns 0 if the event may pass, and otherwise the seconds to wait. */
  take(project: number, perMinute: number, now = Date.now()): number {
    let bucket = this.#buckets.get(project);
    if (!bucket) this.#buckets.set(project, (bucket = { left: perMinute, at: now }));
    bucket.left = Math.min(perMinute, bucket.left + ((now - bucket.at) / 60_000) * perMinute);
    bucket.at = now;
    if (bucket.left >= 1) {
      bucket.left--;
      return 0;
    }
    // Long enough for a tenth of the bucket, so that the SDK does not come back for a single event.
    return Math.min(60, Math.max(1, Math.ceil((Math.max(1, perMinute / 10) / perMinute) * 60)));
  }
}
