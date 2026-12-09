import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';

const root = fileURLToPath(new URL('../', import.meta.url));

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.signal ?? result.status}).`);
}

// A running worker keeps its original executable until its job completes.
function publish(output, build) {
  const staged = `${output}.${process.pid}.build`;
  try {
    build(staged);
    renameSync(staged, output);
  } finally {
    rmSync(staged, { force: true });
  }
}

export function buildRustTools(crates, outputs) {
  const target = join(root, 'target');
  run('cargo', [
    'build',
    '--locked',
    '--release',
    '--manifest-path',
    join(root, 'Cargo.toml'),
    '--target-dir',
    target,
    ...crates.flatMap((name) => ['-p', name]),
  ]);
  for (const [source, name] of outputs) {
    publish(join('dist', name), (staged) => {
      copyFileSync(join(target, 'release', source), staged);
      chmodSync(staged, 0o755);
    });
  }
}

export function macSdk() {
  return (
    process.env.SDKROOT ||
    spawnSync('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], {
      encoding: 'utf8',
      timeout: 10000,
    }).stdout?.trim()
  );
}

export function buildMacTool(sdk, name, sources, frameworks = []) {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  publish(join('dist', name), (staged) =>
    run('/usr/bin/clang', [
      '-O2',
      '-DOPENCUT_VERSION=' + JSON.stringify(version),
      '-Wall',
      '-Wextra',
      '-Werror',
      '-mmacosx-version-min=13.0',
      '-isysroot',
      sdk,
      ...(frameworks.length ? ['-fobjc-arc'] : []),
      ...frameworks.flatMap((framework) => ['-framework', framework]),
      ...sources,
      '-o',
      staged,
    ]),
  );
}
