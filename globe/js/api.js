// Open-Meteo client with a priority queue that respects the free-tier budget
// (600 location-calls per minute). The API reports the remaining budget in
// X-RateLimit-* headers, which it exposes to browsers via CORS.

import { buildUrl } from './grid.js';

export class ApiClient {
  constructor({ maxConcurrent = 2, onStatus = () => {} } = {}) {
    this.queue = [];
    this.running = 0;
    this.inflightCost = 0;
    this.maxConcurrent = maxConcurrent;
    this.remaining = 600;
    this.resetAt = 0; // ms epoch
    this.waitTimer = null;
    this.onStatus = onStatus;
    this.lastError = null;
  }

  /**
   * Queue a request for a list of points. Higher priority runs first.
   * `stillWanted()` is checked when the job reaches the front of the queue, so
   * stale requests (e.g. for an area the user panned away from) are skipped.
   * Resolves with an array of location objects (same order as the points),
   * or null if the job was dropped.
   */
  request(lats, lons, { priority = 0, stillWanted = () => true, ...opts } = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ lats, lons, opts, priority, stillWanted, resolve, reject, seq: ApiClient.seq++ });
      this.pump();
    });
  }

  get pending() {
    return this.queue.length + this.running;
  }

  status() {
    return {
      queued: this.queue.length,
      running: this.running,
      remaining: this.remaining,
      waitingUntil: this.waitTimer ? this.resetAt : 0,
      error: this.lastError,
    };
  }

  pump() {
    this.queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    while (this.running < this.maxConcurrent && this.queue.length) {
      const job = this.queue[0];
      if (!job.stillWanted()) {
        this.queue.shift();
        job.resolve(null);
        continue;
      }
      const cost = job.lats.length;
      const now = Date.now();
      if (now > this.resetAt) this.remaining = Math.max(this.remaining, 600);
      if (this.remaining - this.inflightCost < cost && now < this.resetAt) {
        if (!this.waitTimer) {
          this.waitTimer = setTimeout(() => {
            this.waitTimer = null;
            this.remaining = 600;
            this.pump();
          }, this.resetAt - now + 1000);
        }
        break;
      }
      this.queue.shift();
      this.run(job, cost);
    }
    this.onStatus(this.status());
  }

  async run(job, cost) {
    this.running++;
    this.inflightCost += cost;
    try {
      const res = await fetch(buildUrl(job.lats, job.lons, job.opts));
      this.readBudget(res);
      if (res.status === 429) {
        // put it back and wait for the window to reset
        if (!(this.resetAt > Date.now())) this.resetAt = Date.now() + 60_000;
        this.remaining = 0;
        this.lastError = 'Open-Meteo rate limit reached — waiting for the next minute';
        this.queue.unshift(job);
        return;
      }
      const body = await res.json();
      if (!res.ok || body.error) throw new Error(body.reason || `HTTP ${res.status}`);
      this.lastError = null;
      job.resolve(Array.isArray(body) ? body : [body]);
    } catch (err) {
      // A request refused for rate limiting can arrive without CORS headers and
      // surface as a bare network error; retry those after the window resets.
      job.tries = (job.tries || 0) + 1;
      if (err instanceof TypeError && job.tries <= 3) {
        if (!(this.resetAt > Date.now())) this.resetAt = Date.now() + 30_000;
        this.remaining = 0;
        this.lastError = 'Network or rate-limit error — retrying shortly';
        this.queue.unshift(job);
      } else {
        this.lastError = err.message;
        job.reject(err);
      }
    } finally {
      this.running--;
      this.inflightCost -= cost;
      this.pump();
    }
  }

  readBudget(res) {
    const rem = Number(res.headers.get('x-ratelimit-remaining'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (Number.isFinite(rem) && res.headers.get('x-ratelimit-remaining') !== null) this.remaining = rem;
    if (Number.isFinite(reset) && reset > 0) this.resetAt = reset * 1000;
  }
}
ApiClient.seq = 0;

/** Search places with the Open-Meteo geocoding API. */
export async function geocode(name, count = 7) {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=${count}&language=en&format=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Geocoding failed (${res.status})`);
  const json = await res.json();
  return json.results || [];
}
