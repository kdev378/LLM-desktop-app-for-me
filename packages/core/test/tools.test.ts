import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  Workspace,
  ChangeJournal,
  BUILTIN_TOOLS,
  findTool,
  DEFAULT_LIMITS,
  matchGlob,
  globToRegExp,
  truncateMiddle,
  commandScope,
  matchesDenied,
  findDeleteCommand,
} from '../dist/index.js';

async function ctx(files: Record<string, string> = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'akari-tools-')));
  const root = path.join(base, 'work');
  const akari = path.join(base, 'home');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(akari, { recursive: true });
  for (const [p, content] of Object.entries(files)) {
    const abs = path.join(root, p);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  const workspace = await Workspace.open(root, akari);
  const journal = await ChangeJournal.create('01JTESTTESTTESTTESTTESTTES', root, akari);
  return {
    root,
    akari,
    workspace,
    journal,
    tool: (name: string) => findTool(BUILTIN_TOOLS, name)!,
    make: (callId = 'c1') => ({
      workspace,
      journal,
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      callId,
    }),
  };
}

test('read_file は行番号付きで返す', async () => {
  const c = await ctx({ 'a.txt': 'one\ntwo\nthree\n' });
  const r = await c.tool('read_file').run({ path: 'a.txt' }, c.make());
  assert.equal(r.ok, true);
  assert.match(r.content, /1\| one/);
  assert.match(r.content, /3\| three/);
});

test('read_file は末尾の改行を空の行として数えない', async () => {
  const c = await ctx({ 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'x\n\n' });
  const r = await c.tool('read_file').run({ path: 'a.txt' }, c.make());
  assert.match(r.summary, /3 行読んだ/);
  assert.ok(!r.content.includes('4|'), '存在しない4行目を出さないこと');
  const b = await c.tool('read_file').run({ path: 'b.txt' }, c.make());
  assert.match(b.summary, /2 行読んだ/, '本当の空行は1行として残ること');
});

test('read_file は作業フォルダの外を拒否する', async () => {
  const c = await ctx();
  const r = await c.tool('read_file').run({ path: '../secret' }, c.make());
  assert.equal(r.ok, false);
  assert.match(r.content, /作業フォルダの外/);
});

test('read_file はバイナリを拒否し、理由を返す', async () => {
  const c = await ctx();
  await fs.writeFile(path.join(c.root, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));
  const r = await c.tool('read_file').run({ path: 'bin.dat' }, c.make());
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'binary');
});

test('write_file は新規作成し、記録に残る', async () => {
  const c = await ctx();
  const r = await c
    .tool('write_file')
    .run({ path: 'src/new.ts', content: 'export const a = 1;\n' }, c.make());
  assert.equal(r.ok, true);
  assert.equal(await fs.readFile(path.join(c.root, 'src/new.ts'), 'utf8'), 'export const a = 1;\n');
  assert.equal(r.change?.op, 'create');
  assert.equal(c.journal.changedFiles().length, 1);
});

test('edit_file は oldText が複数一致したら実行しない', async () => {
  const c = await ctx({ 'a.ts': 'x = 1;\nx = 1;\n' });
  const r = await c
    .tool('edit_file')
    .run({ path: 'a.ts', oldText: 'x = 1;', newText: 'x = 2;' }, c.make());
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'ambiguous');
  assert.equal(
    await fs.readFile(path.join(c.root, 'a.ts'), 'utf8'),
    'x = 1;\nx = 1;\n',
    '中身は変わらないこと',
  );
});

test('edit_file は replaceAll なら複数置換する', async () => {
  const c = await ctx({ 'a.ts': 'x = 1;\nx = 1;\n' });
  const r = await c
    .tool('edit_file')
    .run({ path: 'a.ts', oldText: 'x = 1;', newText: 'x = 2;', replaceAll: true }, c.make());
  assert.equal(r.ok, true);
  assert.equal(await fs.readFile(path.join(c.root, 'a.ts'), 'utf8'), 'x = 2;\nx = 2;\n');
});

test('edit_file は一致しなければ実行せず理由を返す', async () => {
  const c = await ctx({ 'a.ts': 'y = 1;\n' });
  const r = await c
    .tool('edit_file')
    .run({ path: 'a.ts', oldText: 'z = 9;', newText: 'q' }, c.make());
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'no-match');
});

test('glob と grep が中身を見つける', async () => {
  const c = await ctx({
    'src/a.ts': 'const found = 1;\n',
    'src/b.js': 'nope\n',
    'node_modules/x/c.ts': 'const found = 2;\n',
  });
  const g = await c.tool('glob').run({ pattern: 'src/**/*.ts' }, c.make());
  assert.match(g.content, /src\/a\.ts/);
  assert.ok(!g.content.includes('node_modules'), 'node_modules は除外されること');
  const gr = await c.tool('grep').run({ pattern: 'found' }, c.make());
  assert.match(gr.content, /src\/a\.ts:1/);
  assert.ok(!gr.content.includes('node_modules'));
});

test('grep は path にファイルを渡すとそのファイルを探す', async () => {
  const c = await ctx({ 'part1.txt': '1: 行 1\n合言葉はりんごパイ\n', 'other.txt': '合言葉\n' });
  const r = await c.tool('grep').run({ pattern: '合言葉', path: 'part1.txt' }, c.make());
  assert.equal(r.ok, true);
  assert.match(r.content, /part1\.txt:2: 合言葉はりんごパイ/);
  assert.ok(!r.content.includes('other.txt'), '指定外のファイルは探さないこと');
});

test('glob・grep・list_dir は、探した場所によらず作業フォルダからのパスを返す', async () => {
  // src を探して a.ts と返すと、モデルがそのまま read_file に渡して「ありません」になる
  const c = await ctx({ 'src/a.ts': 'const found = 1;\n', 'src/sub/b.ts': 'found\n' });
  const g = await c.tool('glob').run({ pattern: '**/*.ts', path: 'src' }, c.make());
  assert.deepEqual(g.content.split('\n').sort(), ['src/a.ts', 'src/sub/b.ts']);
  const g2 = await c.tool('glob').run({ pattern: 'src/*.ts', path: 'src' }, c.make());
  assert.equal(g2.content, 'src/a.ts', '作業フォルダからのパターンでも一致する');
  const gr = await c.tool('grep').run({ pattern: 'found', path: 'src', glob: '*.ts' }, c.make());
  assert.match(gr.content, /^src\/a\.ts:1: /m);
  const ls = await c.tool('list_dir').run({ path: 'src' }, c.make());
  assert.match(ls.content, /^src\/a\.ts {2}\(/m);
  assert.match(ls.content, /^src\/sub\/$/m);
  const back = await c.tool('read_file').run({ path: gr.content.split(':')[0] }, c.make());
  assert.equal(back.ok, true, '返したパスでそのまま読める');
});

test('glob と list_dir にファイルを渡すと、0件や空と言わずに断る', async () => {
  const c = await ctx({ 'part1.txt': 'x\n' });
  const g = await c.tool('glob').run({ pattern: '*', path: 'part1.txt' }, c.make());
  assert.equal(g.ok, false);
  assert.match(g.summary, /ファイルです/);
  const ls = await c.tool('list_dir').run({ path: 'part1.txt' }, c.make());
  assert.equal(ls.ok, false);
  assert.match(ls.summary, /read_file/);
});

test('null の引数は指定なしとして扱う（必須なら弾く）', async () => {
  const c = await ctx({ 'a.txt': 'one\ntwo\n' });
  const r = await c.tool('read_file').run({ path: 'a.txt', limit: null, offset: null }, c.make());
  assert.equal(r.ok, true);
  assert.match(r.summary, /2 行読んだ/);
  const bad = await c.tool('read_file').run({ path: null }, c.make());
  assert.equal(bad.ok, false);
  assert.equal(bad.errorKind, 'invalid');
});

test('run_command は、環境変数の git の設定を組で外す（片方だけ外すと git が動かない）', async () => {
  const c = await ctx();
  const saved = { ...process.env };
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
  process.env.GIT_CONFIG_VALUE_0 = 'Authorization: Bearer ひみつ';
  try {
    const r = await c
      .tool('run_command')
      .run({ command: 'git --version && env | grep -c ^GIT_CONFIG || true' }, c.make());
    assert.equal(r.ok, true, r.content);
    assert.match(r.content, /git version/);
    assert.ok(!r.content.includes('ひみつ'));
  } finally {
    for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('delete_file は記録を残して消す', async () => {
  const c = await ctx({ 'gone.txt': 'bye\n' });
  const r = await c.tool('delete_file').run({ path: 'gone.txt' }, c.make());
  assert.equal(r.ok, true);
  assert.equal(r.change?.op, 'delete');
  await assert.rejects(() => fs.stat(path.join(c.root, 'gone.txt')));
});

test('run_command は終了コードと出力を返す', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX のみ');
  const c = await ctx();
  const r = await c.tool('run_command').run({ command: 'echo こんにちは && exit 0' }, c.make());
  assert.equal(r.ok, true);
  assert.match(r.content, /こんにちは/);
  assert.match(r.content, /終了コード: 0/);
});

test('run_command は失敗の終了コードを ok:false にする', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX のみ');
  const c = await ctx();
  const r = await c.tool('run_command').run({ command: 'exit 3' }, c.make());
  assert.equal(r.ok, false);
  assert.match(r.content, /終了コード: 3/);
});

test('run_command は拒否リストを承認前に弾く', async () => {
  const c = await ctx();
  const base = c.make();
  const r = await c
    .tool('run_command')
    .run(
      { command: 'sudo rm -rf / --no-preserve-root' },
      { ...base, limits: { ...DEFAULT_LIMITS, deniedCommands: ['rm -rf /'] } },
    );
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'denied');
});

test('run_command は子孫ごとタイムアウトで止まる', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX のみ');
  const c = await ctx();
  const base = c.make();
  const started = Date.now();
  const r = await c
    .tool('run_command')
    .run(
      { command: 'sleep 30 & sleep 30' },
      { ...base, limits: { ...DEFAULT_LIMITS, commandTimeoutMs: 1500 } },
    );
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'timeout');
  assert.ok(Date.now() - started < 10000, 'タイムアウトで速やかに戻ること');
});

test('run_command は cwd を作業フォルダの外に取れない', async () => {
  const c = await ctx();
  const r = await c.tool('run_command').run({ command: 'pwd', cwd: '../..' }, c.make());
  assert.equal(r.ok, false);
  assert.match(r.content, /作業フォルダの外/);
});

test('glob のパターン変換', () => {
  assert.equal(matchGlob('src/**/*.ts', 'src/a/b/c.ts'), true);
  assert.equal(matchGlob('src/**/*.ts', 'src/c.ts'), true);
  assert.equal(matchGlob('*.ts', 'a/b.ts'), false);
  assert.equal(matchGlob('**/{a,b}.json', 'x/a.json'), true);
  assert.equal(matchGlob('**/{a,b}.json', 'x/c.json'), false);
  assert.equal(matchGlob('a.?s', 'a.ts'), true);
  assert.equal(globToRegExp('a.b').test('axb'), false, '. は文字通り');
});

test('出力の切り詰めは、省いた量を明記する', () => {
  const long = 'あ'.repeat(5000);
  const r = truncateMiddle(long, 1000);
  assert.equal(r.truncated, true);
  assert.match(r.text, /文字を省略/);
  assert.ok(Buffer.byteLength(r.text) < Buffer.byteLength(long));
});

test('コマンドの許可範囲はサブコマンドまで', () => {
  assert.equal(commandScope('npm test'), 'npm test');
  assert.equal(commandScope('npm test -- --watch'), 'npm test');
  assert.equal(commandScope('ls -la'), 'ls');
  assert.equal(commandScope('git push --force'), 'git push');
  assert.notEqual(commandScope('npm test'), commandScope('npm publish'));
});

test('拒否リストは空白の違いを吸収する', () => {
  assert.equal(matchesDenied('rm  -rf  /', ['rm -rf /']), 'rm -rf /');
  assert.equal(matchesDenied('rm -rf ./build', ['rm -rf /']), null);
});

test('既定の拒否リストが git の履歴書き換えを塞ぐ', async () => {
  const { defaultConfig } = await import('../dist/index.js');
  const denied = defaultConfig().agent.deniedCommands;
  for (const cmd of [
    'git push --force origin main',
    'git push -f',
    'git reset --hard HEAD~3',
    'git commit --amend -m "x"',
    'git rebase -i main',
    'git filter-branch --all',
    'sudo rm -rf / --no-preserve-root',
  ]) {
    assert.notEqual(matchesDenied(cmd, denied), null, `${cmd} は拒否されるはず`);
  }
  // 普通の git 操作は塞がない
  for (const cmd of [
    'git status',
    'git commit -m "fix"',
    'git push origin feature/x',
    'git merge main',
  ]) {
    assert.equal(matchesDenied(cmd, denied), null, `${cmd} は通るはず`);
  }
});

// ---------------- 削除系のコマンド ----------------

/**
 * run_command で消したファイルは undo で戻せない。full でも聞くために見つける。
 * 仕様: docs/spec/05-agent.md「削除系のコマンド」
 */

test('削除系のコマンドを見つける', () => {
  const cases: Array<[string, string]> = [
    ['rm README.md', 'rm'],
    ['rm -rf build', 'rm'],
    ['/bin/rm a', 'rm'],
    ['sudo rm a', 'rm'],
    ['sudo -u root rm a', 'rm'],
    ['FOO=1 rm a', 'rm'],
    ['env -i rm a', 'rm'],
    ['ls && rm a', 'rm'],
    ['ls; rm a', 'rm'],
    ['ls || rm a', 'rm'],
    ['find . -name x | xargs rm', 'rm'],
    ['echo $(rm a)', 'rm'],
    ['rmdir build', 'rmdir'],
    ['unlink a', 'unlink'],
    ['shred -u a', 'shred'],
    ['git clean -fd', 'git clean'],
    ['git rm a.txt', 'git rm'],
    ['git -C sub rm a.txt', 'git rm'],
    ['find . -name "*.tmp" -delete', 'find -delete'],
    ['find . -name x -exec rm {} \;', 'find -exec rm'],
    ['bash -c "rm -rf x"', 'rm'],
    ["sh -c 'ls && rm x'", 'rm'],
  ];
  for (const [cmd, want] of cases) {
    assert.equal(findDeleteCommand(cmd), want, cmd);
  }
});

test('削除しないコマンドを削除と見なさない', () => {
  for (const cmd of [
    'ls -la',
    'git status',
    'git commit -m "rm old file"',
    'grep -r rm src',
    'echo rm',
    'cat firm.txt',
    'npm run rm-cache',
    'find . -name "*.ts"',
    'npm test',
  ]) {
    assert.equal(findDeleteCommand(cmd), null, cmd);
  }
});

// ---------------- 修正の確認（2026-12-22 の見直し） ----------------

test("edit_file は newText の $& $$ $` $' $1 を展開せず、文字どおり書く（確かめる差分も同じ）", async () => {
  const tricky = 'const a = "$&"; const b = "$$"; const c = "$`"; const d = "$\'"; const e = "$1";';
  const c = await ctx({ 'a.ts': 'before\nTARGET\nafter\n' });
  const args = { path: 'a.ts', oldText: 'TARGET', newText: tricky };
  const pv = await c.tool('edit_file').preview!(args, c.make());
  assert.equal(pv && pv.kind === 'diff' ? pv.after : null, `before\n${tricky}\nafter\n`);
  const r = await c.tool('edit_file').run(args, c.make());
  assert.equal(r.ok, true);
  assert.equal(await fs.readFile(path.join(c.root, 'a.ts'), 'utf8'), `before\n${tricky}\nafter\n`);
});

test('edit_file は CRLF のファイルでも LF の oldText で置き換え、CRLF を保つ', async () => {
  const c = await ctx({ 'w.txt': 'one\r\ntwo\r\nthree\r\n' });
  const read = await c.tool('read_file').run({ path: 'w.txt' }, c.make());
  assert.ok(!read.content.includes('\r'), 'read_file は行末の \\r を見せない');
  const r = await c
    .tool('edit_file')
    .run({ path: 'w.txt', oldText: 'one\ntwo', newText: 'ONE\nTWO' }, c.make());
  assert.equal(r.ok, true);
  assert.equal(await fs.readFile(path.join(c.root, 'w.txt'), 'utf8'), 'ONE\r\nTWO\r\nthree\r\n');
});

test('edit_file に行番号付きの oldText を渡すと、行番号を外すよう具体的に言う', async () => {
  const c = await ctx({ 'a.txt': 'one\ntwo\n' });
  const r = await c
    .tool('edit_file')
    .run({ path: 'a.txt', oldText: '     1| one', newText: 'x' }, c.make());
  assert.equal(r.ok, false);
  assert.match(r.content, /行番号/);
});

test('grep は鍵が入りうるファイル（.env）の中身を返さない。普通のソースと見本は探す', async () => {
  const c = await ctx({
    '.env': 'API_KEY=sk-leak-me-123\n',
    '.env.local': 'API_KEY=sk-leak-me-456\n',
    '.env.example': 'API_KEY=sk-leak-me-sample\n',
    'src/env.ts': 'export const API_KEY_NAME = "sk-leak-me-name";\n',
  });
  const r = await c.tool('grep').run({ pattern: 'sk-leak-me' }, c.make());
  assert.ok(!r.content.includes('sk-leak-me-123'), '.env の中身が出ない');
  assert.ok(!r.content.includes('sk-leak-me-456'), '.env.local の中身が出ない');
  assert.match(r.content, /sk-leak-me-sample/, '見本は探す');
  assert.match(r.content, /sk-leak-me-name/, 'env.ts は普通のソース');
  assert.match(r.content, /2 件は検索していません/);
});

test('run_command の出力が長すぎても、先頭と末尾（エラーの本体）を残し、省いたと書く', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX のみ');
  const c = await ctx();
  const base = c.make();
  const r = await c.tool('run_command').run(
    {
      command:
        'echo HEAD-MARKER; i=0; while [ $i -lt 3000 ]; do echo "filler line $i ....................."; i=$((i+1)); done; echo TAIL-ERROR-MARKER >&1',
    },
    { ...base, limits: { ...DEFAULT_LIMITS, toolOutputLimitBytes: 4000 } },
  );
  assert.match(r.content, /HEAD-MARKER/);
  assert.match(r.content, /TAIL-ERROR-MARKER/);
  assert.match(r.content, /受け取っていません|省略/);
});

test('run_command は null の引数（cwd: null, timeoutMs: null）を「指定なし」として受け付ける', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX のみ');
  const c = await ctx();
  const r = await c
    .tool('run_command')
    .run({ command: 'echo hi', cwd: null, timeoutMs: null }, c.make());
  assert.equal(r.ok, true);
  assert.match(r.content, /hi/);
});

test('read_file は既定で400行まで。続きの読み方（offset）を添える', async () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const c = await ctx({ 'long.txt': lines });
  const r = await c.tool('read_file').run({ path: 'long.txt' }, c.make());
  assert.match(r.content, /  400\| line 400/);
  assert.doesNotMatch(r.content, /line 401/);
  assert.match(r.content, /600 行が残っています（全 1000 行）。続きは offset: 401 で読めます/);
  const next = await c.tool('read_file').run({ path: 'long.txt', offset: 401 }, c.make());
  assert.match(next.content, /  401\| line 401/);
});

test('書き込みが途中で失敗したら、控えから元に戻し、控えを捨てる。新しく作りかけたファイルは消す', async () => {
  const c = await ctx({ 'a.txt': '元の中身\n' });
  const abs = path.join(c.root, 'a.txt');
  const pending = await c.journal.before('c1', 'modify', 'a.txt', abs);
  await fs.writeFile(abs, '元の中'); // 途中まで書かれた状態
  assert.equal(await c.journal.rollback(pending), null);
  assert.equal(await fs.readFile(abs, 'utf8'), '元の中身\n');
  assert.equal(c.journal.changedFiles().length, 0, '記録には残さない');

  const created = path.join(c.root, 'new.txt');
  const p2 = await c.journal.before('c2', 'create', 'new.txt', created);
  await fs.writeFile(created, '作りか');
  assert.equal(await c.journal.rollback(p2), null);
  await assert.rejects(fs.stat(created), '作りかけは消す');
});

test(
  'write_file が書けなかったら、ファイルは元のままだと伝える',
  { skip: process.getuid?.() === 0 ? 'root では書き込み禁止が効かないため' : false },
  async () => {
    const c = await ctx({ 'ro/a.txt': '元の中身\n' });
    // フォルダに書けないので、一時ファイルを作れずに失敗する
    await fs.chmod(path.join(c.root, 'ro'), 0o555);
    try {
      const r = await c.tool('write_file').run({ path: 'ro/a.txt', content: '新しい' }, c.make());
      assert.equal(r.ok, false);
      assert.match(r.content, /書き込みに失敗しました.*（ファイルは元のままです）/);
      assert.equal(await fs.readFile(path.join(c.root, 'ro', 'a.txt'), 'utf8'), '元の中身\n');
    } finally {
      await fs.chmod(path.join(c.root, 'ro'), 0o755);
    }
  },
);
