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

for (const group of document.querySelectorAll('details[data-series]')) {
  const key = `series-open:${group.dataset.series}`;
  try { group.open = sessionStorage.getItem(key) === 'yes'; } catch { /* Storage is optional. */ }
  group.addEventListener('toggle', () => {
    try { sessionStorage.setItem(key, group.open ? 'yes' : 'no'); } catch { /* Storage is optional. */ }
  });
}

for (const button of document.querySelectorAll('[data-channel-check]')) {
  button.form.addEventListener('submit', event => {
    if (event.submitter !== button) return;
    button.textContent = 'Checking live channels…';
    button.setAttribute('aria-busy', 'true');
  });
}
