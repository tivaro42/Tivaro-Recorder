import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const name = (process.env.RECORDER_NAME || 'Home Recorder').trim().slice(0, 80) || 'Home Recorder';
const origin = 'https://tivaro-ce352.web.app';
const statePath = join(process.env.RECORDER_STATE_DIR || '/state', 'identity.json');
const recordingDir = process.env.RECORDINGS_DIR || '/recordings';
const port = Number(process.env.PORT || 8787);

function newIdentity() {
  return { code: randomBytes(10).toString('hex'), secret: randomBytes(32).toString('hex') };
}

async function save(next) {
  const temporary = statePath + '.tmp';
  await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
  await rename(temporary, statePath);
  identity = next;
}

let identity;
try {
  identity = JSON.parse(await readFile(statePath, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  await save(newIdentity());
}
let expiresAtMs = 0;
let status = 'Connecting to Tivaro';

async function api(action, body) {
  const response = await fetch(`${origin}/api/${action}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${identity.secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error('Recorder request failed');
    error.code = result.error;
    throw error;
  }
  return result;
}

async function refresh() {
  try {
    if (identity.recorderId) {
      const { sources } = await api('recorderSources', {
        profileUid: identity.profileUid, recorderId: identity.recorderId,
      });
      status = `Connected · ${sources.length} approved live IPTV source(s) available`;
      return;
    }
    const result = await api('recorderPoll', { code: identity.code });
    if (result.paired) {
      await save({ secret: identity.secret, profileUid: result.profileUid, recorderId: result.recorderId });
      status = 'Connected';
      return;
    }
    if (result.expired && expiresAtMs) {
      await save(newIdentity());
      expiresAtMs = 0;
    }
    if (!expiresAtMs) {
      const pairing = await api('recorderBegin', { code: identity.code, name });
      expiresAtMs = pairing.expiresAtMs;
    }
    status = 'Waiting for approval';
  } catch (error) {
    if (error.code === 'recorder-sign-in-required') {
      await save(newIdentity());
      expiresAtMs = 0;
      status = 'Recorder access revoked or expired. Preparing a new pairing code.';
    } else {
      status = 'Tivaro is unreachable or the recorder API is unavailable. Retrying…';
    }
  }
}

async function poll() {
  await refresh().catch(() => { status = 'Unable to save recorder state'; });
  setTimeout(poll, identity.recorderId ? 30_000 : 5_000);
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

createServer(async (request, response) => {
  // Reject DNS rebinding and cross-site embedding of the setup secret.
  const host = request.headers.host || '';
  const allowedHost = process.env.RECORDER_HOST || `localhost:${port}`;
  if (host !== allowedHost && host !== `127.0.0.1:${port}`) {
    response.writeHead(421).end('Set RECORDER_HOST to the exact browser hostname and port.');
    return;
  }
  if (request.method !== 'GET' || request.url !== '/') {
    response.writeHead(404).end();
    return;
  }
  const writable = await access(recordingDir, constants.W_OK | constants.X_OK).then(() => true, () => false);
  const code = !identity.recorderId && expiresAtMs > Date.now() ? identity.code : null;
  const pairing = code ? `<p>Pairing code <strong>${code.match(/.{4}/g).join('-')}</strong></p>
    <p><a href="${origin}/#recorder=${code}">Open Tivaro sign-in</a></p>
    <p>You can also enter this code under Home Recorder on Tivaro’s sign-in site.</p>` : '';
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="refresh" content="10">
    <title>Tivaro Home Recorder</title><main><h1>${escapeHtml(name)}</h1>
    <p>${escapeHtml(status)}</p>${pairing}
    <p>Recording directory ${writable ? 'is writable' : 'is unavailable or read-only'}.</p></main></html>`);
}).listen(port, '0.0.0.0');

poll();
