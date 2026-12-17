import { resolve } from 'node:path';

export const conformanceFiles = [
  'video-definition',
  'graphics-qualification',
  'video-graphics',
  'definition-runtime',
  'video-watch',
  'video-recipes',
  'video-interpolation',
  'video-enhancement',
  'video-conformance',
  'ai-conformance',
].map((name) => resolve('tests/integration', name + '.native.spec.ts'));
