export function exportReviewPlayer(manifest: {
  name: string;
  exportFingerprint: { sha256: string; bytes: number };
  file: string;
  durationSeconds: number;
  checkpoints: readonly { name: string; start: number; end: number }[];
}) {
  const data = JSON.stringify(manifest).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenCut Export Review</title>
<style>
  :root { color-scheme: dark; font: 16px/1.5 system-ui, sans-serif; background: #17191c; color: #f4f4f4; }
  * { box-sizing: border-box; }
  main { max-width: 900px; padding: 20px; margin: auto; }
  h1 { font-size: 1.4rem; overflow-wrap: anywhere; }
  video { display: block; width: 100%; max-height: 62vh; background: black; }
  .controls { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; margin: 16px 0; }
  label:not(.loop) { display: grid; gap: 4px; }
  input, select, button, textarea { font: inherit; padding: 5px 8px; }
  input[type=number] { width: 8rem; }
  textarea { width: 100%; min-height: 5em; }
  details { margin-top: 12px; overflow-wrap: anywhere; }
</style>
<main>
  <h1 id="title"></h1>
  <video id="player" controls playsinline preload="metadata"></video>
  <div class="controls">
    <label>Checkpoint<select id="checkpoint"></select></label>
    <button type="button" id="jump">Jump to start</button>
    <label class="loop"><input id="loop" type="checkbox"> Loop range</label>
  </div>
  <form id="note-form">
    <div class="controls">
      <label>Start (seconds)<input id="start" type="number" min="0" step="any" required></label>
      <label>End (seconds)<input id="end" type="number" min="0" step="any" required></label>
      <label>Reviewed
        <select id="reviewed">
          <option value="listening">Listened</option>
          <option value="viewing">Watched</option>
          <option value="both">Watched and listened</option>
        </select>
      </label>
    </div>
    <label>Note<textarea id="text" maxlength="8000" required></textarea></label>
    <div class="controls">
      <button>Add note</button>
      <button type="button" id="download" disabled>Download notes</button>
      <span id="status" role="status"></span>
    </div>
  </form>
  <ol id="notes"></ol>
  <details><summary>Export fingerprint</summary><code id="fingerprint"></code></details>
</main>
<script>
  const data = ${data};
  const el = (id) => document.getElementById(id);
  const player = el('player');
  const notes = [];
  const checkpoints = [{ name: 'Entire export', start: 0, end: data.durationSeconds }, ...data.checkpoints];
  const selector = el('checkpoint');
  el('title').textContent = data.name;
  el('fingerprint').textContent = data.exportFingerprint.sha256;
  player.src = data.file;
  for (const [i, item] of checkpoints.entries()) selector.add(new Option(item.name, i));
  for (const id of ['start', 'end']) el(id).max = data.durationSeconds;
  function setCheckpoint() {
    const range = checkpoints[selector.value];
    el('start').value = range.start;
    el('end').value = range.end;
  }
  function getRange() {
    const start = el('start').valueAsNumber;
    const end = el('end').valueAsNumber;
    if (start >= 0 && end > start && end <= data.durationSeconds) return { start, end };
    el('status').textContent = 'Enter a valid start and end within the export.';
  }
  setCheckpoint();
  selector.onchange = () => {
    setCheckpoint();
    player.currentTime = checkpoints[selector.value].start;
  };
  el('jump').onclick = () => {
    const range = getRange();
    if (range) player.currentTime = range.start;
  };
  const loopRange = () => {
    if (!el('loop').checked) return;
    const range = getRange();
    if (range && (player.currentTime < range.start || player.currentTime >= range.end))
      player.currentTime = range.start;
  };
  player.addEventListener('timeupdate', loopRange);
  el('loop').onchange = loopRange;
  player.addEventListener('ended', () => {
    if (!el('loop').checked) return;
    const range = getRange();
    if (range) {
      player.currentTime = range.start;
      player.play().catch(() => {});
    }
  });
  el('note-form').onsubmit = (event) => {
    event.preventDefault();
    const range = getRange();
    if (!range) return;
    const text = el('text').value.trim();
    if (!text || notes.length === 1000) return;
    const mark = checkpoints[selector.value];
    const checkpoint = Number(selector.value) && mark.start === range.start && mark.end === range.end ? mark.name : undefined;
    notes.push({ ...range, checkpoint, reviewed: el('reviewed').value, text });
    const item = document.createElement('li');
    item.textContent = range.start + '–' + range.end + 's: ' + text;
    el('notes').append(item);
    el('text').value = '';
    el('download').disabled = false;
    el('status').textContent = notes.length + ' recorded';
  };
  el('download').onclick = () => {
    const record = { version: 1, exportFingerprint: data.exportFingerprint, notes };
    const url = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2) + '\\n'], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'review-notes.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
</script>
</html>`;
}
