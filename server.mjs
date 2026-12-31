import { localRecorder } from './local.mjs';
import { pipeline } from 'node:stream/promises';
import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { open, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { liveChannelCount, startCaptureWorker, xtreamBase } from './capture.mjs';
import { deleteRecording, listRecordings, openSavedRecording, saveStorage, storageConfig, testStorage } from './storage.mjs';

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
  ['/watch.js', 'text/javascript; charset=utf-8'],
  ['/progress.js', 'text/javascript; charset=utf-8'],
].map(async ([path, type]) => [path, { type, data: await readFile(new URL(`./public${path}`, import.meta.url)) }])));
assets.set('/hls.min.js', {
  type: 'text/javascript; charset=utf-8',
  data: await readFile(new URL('./node_modules/hls.js/dist/hls.min.js', import.meta.url)),
});
const watchPath = /^\/recordings\/watch\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const mediaPath = /^\/recordings\/media\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/(index\.m3u8|segment-\d{8}\.ts)$/;
const safeReturn = value => watchPath.test(value ?? '') ? value : '/';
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

async function validPassword(username, password) {
  if (username !== admin.username || typeof password !== 'string' || !password ||
      password.length > 512 || pendingLogins >= 2) return false;
  pendingLogins++;
  try {
    const hash = await derive(password, admin.salt, 32);
    return timingSafeEqual(hash, admin.hash);
  } finally {
    pendingLogins--;
  }
}

const sessions = new Map();
const sessionAge = 12 * 60 * 60;
function sessionId(request) {
  return /(?:^|; *)tivaro_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
}
function signedIn(request) {
  const id = sessionId(request);
  const expiry = sessions.get(id);
  if (expiry > Date.now()) return true;
  sessions.delete(id);
  return false;
}
function startSession(response) {
  for (const [id, expiry] of sessions) if (expiry <= Date.now()) sessions.delete(id);
  if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
  const id = randomBytes(32).toString('hex');
  sessions.set(id, Date.now() + sessionAge * 1000);
  response.setHeader('Set-Cookie', `tivaro_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionAge}`);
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

function signInPage(response, notice = '', status = 200, returnTo = '/') {
  render(response, 'Sign in', `<section class="card setup">
    <h1>Sign in</h1><p class="muted">Manage your Tivaro Home Recorder.</p>
    ${notice ? `<p class="notice" role="alert">${escapeHtml(notice)}</p>` : ''}
    <form method="post" action="/login">
      <input type="hidden" name="token" value="${formToken}">
      <input type="hidden" name="return" value="${safeReturn(returnTo)}">
      <label class="field">Username <input name="username" autocomplete="username" maxlength="32" autocapitalize="none" required></label>
      <label class="field">Password <input name="password" type="password" autocomplete="current-password" required></label>
      <button>Sign in</button>
    </form></section>`, status);
}

async function signIn(request, response) {
  try {
    const { fields, status } = await formFields(request);
    if (!fields) {
      response.writeHead(status).end();
      return;
    }
    if (!await validPassword(fields.get('username')?.trim(), fields.get('password'))) {
      signInPage(response, 'The username or password is incorrect.', 401, fields.get('return'));
      return;
    }
    sessions.delete(sessionId(request));
    startSession(response);
    response.writeHead(303, { Location: safeReturn(fields.get('return')) }).end();
  } catch {
    if (!response.destroyed) signInPage(response, 'Unable to sign in. Try again.', 500);
  }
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
    startSession(response);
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
let storageRevision = randomBytes(16).toString('hex');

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
const playlistOverridesPath = join(stateDir, 'recorder-playlists.json');
let playlistOverrides = {};
try {
  playlistOverrides = JSON.parse(await readFile(playlistOverridesPath, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const channelCounts = new Map();
let playlistsBusy = false;

function sourcesForRecorder() {
  return approvedSources?.map(source => {
    const override = Object.hasOwn(playlistOverrides, source.id) ? playlistOverrides[source.id] : null;
    if (!override || source.playlist.type !== 'XTREAM') return source;
    const { name, serverUrl, username, password } = override;
    const provider = serverUrl ? { name, serverUrl, username, password, preferredServerSlot: 'PRIMARY' } : {};
    return { ...source, playlist: { ...source.playlist, ...provider } };
  });
}

async function savePlaylistOverride(sourceId, override) {
  const next = { ...playlistOverrides, [sourceId]: override };
  await writeFile(playlistOverridesPath + '.tmp', JSON.stringify(next), { mode: 0o600 });
  await rename(playlistOverridesPath + '.tmp', playlistOverridesPath);
  playlistOverrides = next;
}

function playlistsPage(response, notice = '', statusCode = 200) {
  const sources = sourcesForRecorder()?.filter(source => source.playlist.type === 'XTREAM') ?? [];
  const content = sources.map(({ id, playlist }) => {
    const check = channelCounts.get(id);
    let base = '';
    try { base = xtreamBase(playlist).href; } catch { /* Allow editing an invalid saved address. */ }
    return `<section class="card"><h2>${escapeHtml(playlist.name)}</h2>
      <p class="muted">${check ? `${check.count.toLocaleString()} live channels · checked ${new Date(check.at).toLocaleString()}` : 'Select Check live channels to count the channels available with the saved provider login.'}</p>
      <form method="post" action="/playlists">
        <input type="hidden" name="token" value="${formToken}">
        <input type="hidden" name="source" value="${escapeHtml(id)}">
        <div class="fields">
          <label class="field">Name <input name="name" maxlength="256" value="${escapeHtml(playlist.name)}" required></label>
          <label class="field">Provider URL <input name="server" type="url" maxlength="2048" value="${escapeHtml(base)}" required></label>
          <label class="field">Username <input name="username" maxlength="512" value="${escapeHtml(playlist.username)}" required></label>
          <label class="field">Password <input name="password" type="password" maxlength="512" placeholder="Leave blank to keep saved password"></label>
        </div>
        <div class="actions"><button name="action" value="save">Save playlist</button>
          <button class="secondary" name="action" value="count" data-channel-check formnovalidate>Check live channels</button></div>
      </form></section>`;
  }).join('');
  render(response, 'Playlists', `${navigation('playlists')}<h1>Playlists</h1>
    <p class="muted">The recorder uses live channels. Changes apply to this Docker recorder.</p>
    ${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ''}
    <div class="sidebar">${content || '<p>Pair an approved Xtream playlist from your Tivaro account to get started.</p>'}</div>
    <script src="/progress.js" defer></script>`, statusCode);
}

async function updatePlaylist(request, response) {
  if (playlistsBusy) return playlistsPage(response, 'A playlist request is already running.', 409);
  playlistsBusy = true;
  try {
    const { fields, status } = await formFields(request);
    if (!fields) {
      response.writeHead(status).end();
      return;
    }
    const source = sourcesForRecorder()?.find(item => item.id === fields.get('source'));
    if (!source || source.playlist.type !== 'XTREAM') return playlistsPage(response, 'This playlist is no longer approved.', 404);
    const action = fields.get('action');
    if (action === 'count') {
      const count = await liveChannelCount(source.playlist);
      channelCounts.set(source.id, { count, at: Date.now() });
      return playlistsPage(response, count === 0
        ? 'Provider returned no live channels for the saved login.'
        : `Provider returned ${count.toLocaleString()} live channels for the saved login.`);
    }
    if (action !== 'save') return playlistsPage(response, 'Unknown playlist action.', 400);
    const name = fields.get('name')?.trim();
    const serverUrl = fields.get('server')?.trim();
    const username = fields.get('username')?.trim();
    const password = fields.get('password') || source.playlist.password;
    if (!name || name.length > 256 || !username || username.length > 512 || !password || password.length > 512 ||
        !serverUrl || serverUrl.length > 2048) return playlistsPage(response, 'Enter valid provider details.', 400);
    const normalized = xtreamBase({ type: 'XTREAM', serverUrl, preferredServerSlot: 'PRIMARY' });
    await savePlaylistOverride(source.id, { name, serverUrl: normalized.href, username, password });
    channelCounts.delete(source.id);
    return playlistsPage(response, 'Playlist saved. Check live channels to refresh its count.');
  } catch {
    if (!response.destroyed) playlistsPage(response, 'Could not use these provider details. Check the URL, login and connection.', 400);
  } finally {
    playlistsBusy = false;
  }
}

let approvedSources;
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
      approvedSources = sources;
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
      await save({...newIdentity(),cloud:true});
      expiresAtMs = 0;
    }
    if (!expiresAtMs) {
      const pairing = await api('recorderBegin', { code: identity.code, name });
      expiresAtMs = pairing.expiresAtMs;
    }
    status = 'Waiting for approval';
  } catch (error) {
    if (error.code === 'recorder-sign-in-required') {
      approvedSources = undefined;
      await save({...newIdentity(),cloud:true});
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

function navigation(current) {
  return `<nav class="nav" aria-label="Recorder">
    ${storage || captureJobs().length ? `<a href="/" ${current === 'recordings' ? 'aria-current="page"' : ''}>Recordings</a>` : ''}
    <a href="/settings" ${current === 'settings' ? 'aria-current="page"' : ''}>Settings</a>
    <a href="/playlists" ${current === 'playlists' ? 'aria-current="page"' : ''}>Playlists</a>
    <form method="post" action="/logout">
      <input type="hidden" name="token" value="${formToken}">
      <button class="secondary">Sign out</button>
    </form></nav>`;
}

const lan = await localRecorder({stateDir, directories, getStorage:()=>storage, isLanAddress});
let captureWorker;
const captureJobs = () => captureWorker?.list() ?? [];
const removableJob = job => ['completed', 'partial', 'failed', 'missed', 'cancelled'].includes(job.status);
async function stopRecordingJob(request, response) {
  const { fields, status } = await formFields(request).catch(() => ({ status: 400 }));
  if (!fields) {
    response.writeHead(status).end();
    return;
  }
  try {
    await captureWorker.stop(fields.get('job'));
    response.writeHead(303, { Location: '/' }).end();
  } catch {
    await recordingsPage(response, 'This job is no longer running or scheduled.');
  }
}

function recordingProgress(job) {
  if (job.status !== 'recording') return '';
  const start = job.captureStartedAtMs;
  if (!start) return '<small>Waiting for video…</small>';
  const mark = job.captureEndedAtMs ?? Date.now();
  const total = Math.max(1, job.endMs - start);
  const elapsed = Math.max(0, Math.min(mark - start, total));
  const duration = ms => {
    const seconds = Math.floor(ms / 1000);
    const min = Math.floor(seconds / 60);
    return `${min}:${String(seconds % 60).padStart(2, '0')}`;
  };
  return `<div class="recording-progress" data-start="${start}" data-end="${job.endMs}"
    data-finished="${job.captureEndedAtMs ?? ''}">
    <progress aria-label="Recording progress" max="${total}" value="${elapsed}"></progress>
    <small>${duration(elapsed)} of ${duration(total)}</small></div>`;
}

const seriesLinkIcon = `<svg role="img" aria-label="Series recording" viewBox="0 0 24 24" width="16" height="16"
  fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/>
  <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>
</svg>`;

const binIcon = '<svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7"/></svg>';

function recordingLength(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return minutes > 0 ? `${minutes} min` : '&lt;1 min';
}

function captureStatus() {
  const reasons = {
    'storage-unconfigured': 'Save a recording destination in Settings.',
    'provider-unavailable': 'The approved provider did not deliver a stream.',
    'provider-denied': 'The provider denied stream access (HTTP 401 or 403). Check the IPTV login and connection allowance.',
    'provider-timeout': 'The provider did not respond to the stream request in time.',
    'provider-limit': 'The provider returned a connection limit or rate-limit response.',
    'provider-not-found': 'The provider could not find the requested channel (HTTP 404).',
    'provider-private-redirect': 'The provider redirected to a private or reserved address outside the configured playlist servers.',
    'provider-redirect': 'The provider returned an invalid redirect or too many redirects.',
    'unsupported-stream': 'The provider returned an unsupported format. The recorder supports direct MPEG-TS and unencrypted HLS with MPEG-TS segments.',
    'smb-upload-failed': 'The captured file could not be uploaded to the SMB share.',
    'smb-verification-failed': 'The recorder could not verify the uploaded file size on the SMB share.',
    'smb-rename-failed': 'The SMB server did not allow the uploaded file to be renamed.',
    'storage-full': 'There is insufficient free space at the recording destination.',
    'storage-copy-failed': 'The captured file could not be copied to the configured directory.',
    'storage-rename-failed': 'The recording could not be renamed in the configured directory.',
    'storage-write-failed': 'The recording could not be saved to the configured destination.',
    interrupted: 'The recorder restarted before the recording finished.',
  };
  const jobs = captureJobs();
  const rules = (captureWorker?.series() ?? []).filter(rule => rule.enabled || rule.deleting ||
    jobs.some(job => job.seriesId === rule.id && ['recording', 'completed', 'partial'].includes(job.status)));
  if (!jobs.length && !rules.length) return '<p class="muted">No jobs received yet.</p>';
  const ruleIds = new Set(rules.map(rule => rule.id));
  const upcoming = job => ['queued', 'scheduled'].includes(job.status);
  const renderJob = job => `<li><div>
    <strong>${job.seriesId ? seriesLinkIcon + ' ' : ''}${escapeHtml(job.title)}${job.episode ? ` · ${escapeHtml(job.episode)}` : ''}</strong>
    <small>${escapeHtml(new Date(job.captureStartedAtMs ?? job.airingStartMs ?? job.startMs).toLocaleString())}
    ${job.captureStartedAtMs && job.captureEndedAtMs >= job.captureStartedAtMs ? ' · ' + recordingLength(job.captureEndedAtMs - job.captureStartedAtMs) : ''}</small>
    ${reasons[job.reason] ? `<small>${escapeHtml(reasons[job.reason])}</small>` : ''}
    ${recordingProgress(job)}</div>
    <div class="actions"><span>${job.captureEndedAtMs && job.status === 'recording' ? 'Saving' : job.stopRequested ? 'Stopping' : upcoming(job) ? 'Upcoming' : escapeHtml(job.status.charAt(0).toUpperCase() + job.status.slice(1))}</span>
      ${!job.stopRequested && !job.captureEndedAtMs && ['queued', 'scheduled', 'recording'].includes(job.status) ? `<form method="post" action="/recordings/stop">
        <input type="hidden" name="token" value="${formToken}">
        <input type="hidden" name="job" value="${escapeHtml(job.id)}">
        <button class="secondary">${job.status === 'recording' ? 'Stop' : 'Cancel'}</button></form>` : ''}
      ${job.status === 'recording' ? `<a class="button secondary" href="/recordings/watch/${encodeURIComponent(job.id)}">Play</a>` : ''}
      ${removableJob(job) ? `<a class="button secondary" href="/recordings/delete?job=${encodeURIComponent(job.id)}">Delete</a>` : ''}</div>
    </li>`;
  const standalone = jobs.filter(job => !ruleIds.has(job.seriesId) && (!job.seriesId || job.status !== 'cancelled'))
    .sort((a, b) => Number(upcoming(a)) - Number(upcoming(b)) || (upcoming(a) ? a.startMs - b.startMs : b.startMs - a.startMs));
  const groups = rules.map(rule => {
    const episodes = jobs.filter(job => job.seriesId === rule.id)
      .sort((a, b) => Number(upcoming(a)) - Number(upcoming(b)) || (upcoming(a) ? a.startMs - b.startMs : b.startMs - a.startMs));
    return `<details class="recording-series" data-series="${escapeHtml(rule.id)}">
      <summary>${seriesLinkIcon} ${escapeHtml(rule.title)} ·
      ${rule.enabled ? `${episodes.length} episodes · ${episodes.filter(upcoming).length} upcoming` : rule.deleting ? 'Deletion pending' : 'Cancelled'}</summary>
      <div class="actions series-actions"><a class="button secondary" aria-label="Delete series and recordings"
        href="/recordings/series/delete?series=${encodeURIComponent(rule.id)}">${binIcon}</a></div>
      ${episodes.length ? `<ul class="recordings">${episodes.map(renderJob).join('')}</ul>` : '<p>No episodes scheduled or saved yet.</p>'}
      ${rule.enabled ? `<form method="post" action="/recordings/series/cancel">
        <input type="hidden" name="token" value="${formToken}">
        <input type="hidden" name="series" value="${escapeHtml(rule.id)}">
        <button class="secondary">Cancel series</button></form>` : ''}
      </details>`;
  });
  return `<ul class="recordings">${standalone.map(renderJob).join('')}</ul>
    ${groups.length ? `<h2>Series recordings</h2>${groups.join('')}` : ''}
    <script src="/progress.js" defer></script>`;
}

function playbackAuthorized(request, id) {
  const match = /^Bearer (\d{13})\.([a-f0-9]{64})$/.exec(request.headers.authorization ?? '');
  if (!identity?.recorderId || !match || Number(match[1]) <= Date.now()) return false;
  const key = createHash('sha256').update(identity.secret).digest('hex');
  const expected = createHmac('sha256', key)
    .update(`tivaro-playback:${identity.recorderId}:${id}:${match[1]}`).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

let savedPlayback;
async function serveSavedRecording(request, response, id) {
  const saved = captureWorker?.savedPlayback(id);
  if (!saved) return response.writeHead(404).end();
  // Keep at most one SMB file staged. Open response streams can finish when the cache changes.
  let handle;
  try {
    if (saved.dest.mode === 'smb') {
      if (savedPlayback?.id !== id || savedPlayback.dest !== saved.dest) {
        if (savedPlayback?.loading) return response.writeHead(503).end();
        const prior = savedPlayback;
        const entry = { id, dest: saved.dest, loading: true };
        savedPlayback = entry;
        clearTimeout(prior?.timer);
        if (prior) void prior.file.then(file => file.close()).catch(() => {});
        entry.file = openSavedRecording(saved.dest, directories, saved.name, stateDir);
        try { await entry.file; }
        catch (error) { if (savedPlayback === entry) savedPlayback = undefined; throw error; }
        finally { entry.loading = false; }
      }
      const entry = savedPlayback;
      const cached = await entry.file;
      if (savedPlayback !== entry) return response.writeHead(503).end();
      // Each response owns its descriptor, so aborting a seek leaves the cache intact.
      handle = await open(`/proc/self/fd/${cached.fd}`, 'r');
      if (savedPlayback !== entry) return response.writeHead(503).end();
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        if (savedPlayback === entry) savedPlayback = undefined;
        void cached.close().catch(() => {});
      }, 15 * 60_000).unref();
    } else {
      handle = await openSavedRecording(saved.dest, directories, saved.name, stateDir);
    }
    const { size } = await handle.stat();
    const range = request.headers.range;
    const match = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
    const start = match ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if ((range && !match) || !Number.isSafeInteger(start) || start > end) {
      return response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    }
    const headers = {
      'Content-Type': 'video/mp2t', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    const stream = handle.createReadStream({ start, end, autoClose: false });
    response.writeHead(range ? 206 : 200, headers);
    await pipeline(stream, response);
  } catch {
    if (!response.headersSent) response.writeHead(503).end();
    else response.destroy();
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function watchRecording(response, id) {
  const job = captureJobs().find(item => item.id === id && ['recording', 'completed', 'partial'].includes(item.status));
  if (!job) return response.writeHead(404).end('This recording is unavailable for playback.');
  if (job.status !== 'recording' && !await captureWorker.playbackAsset(id, 'index.m3u8')) {
    return response.writeHead(404).end('This recording’s temporary playback window has ended.');
  }
  render(response, job.title, `${navigation('recordings')}<section class="card watch">
    <h1>${escapeHtml(job.title)}</h1>
    <video controls playsinline preload="metadata" data-manifest="/recordings/media/${id}/index.m3u8"></video>
    <p class="muted" role="status">Preparing playback…</p>
    <dialog class="card" id="resume-recording">
      <form method="dialog">
        <h2>Resume recording?</h2>
        <p class="muted">You’ve already watched part of this recording.</p>
        <div class="actions">
          <button class="secondary" value="restart">Start over</button>
          <button value="resume" autofocus>Resume</button>
        </div>
      </form>
    </dialog>
    <script src="/hls.min.js" defer></script><script src="/watch.js" defer></script>
    </section>`);
}

async function sendPlaybackAsset(response, id, name, fromBeginning = false) {
  const asset = await captureWorker?.playbackAsset(id, name);
  if (!asset) {
    const preparing = name === 'index.m3u8' && captureJobs().some(job => job.id === id && job.status === 'recording');
    return response.writeHead(preparing ? 204 : 404).end();
  }
  if (fromBeginning && name === 'index.m3u8') {
    const manifest = await readFile(asset.path, 'utf8').catch(() => null);
    if (!manifest) return response.writeHead(503).end();
    return response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' })
      .end(manifest.replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n'));
  }
  const file = await open(asset.path, 'r').catch(() => null);
  if (!file) return response.writeHead(404).end();
  try {
    const info = await file.stat();
    response.writeHead(200, {
      'Content-Type': name === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      'Content-Length': info.size,
    });
    await pipeline(file.createReadStream(), response);
  } finally {
    await file.close().catch(() => {});
  }
}

function confirmJobDeletion(response, id) {
  const job = captureJobs().find(item => item.id === id && removableJob(item));
  if (!job) {
    response.writeHead(404).end('Recording job not found.');
    return;
  }
  render(response, 'Delete recording', `${navigation('recordings')}<section class="card setup">
    <h1>Delete recording?</h1><p>${escapeHtml(job.title)}</p>
    <p class="muted">This removes the job and any saved recording file.</p>
    <form method="post" action="/recordings/delete">
      <input type="hidden" name="token" value="${formToken}">
      <input type="hidden" name="job" value="${escapeHtml(job.id)}">
      <div class="actions"><a href="/" class="button secondary">Cancel</a><button class="danger">Delete recording</button></div>
    </form></section>`);
}

function confirmSeriesDeletion(response, id) {
  const rule = captureWorker?.series().find(item => item.id === id);
  if (!rule) return response.writeHead(404).end('Series not found.');
  render(response, 'Delete series', `${navigation('recordings')}<section class="card setup">
    <h1>Delete series and episodes?</h1><p>${escapeHtml(rule.title)}</p>
    <p>Upcoming episodes will be cancelled and saved recordings will be deleted.</p>
    <form method="post" action="/recordings/series/delete">
      <input type="hidden" name="token" value="${formToken}">
      <input type="hidden" name="series" value="${escapeHtml(rule.id)}">
      <div class="actions"><a href="/" class="button secondary">Keep series</a><button class="danger">Delete series</button></div>
    </form></section>`);
}

async function recordingsPage(response, notice = '', confirmName = '') {
  const revision = storageRevision;
  let files;
  try {
    files = storage ? await listRecordings(storage, directories) : [];
  } catch {
    render(response, 'Recordings', `${navigation('recordings')}<section class="card"><h1>Recordings</h1>
      <h2>Recorder jobs</h2>${captureStatus()}<p role="alert">Could not read the saved destination. <a href="/settings">Check storage settings</a>.</p></section>`, 503);
    return;
  }
  if (confirmName && files.some(file => file.name === confirmName)) {
    render(response, 'Delete recording', `${navigation('recordings')}<section class="card setup">
      <h1>Delete recording?</h1><p>${escapeHtml(confirmName)}</p>
      <p class="muted">This permanently deletes the file from your recording destination.</p>
      <form method="post" action="/recordings/delete">
        <input type="hidden" name="token" value="${formToken}">
        <input type="hidden" name="storage" value="${revision}">
        <input type="hidden" name="name" value="${escapeHtml(confirmName)}">
        <div class="actions"><a href="/" class="button secondary">Cancel</a><button class="danger">Delete recording</button></div>
      </form></section>`);
    return;
  }
  const formatSize = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 });
  const list = files.sort((a, b) => a.name.localeCompare(b.name)).map(file => `<li>
    <div><strong>${escapeHtml(file.name)}</strong><small>${formatSize.format(file.size / 1_000_000)}</small></div>
    <a class="button secondary" href="/recordings/delete?name=${encodeURIComponent(file.name)}">Delete</a></li>`).join('');
  response.setHeader('Refresh', '10; url=/');
  render(response, 'Recordings', `${navigation('recordings')}<section class="card"><h1>Recordings</h1>
    <h2>Recorder jobs</h2>${captureStatus()}<h2>Saved files</h2>
    ${notice || confirmName ? `<p class="notice" role="status">${escapeHtml(notice || 'Recording not found.')}</p>` : ''}
    ${list ? `<ul class="recordings">${list}</ul>` : '<p class="muted">No recordings in this destination yet.</p>'}
    </section>`);
}

async function removeRecording(request, response) {
  const { fields, status } = await formFields(request).catch(() => ({ status: 400 }));
  if (!fields) {
    response.writeHead(status).end();
    return;
  }
  const jobId = fields.get('job');
  if (storageBusy || (!jobId && (!storage || fields.get('storage') !== storageRevision))) {
    response.writeHead(409).end('The storage destination changed or is busy. Return to Recordings and try again.');
    return;
  }
  storageBusy = true;
  try {
    const name = fields.get('name');
    if (jobId) await captureWorker.remove(jobId);
    else if (!await captureWorker.removeSavedFile(name)) await deleteRecording(storage, directories, name);
    response.writeHead(303, { Location: '/?deleted' }).end();
  } catch {
    await recordingsPage(response, 'The recording could not be deleted. Check that it exists and that the recorder has delete permission.');
  } finally {
    storageBusy = false;
  }
}

function page(response, config, notice, codeStatus = 200) {
  const code = !identity.recorderId && expiresAtMs > Date.now() ? identity.code : null;
  const pairing = code ? `<p class="muted">Pairing code</p><strong class="code">${code.match(/.{4}/g).join('-')}</strong>
    <a class="button" href="${origin}/#recorder=${code}">Open Tivaro sign-in</a>` : '';
  render(response, name, `${navigation('settings')}<h1>${escapeHtml(name)}</h1>
    <div class="dashboard"><aside class="sidebar"><section class="card">
      <h2>Tivaro connection</h2>
      ${cloudEnabled?`<p class="muted">${escapeHtml(status)}</p>${pairing}`:`<form method="post" action="/enable-cloud"><input type="hidden" name="token" value="${formToken}"><button>Enable Google remote recording</button></form>`}
      <div class="actions"><a href="/settings">Refresh status</a><a href="/playlists">Manage playlists</a></div></section>
      ${lan.form(formToken,escapeHtml)}
      <section class="card"><h2>Admin account</h2>
        <form method="post" action="/account">
          <input type="hidden" name="token" value="${formToken}">
          <label class="field">Username <input name="username" value="${escapeHtml(admin.username)}"
            autocomplete="username" maxlength="32" autocapitalize="none" spellcheck="false" required></label>
          <label class="field">Current password <input name="current" type="password" autocomplete="current-password" required></label>
          <label class="field">New password <input name="password" type="password" autocomplete="new-password"
            minlength="8" maxlength="128" placeholder="Leave blank to keep your password"></label>
          <label class="field">Confirm new password <input name="confirmation" type="password" autocomplete="new-password" maxlength="128"></label>
          <button class="secondary">Save admin account</button>
        </form>
      </section></aside>
      <section class="card">${storageForm(config, notice)}</section></div>`, codeStatus);
}

let accountBusy = false;
async function changeAdminAccount(request, response) {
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
    const password = fields.get('password') ?? '';
    if (password !== (fields.get('confirmation') ?? '') || (password && (password.length < 8 || password.length > 128))) {
      return page(response, storage ?? { mode: 'local' }, 'Enter a matching new password of 8 to 128 characters.', 400);
    }
    if (!await validPassword(admin.username, fields.get('current'))) {
      return page(response, storage ?? { mode: 'local' }, 'The current password could not be verified.', 403);
    }
    if (username !== admin.username || password) {
      const salt = password ? randomBytes(16) : admin.salt;
      await persistAdmin(username, salt, password ? await derive(password, salt, 32) : admin.hash);
      sessions.clear();
      startSession(response);
    }
    response.writeHead(303, { Location: '/settings?account=saved' }).end();
  } catch {
    if (!response.destroyed) page(response, storage ?? { mode: 'local' }, 'Could not save the admin account.', 500);
  } finally {
    accountBusy = false;
  }
}

async function handleRequest(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'self'; img-src 'self'; script-src 'self'; connect-src 'self'; media-src 'self' blob:");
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
  if (request.url === '/lan/jobs') return lan.handle(request,response);
  if (request.method === 'POST' && !recorderFormOrigin(request)) {
    response.writeHead(403).end('Open the recorder by its Docker host IP address to save changes.');
    return;
  }
  if (request.method === 'POST' && request.url === '/login') {
    await signIn(request, response);
    return;
  }
  const url = new URL(request.url, 'http://localhost');
  const watch = request.method === 'GET' && watchPath.exec(url.pathname);
  const media = request.method === 'GET' && mediaPath.exec(url.pathname);
  const probe = request.method === 'HEAD' &&
    /^\/recordings\/media\/([a-f0-9-]{36})\/(index\.m3u8|saved\.ts)$/.exec(url.pathname);
  if (probe) {
    if (!playbackAuthorized(request, probe[1])) return response.writeHead(401).end();
    const available = probe[2] === 'saved.ts'
      ? captureWorker?.savedPlayback(probe[1])
      : captureJobs().some(job => job.id === probe[1] && ['recording', 'completed', 'partial'].includes(job.status));
    return response.writeHead(available ? 204 : 404).end();
  }
  const saved = request.method === 'GET' && /^\/recordings\/media\/([a-f0-9-]{36})\/saved\.ts$/.exec(url.pathname);
  if (saved) {
    if (!playbackAuthorized(request, saved[1])) return response.writeHead(401).end();
    return serveSavedRecording(request, response, saved[1]);
  }
  if (media && playbackAuthorized(request, media[1])) {
    if (media[2] === 'index.m3u8') {
      for (let attempt = 0; attempt < 12 && !response.destroyed; attempt++) {
        if (await captureWorker?.playbackAsset(media[1], media[2])) break;
        await delay(1000);
      }
      if (response.destroyed) return;
      if (!await captureWorker?.playbackAsset(media[1], media[2])) return response.writeHead(503).end();
    }
    return sendPlaybackAsset(response, media[1], media[2], true);
  }
  if (!signedIn(request)) {
    if (media) response.writeHead(401).end();
    else signInPage(response, '', 200, watch ? url.pathname : '/');
    return;
  }
  if (watch) return watchRecording(response, watch[1]);
  if (media) return sendPlaybackAsset(response, media[1], media[2]);
  if (request.method === 'GET' && url.pathname === '/') {
    if (storage || captureJobs().length || url.searchParams.has('deleted')) await recordingsPage(response, url.searchParams.has('deleted') ? 'Recording deleted.' : '');
    else page(response, { mode: 'local' });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/playlists') {
    playlistsPage(response);
    return;
  }
  if (request.method === 'GET' && url.pathname === '/settings') {
    page(response, storage ?? { mode: 'local' }, url.searchParams.get('account') === 'saved' ? 'Admin account saved.' : '');
    return;
  }
  if (request.method === 'GET' && url.pathname === '/recordings/series/delete') {
    return confirmSeriesDeletion(response, url.searchParams.get('series'));
  }
  if (request.method === 'GET' && url.pathname === '/recordings/delete') {
    const job = url.searchParams.get('job');
    if (job) return confirmJobDeletion(response, job);
    if (!storage) return response.writeHead(404).end();
    await recordingsPage(response, '', url.searchParams.get('name'));
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(404).end();
    return;
  }
  if (request.url === '/enable-cloud') {
    const { fields } = await formFields(request);
    if (!fields) return response.writeHead(403).end();
    if (!cloudEnabled) {
      await save({...identity,cloud:true});
      cloudEnabled=true;
      poll();
    }
    return response.writeHead(303,{Location:'/settings'}).end();
  }
  if (request.url === '/lan') {
    const { fields } = await formFields(request);
    if (!fields) return response.writeHead(403).end();
    if (playlistsBusy) return response.writeHead(409).end();
    playlistsBusy=true;
    try {
      await lan.configure(fields);
      response.writeHead(303,{Location:'/settings'}).end();
    } catch {page(response, storage??{mode:'local'},'Cannot save the local playlist. Check Xtream credentials and pending recordings.',400);}
    finally {playlistsBusy=false;}
    return;
  }
  if (request.url === '/logout') {
    const { fields, status } = await formFields(request).catch(() => ({ status: 400 }));
    if (!fields) {
      response.writeHead(status).end();
      return;
    }
    sessions.delete(sessionId(request));
    response.writeHead(303, { Location: '/', 'Set-Cookie': 'tivaro_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' }).end();
    return;
  }
  if (['/recordings/series/cancel', '/recordings/series/delete'].includes(request.url)) {
    const { fields, status } = await formFields(request).catch(() => ({ status: 400 }));
    if (!fields) return response.writeHead(status).end();
    const id = fields.get('series');
    const deleting = request.url.endsWith('/delete');
    if (!captureWorker?.series().some(rule => rule.id === id && (deleting || rule.enabled))) {
      return recordingsPage(response, 'This series is no longer available.');
    }
    try {
      await api(deleting ? 'recordingSeriesDeviceDelete' : 'recordingSeriesDeviceCancel',
        { id, recorderId: identity.recorderId, profileUid: identity.profileUid });
      return recordingsPage(response, deleting ? 'Series deletion requested.' : 'Series cancelled.');
    } catch {
      return recordingsPage(response, 'Could not update this series. Check the recorder account connection.');
    }
  }
  if (request.url === '/recordings/stop') {
    await stopRecordingJob(request, response);
    return;
  }
  if (request.url === '/recordings/delete') {
    await removeRecording(request, response);
    return;
  }
  if (request.url === '/playlists') {
    await updatePlaylist(request, response);
    return;
  }
  if (request.url === '/account') {
    await changeAdminAccount(request, response);
    return;
  }
  if (request.url !== '/storage') {
    response.writeHead(404).end();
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
      storageRevision = randomBytes(16).toString('hex');
      response.writeHead(303, { Location: '/' }).end();
      return;
    }
    page(response, config, 'Storage test passed. The recorder created, read, and deleted a test file.');
  } catch (error) {
    page(response, config, error.message, 400);
  } finally {
    storageBusy = false;
  }
}

const cloudWorker = await startCaptureWorker({
  stateDir, directories, getStorage: () => storage, api,
  playbackHost: automaticLan ? listeners.find(isLanAddress) : (isLanAddress(bind) ? bind : undefined),
  getAccount: () => identity.recorderId ? {
    recorderId: identity.recorderId, profileUid: identity.profileUid, sources: sourcesForRecorder(),
  } : null,
});

let cloudEnabled=Boolean(identity.recorderId || identity.cloud);
if(cloudEnabled) poll();
const forJob=id=>lan.worker.list().some(j=>j.id===id)?lan.worker:cloudWorker;
captureWorker={
  list:()=>[...lan.worker.list(),...cloudWorker.list()].sort((a,b)=>b.startMs-a.startMs),
  series:()=>cloudWorker.series(),
  savedPlayback:id=>forJob(id).savedPlayback(id),
  playbackAsset:(id,file)=>forJob(id).playbackAsset(id,file),
  stop:id=>forJob(id).stop(id),
  remove:id=>forJob(id).remove(id),
  removeSavedFile:name=>forJob(name.slice(-39,-3)).removeSavedFile(name)
};
for (const address of listeners) {
  createServer((request, response) => {
    handleRequest(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500).end('The recorder could not process the request.');
      else response.destroy();
    });
  }).listen(port, address);
}
