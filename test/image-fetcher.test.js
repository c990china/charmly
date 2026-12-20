import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchImageAsDataUri } from '../src/modules/cards/image-fetcher.js';

const LIMIT = 200 * 1024;

function restoreFetch(original) {
  globalThis.fetch = original;
}

function mockFetch(t, response) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response;
  t.after(() => restoreFetch(original));
}

function streamedResponse(chunks, headers) {
  let index = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]);
      index += 1;
    },
  }, { highWaterMark: 1 }), { status: 200, headers });
}

test('rejects a valid png as a data URI', async (t) => {
  const body = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  mockFetch(t, new Response(body, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));

  const result = await fetchImageAsDataUri('https://example.com/a.png');
  assert.equal(result, 'data:image/png;base64,iVBORw0KGgo=');
});

test('rejects unsupported MIME types', async (t) => {
  mockFetch(t, new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { 'content-type': 'image/svg+xml' },
  }));

  assert.equal(await fetchImageAsDataUri('https://example.com/a.svg'), null);
});

test('rejects empty response bodies', async (t) => {
  mockFetch(t, new Response(new Uint8Array(0), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));

  assert.equal(await fetchImageAsDataUri('https://example.com/empty.png'), null);
});

test('rejects a declared size above the limit without reading the body', async (t) => {
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(16 * 1024));
    },
  }, { highWaterMark: 1 });

  mockFetch(t, new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'content-length': String(LIMIT + 1),
    },
  }));

  assert.equal(await fetchImageAsDataUri('https://example.com/big.png'), null);
  assert.ok(pulled <= 1, `pulled ${pulled}`);
});

test('enforces the limit when Content-Length is missing', async (t) => {
  let consumed = 0;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(16 * 1024));
      consumed += 16 * 1024;
    },
  }, { highWaterMark: 1 });

  mockFetch(t, new Response(stream, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));

  assert.equal(await fetchImageAsDataUri('https://example.com/big.png'), null);
  assert.ok(consumed < LIMIT * 2, `consumed ${consumed}`);
});

test('enforces the limit when Content-Length understates the body', async (t) => {
  let consumed = 0;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(16 * 1024));
      consumed += 16 * 1024;
    },
  }, { highWaterMark: 1 });

  mockFetch(t, new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'content-length': '1024',
    },
  }));

  assert.equal(await fetchImageAsDataUri('https://example.com/big.png'), null);
  assert.ok(consumed < LIMIT * 2, `consumed ${consumed}`);
});

test('cancels an oversized stream as soon as the limit is exceeded', async (t) => {
  let consumed = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(16 * 1024));
      consumed += 16 * 1024;
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 1 });

  mockFetch(t, new Response(stream, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));

  assert.equal(await fetchImageAsDataUri('https://example.com/big.png'), null);
  assert.equal(cancelled, true);
  assert.ok(consumed < LIMIT * 2, `consumed ${consumed}`);
});

test('returns null when the body read fails', async (t) => {
  const stream = new ReadableStream({
    pull(controller) {
      controller.error(new Error('boom'));
    },
  }, { highWaterMark: 1 });

  mockFetch(t, new Response(stream, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));

  assert.equal(await fetchImageAsDataUri('https://example.com/a.png'), null);
});

test('returns null when the request fails', async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  t.after(() => restoreFetch(original));

  assert.equal(await fetchImageAsDataUri('https://example.com/a.png'), null);
});

test('returns null for non-http URLs', async () => {
  assert.equal(await fetchImageAsDataUri('ftp://example.com/a.png'), null);
  assert.equal(await fetchImageAsDataUri('not a url'), null);
});

test('uses the declared content-length header for small valid images', async (t) => {
  const body = new Uint8Array([255, 216, 255]);
  mockFetch(t, new Response(body, {
    status: 200,
    headers: {
      'content-type': 'image/jpeg; charset=binary',
      'content-length': '3',
    },
  }));

  assert.equal(
    await fetchImageAsDataUri('https://example.com/a.jpg'),
    'data:image/jpeg;base64,/9j/',
  );
});

test('aborts a stalled fetch within the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = globalThis.fetch;
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(new Error('aborted'));
    });
  });
  t.after(() => restoreFetch(original));

  const promise = fetchImageAsDataUri('https://slow.example.com/a.png');
  t.mock.timers.tick(5000);

  assert.equal(await promise, null);
});

test('times out a response body that stalls mid-stream', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([137, 80, 78, 71]));
    },
    pull() {
      // Never resolves: the remote server keeps the body open forever
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });

  mockFetch(t, new Response(stream, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));

  const promise = fetchImageAsDataUri('https://slow.example.com/a.png');
  t.mock.timers.tick(5000);

  assert.equal(await promise, null);
  assert.equal(cancelled, true);
});
