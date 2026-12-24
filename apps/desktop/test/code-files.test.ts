import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTree,
  changedDirs,
  codeBlockPath,
  matchFiles,
  mentionAt,
} from '../src/renderer/code-files.ts';

/** 「このファイルへ適用」がどこへ書くかを決める部分。推測で外へ書かないことが要件（06-work-and-code.md）。 */
test('codeBlockPath: 見出しのパスを取り、危ないものや無いものは null', () => {
  assert.equal(codeBlockPath('ts', 'src/a.ts'), 'src/a.ts');
  assert.equal(codeBlockPath('src/a.ts', undefined), 'src/a.ts');
  assert.equal(codeBlockPath('ts:src/a.ts', undefined), 'src/a.ts');
  assert.equal(codeBlockPath('ts', 'title="src/a.ts"'), 'src/a.ts');
  assert.equal(codeBlockPath('ts', 'filename=lib/b.js'), 'lib/b.js');
  assert.equal(codeBlockPath('ts', undefined), null);
  assert.equal(codeBlockPath('bash', undefined), null);
  assert.equal(codeBlockPath(undefined, undefined), null);
  assert.equal(codeBlockPath('ts', '/etc/passwd'), null);
  assert.equal(codeBlockPath('ts', '../outside.ts'), null);
  assert.equal(codeBlockPath('ts', 'src/../../x.ts'), null);
  assert.equal(codeBlockPath('ts', '~/x.ts'), null);
  assert.equal(codeBlockPath('ts', 'C:\\x.ts'), null);
  assert.equal(codeBlockPath('ts', 'https://example.com/a.ts'), null);
  assert.equal(codeBlockPath('ts', 'これは説明です'), null);
});

test('matchFiles: 名前の頭 → 名前の中 → パスの中 → とびとびの順', () => {
  const files = [
    'src/app.ts',
    'tests/app.test.ts',
    'docs/mapping.md',
    'src/util/a_p_p.ts',
    'README.md',
  ];
  assert.deepEqual(matchFiles(files, 'app'), [
    'src/app.ts',
    'tests/app.test.ts',
    'docs/mapping.md',
    'src/util/a_p_p.ts',
  ]);
  assert.deepEqual(matchFiles(files, 'readme'), ['README.md']);
  assert.deepEqual(matchFiles(files, ''), files.slice(0, 5));
});

test('mentionAt: カーソルの直前の @ だけを拾う', () => {
  assert.deepEqual(mentionAt('見て @src/a', 10), { start: 3, query: 'src/a' });
  assert.deepEqual(mentionAt('@', 1), { start: 0, query: '' });
  assert.equal(mentionAt('mail@example.com', 16), null);
  assert.equal(mentionAt('@src/a 見て', 9), null);
});

test('buildTree と changedDirs: フォルダが先、変更を含むフォルダが分かる', () => {
  const tree = buildTree(['b.md', 'src/z.ts', 'src/a/b.ts', 'a.md']);
  assert.deepEqual(
    tree.map((n) => n.name),
    ['src', 'a.md', 'b.md'],
  );
  const dirs = changedDirs([{ path: 'src/a/b.ts', status: 'M' }]);
  assert.ok(dirs.has('src') && dirs.has('src/a'));
});
