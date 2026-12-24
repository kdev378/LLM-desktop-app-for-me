import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { configSchema, saveConfig } from '@akari/core';
import { launch } from './harness.ts';

/**
 * Code の画面（docs/spec/11-roadmap.md「P8b」、06-work-and-code.md「Code」）。
 * 左のファイルと git の様子・右の中身と差分・ファイルの添付（@・ボタン・ツリー）・「このファイルへ適用」。
 *
 * 偽のサーバ: 発言に CODE があればパス付きとパス無しのコードブロックを返す。ほかは「はい。」。
 */

type Server = { url: string; userTexts: string[]; close: () => Promise<void> };

async function startServer(): Promise<Server> {
  const userTexts: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as { messages: Array<{ role: string; content: unknown }> };
      const last = body.messages.at(-1)!;
      const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
      if (last.role === 'user') userTexts.push(text);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const say = (content: string) =>
        res.write(
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'fake-model', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
        );
      if (text.includes('CODE')) {
        say('直したものです。\n\n```ts src/a.ts\nexport const a = 2;\n```\n\n');
        say('確かめるには:\n\n```bash\nnpm test\n```\n');
      } else {
        say('はい。');
      }
      res.write(
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'fake-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    userTexts,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'akari-test',
  GIT_AUTHOR_EMAIL: 'akari-test@example.invalid',
  GIT_COMMITTER_NAME: 'akari-test',
  GIT_COMMITTER_EMAIL: 'akari-test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'ignore' });

async function write(root: string, rel: string, content: string | Buffer) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

async function setup(server: Server) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-desktop-code-'));
  const config = configSchema.parse({
    endpoints: [
      {
        id: 'ep_fake',
        name: '試験サーバ',
        baseUrl: server.url,
        defaultModel: 'fake-model',
        timeoutMs: 5000,
      },
    ],
    activeEndpointId: 'ep_fake',
    agent: { toolsMode: 'native', sandbox: { mode: 'off' } },
  });
  await saveConfig(config, home);
  const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'akari-code-folder-')));
  return { home, work };
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('Code: 左にファイルと git の様子、右に中身と差分。@・ツリー・ボタンで付けたファイルの中身がモデルへ届く', async () => {
  const server = await startServer();
  const { home, work } = await setup(server);
  git(work, 'init', '-q', '-b', 'main');
  await write(work, '.gitignore', 'node_modules/\n');
  await write(work, 'src/a.ts', 'export const a = 1;\n');
  await write(work, 'src/b.ts', 'export const b = 2;\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'init');
  await write(work, 'src/a.ts', 'export const a = 10;\n');
  await write(work, 'new.md', '# 新しい\n');
  await write(work, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
  await write(work, '.env', 'TOKEN=secret\n');
  const { app, page } = await launch(home);
  try {
    await page.getByRole('button', { name: '＋ 新しい作業' }).click();
    await page.getByLabel('作業フォルダ').fill(work);
    await page.getByLabel('作業フォルダ').press('Enter');

    const files = page.getByRole('complementary', { name: '作業フォルダのファイル' });
    await files.getByText('⎇ main').waitFor();
    // 変更: src/a.ts（変更）・new.md と .env（未追跡）
    await files.getByRole('button', { name: '変更 3件' }).waitFor();
    assert.equal(
      await files.getByText('node_modules').count(),
      0,
      'git が無視するフォルダは出さない',
    );

    await files.getByRole('button', { name: 'src' }).click();
    const aRow = files.locator('.tree-file', { hasText: 'a.ts' });
    await aRow.getByLabel('変更').waitFor();
    await aRow.getByRole('button', { name: /^a\.ts/ }).click();
    const right = page.getByRole('complementary', { name: 'src/a.ts' });
    await right.getByLabel('src/a.ts の中身').getByText('export const a = 10;').waitFor();

    await files.getByRole('button', { name: '変更 3件' }).click();
    const diff = page.getByRole('complementary', { name: '変更（HEAD との差分）' });
    await diff.locator('.diff-add', { hasText: '+export const a = 10;' }).waitFor();
    await diff.getByText('まだ git に入っていないファイル（2）').waitFor();
    await diff.getByRole('button', { name: '右の欄を閉じる' }).click();

    // @ で絞り込んで付ける
    const prompt = page.getByLabel('やってほしいこと');
    await prompt.click();
    await prompt.pressSequentially('このファイルを見て @b');
    const options = page.getByRole('listbox', { name: '付けるファイルの候補' });
    await options.getByRole('option', { name: 'src/b.ts' }).waitFor();
    await prompt.press('Enter');
    assert.equal(await prompt.inputValue(), 'このファイルを見て @src/b.ts ');
    const chips = page.getByRole('list', { name: '添付するファイル' });
    await chips.getByText('src/b.ts').waitFor();

    // ツリーの「＋」で付ける
    // 「＋」は行にマウスを乗せるか焦点を当てると出る
    await aRow.hover();
    await files.getByRole('button', { name: 'src/a.ts を添付' }).click();
    await chips.getByText('src/a.ts').waitFor();
    // ツリーの行を入力欄へドラッグして付ける
    await files
      .locator('.tree-file', { hasText: '.gitignore' })
      .getByRole('button', { name: /^\.gitignore/ })
      .dragTo(prompt);
    await chips.getByText('.gitignore').waitFor();
    // 秘密のファイルは付けられない
    await files.locator('.tree-file', { hasText: '.env' }).hover();
    await files.getByRole('button', { name: '.env を添付' }).click();
    await page.getByText('.env は鍵や資格情報が入りうるため、画面からは読めません。').waitFor();

    // ボタン（外のファイル）。画像は断る
    const fileInput = page.locator('.work-composer input[type=file]');
    await fileInput.setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
    await page
      .getByText('「shot.png」は画像です。作業には、まだテキストのファイルしか付けられません。')
      .waitFor();
    await fileInput.setInputFiles({
      name: 'memo.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('外のメモ\n'),
    });
    await chips.getByText('memo.txt').waitFor();
    await page.getByText(/添付されるファイル: 4件/).waitFor();

    await page.getByRole('button', { name: /始める/ }).click();
    await page.getByRole('region', { name: '実行の終わり' }).waitFor();
    const sent = server.userTexts.at(-1)!;
    assert.match(sent, /^このファイルを見て @src\/b\.ts/);
    assert.match(sent, /<<<添付ファイル: src\/b\.ts>>>\nexport const b = 2;/);
    assert.match(sent, /<<<添付ファイル: src\/a\.ts>>>\nexport const a = 10;/);
    assert.match(sent, /<<<添付ファイル: memo\.txt>>>\n外のメモ/);
    assert.match(sent, /<<<添付ファイル: \.gitignore>>>\nnode_modules\//);
    assert.doesNotMatch(sent, /TOKEN=secret/);

    // 送った発言の上に、付けたファイルが出る。開き直しても出る
    const sentChips = page.getByRole('list', { name: '付けたファイル' });
    await sentChips.getByText('src/b.ts').waitFor();
    await page.reload();
    await page.waitForSelector('.composer textarea');
    await page.locator('.convitem', { hasText: 'このファイルを見て' }).click();
    await page.getByText('保存した記録から表示しています。').waitFor();
    await page.getByRole('list', { name: '付けたファイル' }).getByText('memo.txt').waitFor();

    // 続けて指示する欄でも @ が使える
    const cont = page.getByLabel('続けて指示する');
    await cont.click();
    await cont.pressSequentially('@new');
    await page.getByRole('option', { name: 'new.md' }).waitFor();
    await cont.press('Tab');
    await page.getByRole('list', { name: '添付するファイル' }).getByText('new.md').waitFor();
    await cont.press('Enter');
    await page.getByRole('region', { name: '実行の終わり' }).nth(1).waitFor();
    assert.match(server.userTexts.at(-1)!, /<<<添付ファイル: new\.md>>>\n# 新しい/);
  } finally {
    await app.close();
    await server.close();
  }
});

test('Code: パスの付いたコードブロックだけ「このファイルへ適用」が出て、差分を見てから書け、すべて元に戻すで戻る', async () => {
  const server = await startServer();
  const { home, work } = await setup(server);
  await write(work, 'src/a.ts', 'export const a = 1;\n');
  const { app, page } = await launch(home);
  try {
    await page.getByRole('button', { name: '＋ 新しい作業' }).click();
    await page.getByLabel('作業フォルダ').fill(work);
    await page.getByLabel('作業フォルダ').press('Enter');
    // git のリポジトリでなければ、git の欄は出さない（エラーにもしない）
    const files = page.getByRole('complementary', { name: '作業フォルダのファイル' });
    await files.getByRole('button', { name: 'src' }).waitFor();
    assert.equal(await files.locator('.code-git').count(), 0);

    await page.getByLabel('やってほしいこと').fill('CODE a を 2 にして');
    await page.getByRole('button', { name: /始める/ }).click();
    const end = page.getByRole('region', { name: '実行の終わり' });
    await end.waitFor();
    assert.equal(await end.getByText('この実行で変更したファイル').count(), 0);

    const apply = page.getByRole('button', { name: 'このファイルへ適用' });
    assert.equal(await apply.count(), 1, 'パスの無いコードブロックには出さない');
    await apply.click();
    const pane = page.getByRole('complementary', { name: '適用: src/a.ts' });
    await pane.getByText('「src/a.ts」の中身を、このコードで丸ごと置き換えます。').waitFor();
    await pane.locator('.diff-del', { hasText: '-export const a = 1;' }).waitFor();
    await pane.locator('.diff-add', { hasText: '+export const a = 2;' }).waitFor();
    assert.equal(
      await fs.readFile(path.join(work, 'src/a.ts'), 'utf8'),
      'export const a = 1;\n',
      '押すまで書かない',
    );

    await pane.getByRole('button', { name: '書き込む' }).click();
    await pane.getByText('に書きました。').waitFor();
    assert.equal(await fs.readFile(path.join(work, 'src/a.ts'), 'utf8'), 'export const a = 2;\n');
    // その実行の「変更したファイル」に入り、すべて元に戻すで戻る（右の欄は狭い窓では重なるので閉じる）
    await end.getByText('この実行で変更したファイル（1）').waitFor();
    await pane.getByRole('button', { name: '閉じる', exact: true }).click();
    await end.getByRole('button', { name: 'すべて元に戻す…' }).click();
    await page
      .getByRole('group', { name: '元に戻す確認' })
      .getByRole('button', { name: '元に戻す' })
      .click();
    await page.getByText('戻しました（1）').waitFor();
    assert.equal(await fs.readFile(path.join(work, 'src/a.ts'), 'utf8'), 'export const a = 1;\n');

    // 開き直した作業（保存から作った表示）でも、適用できる
    await page.reload();
    await page.waitForSelector('.composer textarea');
    await page.locator('.convitem', { hasText: 'CODE a を 2 にして' }).click();
    await page.getByText('保存した記録から表示しています。').waitFor();
    await page.getByRole('button', { name: 'このファイルへ適用' }).click();
    await page
      .getByRole('complementary', { name: '適用: src/a.ts' })
      .getByRole('button', { name: '書き込む' })
      .click();
    await page.getByText('に書きました。').waitFor();
    assert.equal(await fs.readFile(path.join(work, 'src/a.ts'), 'utf8'), 'export const a = 2;\n');
  } finally {
    await app.close();
    await server.close();
  }
});

test('Code: 5000 ファイルのリポジトリでもツリーは2秒以内に出て、無視された大きなフォルダは読まない', async () => {
  const server = await startServer();
  const { home, work } = await setup(server);
  git(work, 'init', '-q', '-b', 'main');
  await write(work, '.gitignore', 'node_modules/\n');
  for (let d = 0; d < 50; d++) {
    await fs.mkdir(path.join(work, 'src', `d${d}`), { recursive: true });
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        fs.writeFile(path.join(work, 'src', `d${d}`, `f${i}.ts`), `export const v = ${i};\n`),
      ),
    );
  }
  for (let d = 0; d < 40; d++) {
    await fs.mkdir(path.join(work, 'node_modules', `p${d}`), { recursive: true });
    await Promise.all(
      Array.from({ length: 500 }, (_, i) =>
        fs.writeFile(path.join(work, 'node_modules', `p${d}`, `m${i}.js`), ''),
      ),
    );
  }
  git(work, 'add', 'src', '.gitignore');
  git(work, 'commit', '-q', '-m', 'init');
  const { app, page } = await launch(home);
  try {
    await page.getByRole('button', { name: '＋ 新しい作業' }).click();
    await page.getByLabel('作業フォルダ').fill(work);
    const started = Date.now();
    await page.getByLabel('作業フォルダ').press('Enter');
    const files = page.getByRole('complementary', { name: '作業フォルダのファイル' });
    await files.getByRole('button', { name: 'src' }).waitFor();
    await files.getByText('変更なし').waitFor();
    const ms = Date.now() - started;
    process.stderr.write(`[code.test] 5000 ファイルのツリー: ${ms}ms\n`);
    assert.ok(ms < 2000, `ツリーが出るまで ${ms}ms`);
    assert.equal(await files.getByText('node_modules').count(), 0);
    // 絞り込みは全体から探す
    await files.getByLabel('ファイルを絞り込む').fill('d49/f99');
    await files.getByRole('button', { name: 'src/d49/f99.ts' }).waitFor();
  } finally {
    await app.close();
    await server.close();
  }
});
