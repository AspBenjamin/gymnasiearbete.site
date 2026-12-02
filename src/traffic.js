import { performance } from 'node:perf_hooks';

function bucket(rate, burst, now) {
  return { rate, burst, tokens: burst, updated: now, active: 0 };
}

function refill(bucket, now) {
  const elapsed = now - bucket.updated;
  bucket.tokens = Math.min(bucket.burst, bucket.tokens + elapsed * bucket.rate / 1000);
  bucket.updated = now;
}

export function trafficGuard({ rate, burst, globalRate, globalBurst, maxActive, maxPerIp }) {
  const clients = new Map();
  const globalBucket = bucket(globalRate, globalBurst, performance.now());
  const maxClients = 8192;
  // Låt saldot hinna fyllas på innan klienten rensas bort.
  const idleMs = Math.max(120_000, 1000 * burst / rate);

  function sweep(now) {
    for (const [ip, client] of clients) {
      if (!client.active && now - client.updated >= idleMs) clients.delete(ip);
    }
  }

  const timer = setInterval(() => sweep(performance.now()), 30_000);
  timer.unref();

  return {
    admit(ip, response) {
      const now = performance.now();
      if (globalBucket.active >= maxActive) return 503;
      refill(globalBucket, now);
      if (globalBucket.tokens < 1) return 429;

      let client = clients.get(ip);
      if (!client) {
        if (clients.size >= maxClients) return 503;
        client = bucket(rate, burst, now);
        clients.set(ip, client);
      }
      if (client.active >= maxPerIp) return 429;
      refill(client, now);
      if (client.tokens < 1) return 429;

      // Ett godkänt anrop drar en token från både klientens och det gemensamma saldot.
      client.tokens--;
      globalBucket.tokens--;
      client.active++;
      globalBucket.active++;
      response.once('close', () => {
        client.active--;
        globalBucket.active--;
      });
      return 0;
    },
    get active() { return globalBucket.active; }
  };
}
