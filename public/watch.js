const player = document.querySelector('video');
const status = document.querySelector('[role=status]');
const manifest = player.dataset.manifest;

let lastSaved = -1;
function savePosition(position) {
  const seconds = Math.floor(position);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds === lastSaved) return;
  try { localStorage.setItem(manifest, String(seconds)); } catch { /* Storage is optional. */ }
  lastSaved = seconds;
}

async function chooseStartPosition() {
  let saved = 0;
  try { saved = Number(localStorage.getItem(manifest)); } catch { /* Storage is optional. */ }
  const dialog = document.querySelector('#resume-recording');
  if (!Number.isFinite(saved) || saved < 1 || typeof dialog?.showModal !== 'function') return 0;
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'restart') savePosition(0);
    resolve(dialog.returnValue === 'resume' ? saved : 0);
  }, { once: true }));
}

function start(position) {
  if (window.Hls?.isSupported()) {
    const hls = new window.Hls({ enableWorker: false, startPosition: position });
    hls.attachMedia(player);
    hls.loadSource(manifest);
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => { status.textContent = 'Ready to play'; });
    hls.on(window.Hls.Events.ERROR, (event, details) => {
      if (details.fatal) status.textContent = 'Playback stopped. The temporary video may have expired or the browser may not support this codec.';
    });
  } else if (player.canPlayType('application/vnd.apple.mpegurl')) {
    player.src = manifest;
    const seekToSavedPosition = () => {
      if (!player.seekable.length) return;
      player.currentTime = Math.min(player.seekable.end(0), Math.max(player.seekable.start(0), position));
      player.removeEventListener('durationchange', seekToSavedPosition);
    };
    player.addEventListener('durationchange', seekToSavedPosition);
    status.textContent = 'Ready to play';
  } else {
    status.textContent = 'This browser does not support HLS playback.';
  }
}

async function waitForVideo() {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch(manifest, { cache: 'no-store' });
      if (response.status === 200) {
        await response.body?.cancel();
        start(await chooseStartPosition());
        return;
      }
      if (response.status === 401) {
        status.textContent = 'Sign in again to watch this recording.';
        return;
      }
    } catch {
      // The next request can resume when the recorder is reachable.
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  status.textContent = 'Playback is not ready. Refresh to try again.';
}
player.addEventListener('error', () => {
  status.textContent = 'The browser could not play this video format.';
});
player.addEventListener('timeupdate', () => { if (!player.paused) savePosition(player.currentTime); });
player.addEventListener('pause', () => { if (!player.ended && player.currentTime >= 1) savePosition(player.currentTime); });
player.addEventListener('ended', () => savePosition(0));
waitForVideo();
