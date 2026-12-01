import { setTimeout as delay } from 'node:timers/promises';
import { publicDeliveryRequest } from './delivery.mjs';

const redirectCodes = new Set([301, 302, 303, 307, 308]);

export class StreamError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function deliveryUrl(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new StreamError('provider-redirect');
  }
  return url;
}

export async function requestStream(url, signal, allowedOrigins = new Set([url.origin])) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = new AbortController();
    const timer = setTimeout(() => headers.abort(), 15_000);
    let response;
    try {
      const combinedSignal = AbortSignal.any([signal, headers.signal]);
      const requestHeaders = { 'User-Agent': 'TivaroAndroid/1.0', 'Accept-Encoding': 'identity' };
      response = allowedOrigins.has(url.origin)
        ? await fetch(url, { signal: combinedSignal, redirect: 'manual', cache: 'no-store', headers: requestHeaders })
        : await publicDeliveryRequest(url, combinedSignal, requestHeaders);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error.code === 'DELIVERY_PRIVATE_ADDRESS') throw new StreamError('provider-private-redirect');
      throw new StreamError(headers.signal.aborted ? 'provider-timeout' : 'provider-unavailable');
    } finally {
      clearTimeout(timer);
    }
    if (!redirectCodes.has(response.status)) return { response, url };
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) break;
    url = deliveryUrl(location, url);
  }
  throw new StreamError('provider-redirect');
}

function checkResponse(response) {
  if (response.ok && response.body) return;
  response.body?.cancel().catch(() => {});
  if ([401, 403].includes(response.status)) throw new StreamError('provider-denied');
  if ([429, 509].includes(response.status)) throw new StreamError('provider-limit');
  if (response.status === 404) throw new StreamError('provider-not-found');
  throw new StreamError('provider-unavailable');
}

async function playlistText(body) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > 512_000) throw new StreamError('unsupported-stream');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text.startsWith('#EXTM3U')) throw new StreamError('unsupported-stream');
  return text;
}

function parsePlaylist(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const variants = [];
  const segments = [];
  let bandwidth;
  let sequence = 0;
  let targetDuration = 6;
  let end = false;
  let unsupported = false;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      bandwidth = Number(/(?:^|,)BANDWIDTH=(\d+)/.exec(line.slice(18))?.[1] || 0);
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      sequence = Number(line.slice(22));
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice(22));
    } else if (line === '#EXT-X-ENDLIST') {
      end = true;
    } else if (line.startsWith('#EXT-X-MAP:') || line.startsWith('#EXT-X-BYTERANGE:') ||
               (line.startsWith('#EXT-X-KEY:') && line !== '#EXT-X-KEY:METHOD=NONE')) {
      unsupported = true;
    } else if (!line.startsWith('#') && bandwidth !== undefined) {
      variants.push({ uri: line, bandwidth });
      bandwidth = undefined;
    } else if (!line.startsWith('#')) {
      segments.push(line);
    }
  }
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new StreamError('unsupported-stream');
  return { variants, segments, sequence, targetDuration, end, unsupported };
}

async function* transportStream(body) {
  let bytes = 0;
  for await (const chunk of body) {
    if (!chunk.length) continue;
    if (!bytes && chunk[0] !== 0x47) throw new StreamError('unsupported-stream');
    bytes += chunk.length;
    yield chunk;
  }
  if (!bytes) throw new StreamError('provider-unavailable');
}

async function* hlsStream(initial, signal, allowedOrigins) {
  let current = initial;
  let mediaUrl;
  let nextSequence;
  for (;;) {
    checkResponse(current.response);
    const playlist = parsePlaylist(await playlistText(current.response.body));
    if (playlist.variants.length) {
      if (mediaUrl) throw new StreamError('unsupported-stream');
      const best = playlist.variants.sort((a, b) => b.bandwidth - a.bandwidth)[0];
      mediaUrl = deliveryUrl(best.uri, current.url);
      current = await requestStream(mediaUrl, signal, allowedOrigins);
      continue;
    }
    mediaUrl = current.url;
    if (playlist.unsupported) throw new StreamError('unsupported-stream');
    const first = nextSequence === undefined
      ? (playlist.end ? 0 : Math.max(0, playlist.segments.length - 1))
      : Math.max(0, nextSequence - playlist.sequence);
    for (let i = first; i < playlist.segments.length; i++) {
      const segment = await requestStream(deliveryUrl(playlist.segments[i], mediaUrl), signal, allowedOrigins);
      checkResponse(segment.response);
      yield* transportStream(segment.response.body);
      nextSequence = playlist.sequence + i + 1;
    }
    if (playlist.end) return;
    const interval = Number.isFinite(playlist.targetDuration) ? playlist.targetDuration * 500 : 3000;
    await delay(Math.min(5000, Math.max(500, interval)), undefined, { signal });
    current = await requestStream(mediaUrl, signal, allowedOrigins);
  }
}

export async function* xtreamStream(hls, ts, signal, approvedOrigins) {
  let wrote = false;
  let hlsError;
  try {
    const initial = await requestStream(hls, signal, approvedOrigins);
    for await (const chunk of hlsStream(initial, signal, approvedOrigins)) {
      wrote = true;
      yield chunk;
    }
    if (!wrote) throw new StreamError('provider-unavailable');
    return;
  } catch (error) {
    if (wrote || signal.aborted) throw error;
    hlsError = error;
  }
  try {
    const result = await requestStream(ts, signal, approvedOrigins);
    checkResponse(result.response);
    yield* transportStream(result.response.body);
  } catch (error) {
    if (signal.aborted) throw error;
    if (hlsError instanceof StreamError && (hlsError.reason === 'provider-private-redirect' ||
        (error.reason === 'provider-not-found' && hlsError.reason !== 'provider-not-found'))) throw hlsError;
    throw error;
  }
}
