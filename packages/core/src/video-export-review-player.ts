import { embeddedReviewJson, reviewPageHeader } from './video-review-page.js';
import type { ExportDialogue } from './video-export-dialogue.js';

export function exportReviewPlayer(manifest: {
  name: string;
  exportFingerprint: { sha256: string; bytes: number };
  file: string;
  hasAudio: boolean;
  timelineOffsetSeconds: number;
  subtitles: readonly { start: number; end: number; text: string }[];
  dialogue?: ExportDialogue;
  durationSeconds: number;
  checkpoints: readonly { name: string; start: number; end: number }[];
}) {
  const data = embeddedReviewJson(manifest);
  return `${reviewPageHeader('OpenCut Export Review')}
<style>
  :root { color-scheme: dark; font: 16px/1.5 system-ui, sans-serif; background: #17191c; color: #f4f4f4; }
  * { box-sizing: border-box; }
  main { max-width: 900px; padding: 20px; margin: auto; }
  h1 { font-size: 1.4rem; overflow-wrap: anywhere; }
  video { display: block; width: 100%; max-height: 62vh; background: black; }
  #screens { display: flex; align-items: center; background: black; }
  #screens video { min-width: 0; flex: 1; }
  #screens[data-view=b] { flex-direction: column-reverse; }
  #screens[data-view=b] video { flex: auto; }
  #screens[data-view=b] #player { height: 54px; object-fit: none; object-position: -10000px; }
  #screens[data-view=a] #reference { display: none; }
  .controls { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; margin: 16px 0; }
  label:not(.loop) { display: grid; gap: 4px; }
  input, select, button, textarea { font: inherit; padding: 5px 8px; }
  input[type=number] { width: 8rem; }
  textarea { width: 100%; min-height: 5em; }
  #subtitle { min-height: 1.5em; white-space: pre-line; font-size: 1.2rem; text-align: center; }
  #source { overflow-wrap: anywhere; }
  #audio-error { color: #ffb9a9; }
  details { margin-top: 12px; overflow-wrap: anywhere; }
</style>
<main>
  <h1 id="title"></h1>
  <div id="screens" data-view="a"><video id="player" controls playsinline preload="metadata"></video></div>
  <details>
    <summary>Compare local versions and mixes</summary>
    <p>Match files from the same start time. A controls playback and supplies the timeline, subtitles and notes. Local files stay in this tab.</p>
    <div class="controls">
      <label>Video B<input id="compare-video" type="file" accept="video/*"></label>
      <label>Picture<select id="view" disabled><option value="a">A · Export</option><option value="both">A and B</option><option value="b">B · Reference</option></select></label>
      <label>Alternate mixes or solo tracks<input id="compare-audio" type="file" accept="audio/*,video/*" multiple></label>
    </div>
  </details>
  <output id="reference-status" role="status"></output> <output id="compare-status"></output>
  <div class="controls">
    <label>Checkpoint<select id="checkpoint"></select></label>
    <button type="button" id="jump">Jump to start</button>
    <label class="loop"><input id="loop" type="checkbox"> Loop range</label>
  </div>
  <div id="subtitle"></div>
  <div class="controls">
    <label>Audio<select id="audio-source"><option value="final">Final exported mix</option></select></label>
    <output id="timeline-time"></output>
    <span id="audio-error" role="status"></span>
  </div>
  <div id="source"></div>
  <details><summary>Technical evidence</summary>
    <div id="mapping"></div><code id="fingerprint"></code>
  </details>
  <h2>Review notes</h2>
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
  const audioSelector = el('audio-source');
  const alternatives = new Map();
  for (const source of data.dialogue?.audition ?? []) {
    const audio = document.createElement('audio');
    audio.hidden = true;
    audio.id = 'audio-' + source.id;
    document.querySelector('main').append(audio);
    audio.preload = 'auto';
    audio.muted = true;
    audio.src = source.file;
    alternatives.set(source.id, audio);
    audioSelector.add(new Option(source.label, source.id));
  }
  const dialogue = data.dialogue;
  el('mapping').parentElement.open = Boolean(dialogue);
  el('mapping').textContent = dialogue
    ? 'Camera placement: ' + dialogue.sourceMapping +
      '. Dialogue placement: ' + dialogue.dialogueTimeline +
      '. Dialogue-to-camera correspondence: ' + dialogue.dialogueMapping + '.' +
      (dialogue.evidenceError ? ' Render evidence unavailable: ' + dialogue.evidenceError : '')
    : 'Source mapping unavailable. Supply the edit definition and its matching render report.';
  if (!data.hasAudio) audioSelector.options[0].text += ' (silent export)';
  const timecode = (time) => {
    const milliseconds = Math.round(Math.max(0, time) * 1000);
    const whole = Math.floor(milliseconds / 1000);
    return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
      .map((value) => String(value).padStart(2, '0')).join(':') + '.' +
      String(milliseconds % 1000).padStart(3, '0');
  };
  const writeText = (id, text) => {
    if (el(id).textContent !== text) el(id).textContent = text;
  };
  const syncEvidence = () => {
    const time = player.currentTime;
    writeText('timeline-time', 'Timeline ' + timecode(time + data.timelineOffsetSeconds));
    writeText('subtitle', data.subtitles.filter(({ start, end }) => time >= start && time < end)
      .map(({ text }) => text).join('\\n'));
    const active = dialogue?.spans.filter(({ start, end }) => time >= start && time < end) ?? [];
    writeText('source', active.map(({ start, path, sourceStart, speed }) =>
      path + ' · ' + timecode(sourceStart + (time - start) * speed)).join(' / '));
  };
  player.addEventListener('ratechange', () => {
    if (player.playbackRate !== 1) player.playbackRate = 1;
  });
  let activeAudio;
  let finalMuted = player.muted;
  let selection = 0;
  const withinAudio = (audio) => !Number.isFinite(audio.duration) || player.currentTime < audio.duration;
  function syncAudio(force = false) {
    const audio = activeAudio;
    if (!audio || !audio.readyState) return;
    if (localMixes.has(audioSelector.value)) {
      const outside = !withinAudio(audio);
      writeText('audio-error', outside ? 'Local audio ended before this position.' : '');
      if (outside) {
        audio.pause();
        return;
      }
    }
    if ((force || Math.abs(audio.currentTime - player.currentTime) > 0.045) &&
        Math.abs(audio.currentTime - player.currentTime) > 0.003)
      audio.currentTime = player.currentTime;
  }
  audioSelector.onchange = async () => {
    const change = ++selection;
    const audio = alternatives.get(audioSelector.value);
    updateNotes();
    el('audio-error').textContent = '';
    if (activeAudio) {
      activeAudio.muted = true;
      activeAudio.pause();
    } else {
      finalMuted = player.muted;
    }
    activeAudio = audio;
    player.muted = audio ? true : finalMuted;
    if (!audio) return;
    try {
      syncAudio(true);
      if (audio.error) throw audio.error;
      if (!player.paused && withinAudio(audio)) await audio.play();
      if (selection !== change) return;
      syncAudio(true);
      audio.volume = player.volume;
      audio.muted = false;
    } catch {
      if (selection !== change) return;
      audioSelector.value = 'final';
      audioSelector.onchange();
      el('audio-error').textContent = 'Alternate audio could not play.';
    }
  };
  function watchAudio(audio) {
    audio.addEventListener('loadedmetadata', () => {
      if (audio === activeAudio) syncAudio(true);
    });
    audio.addEventListener('error', () => {
      if (audio !== activeAudio) return;
      audioSelector.value = 'final';
      audioSelector.onchange();
      el('audio-error').textContent = 'Alternate audio could not load.';
    });
  }
  for (const audio of alternatives.values()) watchAudio(audio);
  const localMixes = new Set();
  function updateNotes() {
    const comparing = localMixes.has(audioSelector.value) || el('view').value !== 'a';
    el('note-form').querySelector('button').disabled = comparing;
    el('compare-status').textContent = comparing ? 'Return to A and a bundled audio source to add export notes.' : '';
    return !comparing;
  }

  el('compare-audio').onchange = (event) => {
    for (const file of event.target.files) {
      const id = 'local-' + localMixes.size;
      const audio = new Audio();
      audio.id = 'audio-' + id;
      audio.hidden = true;
      document.querySelector('main').append(audio);
      audio.preload = 'metadata';
      audio.muted = true;
      audio.src = URL.createObjectURL(file);
      watchAudio(audio);
      alternatives.set(id, audio);
      localMixes.add(id);
      audioSelector.add(new Option('Local · ' + file.name, id));
    }
    event.target.value = '';
  };
  let reference;
  const view = el('view');
  function retryPausedSeek(event) {
    if (event.target === reference && player.paused) syncReference();
  }
  function syncReference() {
    if (!reference || view.value === 'a' || !reference.readyState) return;
    if (player.paused && reference.seeking) {
      reference.addEventListener('seeked', retryPausedSeek, { once: true });
      return;
    }
    const time = player.currentTime;
    if (time >= reference.duration) {
      reference.pause();
      reference.style.visibility = 'hidden';
      writeText('reference-status', 'B ended before this position.');
      return;
    }
    reference.style.visibility = '';
    writeText('reference-status', '');
    if (!reference.seeking && Math.abs(reference.currentTime - time) > (player.paused ? 0.001 : 0.06))
      reference.currentTime = time;
    if (!player.paused && !player.seeking && player.readyState >= 3 && reference.paused) {
      const current = reference;
      current.play().catch(() => {
        if (current === reference && !player.paused && !player.seeking && view.value !== 'a' && current.paused)
          resetReference('Could not play B.');
      });
    }
  }
  view.onchange = () => {
    el('screens').dataset.view = view.value;
    writeText('reference-status', '');
    if (view.value === 'a') reference?.pause();
    else syncReference();
    updateNotes();
  };
  function resetReference(message) {
    view.disabled = true;
    view.value = 'a';
    view.onchange();
    if (reference) {
      URL.revokeObjectURL(reference.src);
      reference.remove();
      reference = undefined;
    }
    el('reference-status').textContent = message;
  }
  el('compare-video').onchange = (event) => {
    const file = event.target.files[0];
    resetReference('');
    if (!file) return;
    const video = document.createElement('video');
    reference = video;
    video.id = 'reference';
    video.muted = true;
    video.playsInline = true;
    video.onloadeddata = () => {
      if (reference !== video) return;
      if (!video.videoWidth) return resetReference('B has no playable picture.');
      view.disabled = false;
      view.value = 'both';
      view.onchange();
    };
    video.onerror = () => {
      if (reference === video) resetReference('Could not load video B.');
    };
    el('screens').append(video);
    video.src = URL.createObjectURL(file);
  };
  for (const event of ['pause', 'seeking', 'waiting', 'ended'])
    player.addEventListener(event, () => reference?.pause());
  player.addEventListener('seeked', syncReference);
  player.addEventListener('playing', () => {
    syncReference();
    syncAudio(true);
    if (activeAudio && withinAudio(activeAudio)) activeAudio.play().catch(() => {});
  });
  for (const event of ['pause', 'seeking', 'waiting', 'ended'])
    player.addEventListener(event, () => activeAudio?.pause());
  player.addEventListener('seeked', () => {
    syncAudio(true);
    syncEvidence();
    if (!player.paused && activeAudio && withinAudio(activeAudio)) activeAudio.play().catch(() => {});
  });
  player.addEventListener('volumechange', () => {
    if (!activeAudio) return;
    activeAudio.volume = player.volume;
    if (!player.muted) player.muted = true;
  });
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
  const syncPlayback = () => {
    loopRange();
    syncReference();
    syncAudio();
    syncEvidence();
  };
  player.addEventListener('timeupdate', syncPlayback);
  function animate() {
    if (!player.paused && !player.seeking) syncPlayback();
    requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);
  syncEvidence();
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
    if (!updateNotes()) return;
    const range = getRange();
    if (!range) return;
    const text = el('text').value.trim();
    if (!text || notes.length === 1000) return;
    const mark = checkpoints[selector.value];
    const checkpoint = Number(selector.value) && mark.start === range.start && mark.end === range.end ? mark.name : undefined;
    const reviewed = el('reviewed').value;
    const audioSource = reviewed === 'viewing' ? undefined : audioSelector.value;
    notes.push({ ...range, checkpoint, reviewed, audioSource, text });
    const item = document.createElement('li');
    const selectionLabel = audioSource ? ' [' + audioSelector.selectedOptions[0].text + ']' : '';
    item.textContent = range.start + '–' + range.end + 's' + selectionLabel + ': ' + text;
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
