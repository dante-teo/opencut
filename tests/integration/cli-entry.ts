import { fileURLToPath } from 'node:url';

export const cliEntry = fileURLToPath(
  new URL('../../apps/cli/dist/index.js', import.meta.url),
);
