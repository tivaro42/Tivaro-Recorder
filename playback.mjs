import { spawn } from 'node:child_process';
import { open, mkdir, readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const reserve = 1024 ** 3;
const maxPlaybackBytes = 4 * 1024 ** 3;
const retentionMs = 10 * 60_000;
const assetPattern = /^(index\.m3u8|segment-\d{8}\.ts)$/;

export async function createPlayback(stateDir) {
  const root = join(stateDir, 'playback');
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Playback is temporary. Capture jobs and saved recordings live elsewhere.
  for (const entry of await readdir(root)) await rm(join(root, entry), { recursive: true, force: true });
  const sessions = new Map();

  async function discard(session) {
    if (sessions.get(session.id) !== session) return;
    sessions.delete(session.id);
    clearTimeout(session.cleanup);
    await rm(session.directory, { recursive: true, force: true });
  }

  function expireWhenIdle(session) {
    clearTimeout(session.cleanup);
    session.cleanup = setTimeout(() => discard(session).catch(() => {}), retentionMs);
    session.cleanup.unref();
  }

  async function feed(session, input, child) {
    let file;
    try {
      let offset = 0;
      let nextSpaceCheck = 0;
      while (!session.closed) {
        if (!file) {
          try {
            file = await open(input, 'r');
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (session.finished) return;
            await delay(150);
            continue;
          }
        }
        const buffer = Buffer.allocUnsafe(64 * 1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) {
          if (session.finished) break;
          await delay(150);
          continue;
        }
        offset += bytesRead;
        if (offset >= maxPlaybackBytes) {
          // End the playback window while leaving the recording worker running.
          break;
        }
        if (Date.now() >= nextSpaceCheck) {
          const disk = await statfs(root);
          if (disk.bavail * disk.bsize < reserve) throw new Error('Playback storage below reserve');
          nextSpaceCheck = Date.now() + 2000;
        }
        await new Promise((resolve, reject) => child.stdin.write(buffer.subarray(0, bytesRead),
          error => error ? reject(error) : resolve()));
      }
    } finally {
      child.stdin.end();
      await file?.close();
    }
  }

  return {
    async start(id, input) {
      const disk = await statfs(root);
      if (disk.bavail * disk.bsize < reserve) return null;
      // Limit retained output to the previous job and the current one.
      const finished = [...sessions.values()].filter(item => item.finished && item.closed);
      finished.sort((a, b) => (b.lastAccess ?? b.finishedAt) - (a.lastAccess ?? a.finishedAt));
      for (const item of finished.slice(1)) await discard(item);
      const directory = join(root, id);
      await mkdir(directory, { mode: 0o700 });
      const session = { id, directory, finished: false, closed: false };
      sessions.set(id, session);
      const child = spawn('ffmpeg', [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-protocol_whitelist', 'pipe', '-f', 'mpegts', '-i', 'pipe:0',
        '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
        '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'event',
        '-hls_flags', 'temp_file+independent_segments', '-hls_segment_filename', join(directory, 'segment-%08d.ts'),
        join(directory, 'index.m3u8'),
      ], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.on('error', () => {});
      child.once('error', () => { session.closed = true; discard(session).catch(() => {}); });
      child.once('close', code => {
        session.closed = true;
        if (code !== 0) discard(session).catch(() => {});
        else expireWhenIdle(session);
      });
      const drained = feed(session, input, child).catch(() => { child.kill('SIGKILL'); });
      return async () => {
        session.finished = true;
        session.finishedAt = Date.now();
        // Keep the source spool available long enough for the sidecar to finish reading it.
        const timeout = delay(2500, false, { ref: false });
        if (await Promise.race([drained.then(() => true), timeout]) === false) child.kill('SIGKILL');
      };
    },
    async asset(id, name) {
      const session = sessions.get(id);
      if (!session || !assetPattern.test(name)) return null;
      const path = join(session.directory, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) return null;
      session.lastAccess = Date.now();
      if (session.closed) expireWhenIdle(session);
      return { path };
    }
  };
}
