/**
 * Opens a download from a fixed API route. The API either streams the bytes itself, redirects
 * (301/302/303/307/308) to a short-lived presigned storage URL, or answers JSON `{ url, expiresAt }`.
 * The API key is sent only to the configured API origin and path; a URL anywhere else is fetched
 * with no credentials. What the caller verifies (version, digest, size) comes from the API's own
 * answer, never from the storage response.
 */
const maxHops = 5;
const maxUrlAnswerBytes = 64 * 1024;

function isApiUrl(client, url) {
  return url.origin === client.base.origin && url.pathname.startsWith(client.base.pathname);
}

function storageUrl(raw, baseUrl) {
  let url;
  try { url = new URL(raw, baseUrl); } catch { throw new Error('Download answer carried an invalid URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Download requires a credential-free HTTPS URL.');
  return url;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// The API's JSON answer is small and immediate; read at most 64 KiB, within the JSON request deadline.
async function readUrlAnswer(response, timeoutMs) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxUrlAnswerBytes) throw new Error('Download answer is too large.');
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks = [];
  let total = 0, timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Download answer timed out.')), timeoutMs ?? 30000); timer.unref?.(); });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      total += value.byteLength;
      if (total > maxUrlAnswerBytes) throw new Error('Download answer is too large.');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { clearTimeout(timer); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('Download answer is not valid JSON.'); }
  if (!body || typeof body !== 'object' || typeof body.url !== 'string') return undefined;
  return body;
}

/**
 * Returns `{ response, declared, redirected }`. `declared.etag` is the API's ETag (from its streamed
 * answer, its redirect, or `etag`/`version` in its JSON answer); `declared.bytes` the size its JSON
 * answer stated. `redirected` is true when the bytes come from somewhere other than the API.
 * `signal` must stay live while the caller reads the body.
 */
export async function openDownload(client, route, { signal } = {}) {
  let response = await client.request(route, { raw: true, timeoutMs: null, signal });
  let at = new URL(route, client.base);
  const declared = {};
  const apiEtag = response.headers.get('etag');
  if (apiEtag) declared.etag = apiEtag;
  let redirected = false;
  for (let hop = 0; ; hop++) {
    let next;
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error('Download redirect is missing a URL.');
      next = storageUrl(location, response.url || at);
    } else if (response.ok && !redirected && /json/i.test(response.headers.get('content-type') || '')) {
      // Only the API's own answer may name a URL; a storage object that happens to be JSON is data.
      const answer = await readUrlAnswer(response, client.timeoutMs);
      if (!answer) return { response: undefined, declared, redirected };
      next = storageUrl(answer.url, at);
      const etag = typeof answer.etag === 'string' ? answer.etag : typeof answer.version === 'string' ? `"${answer.version}"` : undefined;
      if (etag) declared.etag = etag;
      const bytes = positiveInteger(answer.size) ?? positiveInteger(answer.bytes) ?? positiveInteger(answer.sizeBytes) ?? positiveInteger(answer.size_bytes);
      if (bytes) declared.bytes = bytes;
    } else {
      return { response, declared, redirected };
    }
    if (hop >= maxHops) throw new Error('Too many download redirects.');
    const sameApi = isApiUrl(client, next);
    redirected = redirected || !sameApi;
    try {
      response = await client.fetch(next, { redirect: 'manual', headers: sameApi ? { 'x-api-key': client.apiKey, Accept: 'application/json' } : {}, signal });
    } catch (error) {
      throw new Error(`Download transfer failed: ${error?.message ? String(error.message).replace(/https?:\/\/[^\s"']+/g, '[URL]') : 'network error'}`);
    }
    at = next;
  }
}
