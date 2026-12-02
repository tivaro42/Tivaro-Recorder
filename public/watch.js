const player = document.querySelector('video');
const status = document.querySelector('[role=status]');
const manifest = player.dataset.manifest;

function start() {
  if (window.Hls?.isSupported()) {
    const hls = new window.Hls({ enableWorker: false, startPosition: 0 });
    hls.attachMedia(player);
    hls.loadSource(manifest);
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => { status.textContent = 'Ready to play'; });
    hls.on(window.Hls.Events.ERROR, (event, details) => {
      if (details.fatal) status.textContent = 'Playback stopped. The temporary video may have expired or the browser may not support this codec.';
    });
  } else if (player.canPlayType('application/vnd.apple.mpegurl')) {
    player.src = manifest;
    const seekToBeginning = () => {
      if (!player.seekable.length) return;
      player.currentTime = player.seekable.start(0);
      player.removeEventListener('durationchange', seekToBeginning);
    };
    player.addEventListener('durationchange', seekToBeginning);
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
        start();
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
waitForVideo();
