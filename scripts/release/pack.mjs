import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { create as createTar } from 'tar';
import { fileURLToPath, URL } from 'node:url';
import {
  liveWebFiles,
  readManifest,
  stageRuntime,
  writeManifest,
} from './stage.mjs';

const root = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const [target = 'cli', output = join(root, 'dist/release')] =
  process.argv.slice(2);
if (!['cli', 'all'].includes(target) || process.argv.length > 4)
  throw new Error('Usage: pnpm release:pack [cli|all] [output-directory]');
if (process.platform !== 'darwin' || process.arch !== 'arm64')
  throw new Error('Release builds require native Apple Silicon macOS.');

const { version, engines } = readManifest(root);
const archiveTime = new Date('1985-10-26T08:15:00Z');
if (!/^\d+\.\d+\.\d+$/.test(version))
  throw new Error('Release requires a major.minor.patch version.');
const out = resolve(output);
mkdirSync(out, { recursive: true });
const cliArchive = 'opencut-cli-' + version + '-macos-arm64.tgz';
const formulaName = 'opencut.rb';
const checksumsName = 'SHA256SUMS';
for (const name of [checksumsName, cliArchive, formulaName])
  if (existsSync(join(out, name)))
    throw new Error('Release output already exists: ' + join(out, name));

const work = mkdtempSync(join(tmpdir(), 'opencut-pack-'));
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
const run = (command, args) =>
  execFileSync(command, args, { encoding: 'utf8' });
try {
  const candidate = await createCliArchive();
  const archive = join(out, cliArchive);
  copyFileSync(candidate, archive, constants.COPYFILE_EXCL);
  const archiveDigest = await digest(archive);

  const formula = readFileSync(
    join(import.meta.dirname, 'opencut.rb.in'),
    'utf8',
  )
    .replaceAll('@VERSION@', version)
    .replace('@ARCHIVE@', cliArchive)
    .replace('@ARCHIVE_SHA256@', archiveDigest);
  const formulaFile = join(out, formulaName);
  writeFileSync(formulaFile, formula, { flag: 'wx' });
  writeFileSync(
    join(out, checksumsName),
    `${archiveDigest}  ${cliArchive}\n${await digest(formulaFile)}  ${formulaName}\n`,
    { flag: 'wx' },
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}

async function createCliArchive() {
  const app = join(root, 'apps/cli');
  const manifest = readManifest(app);
  if (manifest.version !== version)
    throw new Error(
      manifest.name + ' version does not match OpenCut ' + version,
    );
  const path = join(work, 'cli');
  mkdirSync(path);
  stageRuntime(root, path, app, manifest);
  auditNative(path);
  stageRustLicenses(path);
  for (const directory of [
    'examples/channel',
    'examples/video',
    'examples/graphics',
    'examples/motion',
  ])
    cpSync(join(root, directory), join(path, directory), {
      recursive: true,
      filter: (source) =>
        !['.DS_Store', '.opencut', 'deliveries', 'archives'].includes(
          basename(source),
        ),
    });
  stageGuides(path);
  writeManifest(path, {
    name: manifest.name,
    version,
    private: true,
    type: manifest.type,
    engines: { node: engines.node },
  });
  const candidate = join(work, cliArchive);
  const files = readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(path.length + 1))
    .sort();
  await createTar(
    {
      cwd: path,
      prefix: 'package',
      file: candidate,
      portable: true,
      gzip: true,
      mtime: archiveTime,
      strict: true,
    },
    files,
  );
  return candidate;
}

function stageGuides(path) {
  const guides = [
    'README.md',
    ...readdirSync(join(root, 'docs'), { recursive: true })
      .filter((name) => name.endsWith('.md'))
      .map((name) => join('docs', name)),
  ];
  for (const guide of guides) {
    const file = join(path, guide);
    mkdirSync(dirname(file), { recursive: true });
    const content = readFileSync(join(root, guide), 'utf8')
      .replace('src="apps/preview-web/', 'src="dist/live-web/')
      .replace(
        /\]\((?!https?:|#)([^)#]+)(#[^)]*)?\)/g,
        (link, target, anchor = '') => {
          const local = join(dirname(file), target);
          const source = relative(path, local);
          if (guides.includes(source) || existsSync(local)) return link;
          return `](https://github.com/dante-teo/opencut/blob/v${version}/${source}${anchor})`;
        },
      );
    writeFileSync(file, content);
  }
}

function stageRustLicenses(path) {
  const { packages } = JSON.parse(
    run('cargo', [
      'metadata',
      '--format-version',
      '1',
      '--filter-platform',
      'aarch64-apple-darwin',
      '--manifest-path',
      join(root, 'Cargo.toml'),
      '--locked',
      '--offline',
    ]),
  );
  const output = join(path, 'licenses', 'rust');
  const missingCrateLicenses = [
    {
      repository: 'https://github.com/napi-rs/napi-rs',
      license: 'MIT',
      file: 'napi-rs.txt',
      crates: [
        'napi@2.16.17',
        'napi-build@2.1.3',
        'napi-derive@2.16.13',
        'napi-derive-backend@1.0.75',
        'napi-sys@2.4.0',
      ],
    },
    {
      repository: 'https://github.com/madsmtm/objc2',
      license: 'MIT',
      file: 'objc2.txt',
      crates: ['objc2@0.6.5', 'objc2-encode@4.1.0', 'objc2-foundation@0.3.2'],
    },
    {
      license: 'MIT OR Apache-2.0 OR Zlib',
      file: 'zune-image.txt',
      crates: ['zune-core@0.4.12', 'zune-jpeg@0.4.21'],
    },
  ];
  mkdirSync(output, { recursive: true });
  for (const dependency of packages.filter(({ source }) => source !== null)) {
    const source = dirname(dependency.manifest_path);
    const target = join(output, `${dependency.name}-${dependency.version}`);
    mkdirSync(target);
    const licenses = new Set(
      readdirSync(source, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isFile() &&
            /^(?:LICENSE|COPYING|NOTICE)(?:[.-]|$)/i.test(entry.name),
        )
        .map((entry) => entry.name),
    );
    if (dependency.license_file) licenses.add(dependency.license_file);
    if (!licenses.size) {
      const fallback = missingCrateLicenses.find(
        ({ repository, license, crates }) =>
          (!repository || repository === dependency.repository) &&
          license === dependency.license &&
          crates.includes(`${dependency.name}@${dependency.version}`),
      );
      if (!fallback)
        throw new Error('Missing Rust license files for ' + dependency.name);
      copyFileSync(
        join(import.meta.dirname, 'licenses', fallback.file),
        join(target, 'LICENSE'),
      );
    }
    for (const file of licenses)
      copyFileSync(resolve(source, file), join(target, basename(file)));
  }
}

function auditNative(path) {
  const binaries = [
    ...[
      'opencut-media-engine',
      'process-memory',
      'picture-metal',
      'video-enhance',
      'video-interpolate',
    ].map((name) => join(path, 'node_modules/@opencut/media/dist', name)),
    join(path, 'dist/system-probe'),
    join(path, 'dist/opencut-live-preview'),
    join(path, 'dist/opencut-skills'),
  ];
  for (const file of binaries) {
    if (run(file, ['--version']).trim() !== version)
      throw new Error('Native binary version does not match OpenCut: ' + file);
  }
  if (run(binaries[0], ['--protocol']).trim() !== `${version} 10`)
    throw new Error('Native media engine protocol does not match OpenCut.');
  for (const file of [
    'live-adapter.js',
    ...liveWebFiles.map((name) => join('live-web', name)),
  ]) {
    if (!existsSync(join(path, 'dist', file)))
      throw new Error('Missing bundled Live Preview file: ' + file);
  }
  const modules = join(path, 'node_modules');
  const kernels = join(modules, '@opencut/media/dist/opencut-kernels.node');
  if (!existsSync(kernels))
    throw new Error('Missing OpenCut Rust kernel addon.');
  run(process.execPath, ['-e', 'require(process.argv[1])', kernels]);
  const addons = readdirSync(modules, { recursive: true })
    .filter((name) => /\.(node|dylib)$/.test(name))
    .map((name) => join(modules, name));
  for (const file of [...binaries, ...addons]) {
    if (
      !run('/usr/bin/lipo', ['-archs', file])
        .trim()
        .split(' ')
        .includes('arm64')
    )
      throw new Error('Native file lacks an arm64 slice: ' + file);
    const loadCommands = run('/usr/bin/otool', ['-l', file]);
    const minimum = /^\s*minos (\d+(?:\.\d+)*)$/m.exec(loadCommands)?.[1];
    if (
      !minimum ||
      Number(minimum.split('.')[0]) > 15 ||
      /^15\.[1-9]/.test(minimum)
    )
      throw new Error(
        'Unexpected macOS deployment target ' + minimum + ' in ' + file,
      );
    const dylibId = run('/usr/bin/otool', ['-D', file]).split('\n')[1];
    const libraries = run('/usr/bin/otool', ['-L', file])
      .split('\n')
      .filter((line) => line.startsWith('\t'))
      .map((line) => line.trim().split(' (')[0])
      .filter((library) => library !== dylibId);
    const rpaths = [
      ...loadCommands.matchAll(
        /^\s*path (@loader_path\/.*?) \(offset \d+\)$/gm,
      ),
    ].map((match) => match[1].replace('@loader_path', dirname(file)));
    for (const library of libraries) {
      const candidates = library.startsWith('@rpath/')
        ? rpaths.map((directory) =>
            join(directory, library.slice('@rpath/'.length)),
          )
        : [library.replace('@loader_path', dirname(file))];
      if (
        !/^(?:\/System\/Library\/|\/usr\/lib\/)/.test(library) &&
        !candidates.some(
          (candidate) =>
            resolve(candidate).startsWith(path + '/') && existsSync(candidate),
        )
      )
        throw new Error(
          'Nonportable native dependency ' + library + ' in ' + file,
        );
    }
  }
}
