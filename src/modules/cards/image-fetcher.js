// ============================================================
// Image fetcher for the card module
// ============================================================

// Limits
const MAX_IMAGE_BYTES = 200 * 1024; // 200 KB
const FETCH_TIMEOUT_MS = 5000;

// Allowed MIME types
const ALLOWED_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
];

// ============================================================
// Internals
// ============================================================

// Parse a Content-Length header, returning null when absent or invalid
function parseContentLength(header) {
  if (!header) return null;
  const value = Number(header);
  if (!Number.isFinite(value) || value < 0) return null;
  return value;
}

// Cancel a reader without throwing
async function cancelReader(reader) {
  try {
    await reader.cancel();
  } catch {
    // Ignore cancellation failures
  }
}

// Read one chunk, but never wait longer than the signal allows.
// On abort the reader is cancelled and the read settles immediately, so a
// remote server that keeps the body open can no longer pin the request.
function readWithAbort(reader, signal) {
  if (!signal) return reader.read();
  if (signal.aborted) {
    reader.cancel().catch(() => {});
    return Promise.resolve({ done: true, aborted: true });
  }

  return new Promise((resolve) => {
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      reader.cancel().catch(() => {});
      resolve({ done: true, aborted: true });
    };

    signal.addEventListener('abort', onAbort, { once: true });

    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ done: true, failed: true });
      },
    );
  });
}

// Read the response body, aborting as soon as the byte limit is exceeded or
// the request signal aborts
async function readBodyWithLimit(res, signal) {
  if (!res.body) return null;

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const chunk = await readWithAbort(reader, signal);
      if (chunk.aborted) return null;
      if (chunk.failed) {
        await cancelReader(reader);
        return null;
      }
      if (chunk.done) break;

      const value = chunk.value;
      if (!value || value.byteLength === 0) continue;

      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await cancelReader(reader);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await cancelReader(reader);
    return null;
  }

  if (total === 0) return null;

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const value of chunks) {
    bytes.set(value, offset);
    offset += value.byteLength;
  }
  return bytes;
}

// ============================================================
// Public API
// ============================================================

// Fetch remote image as data URI
export async function fetchImageAsDataUri(imageUrl) {
  // Validate URL
  let parsed;
  try {
    parsed = new URL(imageUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  // The budget covers both the request and the body read; it is only cleared
  // once the whole operation is finished, so a stalled body cannot outlive it.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(imageUrl, {
      headers: {
        'User-Agent': 'Charmly/1.0 (+https://github.com/amrelmahdy001/Charmly)',
        Accept: 'image/*',
      },
      signal: controller.signal,
    });

    if (!res.ok) return null;

    // Validate content-type
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const mime = contentType.split(';')[0].trim();
    if (!ALLOWED_TYPES.includes(mime)) return null;

    // Early rejection on declared size
    const declaredLength = parseContentLength(res.headers.get('content-length'));
    if (declaredLength !== null && declaredLength > MAX_IMAGE_BYTES) return null;

    // Read body incrementally, enforcing the limit while consuming
    const bytes = await readBodyWithLimit(res, controller.signal);
    if (!bytes || bytes.byteLength === 0) return null;

    // Convert to base64 (chunked)
    let binary = '';
    const CHUNK_SIZE = 8192;
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const chunk = bytes.subarray(i, i + CHUNK_SIZE);
      binary += String.fromCharCode.apply(null, chunk);
    }

    let base64;
    try {
      base64 = btoa(binary);
    } catch {
      return null;
    }

    return `data:${mime};base64,${base64}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}
