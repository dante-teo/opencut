import { constants } from 'node:fs';
import {
  access,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { MediaError } from './media-error.js';

function contains(directory: string, path: string) {
  const location = relative(directory, path);
  return (
    !isAbsolute(location) &&
    location !== '..' &&
    !location.startsWith(`..${sep}`)
  );
}

export async function outputScratchRoot(
  destinationDirectory: string,
  projectDirectory?: string,
) {
  const configured = process.env.OPENCUT_SCRATCH_DIR;
  const [destination, project] = await Promise.all([
    realpath(destinationDirectory),
    projectDirectory && realpath(projectDirectory),
  ]);
  const output = await stat(destination);
  for (const candidate of configured ? [configured] : [tmpdir(), '/var/tmp']) {
    try {
      const root = await realpath(candidate);
      const scratch = await stat(root);
      if (
        !scratch.isDirectory() ||
        scratch.dev !== output.dev ||
        contains(destination, root) ||
        (project && contains(project, root))
      )
        continue;
      await access(root, constants.W_OK | constants.X_OK);
      return root;
    } catch (error) {
      if (configured)
        throw new MediaError(
          `Cannot use '${configured}' as the scratch directory.`,
          { cause: error },
        );
    }
  }
  throw new MediaError(
    `Set OPENCUT_SCRATCH_DIR to an existing writable directory on the same filesystem as '${destination}', outside the project and output folders.`,
  );
}

export async function createOutputScratch(
  destinationDirectory: string,
  prefix: string,
) {
  return mkdtemp(join(await outputScratchRoot(destinationDirectory), prefix));
}

export async function withOutputScratch<T>(
  destinationDirectory: string,
  prefix: string,
  run: (path: string) => Promise<T>,
) {
  const scratch = await createOutputScratch(destinationDirectory, prefix);
  try {
    return await run(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function publishNewText(
  path: string,
  content: string,
  options: {
    prefix: string;
    signal?: AbortSignal | undefined;
    flush?: boolean;
    linkError?: (cause: NodeJS.ErrnoException) => Error;
  },
) {
  return withOutputScratch(dirname(path), options.prefix, async (scratch) => {
    const staged = join(scratch, 'output');
    await writeFile(staged, content, {
      flag: 'wx',
      flush: options.flush ?? false,
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    await link(staged, path).catch((cause: NodeJS.ErrnoException) => {
      throw options.linkError?.(cause) ?? cause;
    });
  });
}

export async function withNewOutputDirectory<T>(
  path: string,
  publish: () => Promise<T>,
) {
  await mkdir(path);
  try {
    return await publish();
  } catch (error) {
    await rmdir(path);
    throw error;
  }
}
