// Shared guard for the paid-LLM API routes: per-IP rate limit plus input
// validation. Buckets live in memory, so they are per server instance.
const RATE_LIMIT_MAX_REQUESTS = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_BUCKETS_BEFORE_SWEEP = 10_000;

export const MAX_SENTENCE_CHARS = 500;
// 500 chars at a worst-case 6 bytes each (4-byte UTF-8 or \uXXXX escape) is
// 3000 bytes, plus the JSON envelope; 4096 cannot reject an allowed body.
const MAX_BODY_BYTES = 4096;

// Tones offered by components/ToneSelector.tsx ('casual' is the page default).
const ALLOWED_VIBES: Record<string, true> = {
  professional: true,
  conversational: true,
  humorous: true,
  empathic: true,
  academic: true,
  simple: true,
  creative: true,
  casual: true,
};

const buckets = new Map<string, { count: number; resetAt: number }>();

export class ValidationError extends Error {}

function clientIp(req: Request): string {
  // x-real-ip is set by the platform (Vercel overwrites client values);
  // x-forwarded-for's first entry is client-controlled, so ignore it.
  return req.headers.get('x-real-ip')?.trim() || 'unknown';
}

/** 403 unless the call comes from this app's own pages; browsers always send Origin on POST. */
export function checkSameOrigin(req: Request): Response | null {
  // req.url always says localhost under `next start`, so prefer Host.
  const host = req.headers.get('host') ?? new URL(req.url).host;
  try {
    if (new URL(req.headers.get('origin') ?? '').host === host) return null;
  } catch {
    // Missing or malformed Origin: refuse below.
  }
  return new Response('Forbidden', { status: 403 });
}

/** 429 response when the caller IP is over budget, else null. */
export function checkRateLimit(req: Request): Response | null {
  const now = Date.now();
  const ip = clientIp(req);
  const bucket = buckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    if (bucket) {
      // Renewal: delete then set so the bucket moves to the back.
      buckets.delete(ip);
    } else {
      // New key at the cap: evict from the front. Insertion order is
      // expiry order (one shared window), so expired entries go first,
      // then the oldest if still at the cap. O(1) amortised, no scan.
      while (buckets.size >= MAX_BUCKETS_BEFORE_SWEEP) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = buckets.get(oldestKey);
        buckets.delete(oldestKey);
        if (oldest && now < oldest.resetAt) break;
      }
    }
    buckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return null;
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return new Response('Too many requests, please try again later', {
      status: 429,
      headers: { 'Retry-After': String(retryAfter) },
    });
  }
  return null;
}

/**
 * Read and JSON-parse the request body, stopping as soon as it exceeds
 * maxBytes. Returns 413 when over the cap (without reading the rest) and
 * 400 for malformed JSON, matching the errors req.json() used to produce.
 */
export async function readJsonBody(
  req: Request,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<{ body: unknown } | { error: Response }> {
  const reader = req.body?.getReader();
  if (!reader) {
    return { error: new Response('Invalid request body', { status: 400 }) };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return {
        error: new Response('Payload too large', { status: 413 }),
      };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { body: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { error: new Response('Invalid request body', { status: 400 }) };
  }
}

/** Throw ValidationError unless the sentence is a non-empty string within the cap. */
export function assertSentence(sentence: unknown): string {
  if (typeof sentence !== 'string' || !sentence.trim()) {
    throw new ValidationError('No sentence in the request');
  }
  if (sentence.length > MAX_SENTENCE_CHARS) {
    throw new ValidationError(`Sentence must be at most ${MAX_SENTENCE_CHARS} characters`);
  }
  return sentence.trim();
}

/** Throw ValidationError unless the vibe is one the UI offers. */
export function assertVibe(vibe: unknown): string {
  if (typeof vibe !== 'string' || ALLOWED_VIBES[vibe.toLowerCase()] !== true) {
    throw new ValidationError('Invalid vibe');
  }
  return vibe;
}
/**
 * Map a caught handler error to a safe client response: 400 for client
 * mistakes, generic 500 for upstream failures (logged server-side).
 */
export function toErrorResponse(error: unknown, logPrefix: string): Response {
  if (error instanceof ValidationError) {
    return new Response(error.message, { status: 400 });
  }
  if (error instanceof SyntaxError) {
    return new Response('Invalid request body', { status: 400 });
  }
  console.error(logPrefix, error);
  return new Response('Internal server error', { status: 500 });
}
