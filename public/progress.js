const markers = document.querySelectorAll('.recording-progress');

function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function updateProgress() {
  for (const marker of markers) {
    const start = Number(marker.dataset.start);
    const total = Math.max(1, Number(marker.dataset.end) - start);
    const time = Number(marker.dataset.finished) || Date.now();
    const elapsed = Math.max(0, Math.min(time - start, total));
    marker.querySelector('progress').value = elapsed;
    marker.querySelector('small').textContent = `${duration(elapsed)} of ${duration(total)}`;
  }
}

if (markers.length) {
  updateProgress();
  setInterval(updateProgress, 1000);
}
