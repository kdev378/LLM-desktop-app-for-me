import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConversationStore,
  collectDiagnostics,
  configSchema,
  createLogger,
  formatDiagnostics,
  saveConfig,
  setKey,
} from '../dist/index.js';

/**
 * 診断の書き出し（09-security.md「診断の書き出し」、11-roadmap.md「P9」の検証）:
 * 鍵・会話の本文・トークンが入らない。
 */
test('診断に、鍵・会話の本文・トークンが入らない（ログが trace でも）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-diag-'));
  const KEY = 'sk-live-DIAG-SECRET-KEY-0123456789';
  const BODY = 'これは会話の本文の合言葉ひみつ9876';
  const TOKEN = 'harnessTOKENabcdefghijklmnopqrstuvwxyz0123456';
  await saveConfig(
    configSchema.parse({
      endpoints: [
        {
          id: 'ep_1',
          name: '外の接続先',
          baseUrl: 'https://api.example.com/v1',
          apiKeyRef: 'ep_1',
          defaultModel: 'm',
        },
      ],
      activeEndpointId: 'ep_1',
      logging: { level: 'trace' },
    }),
    root,
  );
  await setKey('ep_1', KEY, root);
  // ハーネスAPI のトークン（akari serve が作る）
  await fs.writeFile(path.join(root, 'server.json'), JSON.stringify({ token: TOKEN, port: 7860 }));
  const conv = await new ConversationStore(root).create({ kind: 'chat', workspace: null });
  await conv.append({ role: 'user', content: [{ type: 'text', text: BODY }] });

  // trace のログ（本文入り）と、鍵やトークンが混ざった行
  const logger = createLogger({ level: 'trace', dir: path.join(root, 'logs') });
  logger.trace('provider.request.body', { body: { messages: [{ role: 'user', content: BODY }] } });
  logger.info('provider.request', { authorization: `Bearer ${KEY}` });
  logger.warn('server.auth', { message: `token=${TOKEN} を断りました`, token: TOKEN });
  logger.info('run.end', { messages: 3 });
  logger.close();
  await new Promise((r) => setTimeout(r, 50));

  const text = formatDiagnostics(await collectDiagnostics({ root, probe: false, logger }));
  assert.ok(!text.includes(KEY), '鍵が入っている');
  assert.ok(!text.includes(BODY), '会話の本文が入っている');
  assert.ok(!text.includes(TOKEN), 'トークンが入っている');
  // 入るべきものは入っている
  assert.match(text, /会話: 1 件/);
  assert.match(text, /run\.end/);
  assert.match(text, /trace の 1 行は、会話の内容を含みうるため入れていません/);
  assert.ok(
    !text.includes(os.homedir() + path.sep) || os.homedir() === '/',
    'ホームのパスが ~ になっていない',
  );
});
