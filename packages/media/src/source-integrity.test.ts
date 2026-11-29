import { statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { fingerprintSourceFile } from './source-integrity.js';

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  open: vi.fn(),
}));

it('closes the descriptor without opening a stream when cancelled during stat', async () => {
  const path = fileURLToPath(import.meta.url);
  const controller = new AbortController();
  const reason = new Error('Cancelled during stat');
  const createReadStream = vi.fn();
  const close = vi.fn();
  vi.mocked(open).mockResolvedValueOnce({
    async stat() {
      controller.abort(reason);
      return statSync(path, { bigint: true });
    },
    createReadStream,
    close,
  } as unknown as FileHandle);
  await expect(fingerprintSourceFile(path, controller.signal)).rejects.toBe(
    reason,
  );
  expect(createReadStream).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
