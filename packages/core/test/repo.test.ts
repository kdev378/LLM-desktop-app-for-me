import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  Workspace,
  Session,
  ChangeJournal,
  ConversationStore,
  listRepoFiles,
  gitStatus,
  gitDiff,
  previewApply,
  applyContent,
  toTranscript,
  toApiMessages,
  type FilePart,
} from '../dist/index.js';
import { fakeProvider } from './fake-provider.ts';

/**
 * Code の画面が使う、ファイル一覧・git の様子・「このファイルへ適用」・作業の添付。
 * 仕様: docs/spec/06-work-and-code.md「Code」、11-roadmap.md「P8b」
 */

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'akari-test',
  GIT_AUTHOR_EMAIL: 'akari-test@example.invalid',
  GIT_COMMITTER_NAME: 'akari-test',
  GIT_COMMITTER_EMAIL: 'akari-test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'ignore' });
}

async function tmp(): Promise<{ base: string; root: string; home: string }> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'akari-repo-')));
  const root = path.join(base, 'work');
  const home = path.join(base, 'home');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  return { base, root, home };
}

async function write(root: string, rel: string, content: string) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

test(
  'git のリポジトリでは、無視されたフォルダを一覧に入れず、変更の印とブランチが分かる',
  { skip: !hasGit && 'git が無い' },
  async () => {
    const { root } = await tmp();
    git(root, 'init', '-q', '-b', 'main');
    await write(root, '.gitignore', 'node_modules/\n*.log\n');
    await write(root, 'src/a.ts', 'export const a = 1;\n');
    await write(root, 'src/b.ts', 'export const b = 2;\n');
    await write(root, 'gone.txt', 'x\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'init');
    await write(root, 'src/a.ts', 'export const a = 10;\n');
    await write(root, 'new.md', '# new\n');
    await write(root, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    await write(root, 'debug.log', 'log\n');
    await fs.rm(path.join(root, 'gone.txt'));

    const listing = await listRepoFiles(root);
    assert.deepEqual(listing.files, ['.gitignore', 'new.md', 'src/a.ts', 'src/b.ts']);
    assert.equal(listing.truncated, false);
    assert.equal(listing.git?.branch, 'main');
    const marks = Object.fromEntries(listing.git!.changes.map((c) => [c.path, c.status]));
    assert.deepEqual(marks, { 'src/a.ts': 'M', 'new.md': '?', 'gone.txt': 'D' });

    const diff = await gitDiff(root);
    assert.ok(diff);
    assert.match(diff.diff, /-export const a = 1;/);
    assert.match(diff.diff, /\+export const a = 10;/);
    assert.deepEqual(diff.untracked, ['new.md']);
  },
);

test(
  '作業フォルダがリポジトリの中のフォルダなら、そのフォルダからの相対で、その中だけを見せる',
  { skip: !hasGit && 'git が無い' },
  async () => {
    const { root } = await tmp();
    git(root, 'init', '-q', '-b', 'main');
    await write(root, 'app/x.ts', 'x\n');
    await write(root, 'other/y.ts', 'y\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'init');
    await write(root, 'app/x.ts', 'x2\n');
    await write(root, 'other/y.ts', 'y2\n');

    const sub = path.join(root, 'app');
    const listing = await listRepoFiles(sub);
    assert.deepEqual(listing.files, ['x.ts']);
    assert.deepEqual(listing.git?.changes, [{ path: 'x.ts', status: 'M' }]);
    const diff = await gitDiff(sub);
    assert.match(diff!.diff, /x2/);
    assert.doesNotMatch(diff!.diff, /y2/, '外のフォルダの差分は出さない');
  },
);

test('git のリポジトリでないフォルダは、既定の除外で走査し、git の欄は出さない', async () => {
  const { root } = await tmp();
  await write(root, 'notes/a.md', 'a\n');
  await write(root, 'node_modules/x/y.js', 'y\n');
  const listing = await listRepoFiles(root);
  assert.deepEqual(listing.files, ['notes/a.md']);
  assert.equal(listing.git, null);
  assert.equal(await gitDiff(root), null);
  assert.deepEqual(await gitStatus(root), { git: null });
});

test(
  '5000 ファイルのリポジトリでも一覧は2秒以内。git が無視する大きなフォルダは数に入らない',
  { skip: !hasGit && 'git が無い' },
  async () => {
    const { root } = await tmp();
    git(root, 'init', '-q', '-b', 'main');
    await write(root, '.gitignore', 'node_modules/\n');
    for (let d = 0; d < 50; d++) {
      await fs.mkdir(path.join(root, 'src', `d${d}`), { recursive: true });
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          fs.writeFile(path.join(root, 'src', `d${d}`, `f${i}.ts`), `export const v = ${i};\n`),
        ),
      );
    }
    // 無視される大きなフォルダ（読みに行けば数秒かかる量）
    for (let d = 0; d < 40; d++) {
      await fs.mkdir(path.join(root, 'node_modules', `p${d}`), { recursive: true });
      await Promise.all(
        Array.from({ length: 500 }, (_, i) =>
          fs.writeFile(path.join(root, 'node_modules', `p${d}`, `m${i}.js`), ''),
        ),
      );
    }
    git(root, 'add', 'src', '.gitignore');
    git(root, 'commit', '-q', '-m', 'init');

    const started = performance.now();
    const listing = await listRepoFiles(root);
    const ms = performance.now() - started;
    assert.equal(listing.files.length, 5001);
    assert.ok(!listing.files.some((f) => f.startsWith('node_modules/')));
    assert.ok(ms < 2000, `一覧に ${Math.round(ms)}ms かかった`);
  },
);

test('適用: 差分を見せてから書き、変更記録に入るので取り消せる。見せた後に変わっていたら書かない', async () => {
  const { root, home } = await tmp();
  await write(root, 'src/a.ts', 'export const a = 1;\n');
  const workspace = await Workspace.open(root, home);
  const journal = await ChangeJournal.create('01ARZ3NDEKTSV4RRFFQ69G5FAV', root, home);

  const p = await previewApply(workspace, 'src/a.ts', 'export const a = 2;\n');
  assert.equal(p.path, 'src/a.ts');
  assert.equal(p.exists, true);
  assert.match(p.diff, /-export const a = 1;/);
  assert.match(p.diff, /\+export const a = 2;/);

  const files = await applyContent(
    workspace,
    journal,
    'src/a.ts',
    'export const a = 2;\n',
    p.beforeSha256,
  );
  assert.deepEqual(files, ['src/a.ts']);
  assert.equal(await fs.readFile(path.join(root, 'src/a.ts'), 'utf8'), 'export const a = 2;\n');

  // 見せた後に誰かが書き換えた
  const p2 = await previewApply(workspace, 'src/a.ts', 'export const a = 3;\n');
  await write(root, 'src/a.ts', 'export const a = 99;\n');
  await assert.rejects(
    applyContent(workspace, journal, 'src/a.ts', 'export const a = 3;\n', p2.beforeSha256),
    /差分を見せた後に変わりました/,
  );
  await write(root, 'src/a.ts', 'export const a = 2;\n');

  // 新しいファイルも作れる
  const p3 = await previewApply(workspace, 'src/new.ts', 'new\n');
  assert.equal(p3.exists, false);
  assert.equal(p3.beforeSha256, null);
  await applyContent(workspace, journal, 'src/new.ts', 'new\n', null);

  const undo = await (await ChangeJournal.load(journal.runId, home))!.undo();
  assert.deepEqual(undo.skipped, []);
  assert.equal(await fs.readFile(path.join(root, 'src/a.ts'), 'utf8'), 'export const a = 1;\n');
  await assert.rejects(fs.stat(path.join(root, 'src/new.ts')));
});

test('適用: 作業フォルダの外・.git の中・フォルダには書かない', async () => {
  const { root, home } = await tmp();
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  await fs.mkdir(path.join(root, 'dir'), { recursive: true });
  const workspace = await Workspace.open(root, home);
  await assert.rejects(previewApply(workspace, '../outside.txt', 'x'), /作業フォルダの外/);
  await assert.rejects(previewApply(workspace, '.git/config', 'x'), /書き換えられません/);
  await assert.rejects(previewApply(workspace, 'dir', 'x'), /ファイルではありません/);
});

test('作業の添付: 中身は発言の後ろに埋め込んで送り、保存した会話から続けても同じ文になる', async () => {
  const { root, home } = await tmp();
  await write(root, 'src/a.ts', 'export const a = 1;\n');
  const workspace = await Workspace.open(root, home);
  const store = new ConversationStore(home);
  const conv = await store.create({ kind: 'agent', workspace: root });
  const part = (await conv.saveAttachment(
    'src/a.ts',
    new TextEncoder().encode('export const a = 1;\n'),
    undefined,
    { keepPath: true },
  )) as FilePart;
  assert.equal(part.type, 'file');
  assert.equal(part.name, 'src/a.ts', '作業フォルダのファイルは相対パスごと名前にする');

  const provider = fakeProvider([{ text: '見ました。' }]);
  const session = Session.create({
    provider,
    model: 'fake-model',
    workspace,
    root: home,
    recorder: conv.recorder({ model: 'fake-model', endpointId: 'ep_fake' }),
  });
  for await (const _ of session.send('このファイルを説明して', { attachments: [part] })) {
    // 流すだけ
  }
  const sentUser = provider.calls[0]!.messages.filter((m) => m.role === 'user').at(-1)!;
  assert.match(sentUser.content, /^このファイルを説明して/);
  assert.match(sentUser.content, /<<<添付ファイル: src\/a.ts>>>\nexport const a = 1;/);

  const saved = await store.open(conv.id);
  const user = saved.thread()[0]!;
  assert.deepEqual(
    user.content.map((c) => c.type),
    ['text', 'file'],
    '発言と添付は別のパートで残す',
  );
  const rebuilt = toApiMessages(saved.thread()).find((m) => m.role === 'user')!;
  assert.equal(rebuilt.content, sentUser.content, '続きでも同じ文を送る');
  assert.equal(toTranscript(saved.thread())[0]!.text, sentUser.content);
});
