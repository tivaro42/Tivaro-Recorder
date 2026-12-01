import { createServer } from 'node:http';
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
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
const port = Number(process.env.PORT || 8787);
const bind = process.env.RECORDER_BIND || '127.0.0.1';
const isLanAddress = address => {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
};
const automaticLan = process.env.RECORDER_DISCOVER_LAN === '1';
const listeners = automaticLan ? await localListeners() : ['0.0.0.0'];

async function localListeners() {
  // Use interfaces carrying a default IPv4 route and never bind a wildcard or public IP.
  const routes = await readFile('/proc/net/route', 'utf8');
  const interfaces = networkInterfaces();
  const addresses = new Set(['127.0.0.1']);
  for (const line of routes.trim().split('\n').slice(1)) {
    const [name, destination, , flags, , , , mask] = line.trim().split(/\s+/);
    if (destination !== '00000000' || mask !== '00000000' || !(Number.parseInt(flags, 16) & 1)) continue;
    for (const entry of interfaces[name] ?? []) {
      if (!entry.internal && isLanAddress(entry.address)) addresses.add(entry.address);
    }
  }
  if (addresses.size === 1) console.warn('No private IPv4 address on a default-route interface. Setup is available on localhost.');
  return [...addresses];
}
function recorderFormOrigin(request) {
  // Use the listener address for form submissions instead of trusting the Host header.
  const address = automaticLan ? request.socket.localAddress : bind;
  const origin = request.headers.origin;
  return origin === `http://${address}:${port}` ||
    (address === '127.0.0.1' && origin === `http://localhost:${port}`);
}
const assets = new Map(await Promise.all([
  ['/recorder.css', 'text/css; charset=utf-8'],
  ['/tivaro.png', 'image/png'],
].map(async ([path, type]) => [path, { type, data: await readFile(new URL(`./public${path}`, import.meta.url)) }])));
const validUsername = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(value);
const adminPath = join(stateDir, 'admin.json');
const derive = promisify(scrypt);
const formToken = randomBytes(32).toString('hex');
let admin;
try {
  const saved = JSON.parse(await readFile(adminPath, 'utf8'));
  const username = saved.username ?? 'admin';
  if (!validUsername(username) || !/^[a-f0-9]{32}$/.test(saved.salt) || !/^[a-f0-9]{64}$/.test(saved.hash)) {
    throw new Error('Invalid recorder admin settings.');
  }
  admin = { username, salt: Buffer.from(saved.salt, 'hex'), hash: Buffer.from(saved.hash, 'hex') };
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const legacyPassword = process.env.RECORDER_ADMIN_PASSWORD;
  if (legacyPassword) {
    const salt = randomBytes(16);
    const hash = scryptSync(legacyPassword, salt, 32);
    await persistAdmin('admin', salt, hash);
  }
}
let settingPassword = false;
let pendingLogins = 0;

async function persistAdmin(username, salt, hash) {
  const temporary = adminPath + '.tmp';
  await writeFile(temporary, JSON.stringify({ username, salt: salt.toString('hex'), hash: hash.toString('hex') }), { mode: 0o600 });
  await rename(temporary, adminPath);
  admin = { username, salt, hash };
}

async function authenticated(header) {
  const encoded = /^Basic ([A-Za-z0-9+/=]{1,800})$/i.exec(header ?? '')?.[1];
  if (!encoded || pendingLogins >= 2) return false;
  const credentials = Buffer.from(encoded, 'base64').toString('utf8');
  const separator = credentials.indexOf(':');
  if (separator === -1 || credentials.slice(0, separator) !== admin.username) return false;
  pendingLogins++;
  try {
    const hash = await derive(credentials.slice(separator + 1), admin.salt, 32);
    return timingSafeEqual(hash, admin.hash);
  } finally {
    pendingLogins--;
  }
}

async function formFields(request) {
  if (request.headers['content-type']?.split(';', 1)[0].trim() !== 'application/x-www-form-urlencoded') {
    return { status: 415 };
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) return { status: 413 };
    chunks.push(chunk);
  }
  const fields = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  return fields.get('token') === formToken ? { fields } : { status: 403 };
}

function render(response, title, content, status = 200) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} · Tivaro</title>
    <link rel="icon" href="/tivaro.png"><link rel="stylesheet" href="/recorder.css"></head>
    <body><main><header class="brand"><img src="/tivaro.png" alt="" width="56" height="56">
    <div><strong>Tivaro</strong><span>Home Recorder</span></div></header>
    ${content}</main></body></html>`);
}

function passwordPage(response, notice = '', status = 200, username = '') {
  render(response, 'Recorder setup', `<section class="card setup">
    <h1>Create your admin account</h1>
    <p class="muted">Use this account to manage your home recorder.</p>
    ${notice ? `<p class="notice" role="alert">${escapeHtml(notice)}</p>` : ''}
    <form method="post" action="/setup">
      <input type="hidden" name="token" value="${formToken}">
      <label class="field">Username
        <input name="username" value="${escapeHtml(username)}" autocomplete="username" maxlength="32" autocapitalize="none" spellcheck="false" required>
        <small>Letters, numbers, periods, underscores and hyphens.</small>
      </label>
      <label class="field">Password
        <input name="password" type="password" autocomplete="new-password" minlength="8" maxlength="128" required>
        <small>At least 8 characters.</small>
      </label>
      <label class="field">Confirm password
        <input name="confirmation" type="password" autocomplete="new-password" minlength="8" maxlength="128" required>
      </label>
      <button>Create admin account</button>
    </form></section>`, status);
}

async function setupAdmin(request, response) {
  if (request.method === 'GET' && request.url === '/') {
    passwordPage(response);
    return;
  }
  if (request.method !== 'POST' || request.url !== '/setup') {
    response.writeHead(404).end();
    return;
  }
  if (!recorderFormOrigin(request)) {
    response.writeHead(403).end('Open the recorder by its Docker host IP address to save changes.');
    return;
  }
  if (settingPassword) {
    response.writeHead(409).end('Password setup is already running.');
    return;
  }
  settingPassword = true;
  try {
    const { fields, status } = await formFields(request);
    if (!fields) {
      response.writeHead(status).end();
      return;
    }
    const username = fields.get('username')?.trim() ?? '';
    if (!validUsername(username)) {
      passwordPage(response, 'Enter a username of 1 to 32 supported characters.', 400);
      return;
    }
    const password = fields.get('password') ?? '';
    if (password.length < 8 || password.length > 128 || password !== fields.get('confirmation')) {
      passwordPage(response, 'Enter a matching password of 8 to 128 characters.', 400, username);
      return;
    }
    const salt = randomBytes(16);
    await persistAdmin(username, salt, await derive(password, salt, 32));
    response.writeHead(303, { Location: '/' }).end();
  } catch {
    if (!response.destroyed) passwordPage(response, 'Could not save the admin password. Check the recorder state volume.', 500);
  } finally {
    settingPassword = false;
  }
}

let storage;
try {
  storage = JSON.parse(await readFile(storagePath, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
let storageBusy = false;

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
    ${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ''}
    <p class="muted">Saved destination: ${storage ? escapeHtml({ local: 'Docker volume', host: 'Host directory', smb: `//${storage.host}/${storage.share}${storage.folder ? '/' + storage.folder : ''}` }[storage.mode]) : 'None'}</p>
    <form method="post" action="/storage">
      <input type="hidden" name="token" value="${formToken}">
      <fieldset><legend>Destination</legend><div class="choices">
        <label class="choice"><input type="radio" name="mode" value="local"${selected('local')}> Docker volume</label>
        <label class="choice"><input type="radio" name="mode" value="host"${selected('host')}> Host directory mounted at /recordings</label>
        <label class="choice"><input type="radio" name="mode" value="smb"${selected('smb')}> SMB share</label>
      </div></fieldset>
      <fieldset class="smb"><legend>SMB settings</legend><div class="fields">
        <label class="field">Server <input name="host" maxlength="253" value="${value('host')}"></label>
        <label class="field">Share <input name="share" maxlength="128" value="${value('share')}"></label>
        <label class="field">Subfolder (optional) <input name="folder" maxlength="512" value="${value('folder')}"></label>
        <label class="field">Domain (optional) <input name="domain" maxlength="512" value="${value('domain')}"></label>
        <label class="field">SMB username <input name="username" maxlength="512" value="${value('username')}"></label>
        <label class="field">SMB password <input name="password" type="password" maxlength="512" autocomplete="off"></label>
      </div></fieldset>
      <div class="actions"><button class="secondary" name="action" value="test">Test</button>
      <button name="action" value="save">Test and save</button>
      ${storage ? '<button class="secondary" name="action" value="retest">Test saved destination</button>' : ''}
      </div></form>`;
}

function page(response, config, notice, codeStatus = 200) {
  const code = !identity.recorderId && expiresAtMs > Date.now() ? identity.code : null;
  const pairing = code ? `<p class="muted">Pairing code</p><strong class="code">${code.match(/.{4}/g).join('-')}</strong>
    <a class="button" href="${origin}/#recorder=${code}">Open Tivaro sign-in</a>` : '';
  render(response, name, `<h1>${escapeHtml(name)}</h1>
    <div class="dashboard"><aside class="sidebar"><section class="card">
      <h2>Tivaro connection</h2>
      <p class="muted">${escapeHtml(status)}</p>${pairing}
      <p><a href="/">Refresh status</a></p></section>
      <section class="card"><h2>Admin account</h2>
        <form method="post" action="/account">
          <input type="hidden" name="token" value="${formToken}">
          <label class="field">Username <input name="username" value="${escapeHtml(admin.username)}"
            autocomplete="username" maxlength="32" autocapitalize="none" spellcheck="false" required></label>
          <button class="secondary">Save username</button>
        </form>
      </section></aside>
      <section class="card">${storageForm(config, notice)}</section></div>`, codeStatus);
}

let accountBusy = false;
async function changeUsername(request, response) {
  if (accountBusy) {
    response.writeHead(409).end('An account update is already running.');
    return;
  }
  accountBusy = true;
  try {
    const { fields, status } = await formFields(request);
    if (!fields) {
      response.writeHead(status).end();
      return;
    }
    const username = fields.get('username')?.trim();
    if (!validUsername(username)) {
      page(response, storage ?? { mode: 'local' }, 'Enter a username of 1 to 32 supported characters.', 400);
      return;
    }
    if (username !== admin.username) await persistAdmin(username, admin.salt, admin.hash);
    response.writeHead(303, { Location: '/' }).end();
  } catch {
    if (!response.destroyed) page(response, storage ?? { mode: 'local' }, 'Could not save the username.', 500);
  } finally {
    accountBusy = false;
  }
}

async function handleRequest(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'self'; img-src 'self'");
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (automaticLan) {
    const client = request.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
    if (client !== '127.0.0.1' && !isLanAddress(client)) {
      response.writeHead(403).end('The recorder page is available from the private network.');
      return;
    }
  }
  const asset = request.method === 'GET' && assets.get(request.url);
  if (asset) {
    response.writeHead(200, { 'Content-Type': asset.type });
    response.end(asset.data);
    return;
  }
  if (!admin) {
    await setupAdmin(request, response);
    return;
  }
  if (!await authenticated(request.headers.authorization)) {
    response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Tivaro Home Recorder", charset="UTF-8"' }).end('Recorder admin sign-in required.');
    return;
  }
  if (request.method === 'GET' && ['/', '/?saved'].includes(request.url)) {
    page(response, storage ?? { mode: 'local' }, request.url === '/?saved' ? 'Storage tested and saved.' : '');
    return;
  }
  if (request.method !== 'POST' || !['/storage', '/account'].includes(request.url)) {
    response.writeHead(404).end();
    return;
  }
  if (!recorderFormOrigin(request)) {
    response.writeHead(403).end('Open the recorder by its Docker host IP address to save changes.');
    return;
  }
  if (request.url === '/account') {
    await changeUsername(request, response);
    return;
  }
  if (storageBusy) {
    page(response, storage, 'A storage test is already running. Try again shortly.', 409);
    return;
  }
  storageBusy = true;
  let config = storage ?? { mode: 'local' };
  try {
    const { fields, status } = await formFields(request);
    if (!fields) {
      response.writeHead(status).end();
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
}

for (const address of listeners) createServer(handleRequest).listen(port, address);

poll();
