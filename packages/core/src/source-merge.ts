import { spawnSync } from 'node:child_process';
import { open, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';

const limit = 256 * 1024;
function source(bytes: Buffer) {
  if (
    bytes.length > limit ||
    bytes.includes(0) ||
    !Buffer.from(bytes.toString()).equals(bytes)
  )
    throw new Error('Choose a UTF-8 definition up to 256 KiB.');
  return bytes;
}
async function read(path: string) {
  if (!path.endsWith('.video.ts'))
    throw new Error('Choose a .video.ts source.');
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit)
      throw new Error('Choose a regular file up to 256 KiB.');
    const bytes = Buffer.alloc(info.size);
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length)
      throw new Error('Source changed during merge.');
    return source(bytes);
  } finally {
    await file.close();
  }
}

/** Three-way source review. Never imports the definition or modifies a Git index. */
export async function mergeVideoSource(
  file: string,
  other: { branch: string } | { base: string; incoming: string },
) {
  const local = await read(file);
  const cwd = dirname(await realpath(file));
  function git(args: string[], merge = false) {
    const result = spawnSync('git', args, {
      cwd,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 15000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    if (result.error) throw result.error;
    if (
      result.status === null ||
      result.status < 0 ||
      result.status > (merge ? 127 : 0)
    )
      throw new Error(
        result.stderr.toString().slice(0, 1024) ||
          'Git could not read the requested source.',
      );
    return { bytes: result.stdout, conflicts: result.status };
  }
  let base: Buffer, incoming: Buffer;
  if ('branch' in other) {
    const branch = other.branch;
    if (!branch || branch.startsWith('-'))
      throw new Error('Choose a local or fetched Git branch.');
    const root = git(['rev-parse', '--show-toplevel'])
      .bytes.toString()
      .trimEnd();
    const path = relative(root, await realpath(file))
      .split(sep)
      .join('/');
    if (path.startsWith('../'))
      throw new Error('Definition must be in the working tree.');
    const ref = git([
      'rev-parse',
      '--verify',
      '--end-of-options',
      branch + '^{commit}',
    ])
      .bytes.toString()
      .trim();
    const common = git(['merge-base', '--all', 'HEAD', ref])
      .bytes.toString()
      .trim();
    if (!/^[a-f0-9]{40,64}$/.test(common))
      throw new Error('Provide an explicit common base for this merge.');
    const blob = (id: string) =>
      source(git(['cat-file', 'blob', id + ':' + path]).bytes);
    base = blob(common);
    incoming = blob(ref);
  } else {
    base = await read(other.base);
    incoming = await read(other.incoming);
  }
  const scratch = await mkdtemp(join(tmpdir(), 'opencut-merge-'));
  try {
    const paths = [local, base, incoming].map((_, i) =>
      join(scratch, String(i)),
    );
    for (const [i, data] of [local, base, incoming].entries())
      await writeFile(paths[i]!, data, { mode: 0o600 });
    const { bytes, conflicts } = git(
      [
        'merge-file',
        '-p',
        '--diff3',
        '-L',
        'local',
        '-L',
        'base',
        '-L',
        'incoming',
        ...paths,
      ],
      true,
    );
    const text = bytes.toString();
    const hash = (data: Buffer) =>
      createHash('sha256').update(data).digest('hex');
    const inputs = {
      local: hash(local),
      base: hash(base),
      incoming: hash(incoming),
    };
    if (!conflicts) {
      source(bytes);
      const ts = await import('typescript');
      const result = ts.transpileModule(text, {
        fileName: 'project.video.ts',
        reportDiagnostics: true,
        compilerOptions: {
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
        },
      });
      const error = result.diagnostics?.find(
        (d) => d.category === ts.DiagnosticCategory.Error,
      );
      if (error)
        throw new Error(
          'Merged TypeScript syntax error: ' +
            ts.flattenDiagnosticMessageText(error.messageText, ' '),
        );
    }
    if (!(await read(file)).equals(local))
      throw new Error('Local source changed. Merge again.');
    return { text, inputs, conflicts };
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}
