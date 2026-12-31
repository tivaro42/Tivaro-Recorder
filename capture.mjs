import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requestStream, StreamError, xtreamStream } from './live-stream.mjs';
import { createPlayback } from './playback.mjs';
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
  return new Set(channels.map(channel => String(channel?.stream_id ?? '')).filter(id => /^\d{1,20}$/.test(id))).size;
}

const normalizedTitle = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
export function seriesAirings(rows, rule, now) {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(row => {
    if (typeof row.title !== 'string') return [];
    const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(row.title)
      ? Buffer.from(row.title, 'base64').toString('utf8') : '';
    const title = [row.title, decoded].map(value => value.slice(0, 200).trim())
      .find(value => normalizedTitle(value) === normalizedTitle(rule.title));
    const startMs = Number(row.start_timestamp) * 1000;
    const endMs = Number(row.stop_timestamp ?? row.end_timestamp) * 1000;
    if (!title || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
        startMs <= 0 || endMs <= now || endMs <= startMs ||
        endMs - startMs > 12 * 3600000 || startMs > now + 7 * 86400000) return [];
    const rawEpisode = String(row.episode_num ?? '');
    const episode = rawEpisode !== '0' && /^[a-zA-Z0-9_.:-]{1,64}$/.test(rawEpisode) ? rawEpisode : undefined;
    return [{ sourceId: rule.sourceId, channelId: rule.channelId, title, startMs, endMs, episode }];
  }).sort((a, b) => a.startMs - b.startMs).slice(0, 24);
}

async function loadSeriesAirings(playlist, rule, action = 'get_simple_data_table') {
  const url = xtreamBase(playlist);
  url.pathname = url.pathname.replace(/\/$/, '') + '/player_api.php';
  url.search = new URLSearchParams({
    username: playlist.username, password: playlist.password, action, limit: '200',
    stream_id: rule.channelId,
  }).toString();
  const { response } = await requestStream(url, AbortSignal.timeout(12_000));
  if (!response.ok || !response.body) throw new Error('Guide unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4 * 1024 ** 2) throw new Error('Guide too large');
    chunks.push(chunk);
  }
  const listings = JSON.parse(Buffer.concat(chunks).toString('utf8')).epg_listings;
  if (!Array.isArray(listings) || listings.length === 0) throw new Error('Guide unavailable');
  return seriesAirings(listings, rule, Date.now());
}

const terminal = new Set(['completed', 'partial', 'failed', 'missed', 'cancelled']);
export function captureFilename(job) {
  const title = job.title.replace(/[^A-Za-z0-9 _().-]/g, '').trim().slice(0, 100);
  return `Tivaro ${title || 'Recording'} ${job.id}.ts`;
}
function storageKey(dest, directories) {
  return createHash('sha256').update(JSON.stringify(dest.mode === 'smb'
    ? [dest.mode, dest.host, dest.share, dest.folder ?? ''] : [dest.mode, directories[dest.mode]])).digest('hex');
}
const MAX_BYTES = 20 * 1024 ** 3;
export async function startCaptureWorker({ stateDir, directories, getStorage, getAccount, api, playbackHost }) {
  const playback = await createPlayback(stateDir);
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
  let active;
  function mutate(change) {
    const saved = pendingWrite.then(() => save(change(jobs)));
    pendingWrite = saved.catch(() => {});
    return saved;
  }
  const update = job => mutate(current => ({ ...current, [job.id]: job }));
  const report = (account, job) => api('recordingReport', { ...account, id: job.id, status: job.status, reason: job.reason,
    startMs: job.seriesId ? job.startMs : undefined, endMs: job.seriesId ? job.endMs : undefined,
    playbackHost: ['recording', 'completed', 'partial'].includes(job.status) ? playbackHost : undefined,
    captureStartedAtMs: job.captureStartedAtMs, captureEndedAtMs: job.captureEndedAtMs });
  const captureTimes = state => ({
    captureStartedAtMs: state.startedAtMs, captureEndedAtMs: state.endedAtMs,
  });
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

  async function stopJob(account, requested) {
    if (active?.id === requested.id && active.recorderId === account.recorderId) {
      if (!active.finalizing) active.controller.abort();
      return;
    }
    await mutate(current => {
      const job = current[requested.id] ?? { ...requested, recorderId: account.recorderId };
      if (job.recorderId !== account.recorderId || !['queued', 'scheduled'].includes(job.status)) return current;
      return { ...current, [job.id]: { ...job, status: 'cancelled', stopRequested: false, reported: false } };
    });
  }

  let seriesRules = [];
  let seriesRefresh = 0;
  let seriesConfig = '';
  let refreshingSeries = false;
  async function refreshSeries(account, sources, rules) {
    if (refreshingSeries || !sources) return;
    const config = JSON.stringify([account.recorderId, rules]);
    if (config === seriesConfig && Date.now() < seriesRefresh) return;
    seriesConfig = config;
    seriesRefresh = Date.now() + 15 * 60_000;
    refreshingSeries = true;
    try {
      for (const rule of rules.filter(item => item.enabled)) {
        if (getAccount()?.recorderId !== account.recorderId) break;
        const source = sources.find(item => item.id === rule.sourceId);
        if (!source) continue;
        const airings = await loadSeriesAirings(source.playlist, rule).catch(() =>
          loadSeriesAirings(source.playlist, rule, 'get_short_epg').catch(() => []));
        const knownStarts = airings.map(airing => airing.startMs);
        for (const airing of airings) {
          await api('recordingSeriesAiring', { ...account, ...airing, knownStarts, seriesId: rule.id }).catch(() => {});
        }
      }
    } finally {
      refreshingSeries = false;
    }
  }

  const work = async () => {
    const current = getAccount();
    if (!current) return;
    const { sources, ...account } = current;
    for (const job of Object.values(jobs)) {
      if (job.recorderId !== account.recorderId) continue;
      if (job.status === 'recording' && job.id !== active?.id) {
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
            const old = Object.values(next).filter(item => item.reported && !item.deleting && (!item.seriesId || item.status === 'deleted')).sort((a, b) => b.endMs - a.endMs).slice(50);
            for (const item of old) delete next[item.id];
            return next;
          });
        } catch {
          // Keep terminal reports until Firebase acknowledges them.
        }
      }
    }
    try {
      const { jobs: incoming, deletions = [], stops = [], rules = [] } = await api('recordingPending', { ...account, playbackHost });
      seriesRules = rules.map(rule => ({ ...rule, recorderId: account.recorderId }));
      void refreshSeries(account, sources, rules).catch(() => {});
      const enabledSeries = new Set(rules.filter(rule => rule.enabled).map(rule => rule.id));
      for (const job of Object.values(jobs)) {
        if (job.seriesId && !enabledSeries.has(job.seriesId) && job.status === 'scheduled') await stopJob(account, job);
      }
      for (const job of stops) await stopJob(account, job);
      for (const job of deletions) {
        try {
          await removeJob(account, job);
        } catch {
          await api('recordingDeleteResult', { ...account, id: job.id, deleted: false }).catch(() => {});
        }
      }
      for (const job of incoming) {
        const stored = jobs[job.id];
        if (stored) {
          if (job.seriesId && stored.status === 'scheduled' && !job.stopRequested &&
              ['queued', 'scheduled'].includes(job.status) && enabledSeries.has(job.seriesId) &&
              (stored.endMs !== job.endMs || stored.startMs !== job.startMs || stored.episode !== job.episode)) {
            await update({ ...stored, ...job, status: 'scheduled' });
          }
          continue;
        }
        if (job.stopRequested || (job.seriesId && !enabledSeries.has(job.seriesId))) {
          await stopJob(account, job);
          continue;
        }
        await update({ ...job, recorderId: account.recorderId, status: 'scheduled' });
      }
    } catch {
      // Previously accepted schedules remain available during network outages.
    }
    const capturing = active;
    const recording = capturing && jobs[capturing.id];
    if (recording?.status === 'recording' && recording.recorderId === account.recorderId && capturing.startedAtMs) {
      const version = capturing.endedAtMs ?? capturing.startedAtMs;
      if (capturing.reportedTiming !== version) {
        try {
          const result = await report(account, { ...recording, ...captureTimes(capturing) });
          if (result?.job?.stopRequested) await stopJob(account, recording);
          capturing.reportedTiming = version;
        } catch {
          // Retry on the next poll, independently of the stream capture.
        }
      }
    }
    const scheduled = Object.values(jobs).filter(job => job.recorderId === account.recorderId && job.status === 'scheduled')
      .sort((a, b) => a.startMs - b.startMs);
    for (const job of scheduled) {
      if (Date.now() >= job.latestStartMs) {
        await mutate(current => current[job.id]?.status === 'scheduled'
          ? { ...current, [job.id]: { ...current[job.id], status: 'missed' } }
          : current);
        continue;
      }
      if (!job.acknowledged) {
        try {
          const result = await report(account, job);
          if (result?.job?.stopRequested) await stopJob(account, job);
          else await mutate(current => current[job.id]?.status === 'scheduled'
            ? { ...current, [job.id]: { ...current[job.id], acknowledged: true } }
            : current);
        } catch {
          // One failed report should not delay every previously accepted schedule.
          break;
        }
      }
    }
    const due = scheduled.find(job => jobs[job.id].status === 'scheduled' &&
      Date.now() >= job.startMs && Date.now() < job.latestStartMs);
    if (!due || active) return;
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
    const captureState = { id: job.id, recorderId: account.recorderId, controller: new AbortController(), finalizing: false };
    active = captureState;
    // Run capture separately so stop commands remain responsive.
    capture(account, job, source, dest, output, captureState).catch(() => {}).finally(() => { active = undefined; });
  };

  async function capture(account, job, source, dest, output, captureState) {
    await update(job);
    const result = await report(account, job).catch(() => {});
    if (result?.rescheduled && result.job) {
      await update({ ...job, ...result.job, status: 'scheduled' });
      return;
    }
    if (result?.job?.stopRequested) captureState.controller.abort();
    const requestedStop = captureState.controller.signal;
    let finishPlayback;
    let reason = 'provider-unavailable';
    try {
      if (requestedStop.aborted) {
        await update({ ...job, status: 'cancelled', stopRequested: false });
        return;
      }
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
      const deadline = AbortSignal.timeout(Math.max(1, job.endMs - Date.now()));
      const stop = AbortSignal.any([deadline, requestedStop]);
      let bytes = 0;
      finishPlayback = await playback.start(job.id, output).catch(() => null);
      try {
        await pipeline(xtreamStream(hls, ts, stop, approvedOrigins), async function* (chunks) {
          for await (const chunk of chunks) {
            if (chunk.length && !captureState.startedAtMs) captureState.startedAtMs = Date.now();
            bytes += chunk.length;
            if (bytes > MAX_BYTES) throw new Error('Recording exceeds spool limit');
            yield chunk;
          }
        }, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
      } catch (error) {
        if (!stop.aborted && (!bytes || !(error instanceof StreamError))) throw error;
      } finally {
        captureState.finalizing = true;
        if (captureState.startedAtMs) captureState.endedAtMs = Date.now();
        await finishPlayback?.().catch(() => {});
        finishPlayback = undefined;
      }
      const file = await stat(output).catch(error => {
        if (error.code === 'ENOENT' && requestedStop.aborted) return null;
        throw error;
      });
      if (requestedStop.aborted && (!file || file.size < 188)) {
        await update({ ...job, status: 'cancelled', stopRequested: false });
        return;
      }
      if (!file || file.size < 188) throw new Error('No recording data');
      const completed = !requestedStop.aborted && (deadline.aborted || Date.now() >= job.endMs);
      reason = 'storage-write-failed';
      await commitCapture(dest, directories, output, captureFilename(job));
      await update({ ...job, ...captureTimes(captureState), destination: storageKey(dest, directories), status: completed ? 'completed' : 'partial', stopRequested: false });
    } catch (error) {
      await update({ ...job, ...captureTimes(captureState), status: 'failed', stopRequested: false, reason: error instanceof StreamError || error instanceof StorageError ? error.reason : reason });
    } finally {
      await finishPlayback?.().catch(() => {});
      await unlink(output).catch(() => {});
    }
  }

  async function tick() {
    await work().catch(() => {});
    setTimeout(tick, 5000);
  }
  tick();
  return {
    async enqueue(job) {
      await mutate(current => {
        if (job.recorderId !== 'local' || getAccount()?.recorderId !== 'local' || current[job.id]) throw Error('Duplicate or invalid booking');
        const queued = Object.values(current).filter(j => ['scheduled','recording'].includes(j.status));
        if (queued.length >= 100 || queued.some(j => j.startMs < job.endMs && j.endMs > job.startMs)) throw Error('Schedule conflict');
        return {...current,[job.id]:job};
      });
    },
    series() {
      const account = getAccount();
      return seriesRules.filter(rule => rule.recorderId === account?.recorderId);
    },
    savedPlayback(id) {
      const job = jobs[id];
      const dest = getStorage();
      if (!job || !dest || job.recorderId !== getAccount()?.recorderId ||
          !['completed', 'partial'].includes(job.status) || job.deleting ||
          (job.destination && job.destination !== storageKey(dest, directories))) return null;
      return { dest, name: captureFilename(job) };
    },
    async playbackAsset(id, name) {
      const job = jobs[id];
      const account = getAccount();
      if (!job || !account || job.recorderId !== account.recorderId ||
          !['recording', 'completed', 'partial'].includes(job.status)) return null;
      return playback.asset(id, name);
    },
    list() {
      const account = getAccount();
      return Object.values(jobs).filter(job => job.recorderId === account?.recorderId && job.status !== 'deleted')
        .map(job => active?.id === job.id && job.status === 'recording'
          ? { ...job, ...captureTimes(active), stopRequested: active.controller.signal.aborted } : job)
        .sort((a, b) => b.startMs - a.startMs);
    },
    async stop(id) {
      const current = getAccount();
      const job = jobs[id];
      if (!current || !job || job.recorderId !== current.recorderId ||
          !['queued', 'scheduled', 'recording'].includes(job.status)) {
        throw new Error('This recording is no longer running or scheduled.');
      }
      const { sources, ...account } = current;
      await stopJob(account, job);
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
