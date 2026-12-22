const MAX_BUCKETS = 10_000;
const CLEANUP_INTERVAL_MS = 60_000;

const bucketStores = new Set();

function pruneStore(buckets, windowMs, now) {
  for (const [key, entry] of buckets) {
    const active = entry.timestamps.filter((t) => now - t < windowMs);
    if (active.length === 0) {
      buckets.delete(key);
    } else {
      entry.timestamps = active;
    }
  }
}

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const store of bucketStores) {
    pruneStore(store.buckets, store.windowMs, now);
  }
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref?.();

export function rateLimit({ windowMs = 60_000, max = 3, keyPrefix = '' } = {}) {
  const buckets = new Map();
  bucketStores.add({ buckets, windowMs });

  return (req, res, next) => {
    // Never trust client-supplied body/query userId for rate-limit keys.
    const actor = req.userId ? `u:${req.userId}` : `ip:${req.ip || 'unknown'}`;
    const routeKey = keyPrefix || `${req.baseUrl}${req.route?.path || req.path}`;
    const key = `${actor}:${routeKey}`;
    const now = Date.now();

    if (buckets.size >= MAX_BUCKETS && !buckets.has(key)) {
      pruneStore(buckets, windowMs, now);
      if (buckets.size >= MAX_BUCKETS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
    }

    const existing = buckets.get(key);
    const active = existing ? existing.timestamps.filter((t) => now - t < windowMs) : [];

    if (active.length >= max) {
      return res.status(429).json({ message: 'Too many requests. Please try again shortly.' });
    }

    active.push(now);
    buckets.set(key, { timestamps: active });
    next();
  };
}
