type WaveFormat = 'float' | 'pcm16' | 'float-scratch';

/** PCM and IEEE float WAVs. Published float assets include a fact chunk,
 * while internal scratch files use a 44-byte header. */
export function waveLayout(
  frames: number,
  channels = 2,
  rate = 48000,
  format: WaveFormat = 'float',
) {
  const float = format !== 'pcm16';
  const stride = channels * (float ? 4 : 2);
  const bytes = frames * stride;
  const headerBytes = format === 'float' ? 56 : 44;
  const fileBytes = headerBytes + bytes;
  function header() {
    const data = Buffer.alloc(headerBytes);
    data.write('RIFF', 0);
    data.writeUInt32LE(fileBytes - 8, 4);
    data.write('WAVEfmt ', 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(float ? 3 : 1, 20);
    data.writeUInt16LE(channels, 22);
    data.writeUInt32LE(rate, 24);
    data.writeUInt32LE(rate * stride, 28);
    data.writeUInt16LE(stride, 32);
    data.writeUInt16LE(float ? 32 : 16, 34);
    if (format === 'float') {
      data.write('fact', 36);
      data.writeUInt32LE(4, 40);
      data.writeUInt32LE(frames, 44);
    }
    data.write('data', data.length - 8);
    data.writeUInt32LE(bytes, data.length - 4);
    return data;
  }

  function allocate() {
    const file = Buffer.alloc(fileBytes);
    header().copy(file);
    return { file, samples: file.subarray(headerBytes) };
  }
  return { fileBytes, header, allocate };
}

export function waveHeader(
  frames: number,
  channels: number,
  rate: number,
  format: WaveFormat = 'float',
) {
  return waveLayout(frames, channels, rate, format).header();
}
