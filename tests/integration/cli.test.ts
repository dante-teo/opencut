import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getApplicationInfo } from '@opencut/core';

const entry = fileURLToPath(
  new URL('../../apps/cli/dist/index.js', import.meta.url),
);
const runIn = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    cwd,
  });
const run = (...args: string[]) => runIn(tmpdir(), ...args);

describe('standalone built CLI', () => {
  it.each([[], ['--help'], ['-h'], ['--help', '--version']])(
    'prints help for %j',
    (...args) => {
      const result = run(...args);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('Usage: opencut');
      expect(result.stdout).toContain('render <definition.video.ts>');
      expect(result.stdout.match(/^.*\.video\.json.*$/gm)).toEqual([
        '  opencut convert <definition.video.json> [--json]',
      ]);
      expect(result.stdout).not.toContain('project render');
    },
  );

  it('has a working executable entry point', () => {
    const result =
      process.platform === 'win32'
        ? run('--version')
        : spawnSync(entry, ['--version'], { encoding: 'utf8', cwd: tmpdir() });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${getApplicationInfo().version}\n`);
  });

  it.each(['--version', '-v'])('prints the core version for %s', (arg) => {
    const result = run(arg);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${getApplicationInfo().version}\n`);
    expect(result.stderr).toBe('');
  });

  it('prints clean JSON for help and version', () => {
    expect(JSON.parse(run('--version', '--json').stdout)).toEqual(
      getApplicationInfo(),
    );
    expect(JSON.parse(run('--help', '--json').stdout).help).toContain(
      'Usage: opencut',
    );
  });

  it('rejects the former conversion command', () => {
    const result = run(
      'migrate',
      'old.opencut.json',
      '--output',
      'new.video.ts',
      '--json',
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr).error.message).toBe(
      "Unknown command 'migrate'.",
    );
    expect(
      JSON.parse(run('--help', '--json').stdout).commands,
    ).not.toContainEqual(expect.objectContaining({ name: 'migrate' }));
  });

  it('lists the same supported commands in both help forms', () => {
    const catalog = JSON.parse(run('--help', '--json').stdout);
    expect(JSON.parse(run('help', '--json').stdout)).toEqual(catalog);
    for (const { name } of catalog.commands) {
      const scoped = run('help', ...name.split(' '), '--json');
      expect(scoped.status, scoped.stderr).toBe(0);
      expect(JSON.parse(scoped.stdout).commands).toEqual(
        expect.arrayContaining([expect.objectContaining({ name })]),
      );
    }
    expect(run('render', '--help').stdout).toContain('--no-subtitles');
  });

  it('prints scoped help without loading the media runtime', () => {
    const preload = `data:text/javascript,${encodeURIComponent(`
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@opencut/media')
            throw new Error('Help loaded the media runtime');
          return nextResolve(specifier, context);
        },
      });
    `)}`;
    const result = spawnSync(
      process.execPath,
      ['--import', preload, entry, 'help', 'render', '--json'],
      { encoding: 'utf8', cwd: tmpdir() },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).help).toContain(
      '--encoder <auto|software|videotoolbox>',
    );
  });

  it('resolves subcommand help with option values before and between command words', () => {
    const result = run(
      '--size',
      '320',
      'preview',
      '--frame=12',
      'frame',
      '-h',
      '--json',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(
      JSON.parse(result.stdout).commands.map(
        ({ name }: { name: string }) => name,
      ),
    ).toEqual(['preview frame']);
  });

  it('reports an unknown subcommand when help is requested', () => {
    const result = run('help', 'online', 'missing', '--json');
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).error.message).toBe(
      "Unknown command 'online missing'.",
    );
  });

  it('preserves repeated boolean options', () => {
    const result = run('-v', '--version');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${getApplicationInfo().version}\n`);
    expect(result.stderr).toBe('');
  });

  it.each([['--unknown'], ['render'], ['--version=no'], ['--no-version']])(
    'rejects unsupported arguments %j',
    (...args) => {
      const result = run(...args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('opencut:');
      expect(result.stderr).toContain('--help');
    },
  );

  it.each([
    ['skills', 'install', 'other'],
    ['probe'],
    ['probe', 'a.mp4', 'extra'],
    ['probe', 'a.mp4', '--output', 'out.png'],
    ['extract-frame', 'a.mp4'],
    ['extract-frame', 'a.mp4', '--timestamp', 'NaN', '--output', 'out.png'],
    ['extract-frame', 'a.mp4', '--timestamp=-1', '--output', 'out.png'],
    ['extract-frame', 'a.mp4', '--timestamp', '1', '--output', 'out.jpg'],
    ['--json'],
    ['--version', 'probe', 'a.mp4'],
    ['probe', 'a.mp4', '--width', '640'],
    [
      'extract-frame',
      'a.mp4',
      '--timestamp',
      '0',
      '--output',
      'out.png',
      '--music',
      'music.wav',
    ],
    ['--version', '--fps', '30'],
  ])('rejects invalid media arguments %j', (...args) => {
    const result = run(...args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--help');
  });

  it('reports missing media files with a runtime exit code, including in JSON mode', () => {
    const result = run('probe', '/opencut-nonexistent-input.mp4', '--json');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Cannot read media file');
  });

  it('explains missing ffprobe without launching Electron', () => {
    const result = spawnSync(
      process.execPath,
      [entry, 'probe', entry, '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: '' },
        cwd: tmpdir(),
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain("'ffprobe' was not found on PATH");
  });
});

describe('project agent skill installation', () => {
  let project: string;
  let destination: string;

  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), 'opencut skill ')));
    destination = join(project, '.agents', 'skills', 'video-editor');
  });

  afterEach(() => rmSync(project, { recursive: true, force: true }));

  it('installs the bundled skill and recognizes repeat installs', () => {
    const result = runIn(project, 'skills', 'install', '--json');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      path: destination,
      status: 'installed',
    });
    const bundledReferences = new URL(
      '../../skills/video-editor/references/',
      import.meta.url,
    );
    expect(readdirSync(join(destination, 'references')).sort()).toEqual(
      readdirSync(bundledReferences).sort(),
    );
    const skill = readFileSync(join(destination, 'SKILL.md'), 'utf8');
    expect(skill).toContain('name: video-editor');
    expect(skill).toContain('](references/cli.md)');
    expect(skill).toContain(
      '](https://github.com/dante-teo/opencut/blob/main/docs/INSTALL.md)',
    );
    expect(
      readFileSync(join(destination, 'references', 'workflow.md'), 'utf8'),
    ).toContain(
      '](https://github.com/dante-teo/opencut/blob/main/examples/video/opening-card.video.ts)',
    );
    const repeat = runIn(project, 'skills', 'install', '--json');
    expect(repeat.status, repeat.stderr).toBe(0);
    expect(JSON.parse(repeat.stdout).status).toBe('already-installed');
    expect(readdirSync(join(project, '.agents', 'skills'))).toEqual([
      'video-editor',
    ]);
  });

  it('preserves a project skill with local edits', () => {
    const result = runIn(project, 'skills', 'install');
    expect(result.status, result.stderr).toBe(0);
    const reference = join(destination, 'references', 'cli.md');
    writeFileSync(reference, '# Project-specific instructions\n');
    const conflict = runIn(project, 'skills', 'install', '--json');
    expect(conflict.status).toBe(1);
    expect(JSON.parse(conflict.stderr).error.message).toContain(
      'A different skill already exists',
    );
    expect(readFileSync(reference, 'utf8')).toBe(
      '# Project-specific instructions\n',
    );
  });

  it('refuses a symlink for the project skills directory', () => {
    mkdirSync(join(project, '.agents'));
    const linked = join(project, 'linked');
    mkdirSync(linked);
    symlinkSync(linked, join(project, '.agents', 'skills'), 'dir');
    const result = runIn(project, 'skills', 'install');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must be a directory inside the project');
    expect(readdirSync(linked)).toEqual([]);
  });
});
