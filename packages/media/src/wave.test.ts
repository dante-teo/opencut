import { expect, test } from 'vitest';
import { denoiseScratch } from './denoise.js';
import { waveHeader, waveLayout } from './wave.js';

for (const [format, channels, tag, headerSize, stride] of [
  ['float', 2, 3, 56, 8],
  ['float-scratch', 2, 3, 44, 8],
  ['pcm16', 1, 1, 44, 2],
] as const) {
  test(`${format} WAV samples start immediately after the declared header`, () => {
    const layout = waveLayout(3, channels, 44100, format);
    const { file, samples } = layout.allocate();
    expect(file.length).toBe(headerSize + 3 * stride);
    expect(layout.fileBytes).toBe(file.length);
    expect(file.readUInt32LE(4)).toBe(file.length - 8);
    expect(file.readUInt16LE(20)).toBe(tag);
    expect(file.readUInt32LE(28)).toBe(44100 * stride);
    if (format === 'float') {
      expect(file.toString('ascii', 36, 40)).toBe('fact');
      expect(file.readUInt32LE(44)).toBe(3);
    }
    expect(file.toString('ascii', headerSize - 8, headerSize - 4)).toBe('data');
    expect(file.readUInt32LE(headerSize - 4)).toBe(3 * stride);
    samples.fill(0x5a);
    expect(file.subarray(0, headerSize)).toEqual(
      waveHeader(3, channels, 44100, format),
    );
    expect(file.subarray(headerSize)).toEqual(Buffer.alloc(3 * stride, 0x5a));
  });
}

test('denoise reserves both WAV files and the worker output limit across a block boundary', () => {
  expect(denoiseScratch(480).padded).toBe(5280);
  const scratch = denoiseScratch(481);
  expect(scratch.padded).toBe(5760);
  expect(scratch.limit).toBe(5760 * 2 + 4096);
  const input = scratch.input.allocate();
  const output = scratch.output.allocate();
  expect(
    input.samples.subarray(481 * 2).equals(Buffer.alloc((5760 - 481) * 2)),
  ).toBe(true);
  expect(output.samples.length).toBe(481 * 8);
  expect(scratch.bytes).toBe(
    input.file.length + scratch.limit + output.file.length,
  );
});
