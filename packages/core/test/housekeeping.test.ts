import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConversationStore, ProjectStore, housekeeping } from '../dist/index.js';

/** 起動時の片付け（07-data.md「削除」「バックアップ」）。 */
test('housekeeping: 30日を過ぎたゴミ箱と古いバックアップだけを消す', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-hk-'));
  const conversations = new ConversationStore(root);
  const projects = new ProjectStore(root);

  const old = await conversations.create({ kind: 'chat', workspace: null, settings: {} });
  const fresh = await conversations.create({ kind: 'chat', workspace: null, settings: {} });
  await conversations.trash(old.id);
  await conversations.trash(fresh.id);
  const p = await projects.create({ name: '古いプロジェクト' });
  await projects.trash(p.id, conversations);

  // 削除の印を40日前にする
  const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  await fs.writeFile(
    path.join(root, 'trash', 'conversations', old.id, 'deleted.json'),
    JSON.stringify({ deletedAt: longAgo }),
  );
  await fs.writeFile(
    path.join(root, 'trash', 'projects', p.id, 'deleted.json'),
    JSON.stringify({ deletedAt: longAgo, conversationIds: [] }),
  );

  // 変更前のバックアップ: 40日前のものと、今日のもの
  const oldRun = '01AAAAAAAAAAAAAAAAAAAAAAAA';
  const newRun = '01ZZZZZZZZZZZZZZZZZZZZZZZZ';
  for (const id of [oldRun, newRun]) {
    await fs.mkdir(path.join(root, 'backups', id), { recursive: true });
    await fs.writeFile(path.join(root, 'backups', id, 'journal.json'), '{}');
  }
  const t = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  await fs.utimes(path.join(root, 'backups', oldRun), t, t);

  const r = await housekeeping(root);
  assert.deepEqual(r, { trashedConversations: 1, trashedProjects: 1, backups: 1, errors: [] });
  const left = (await conversations.listTrash()).map((x) => x.id);
  assert.deepEqual(left, [fresh.id]);
  assert.equal((await projects.listTrash()).length, 0);
  assert.deepEqual(await fs.readdir(path.join(root, 'backups')), [newRun]);

  // 何も無いところでも失敗しない
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-hk-empty-'));
  assert.deepEqual(await housekeeping(empty), {
    trashedConversations: 0,
    trashedProjects: 0,
    backups: 0,
    errors: [],
  });
});
