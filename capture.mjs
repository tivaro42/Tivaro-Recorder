import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requestStream, StreamError, xtreamStream } from './live-stream.mjs';
import { commitCapture, deleteRecording, listRecordings, StorageError } from './storage.mjs';

export function xtreamBase(source) {
  if (source?.type !== 'XTREAM') throw new Error('Home Recorder requires an Xtream source');
  const slots = {
    PRIMARY: source.serverUrl, BACKUP_1: source.backupUrl1,
    BACKUP_2: source.backupUrl2, BACKUP_3: source.backupUrl3,
  };
  const url = new URL(slots[source.preferredServerSlot] || source.serverUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid provider');
  url.pathname = url.pathname.replace(/\/(?:player_api|get|xmltv)\.php$/i, '').replace(/\/$/, '');
  url.search = '';
  url.hash = '';
  return url;
}

function xtreamUrl(source, channelId, extension) {
  if (!/^\d{1,20}$/.test(channelId)) throw new Error('Unsupported live source');
  const url = xtreamBase(source);
  url.pathname = url.pathname.replace(/\/$/, '') +
    '/live/' + [source.username, source.password, channelId].map(encodeURIComponent).join('/') + '.' + extension;
  return url;
}

export async function liveChannelCount(source) {
  const url = xtreamBase(source);
  url.pathname = url.pathname.replace(/\/$/, '') + '/player_api.php';
  url.search = new URLSearchParams({
    username: source.username, password: source.password, action: 'get_live_streams',
  }).toString();
  const { response } = await requestStream(url, AbortSignal.timeout(12_000));
  if (!response.ok || !response.body) throw new Error('Could not load live channels');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 30 * 1024 ** 2) throw new Error('Live channel list exceeds the size limit');
    chunks.push(chunk);
  }
  const channels = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(channels)) throw new Error('Provider did not return a live channel list');
  return new Set(channels.map(channel => channel?.stream_id).filter(id => /^\d{1,20}$/.test(id))).size;
}

const terminal = new Set(['completed', 'partial', 'failed', 'missed']);
export function captureFilename(job) {
  const title = job.title.replace(/[^A-Za-z0-9 _().-]/g, '').trim().slice(0, 100);
  return `Tivaro ${title || 'Recording'} ${job.id}.ts`;
}
function storageKey(dest, directories) {
  return createHash('sha256').update(JSON.stringify(dest.mode === 'smb'
    ? [dest.mode, dest.host, dest.share, dest.folder ?? ''] : [dest.mode, directories[dest.mode]])).digest('hex');
}
const MAX_BYTES = 20 * 1024 ** 3;
export async function startCaptureWorker({ stateDir, directories, getStorage, getAccount, api }) {
  const spool = join(stateDir, 'capture');
  await mkdir(spool, { recursive: true, mode: 0o700 });
  const ledger = join(spool, 'jobs.json');
  let jobs;
  try {
    jobs = JSON.parse(await readFile(ledger, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    jobs = {};
  }
  async function save(next) {
    await writeFile(ledger + '.tmp', JSON.stringify(next), { mode: 0o600 });
    await rename(ledger + '.tmp', ledger);
    jobs = next;
  }

  let pendingWrite = Promise.resolve();
  let activeJobId;
  function mutate(change) {
    const saved = pendingWrite.then(() => save(change(jobs)));
    pendingWrite = saved.catch(() => {});
    return saved;
  }
  const update = job => mutate(current => ({ ...current, [job.id]: job }));
  const report = (account, job) => api('recordingReport', { ...account, id: job.id, status: job.status, reason: job.reason });
  const removing = new Set();
  async function removeJob(account, requested) {
    const id = requested.id;
    const job = jobs[id] ?? { ...requested, recorderId: account.recorderId, reported: true };
    if (job.status === 'deleted') return;
    if (job.recorderId !== account.recorderId || !terminal.has(job.status) || removing.has(id)) return;
    removing.add(id);
    try {
      if (job.status === 'completed' || job.status === 'partial') {
        const dest = getStorage();
        if (!dest) throw new Error('Configure the original recording destination first.');
        const key = storageKey(dest, directories);
        if (job.destination && key !== job.destination) throw new Error('Restore the original recording destination first.');
        const name = captureFilename(job);
        const exists = (await listRecordings(dest, directories)).some(file => file.name === name);
        if (!exists && !job.deleting && !job.destination) throw new Error('The recording was not found in the configured destination.');
        await update({ ...job, deleting: true, destination: key });
        if (exists) {
          try {
            await deleteRecording(dest, directories, name);
          } catch (error) {
            await update({ ...job, deleting: false });
            throw error;
          }
        }
      }
      await update({ ...job, status: 'deleted', previousStatus: job.status, deleting: false, reported: false });
    } finally {
      removing.delete(id);
    }
  }

  async function publishDeletion(account, job) {
    try {
      // A terminal status can still be pending delivery after a network outage.
      await api('recordingDeleteResult', { ...account, id: job.id, deleted: true });
    } catch (error) {
      if (error.code === 'recording-job-not-found') return;
      if (error.code !== 'recording-not-removable' || !job.previousStatus) throw error;
      await report(account, { ...job, status: job.previousStatus });
      await api('recordingDeleteResult', { ...account, id: job.id, deleted: true });
    }
  }

  const work = async () => {
    const current = getAccount();
    if (!current) return;
    const { sources, ...account } = current;
    for (const job of Object.values(jobs)) {
      if (job.recorderId !== account.recorderId) continue;
      if (job.status === 'recording' && job.id !== activeJobId) {
        await unlink(join(spool, job.id + '.tmp')).catch(() => {});
        await update({ ...job, status: 'failed', reason: 'interrupted' });
      }
      if (job.deleting) await removeJob(account, job).catch(() => {});
      const stored = jobs[job.id];
      if (stored && (terminal.has(stored.status) || stored.status === 'deleted') && !stored.reported) {
        try {
          if (stored.status === 'deleted') await publishDeletion(account, stored);
          else await report(account, stored);
          await mutate(current => {
            const next = { ...current, [job.id]: { ...current[job.id], reported: true } };
            const old = Object.values(next).filter(item => item.reported && !item.deleting).sort((a, b) => b.endMs - a.endMs).slice(50);
            for (const item of old) delete next[item.id];
            return next;
          });
        } catch {
          // Keep terminal reports until Firebase acknowledges them.
        }
      }
    }
    try {
      const { jobs: incoming, deletions = [] } = await api('recordingPending', account);
      for (const job of deletions) {
        try {
          await removeJob(account, job);
        } catch {
          await api('recordingDeleteResult', { ...account, id: job.id, deleted: false }).catch(() => {});
        }
      }
      for (const job of incoming) {
        if (jobs[job.id]) continue;
        await update({ ...job, recorderId: account.recorderId, status: 'scheduled' });
      }
    } catch {
      // Previously accepted schedules remain available during network outages.
    }
    const scheduled = Object.values(jobs).filter(job => job.recorderId === account.recorderId && job.status === 'scheduled')
      .sort((a, b) => a.startMs - b.startMs);
    for (const job of scheduled) {
      if (Date.now() >= job.latestStartMs) {
        await update({ ...job, status: 'missed' });
        continue;
      }
      if (!job.acknowledged) {
        try {
          await report(account, job);
          await update({ ...job, acknowledged: true });
        } catch {
          // One failed report should not delay every previously accepted schedule.
          break;
        }
      }
    }
    const due = scheduled.find(job => jobs[job.id].status === 'scheduled' &&
      Date.now() >= job.startMs && Date.now() < job.latestStartMs);
    if (!due || activeJobId) return;
    const dest = getStorage();
    const output = join(spool, due.id + '.tmp');
    const job = { ...due, status: 'recording' };
    if (!dest) {
      await update({ ...job, status: 'failed', reason: 'storage-unconfigured' });
      return;
    }
    const source = sources?.find(source => source.id === job.sourceId);
    if (!source) {
      if (sources) await update({ ...job, status: 'failed', reason: 'provider-unavailable' });
      return;
    }
    activeJobId = job.id;
    // Run capture separately so additional jobs get acknowledged while a stream is active.
    capture(account, job, source, dest, output).catch(() => {}).finally(() => { activeJobId = undefined; });
  };

  async function capture(account, job, source, dest, output) {
    // The claim state is durable before any provider request.
    await update(job);
    await report(account, job).catch(() => {});
    let reason = 'provider-unavailable';
    try {
      const playlist = source.playlist;
      const hls = xtreamUrl(playlist, job.channelId, 'm3u8');
      const ts = xtreamUrl(playlist, job.channelId, 'ts');
      const approvedOrigins = new Set([hls.origin]);
      for (const address of [playlist.serverUrl, playlist.backupUrl1, playlist.backupUrl2, playlist.backupUrl3]) {
        try {
          const url = new URL(address);
          if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) approvedOrigins.add(url.origin);
        } catch { /* A backup server is optional. */ }
      }
      const stop = AbortSignal.timeout(Math.max(1, job.endMs - Date.now()));
      let bytes = 0;
      try {
        await pipeline(xtreamStream(hls, ts, stop, approvedOrigins), async function* (chunks) {
          for await (const chunk of chunks) {
            bytes += chunk.length;
            if (bytes > MAX_BYTES) throw new Error('Recording exceeds spool limit');
            yield chunk;
          }
        }, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
      } catch (error) {
        if (!stop.aborted && (!bytes || !(error instanceof StreamError))) throw error;
      }
      const completed = stop.aborted || Date.now() >= job.endMs;
      const file = await stat(output);
      if (file.size < 188) throw new Error('No recording data');
      reason = 'storage-write-failed';
      await commitCapture(dest, directories, output, captureFilename(job));
      await update({ ...job, destination: storageKey(dest, directories), status: completed ? 'completed' : 'partial' });
    } catch (error) {
      await update({ ...job, status: 'failed', reason: error instanceof StreamError || error instanceof StorageError ? error.reason : reason });
    } finally {
      await unlink(output).catch(() => {});
    }
  }

  async function tick() {
    await work().catch(() => {});
    setTimeout(tick, 5000);
  }
  tick();
  return {
    list() {
      const account = getAccount();
      return Object.values(jobs).filter(job => job.recorderId === account?.recorderId && job.status !== 'deleted')
        .sort((a, b) => b.startMs - a.startMs);
    },
    async remove(id) {
      const current = getAccount();
      const job = jobs[id];
      if (!current || !job || job.recorderId !== current.recorderId || !terminal.has(job.status)) {
        throw new Error('This recording is no longer available to delete.');
      }
      const { sources, ...account } = current;
      if (removing.has(id)) throw new Error('Deletion is already in progress.');
      await removeJob(account, job);
    },
    async removeSavedFile(name) {
      const match = /^Tivaro ([A-Za-z0-9 _().-]{1,100}) ([a-f0-9-]{36})\.ts$/.exec(name);
      const current = getAccount();
      if (!current || !match || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(match[2])) return false;
      const [, title, id] = match;
      if (removing.has(id)) throw new Error('Deletion is already in progress.');
      const { sources, ...account } = current;
      const existing = jobs[id];
      if (existing && (!terminal.has(existing.status) || existing.recorderId !== account.recorderId ||
          captureFilename(existing) !== name)) return false;
      const now = Date.now();
      await removeJob(account, existing ?? {
        id, title, status: 'completed', startMs: now, endMs: now,
      });
      return true;
    },
  };
}
