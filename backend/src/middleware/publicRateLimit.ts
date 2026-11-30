import { Request, RequestHandler } from 'express';

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

function clientAddress(req: Request) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/** Per-instance guard for public endpoints. Use edge/WAF limits as well when horizontally scaled. */
export function publicRateLimit(options: { windowMs: number; max: number; name: string }): RequestHandler {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${options.name}:${clientAddress(req)}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    if (buckets.size > 20_000) {
      for (const [entryKey, entry] of buckets) {
        if (entry.resetAt <= now) buckets.delete(entryKey);
      }
      while (buckets.size > 20_000) {
        const oldestKey = buckets.keys().next().value;
        if (!oldestKey) break;
        buckets.delete(oldestKey);
      }
    }

    res.setHeader('RateLimit-Limit', String(options.max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, options.max - bucket.count)));
    res.setHeader('RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > options.max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({ message: 'Too many requests. Please wait before trying again.' });
    }
    return next();
  };
}

export const publicReadLimit = publicRateLimit({ name: 'public-read', windowMs: 60_000, max: 120 });
export const publicLookupLimit = publicRateLimit({ name: 'public-lookup', windowMs: 60_000, max: 120 });
export const publicSubmissionLimit = publicRateLimit({ name: 'public-submit', windowMs: 60_000, max: 120 });
export const publicRegistrationLimit = publicRateLimit({ name: 'public-pre-registration', windowMs: 60_000, max: 30 });
export const publicCheckInLimit = publicRateLimit({ name: 'public-check-in', windowMs: 60_000, max: 180 });
export const publicFeedbackLimit = publicRateLimit({ name: 'public-feedback', windowMs: 60_000, max: 60 });
