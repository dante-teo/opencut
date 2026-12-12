import assert from 'node:assert/strict';
import { visibleMarkers } from '../apps/preview-web/src/timeline-layout.js';

// Isolate range selection from layout, DOM painting and media requests.
for (const count of [100, 10000, 100000]) {
  const markers = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    frame: i * 3,
    label: 'cue',
  }));
  const scan = (first: number) => {
    const result = [];
    for (const marker of markers) {
      if (marker.frame < first || marker.frame > first + 90) continue;
      result.push(marker);
    }
    return result;
  };
  const indexed = (first: number) => visibleMarkers(markers, first, first + 90);
  const start = performance.now();
  const initial = indexed(0);
  const coldMs = performance.now() - start;
  assert.deepEqual(initial, scan(0));
  const positions = Array.from(
    { length: 500 },
    (_, i) => (i * 997) % (count * 3),
  );
  for (const first of positions) assert.deepEqual(indexed(first), scan(first));
  function median(query: typeof scan) {
    const trials: number[] = [];
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      let hits = 0;
      for (const first of positions) hits += query(first).length;
      trials.push(performance.now() - start);
      assert.ok(hits);
    }
    return trials.sort((a, b) => a - b)[3]!;
  }
  console.log({
    count,
    coldMs,
    scanMs: median(scan),
    indexedMs: median(indexed),
  });
}
