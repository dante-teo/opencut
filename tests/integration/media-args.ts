export const lavfi = (source: string) => ['-f', 'lavfi', '-i', source];
export const rgbPipe = [
  '-pix_fmt',
  'rgb24',
  '-f',
  'rawvideo',
  'pipe:1',
] as const;
export const rgbHash = [
  '-map',
  '0:v:0',
  '-pix_fmt',
  'rgb24',
  '-f',
  'hash',
  'pipe:1',
] as const;
export const monoPcm16 = [
  '-map',
  '0:a',
  '-ac',
  '1',
  '-ar',
  '48000',
  '-f',
  's16le',
  'pipe:1',
] as const;
export const countStreams = [
  '-v',
  'error',
  '-count_frames',
  '-show_streams',
  '-show_format',
  '-of',
  'json',
] as const;
export const quietFfmpeg = ['-v', 'error', '-nostdin'] as const;
export const h264Aac = ['-c:v', 'libx264', '-c:a', 'aac'] as const;
export const singleThreadH264 = ['-c:v', 'libx264', '-threads', '1'] as const;
export const singleFrame = ['-frames:v', '1', '-threads', '1'] as const;

export const firstAudioInput = (path: string) =>
  ['-i', path, '-map', '0:a:0'] as const;

export const firstVideoInput = (path: string) =>
  ['-i', path, '-map', '0:v:0'] as const;

export const quietInput = (path: string) =>
  ['-v', 'error', '-i', path] as const;

export const probeVideo = ['-v', 'error', '-select_streams', 'v:0'] as const;

export const h264Yuv420 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'] as const;

export const losslessEncoder = [
  '-c:v',
  'libx264',
  '-threads:v',
  '1',
  '-preset',
  'ultrafast',
  '-qp',
  '0',
] as const;
