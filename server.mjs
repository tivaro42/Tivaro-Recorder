import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { saveStorage, storageConfig, testStorage } from './storage.mjs';

const name = (process.env.RECORDER_NAME || 'Home Recorder').trim().slice(0, 80) || 'Home Recorder';
const origin = 'https://tivaro-ce352.web.app';
const stateDir = process.env.RECORDER_STATE_DIR || '/state';
const statePath = join(stateDir, 'identity.json');
const storagePath = join(stateDir, 'storage.json');
const directories = {
  local: process.env.RECORDER_LOCAL_DIR || '/local-recordings',
  host: process.env.RECORDINGS_DIR || '/recordings',
};
const adminPassword = process.env.RECORDER_ADMIN_PASSWORD || '';
if (adminPassword.length < 16) throw new Error('Set RECORDER_ADMIN_PASSWORD to at least 16 characters.');
const digest = value => createHash('sha256').update(value).digest();
const adminAuthorization = digest('Basic ' + Buffer.from(`admin:${adminPassword}`).toString('base64'));
const formToken = randomBytes(32).toString('hex');
let storage;
try {
  storage = JSON.parse(await readFile(storagePath, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
let storageBusy = false;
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

function storageForm(config, notice) {
  const selected = mode => config?.mode === mode ? ' checked' : '';
  const value = field => escapeHtml(config?.[field] ?? '');
  return `<h2>Recording storage</h2>
    ${notice ? `<p role="status">${escapeHtml(notice)}</p>` : ''}
    <p>Saved destination: ${storage ? escapeHtml({ local: 'Docker volume', host: 'Host directory', smb: `//${storage.host}/${storage.share}${storage.folder ? '/' + storage.folder : ''}` }[storage.mode]) : 'None'}</p>
    <form method="post" action="/storage">
      <input type="hidden" name="token" value="${formToken}">
      <fieldset><legend>Destination</legend>
        <label><input type="radio" name="mode" value="local"${selected('local')}> Docker volume</label><br>
        <label><input type="radio" name="mode" value="host"${selected('host')}> Host directory mounted at /recordings</label><br>
        <label><input type="radio" name="mode" value="smb"${selected('smb')}> SMB share</label>
      </fieldset>
      <fieldset><legend>SMB settings</legend>
        <p><label>Server <input name="host" maxlength="253" value="${value('host')}"></label></p>
        <p><label>Share <input name="share" maxlength="128" value="${value('share')}"></label></p>
        <p><label>Subfolder (optional) <input name="folder" maxlength="512" value="${value('folder')}"></label></p>
        <p><label>Domain (optional) <input name="domain" maxlength="512" value="${value('domain')}"></label></p>
        <p><label>SMB username <input name="username" maxlength="512" value="${value('username')}"></label></p>
        <p><label>SMB password <input name="password" type="password" maxlength="512" autocomplete="off"></label></p>
      </fieldset>
      <button name="action" value="test">Test</button>
      <button name="action" value="save">Test and save</button>
      ${storage ? '<button name="action" value="retest">Test saved destination</button>' : ''}
    </form>`;
}

function page(response, config, notice, codeStatus = 200) {
  const code = !identity.recorderId && expiresAtMs > Date.now() ? identity.code : null;
  const pairing = code ? `<p>Pairing code <strong>${code.match(/.{4}/g).join('-')}</strong></p>
    <p><a href="${origin}/#recorder=${code}">Open Tivaro sign-in</a></p>` : '';
  response.writeHead(codeStatus, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Tivaro Home Recorder</title><main><h1>${escapeHtml(name)}</h1>
    <p>${escapeHtml(status)}</p>${pairing}<p><a href="/">Refresh status</a></p>
    ${storageForm(config, notice)}</main></html>`);
}

createServer(async (request, response) => {
  const host = request.headers.host || '';
  const allowedHost = process.env.RECORDER_HOST || `localhost:${port}`;
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (host !== allowedHost && host !== `127.0.0.1:${port}`) {
    response.writeHead(421).end('Set RECORDER_HOST to the exact browser hostname and port.');
    return;
  }
  if (!timingSafeEqual(digest(request.headers.authorization || ''), adminAuthorization)) {
    response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Tivaro Home Recorder"' }).end('Recorder admin sign-in required.');
    return;
  }
  if (request.method === 'GET' && ['/', '/?saved'].includes(request.url)) {
    page(response, storage ?? { mode: 'local' }, request.url === '/?saved' ? 'Storage tested and saved.' : '');
    return;
  }
  if (request.method !== 'POST' || request.url !== '/storage') {
    response.writeHead(404).end();
    return;
  }
  if (request.headers['content-type']?.split(';', 1)[0].trim() !== 'application/x-www-form-urlencoded') {
    response.writeHead(415).end();
    return;
  }
  if (storageBusy) {
    page(response, storage, 'A storage test is already running. Try again shortly.', 409);
    return;
  }
  storageBusy = true;
  let config = storage ?? { mode: 'local' };
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 16_384) {
        response.writeHead(413).end();
        return;
      }
    }
    const fields = new URLSearchParams(body);
    if (fields.get('token') !== formToken) {
      response.writeHead(403).end();
      return;
    }
    const action = fields.get('action');
    if (action === 'retest' && storage) {
      config = storage;
    } else if (action === 'test' || action === 'save') {
      config = storageConfig(fields);
    } else {
      response.writeHead(400).end();
      return;
    }
    await testStorage(config, directories);
    if (action === 'save') {
      try {
        await saveStorage(storagePath, config);
      } catch {
        throw new Error('The test passed, but the recorder could not save its settings.');
      }
      storage = config;
      response.writeHead(303, { Location: '/?saved' }).end();
      return;
    }
    page(response, config, 'Storage test passed. The recorder created, read, and deleted a test file.');
  } catch (error) {
    page(response, config, error.message, 400);
  } finally {
    storageBusy = false;
  }
}).listen(port, '0.0.0.0');

poll();
