const MAX_PEERS = 10_000;

function createRequestRateLimit({ enabled, requests, windowMs, now = () => performance.now() }) {
  const peers = new Map();
  let lastWindowMs;

  // Returns seconds to retry, or 0 when admitted.
  return function retryAfter(address) {
    if (!enabled()) {
      peers.clear();
      return 0;
    }

    const period = windowMs();
    if (period !== lastWindowMs) {
      peers.clear();
      lastWindowMs = period;
    }
    const current = now();
    for (const [peer, bucket] of peers) {
      if (bucket.expires > current) break;
      peers.delete(peer);
    }

    const peer = String(address || "unknown").replace(/^::ffff:/i, "");
    const currentBucket = peers.get(peer);
    if (currentBucket) {
      if (currentBucket.count >= requests()) return Math.ceil((currentBucket.expires - current) / 1000);
      currentBucket.count++;
    } else {
      if (peers.size >= MAX_PEERS) {
        return Math.ceil((peers.values().next().value.expires - current) / 1000);
      }
      peers.set(peer, { count: 1, expires: current + period });
    }
    return 0;
  };
}

module.exports = { createRequestRateLimit };
