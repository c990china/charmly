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

// Read the response body, aborting as soon as the byte limit is exceeded
async function readBodyWithLimit(res) {
  if (!res.body) return null;

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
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
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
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

  // Fetch with a finite timeout
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(imageUrl, {
      headers: {
        'User-Agent': 'Charmly/1.0 (+https://github.com/amrelmahdy001/Charmly)',
        Accept: 'image/*',
      },
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timeoutId);
    return null;
  }

  try {
    if (!res.ok) return null;

    // Validate content-type
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const mime = contentType.split(';')[0].trim();
    if (!ALLOWED_TYPES.includes(mime)) return null;

    // Early rejection on declared size
    const declaredLength = parseContentLength(res.headers.get('content-length'));
    if (declaredLength !== null && declaredLength > MAX_IMAGE_BYTES) return null;

    // Read body incrementally, enforcing the limit while consuming
    const bytes = await readBodyWithLimit(res);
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
  } finally {
    clearTimeout(timeoutId);
  }
}
