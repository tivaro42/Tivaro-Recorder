import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { commitCapture } from './storage.mjs';

function xtreamUrl(source, channelId) {
  if (source?.type !== 'XTREAM' || !/^\d{1,20}$/.test(channelId)) throw new Error('Unsupported live source');
  const slots = {
    PRIMARY: source.serverUrl, BACKUP_1: source.backupUrl1,
    BACKUP_2: source.backupUrl2, BACKUP_3: source.backupUrl3,
  };
  const url = new URL(slots[source.preferredServerSlot] || source.serverUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid provider');
  url.pathname = url.pathname.replace(/\/(?:player_api|get|xmltv)\.php$/i, '').replace(/\/$/, '') +
    '/live/' + [source.username, source.password, channelId].map(encodeURIComponent).join('/') + '.ts';
  url.search = '';
  url.hash = '';
  return url;
}

const terminal = new Set(['completed', 'partial', 'failed', 'missed']);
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

  const update = job => save({ ...jobs, [job.id]: job });
  const report = (account, job) => api('recordingReport', { ...account, id: job.id, status: job.status });
  const work = async () => {
    const current = getAccount();
    if (!current) return;
    const { sources, ...account } = current;
    for (const job of Object.values(jobs)) {
      if (job.recorderId !== account.recorderId) continue;
      if (job.status === 'recording') {
        await unlink(join(spool, job.id + '.tmp')).catch(() => {});
        await update({ ...job, status: 'failed' });
      }
      if (terminal.has(jobs[job.id].status)) {
        try {
          await report(account, jobs[job.id]);
          const next = { ...jobs };
          delete next[job.id];
          await save(next);
        } catch {
          // Keep terminal reports until Firebase acknowledges them.
        }
      }
    }
    try {
      const { jobs: incoming } = await api('recordingPending', account);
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
    if (!due) return;
    const dest = getStorage();
    const output = join(spool, due.id + '.tmp');
    const job = { ...due, status: 'recording' };
    if (!dest) {
      await update({ ...job, status: 'failed' });
      return;
    }
    const source = sources?.find(source => source.id === job.sourceId);
    if (!source) return;
    // The claim state is durable before any provider request.
    await update(job);
    await report(account, job).catch(() => {});
    try {
      const url = xtreamUrl(source.playlist, job.channelId);
      const stop = AbortSignal.timeout(Math.max(1, job.endMs - Date.now()));
      const response = await fetch(url, { signal: stop, redirect: 'error', cache: 'no-store' });
      if (!response.ok || !response.body) throw new Error('Source unavailable');
      let bytes = 0;
      try {
        await pipeline(response.body, async function* (chunks) {
          for await (const chunk of chunks) {
            if (bytes === 0 && chunk[0] !== 0x47) throw new Error('Provider did not send MPEG-TS');
            bytes += chunk.length;
            if (bytes > MAX_BYTES) throw new Error('Recording exceeds spool limit');
            yield chunk;
          }
        }, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
      } catch (error) {
        if (!stop.aborted) throw error;
      }
      const completed = stop.aborted || Date.now() >= job.endMs;
      const file = await stat(output);
      if (file.size < 188) throw new Error('No recording data');
      const title = job.title.replace(/[^A-Za-z0-9 _().-]/g, '').trim().slice(0, 100);
      await commitCapture(dest, directories, output, `Tivaro ${title || 'Recording'} ${job.id}.ts`);
      await update({ ...job, status: completed ? 'completed' : 'partial' });
    } catch {
      await update({ ...job, status: 'failed' });
    } finally {
      await unlink(output).catch(() => {});
    }
  };

  async function tick() {
    await work().catch(() => {});
    setTimeout(tick, 5000);
  }
  tick();
}
