import { it, expect } from 'vitest';
import { runAudioOperation } from './audio-operation.js';
it('preserves derived authorization and legacy domain checks for separator requests', async () => {
  const check = async (fields: Record<string, unknown>) =>
    (
      await runAudioOperation('separate', {
        request: {
          version: 1,
          scope: { kind: 'clip', id: 'source' },
          authorizeDerived: true,
          domain: 'speech',
          ...fields,
        },
      })
    ).diagnostics[0];
  expect(await check({ backend: 'bandit-v2' })).toMatchObject({
    path: 'output',
  });
  expect(await check({ domain: 'singing', backend: 'htdemucs' })).toMatchObject(
    { path: 'output' },
  );
  expect(await check({ backend: 'htdemucs' })).toMatchObject({
    code: 'UNSUPPORTED_DOMAIN',
  });
  expect(
    await check({
      domain: 'music',
      purpose: 'instruments',
      quality: 'high',
      device: 'mps',
      performance: 'speed',
      stems: ['keys', 'drums'],
    }),
  ).toMatchObject({ path: 'output' });
  expect(await check({ domain: 'music', backend: 'deformer-s' })).toMatchObject(
    { code: 'UNSUPPORTED' },
  );
  expect(await check({ authorizeDerived: false })).toMatchObject({
    code: 'INVALID_REQUEST',
  });
  expect(await check({ stems: ['keys', 'keys'] })).toMatchObject({
    code: 'INVALID_REQUEST',
  });
});
