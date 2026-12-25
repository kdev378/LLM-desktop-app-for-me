import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  ConversationStore,
  ProjectStore,
  Session,
  Workspace,
  chatSystemPrompt,
  describeProjectContext,
  projectOfConversation,
  renderProjectFiles,
  PROJECT_CONTEXT_BYTES,
} from '../dist/index.js';
import { fakeProvider } from './fake-provider.ts';

/** プロジェクト（docs/spec/07-data.md「プロジェクト」、06-work-and-code.md「P8c で決めたこと」）。 */

const enc = (s: string) => new TextEncoder().encode(s);
const tmp = (p: string) => fs.mkdtemp(path.join(os.tmpdir(), p));

test('プロジェクト: 作る・名前の重なりを断る・名前と ID で選ぶ・資料を足して外す', async () => {
  const home = await tmp('akari-proj-');
  const projects = new ProjectStore(home);
  const p = await projects.create({ name: '原稿', instructions: 'です・ます調で' });
  const raw = JSON.parse(
    await fs.readFile(path.join(home, 'projects', p.id, 'project.json'), 'utf8'),
  );
  assert.equal(raw.schemaVersion, 1);
  assert.equal(raw.name, '原稿');
  if (process.platform !== 'win32') {
    const st = await fs.stat(path.join(home, 'projects', p.id, 'project.json'));
    assert.equal(st.mode & 0o777, 0o600);
  }
  await assert.rejects(projects.create({ name: ' 原稿 ' }), /すでにあります/);
  await projects.create({ name: 'Notes' });
  await assert.rejects(
    projects.create({ name: 'ＮＯＴＥＳ' }),
    /すでにあります/,
    '全角半角・大小をそろえて比べる',
  );
  await assert.rejects(projects.create({ name: '   ' }), /1〜100文字/);

  assert.equal((await projects.resolve('原稿')).id, p.id);
  assert.equal((await projects.resolve('notes')).name, 'Notes');
  assert.equal((await projects.resolve(p.id.slice(0, 16).toLowerCase())).id, p.id);
  await assert.rejects(projects.resolve('原'), /見つかりません/, '名前は前方一致にしない');

  const { file } = await projects.addFile(p.id, '/somewhere/仕様.md', enc('# 仕様\n本文\n'));
  assert.equal(file.name, '仕様.md');
  assert.equal(file.includeByDefault, true);
  assert.match(file.storedPath, /^files\/[0-9A-Z]+\.md$/);
  await assert.rejects(
    projects.addFile(p.id, 'a.png', Buffer.from('89504e470d0a1a0a0000', 'hex')),
    /画像です/,
  );
  await assert.rejects(
    projects.addFile(p.id, 'a.bin', Uint8Array.from([1, 0, 2])),
    /付けられません/,
  );
  const stored = path.join(home, 'projects', p.id, file.storedPath);
  assert.equal(await fs.readFile(stored, 'utf8'), '# 仕様\n本文\n');

  await projects.setFileIncluded(p.id, file.id, false);
  assert.equal((await projects.get(p.id))!.attachments[0]!.includeByDefault, false);
  await projects.removeFile(p.id, file.id);
  assert.equal((await projects.get(p.id))!.attachments.length, 0);
  await assert.rejects(fs.access(stored), '外すとコピーを消す');
});

test('プロジェクト: 知らない項目を残し、files/ の外を指す資料は読まない', async () => {
  const home = await tmp('akari-proj-');
  const projects = new ProjectStore(home);
  const p = await projects.create({ name: 'x' });
  const file = path.join(home, 'projects', p.id, 'project.json');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  raw.futureField = { keep: true };
  raw.attachments = [
    {
      id: 'EVIL',
      name: 'evil',
      kind: 'text',
      storedPath: '../../config.json',
      bytes: 1,
      addedAt: '',
      includeByDefault: true,
    },
    {
      id: 'LINK',
      name: 'link',
      kind: 'link',
      storedPath: 'files/LINK.txt',
      bytes: 1,
      addedAt: '',
      includeByDefault: true,
    },
  ];
  await fs.writeFile(file, JSON.stringify(raw));
  await projects.update(p.id, { description: '説明' });
  const after = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(after.futureField, { keep: true });
  assert.equal(after.attachments.length, 2, '知らない種類の資料も消さない');
  const ctx = await projects.context((await projects.get(p.id))!);
  assert.equal(ctx.files.length, 0);
  assert.deepEqual(
    ctx.excluded.map((e) => e.name),
    ['evil', 'link'],
  );
});

test('プロジェクト: 資料は付けた順に 128KB まで、収まらないものは丸ごと外して名指しする', async () => {
  const home = await tmp('akari-proj-');
  const projects = new ProjectStore(home);
  const p = await projects.create({ name: '調べもの', instructions: '出典を書く' });
  const big = 'あ'.repeat(30 * 1024); // 90KB
  await projects.addFile(p.id, 'a.md', enc(big));
  await projects.addFile(p.id, 'b.md', enc(big)); // 合わせると 128KB を超える
  await projects.addFile(p.id, 'c.md', enc('短いメモ'));
  const off = await projects.addFile(p.id, 'd.md', enc('入れない'));
  await projects.setFileIncluded(p.id, off.file.id, false);
  const ctx = await projects.context((await projects.get(p.id))!);
  assert.deepEqual(
    ctx.files.map((f) => f.name),
    ['a.md', 'c.md'],
  );
  assert.equal(ctx.excluded[0]!.name, 'b.md');
  assert.ok(ctx.totalBytes <= PROJECT_CONTEXT_BYTES);
  assert.match(describeProjectContext(ctx), /資料: 2件 .*外したもの: b\.md/);

  const system = chatSystemPrompt(ctx, '短く答える')!;
  const order = ['出典を書く', '<<<資料: a.md>>>', '<<<資料: c.md>>>', '短く答える'].map((s) =>
    system.indexOf(s),
  );
  assert.ok(
    order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1]!)),
    '指示 → 資料 → 会話の指示',
  );
  assert.doesNotMatch(system, /入れない/);
  assert.equal(
    chatSystemPrompt(null, 'そのまま'),
    'そのまま',
    'プロジェクトが無ければ今までと同じ',
  );
  assert.equal(chatSystemPrompt(null, undefined), undefined);
});

test('プロジェクト: 作業の実行では、システムプロンプトにプロジェクトの指示と資料が入る', async () => {
  const home = await tmp('akari-proj-');
  const root = await fs.realpath(await tmp('akari-proj-ws-'));
  const projects = new ProjectStore(home);
  const p = await projects.create({ name: '原稿', instructions: 'PROJECT-RULE' });
  await projects.addFile(p.id, 'style.md', enc('STYLE-GUIDE'));
  const conversations = new ConversationStore(home);
  const conv = await conversations.create({ kind: 'agent', workspace: root, projectId: p.id });
  const { project } = await projectOfConversation(projects, conv.header);
  const ctx = await projects.context(project!);
  const provider = fakeProvider([{ text: 'はい。' }]);
  const session = Session.create({
    provider,
    model: 'fake-model',
    workspace: await Workspace.open(root, home),
    root: home,
    projectInstructions: ctx.instructions,
    projectFiles: renderProjectFiles(ctx),
    recorder: conv.recorder({ model: 'fake-model', endpointId: 'ep_fake' }),
  });
  for await (const _ of session.send('こんにちは')) {
    // 流すだけ
  }
  const system = provider.calls[0]!.messages[0]!;
  assert.equal(system.role, 'system');
  assert.match(system.content, /PROJECT-RULE/);
  assert.match(system.content, /<<<資料: style\.md>>>\nSTYLE-GUIDE/);
  assert.ok(system.content.indexOf('PROJECT-RULE') < system.content.indexOf('STYLE-GUIDE'));
});

test('プロジェクト: 会話を移す・外す、見つからないプロジェクトは知らせて無しで続ける', async () => {
  const home = await tmp('akari-proj-');
  const projects = new ProjectStore(home);
  const conversations = new ConversationStore(home);
  const p = await projects.create({ name: 'A' });
  const conv = await conversations.create({ kind: 'chat', workspace: null });
  assert.equal((await projectOfConversation(projects, conv.header)).project, null);
  await conv.setProject(p.id);
  const reopened = await conversations.open(conv.id);
  assert.equal(reopened.header.projectId, p.id);
  assert.equal((await conversations.list({ projectId: p.id })).items.length, 1);
  assert.equal((await conversations.list({ projectId: null })).items.length, 0);
  await reopened.setProject(null);
  assert.equal((await conversations.open(conv.id)).header.projectId, null);

  const gone = await projectOfConversation(projects, { projectId: '01NOPE000000000000000000' });
  assert.equal(gone.project, null);
  assert.match(gone.notice!, /見つからない/);
});

test('プロジェクト: ゴミ箱へ移すと会話も一緒に移り、戻すと一緒に戻る。生成中なら移さない', async () => {
  const home = await tmp('akari-proj-');
  const projects = new ProjectStore(home);
  const conversations = new ConversationStore(home);
  const p = await projects.create({ name: '消す' });
  await projects.addFile(p.id, 'a.md', enc('資料'));
  const inside = await conversations.create({ kind: 'chat', workspace: null, projectId: p.id });
  const inside2 = await conversations.create({ kind: 'agent', workspace: '/tmp', projectId: p.id });
  const outside = await conversations.create({ kind: 'chat', workspace: null });

  await assert.rejects(
    projects.trash(p.id, conversations, (id) => id === inside.id),
    /生成中・実行中/,
  );
  assert.ok(await projects.get(p.id), '断ったら何も動かさない');

  const r = await projects.trash(p.id, conversations);
  assert.equal(r.conversationCount, 2);
  assert.equal(await projects.get(p.id), null);
  assert.deepEqual(
    (await conversations.list()).items.map((h) => h.id),
    [outside.id],
  );
  const trashed = await projects.listTrash();
  assert.equal(trashed[0]!.name, '消す');
  assert.equal(trashed[0]!.conversationCount, 2);
  const mark = JSON.parse(
    await fs.readFile(path.join(home, 'trash', 'conversations', inside.id, 'deleted.json'), 'utf8'),
  );
  assert.equal(mark.projectId, p.id);

  // 会話を1つだけ先に戻しても壊れない（プロジェクトが戻るまで「プロジェクト無し」）
  await conversations.restore(inside2.id);
  const early = await conversations.open(inside2.id);
  assert.equal(early.header.projectId, p.id);
  assert.match((await projectOfConversation(projects, early.header)).notice!, /見つからない/);

  const back = await projects.restore(p.id, conversations);
  assert.equal(back.restoredConversations, 1);
  assert.equal((await projects.get(p.id))!.attachments.length, 1, '資料も戻る');
  assert.equal((await conversations.list({ projectId: p.id })).items.length, 2);
  assert.equal((await projects.listTrash()).length, 0);
});

test('資料は文脈長に合わせて絞る: 小さいモデルでは収まらない資料を外し、理由を見せる', async () => {
  const { fitProjectContext } = await import('../dist/index.js');
  const file = (name: string, n: number) => ({
    name,
    text: 'x'.repeat(n),
    bytes: n,
    truncated: false,
  });
  const ctx = {
    project: { id: 'p', name: 'P' },
    instructions: '',
    files: [file('small.md', 2000), file('big.md', 40_000), file('tiny.md', 100)],
    excluded: [],
    totalBytes: 42_100,
  } as unknown as Parameters<typeof fitProjectContext>[0];
  const fitted = fitProjectContext(ctx, 8192);
  assert.deepEqual(
    fitted.files.map((f) => f.name),
    ['small.md', 'tiny.md'],
  );
  assert.equal(fitted.excluded.length, 1);
  assert.match(fitted.excluded[0]!.reason, /8,192 トークン）の約25%に収まらない/);
  assert.equal(fitted.totalBytes, 2100);
  assert.match(describeProjectContext(fitted), /big\.md/, '外したものを1行に出す');
  assert.equal(fitProjectContext(ctx, null), ctx, '文脈長が分からなければそのまま');
});
