import { digestHandle, openRegularFile } from './input-guards.js';
import { progressUpload } from './upload-progress.js';

/**
 * Bytes that cross the API edge in one request body. Cloudflare refuses bodies over 100 MB; staying at
 * 90 MB leaves room for multipart framing and form fields.
 */
export const inlineBodyMaxBytes = 90 * 1000 * 1000;
const maxPartAttempts = 3;
const defaultConcurrency = 4;
const storageHost = /^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/i;

function signedPart(part) {
  if (!part || !Number.isSafeInteger(part.part_number) || part.part_number < 1 || typeof part.url !== 'string' || !Number.isSafeInteger(part.size_bytes) || part.size_bytes < 1) {
    throw new Error('Invalid upload part instructions. No file was submitted.');
  }
  let url;
  try { url = new URL(part.url); } catch { throw new Error('Invalid upload part URL. No file was submitted.'); }
  if (url.protocol !== 'https:' || url.username || url.password || !storageHost.test(url.hostname)) throw new Error('Upload URL is outside Palatial object storage. No file was submitted.');
  return { number: part.part_number, url, size: part.size_bytes };
}

/** Reads exactly `size` bytes at `offset`, looping over short reads. */
async function readAt(handle, size, offset) {
  const buffer = Buffer.alloc(size);
  for (let at = 0; at < size;) {
    const { bytesRead } = await handle.read(buffer, at, size - at, offset + at);
    if (bytesRead === 0) throw new Error('File changed during upload. No file was submitted.');
    at += bytesRead;
  }
  return buffer;
}

function retryDelayMs(retryAfter, fallbackMs) {
  const seconds = Number(retryAfter);
  return Math.min(Math.max(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallbackMs, 250), 30000);
}

/** The upload routes after creation (sign, complete, status) are idempotent: a lost or busy answer is asked again. */
async function retrying(client, call) {
  for (let attempt = 1; ; attempt++) {
    try { return await call(); }
    catch (error) {
      const status = error?.http_status ?? error?.status;
      const transient = error?.transport || status === 429 || (status >= 500 && status < 600) || error instanceof SyntaxError;
      if (!transient || attempt >= 5) throw error;
      await client.sleep(retryDelayMs(error.retryAfter, 1000 * attempt));
    }
  }
}

/**
 * Sends one local file to `/uploads` (create, signed parts straight to object storage, complete) and
 * returns its `upload_id`. The caller then names that id where it would have sent the file. No URL or
 * storage detail leaves this function. Parts go up in parallel; a failed part is retried on its own,
 * with a freshly signed URL, and the creation itself is never repeated.
 */
export async function uploadFile(client, { path: filename, filename: name, mediaType, purpose, keyPrefix, concurrency = defaultConcurrency, verifyTimeoutMs = 10 * 60000 }) {
  const opened = await openRegularFile(filename);
  try {
    const size = opened.info.size;
    const sha256 = await digestHandle(opened.handle, size);
    const started = await client.request('uploads', {
      // The same request retried with the same bytes reuses the same upload.
      method: 'POST', structuredErrors: true, ...(keyPrefix ? { idempotencyKey: `${keyPrefix}:${sha256.slice(0, 32)}`.slice(0, 128) } : {}),
      body: { purpose, filename: name, media_type: mediaType, size_bytes: size, sha256 }
    });
    const uploadId = started?.upload_id;
    const partSize = started?.part_size_bytes;
    const partCount = started?.part_count;
    if (typeof uploadId !== 'string' || !/^upl_[a-z0-9]{26}$/.test(uploadId) || !Number.isSafeInteger(partSize) || partSize < 1 ||
        !Number.isSafeInteger(partCount) || partCount !== Math.max(1, Math.ceil(size / partSize))) {
      throw new Error('Invalid upload receipt. No file was submitted.');
    }
    const route = `uploads/${encodeURIComponent(uploadId)}`;
    const signed = new Map();
    for (const part of Array.isArray(started.parts) ? started.parts : []) { const p = signedPart(part); signed.set(p.number, p); }
    const sign = async numbers => {
      const answer = await retrying(client, () => client.request(`${route}/parts`, { method: 'POST', structuredErrors: true, body: { part_numbers: numbers } }));
      for (const part of Array.isArray(answer?.parts) ? answer.parts : []) { const p = signedPart(part); signed.set(p.number, p); }
      for (const number of numbers) if (!signed.has(number)) throw new Error('Upload part was not signed. No file was submitted.');
    };
    const expectedSize = number => Math.min(partSize, size - (number - 1) * partSize);
    const putPart = async number => {
      const offset = (number - 1) * partSize;
      const buffer = await readAt(opened.handle, expectedSize(number), offset);
      for (let attempt = 1; ; attempt++) {
        if (!signed.has(number)) await sign([number]);
        const part = signed.get(number);
        if (part.size !== buffer.length) throw new Error('Upload part size does not match the file. No file was submitted.');
        const transfer = progressUpload((async function* () { for (let at = 0; at < buffer.length; at += 64 * 1024) yield buffer.subarray(at, at + 64 * 1024); })());
        let response, failure;
        try {
          // Storage gets the bytes and nothing else: no API key, no redirects.
          response = await client.fetch(part.url, { method: 'PUT', headers: { 'Content-Length': String(buffer.length) }, body: transfer.body, duplex: 'half', redirect: 'error', signal: transfer.signal });
        } catch (error) { failure = error; }
        finally { transfer.close(); }
        await response?.body?.cancel().catch(() => {});
        // The server reads the stored parts back from storage on completion; no part receipt is kept here.
        if (response?.ok) return;
        const retryable = failure !== undefined || response.status === 403 || response.status === 408 || response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= maxPartAttempts) throw new Error(`File transfer failed${response ? ` (HTTP ${response.status})` : ''}. No file was submitted.`);
        // An expired or refused signature is signed again; any other failure waits a little first.
        if (response?.status === 403) signed.delete(number);
        await client.sleep(retryDelayMs(response?.headers.get('retry-after'), 500 * attempt));
      }
    };
    const unsigned = [];
    for (let number = 1; number <= partCount; number++) if (!signed.has(number)) unsigned.push(number);
    for (let at = 0; at < unsigned.length; at += 100) await sign(unsigned.slice(at, at + 100));
    let next = 1, stopped = false;
    const workers = Array.from({ length: Math.min(concurrency, partCount) }, async () => {
      try { while (!stopped && next <= partCount) await putPart(next++); }
      catch (error) { stopped = true; throw error; }
    });
    const settled = await Promise.allSettled(workers);
    const failed = settled.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    if ((await opened.handle.stat()).size !== size || await digestHandle(opened.handle, size) !== sha256) throw new Error('File changed during upload. No file was submitted.');
    const read = async (target, options) => retrying(client, async () => {
      const response = await client.request(target, { ...options, structuredErrors: true, raw: true });
      return { response, answer: await response.json() };
    });
    let { response: state, answer } = await read(`${route}/complete`, { method: 'POST' });
    const deadline = Date.now() + verifyTimeoutMs;
    for (;;) {
      const current = answer?.state ?? answer?.status;
      if (current === 'ready') return uploadId;
      if (current !== 'verifying') {
        const code = typeof answer?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(answer.code) ? `, ${answer.code}` : '';
        throw Object.assign(new Error(`Upload was not accepted (${typeof current === 'string' ? current.slice(0, 40) : 'unknown state'}${code}). No file was submitted.`), { upload_id: uploadId });
      }
      const wait = retryDelayMs(state.headers.get('retry-after'), 2000);
      if (Date.now() + wait > deadline) throw Object.assign(new Error('Upload verification did not finish in time. No file was submitted.'), { upload_id: uploadId });
      await client.sleep(wait);
      ({ response: state, answer } = await read(route, {}));
    }
  } finally { await opened.handle.close(); }
}
