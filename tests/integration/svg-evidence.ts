import assert from 'node:assert/strict';
import { sampleOnsets } from './audio-comparison.js';
import { compareRgb } from './media-comparison.js';

export function comparePose(
  reference: Buffer,
  actual: Buffer,
  adjacent?: Buffer,
) {
  const result = compareRgb(reference, actual, {
    mean: 4,
    p95: 18,
    largePixelFraction: 0.04,
  });
  assert.ok(result.passed, JSON.stringify(result.metrics));
  // Sparse strokes can disappear in a global average. On moving channels
  // require the decoded pose to be closer to the target than the prior seek.
  if (adjacent) {
    assert.equal(adjacent.length, reference.length);
    let correct = 0,
      wrong = 0;
    for (let i = 0; i < actual.length; i++) {
      if (Math.abs(reference[i]! - adjacent[i]!) < 80) continue;
      correct += Math.abs(actual[i]! - reference[i]!);
      wrong += Math.abs(actual[i]! - adjacent[i]!);
    }
    assert.ok(correct < wrong, `Motion error ${correct} vs adjacent ${wrong}`);
  }
  return result.metrics;
}
// White flash below the yellow rail, away from the actor and antialiased rim.
export function contactFrame(frames: Map<number, Buffer>) {
  for (const [index, rgb] of frames) {
    let white = 0;
    for (let y = 788; y < 796; y++)
      for (let x = 352; x < 368; x++) {
        const i = (y * 720 + x) * 3;
        if (Math.min(rgb[i]!, rgb[i + 1]!, rgb[i + 2]!) > 220) white++;
      }
    if (white >= 112) return index;
  }
  throw Error('No contact flash');
}
export function measureCue(
  expected: number,
  visual: number,
  samples: Float32Array,
) {
  const onsets = sampleOnsets(samples);
  assert.equal(onsets.length, 1);
  const audio = onsets[0]! * 30;
  for (const delta of [visual - expected, audio - expected, visual - audio])
    assert.ok(
      Math.abs(delta) <= 1,
      `Expected ${expected}, saw ${visual}, heard ${audio}`,
    );
  return { visual, audio };
}
// Half-design-pixel bars have a three-device-pixel period at 3x. A scaled
// one-pixel-period bitmap has no alternating signal at this frequency.
export function combContrast(rgb: Buffer, width: number, x: number, y: number) {
  const phases = [0, 1, 2].map((phase) => {
    let total = 0;
    for (let i = 0; i < 32; i++)
      total += rgb[(y * width + x + i * 3 + phase) * 3]!;
    return total / 32;
  });
  return Math.max(...phases) - Math.min(...phases);
}

// The first half second contains only the 48 kHz music bed, before contact.
export function assertBedTone(samples: Float32Array, hz: number) {
  const amplitude = (frequency: number) => {
    let sin = 0,
      cos = 0;
    for (let i = 0; i < 24000; i++) {
      const phase = (2 * Math.PI * frequency * i) / 48000;
      sin += samples[i]! * Math.sin(phase);
      cos += samples[i]! * Math.cos(phase);
    }
    return Math.hypot(sin, cos) / 12000;
  };
  assert.ok(
    amplitude(hz) > Math.max(0.001, 10 * amplitude(hz === 220 ? 330 : 220)),
    `expected ${hz} Hz bed`,
  );
}
