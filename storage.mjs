import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdtemp, open, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const marker = 'Tivaro storage test\n';

export function storageConfig(fields) {
  const mode = fields.get('mode');
  if (mode === 'local' || mode === 'host') return { mode };
  if (mode !== 'smb') throw new Error('Choose a storage destination.');

  const host = fields.get('host')?.trim() ?? '';
  const share = fields.get('share')?.trim() ?? '';
  const folder = fields.get('folder')?.trim().replaceAll('\\', '/') ?? '';
  const username = fields.get('username')?.trim() ?? '';
  const password = fields.get('password') ?? '';
  const domain = fields.get('domain')?.trim() ?? '';
  const segment = /^[a-zA-Z0-9 _.$()@-]{1,128}$/;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host) || !segment.test(share) ||
      folder.length > 512 || (folder && !folder.split('/').every(part => segment.test(part) && !['.', '..'].includes(part)))) {
    throw new Error('Enter an SMB hostname or IPv4 address, share name, and an existing subfolder if needed.');
  }
  const safeCredential = value => value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
  if (!username || !password || ![username, password, domain].every(safeCredential)) {
    throw new Error('Enter a valid SMB username and password.');
  }
  return { mode, host, share, folder, username, password, domain };
}

async function testDirectory(directory, filename) {
  const path = join(directory, filename);
  const file = await open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(marker);
    } finally {
      await file.close();
    }
    if (await readFile(path, 'utf8') !== marker) throw new Error('Readback failed');
  } finally {
    await unlink(path);
  }
}

async function withSmb(config, operation) {
  const temporary = await mkdtemp('/tmp/tivaro-smb-');
  const authFile = join(temporary, 'auth');
  try {
    await writeFile(authFile, [
      `username = ${config.username}`, `password = ${config.password}`, `domain = ${config.domain}`, '',
    ].join('\n'), { mode: 0o600 });
    const args = [
      `//${config.host}/${config.share}`, '-A', authFile, '--use-kerberos=off',
      '--client-protection=encrypt', '--option=client min protocol=SMB3', '-t', '5',
    ];
    if (config.folder) args.push('-D', config.folder.replaceAll('/', '\\'));
    const run = (command, timeout = 8000) => exec('smbclient', [...args, '-c', command], { env: { ...process.env, LC_ALL: 'C' }, timeout, maxBuffer: 512_000 });
    return await operation(run, temporary);
  } catch (error) {
    if (error instanceof StorageError) throw error;
    const diagnostic = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
    if (/NT_STATUS_(LOGON_FAILURE|WRONG_PASSWORD|ACCOUNT_DISABLED)/.test(diagnostic)) {
      throw new Error('SMB sign-in failed. Check the username, password, and domain.');
    }
    if (/NT_STATUS_(ACCESS_DENIED|MEDIA_WRITE_PROTECTED)/.test(diagnostic)) {
      throw new Error('SMB access denied. Check share and dataset permissions for this user.');
    }
    if (/NT_STATUS_(BAD_NETWORK_NAME|OBJECT_NAME_NOT_FOUND|OBJECT_PATH_NOT_FOUND)/.test(diagnostic)) {
      throw new Error('The SMB share, subfolder, or test file could not be found.');
    }
    throw new Error('The encrypted SMB request failed. Check the server address, SMB 3 support, and read, write, and delete permissions.');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function testSmb(config, filename) {
  return withSmb(config, async (run, temporary) => {
    const payload = join(temporary, 'write');
    const returned = join(temporary, 'read');
    await writeFile(payload, marker, { mode: 0o600 });
    let failure;
    try {
      await run(`put ${payload} ${filename}`);
      await run(`get ${filename} ${returned}`);
      if (await readFile(returned, 'utf8') !== marker) throw new Error('Readback failed');
    } catch (error) {
      failure = error;
    }
    try {
      await run(`del ${filename}`);
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
  });
}

const recordingName = value => typeof value === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9 _().-]{0,219}\.(?:ts|m2ts|mp4|mkv|webm)$/i.test(value);

export class StorageError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function smbFileRows(output) {
  return output.split('\n').flatMap(line => {
    const match = /^\s+(.+?)\s+([A-Z]*)\s+(\d+)\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s/.exec(line);
    if (!match || /[DL]/.test(match[2])) return [];
    return [{ name: match[1], size: Number(match[3]) }];
  });
}

export async function listRecordings(config, directories) {
  if (config.mode === 'smb') {
    return withSmb(config, async run => {
      const { stdout, stderr } = await run('ls');
      if (/NT_STATUS_/.test(stderr)) throw new Error('SMB listing failed.');
      return smbFileRows(stdout).filter(file => recordingName(file.name));
    });
  }
  const directory = directories[config.mode];
  const entries = await readdir(directory, { withFileTypes: true });
  return Promise.all(entries.filter(entry => entry.isFile() && recordingName(entry.name)).map(async entry => {
    try {
      const file = await lstat(join(directory, entry.name));
      return file.isFile() ? { name: entry.name, size: file.size } : null;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  })).then(items => items.filter(Boolean));
}

export async function deleteRecording(config, directories, name) {
  if (!recordingName(name)) throw new Error('Invalid recording filename.');
  if (config.mode === 'smb') {
    const files = await listRecordings(config, directories);
    if (!files.some(file => file.name === name)) throw new Error('Recording not found.');
    return withSmb(config, async run => {
      const result = await run(`del "${name}"`);
      if (/NT_STATUS_/.test(result.stdout + result.stderr)) throw new Error('SMB deletion failed.');
    });
  }
  const path = join(directories[config.mode], name);
  if (!(await lstat(path)).isFile()) throw new Error('Recording not found.');
  await unlink(path);
}

export async function testStorage(config, directories) {
  const filename = `tivaro-test-${randomBytes(16).toString('hex')}.tmp`;
  if (config.mode === 'smb') return testSmb(config, filename);
  try {
    await testDirectory(directories[config.mode], filename);
  } catch {
    throw new Error('Cannot create, read, and delete a file in this directory. Check that it exists and UID 1000 has access.');
  }
}

export async function saveStorage(path, config) {
  const temporary = path + '.tmp';
  await writeFile(temporary, JSON.stringify(config), { mode: 0o600 });
  await rename(temporary, path);
}

export async function commitCapture(config, directories, spool, name) {
  if (!recordingName(name)) throw new Error('Invalid recording filename.');
  const temporaryName = name + '.partial';
  if (config.mode === 'smb') {
    await withSmb(config, async run => {
      // smbclient reads the spool directly without a second copy in /tmp.
      const remote = (command, timeout) => run(command, timeout).then(result => {
        if (/NT_STATUS_/.test(result.stdout + result.stderr)) throw new Error('SMB transfer failed');
        return result.stdout;
      });
      let step = 'smb-upload-failed';
      try {
        if (!/^\/[A-Za-z0-9_./-]+$/.test(spool)) throw new Error('Invalid spool path');
        const size = (await lstat(spool)).size;
        await remote(`put ${spool} "${temporaryName}"`, 30 * 60_000);
        step = 'smb-verification-failed';
        const listing = await remote(`ls "${temporaryName}"`);
        if (smbFileRows(listing).find(file => file.name === temporaryName)?.size !== size) {
          throw new Error('SMB size verification failed');
        }
        step = 'smb-rename-failed';
        await remote(`rename "${temporaryName}" "${name}"`);
      } catch {
        await remote(`del "${temporaryName}"`).catch(() => {});
        throw new StorageError(step);
      }
    });
    return;
  }
  const directory = directories[config.mode];
  const temporary = join(directory, temporaryName);
  try {
    await copyFile(spool, temporary, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') await unlink(temporary).catch(() => {});
    throw new StorageError(error.code === 'ENOSPC' ? 'storage-full' : 'storage-copy-failed');
  }
  try {
    await rename(temporary, join(directory, name));
  } catch {
    await unlink(temporary).catch(() => {});
    throw new StorageError('storage-rename-failed');
  }
}


export async function openSavedRecording(config, directories, name, stateDir) {
  if (!recordingName(name)) throw new Error('Invalid recording filename.');
  if (config.mode !== 'smb') {
    const handle = await open(join(directories[config.mode], name), constants.O_RDONLY | constants.O_NOFOLLOW);
    if ((await handle.stat()).isFile()) return handle;
    await handle.close();
    throw new Error('Recording not found.');
  }
  const entries = await listRecordings(config, directories);
  const entry = entries.find(file => file.name === name);
  if (!entry || entry.size > 20 * 1024 ** 3) throw new Error('Recording unavailable.');
  const directory = await mkdtemp(join(stateDir, 'saved-playback-'));
  try {
    const path = join(directory, 'recording.ts');
    await withSmb(config, run => run(`get "${name}" "${path}"`, 600_000));
    const handle = await open(path, 'r');
    if ((await handle.stat()).size === entry.size) return handle;
    await handle.close();
    throw new Error('Incomplete SMB recording.');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
