import { expect, it } from 'vitest';
import {
  diagnostics,
  offsets,
  pythonDiagnostics,
} from '../scripts/comments.ts';

it.each([
  [
    'ts',
    '#!/usr/bin/env node\n/// <reference types="node" />\nconst x = /[//]/; const y = `/*ok*/`; ',
    '/** doc */',
  ],
  ['tsx', 'const view = <p>https://example.org</p>; ', '// inline'],
  ['mjs', 'const x = "/*"; ', '/* block */'],
  ['rs', 'fn f<\'a>() { let s=r##"a"//"##; } ', '/* nested /* ok */ */'],
  ['swift', 'let x = #"a"//"# ', '/// doc'],
  ['m', 'NSString *s = @"https://example.org"; ', '// note'],
  ['h', '#define VALUE 42 ', '/* note */'],
  ['css', 'a { content: "/*"; } ', '/* note */'],
  ['html', '<script>const x = "<!--";</script>', '<!-- note -->'],
  ['sh', '#!/bin/bash\necho "$#" ${x#v} ', '# note'],
  ['rb.in', 'puts "#{name}" ', '# note'],
  ['toml', 'value = "#abc" ', '# note'],
  ['yml', 'color: "#abc" ', '# note'],
])('finds only the trailing comment in %s', (ext, prefix, comment) => {
  expect([...offsets('sample.' + ext, prefix + comment)]).toEqual([
    prefix.length,
  ]);
});

it('checks expressions inside templates', () => {
  const source = 'const s = `// ${1 /* note */ + 2}`; // end';
  expect([...offsets('sample.ts', source)]).toEqual([
    source.indexOf('/*'),
    source.lastIndexOf('//'),
  ]);
});

it.each([
  ['yaml', 'label: |\n  # heading\nnext: A "quote '],
  ['yml', "label: >-\n  # heading\nnext: don't "],
  ['sh', 'cat <<<word\n'],
  ['bash', "cat <<'END'\n# data\nEND\n"],
  ['rb.in', 'puts <<~TEXT\n  # data\n TEXT\n'],
  ['toml', 'value = "#" '],
])('preserves data before comments in %s', (ext, prefix) => {
  expect([...offsets('sample.' + ext, prefix + '# real\n# next')]).toEqual([
    prefix.length,
    prefix.length + 7,
  ]);
});

it.each([
  ['x.sh', 'echo "$(echo x # real\n)"', '# real'],
  ['x.rb.in', '=begin docs\n# text\n=end\nputs 1', '=begin'],
  ['x.rs', 'let x = r"end\\"; // real', '// real'],
  ['x.swift', 'let x = "\\(f("/*", 1 /* real */))"', '/* real'],
  ['x.css', 'a{background:url(a/*b)} /* real */', '/* real'],
  [
    'x.html',
    '<a title="<!-- literal -->"></a><script type="application/ld+json">{"url":"https://example.org"}</script><!-- real -->',
    '<!-- real',
  ],
  ['x.xml', '<?xml version="1.0"?><x/><!-- real -->', '<!-- real'],
  [
    'x.html',
    '<style type="text/css">a{content:"/*"} /* real */</style>',
    '/* real',
  ],
  ['.gitignore', '\\#data\n# real', '# real'],
  ['examples/roll/.gitignore', 'abc#data\n# real', '# real'],
  ['.prettierignore', '\\#data\n# real', '# real'],
  [
    'x.ts',
    '/*! @license MIT */\n// @ts-expect-error\nf(); /// <reference path="x" />',
    '///',
  ],
  [
    'x.ts',
    '// SPDX-License-Identifier: MIT\nconst n=1; // @ts-ignore',
    '// @ts',
  ],
])('finds the comment in %s', (path, source, marker) => {
  expect([...offsets(path, source)]).toEqual([source.indexOf(marker)]);
});
it('reports embedded parse failures with their original location', () => {
  expect(
    [...diagnostics('site.html', '<script>\nconst = // bad\n</script>')][0],
  ).toMatch(/^site.html:2:7:/);
});

it('explains the lint prerequisite when Python is missing', () => {
  expect(pythonDiagnostics(['fixture.py'], { PATH: '/nonexistent' })).toContain(
    'Install python3 and add it to PATH',
  );
});
it('locates malformed markup', () => {
  expect([...diagnostics('site.html', '<p>\n</a>')][0]).toMatch(
    /^site.html:2:1:/,
  );
});
