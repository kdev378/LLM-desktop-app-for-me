import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { configSchema, loadConfig, saveConfig, saveCredentials } from '@akari/core';
import type { Page } from 'playwright-core';
import {
  APP_DIR,
  launch,
  makeHome,
  sendMessage,
  startFakeServer,
  type FakeServer,
  type FakeServerOptions,
} from './harness.ts';

/**
 * 設定画面（docs/spec/11-roadmap.md「P7c の設計」の「確かめ方」）。
 * Linux で画面が無い環境では xvfb-run の下で動かす。
 */

const run = promisify(execFile);
const CLI = path.resolve(APP_DIR, '../cli/dist/index.js');
const SECRET = 'sk-test-SECRET-7f3a9c';

const servers: FakeServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function server(opts: FakeServerOptions = {}): Promise<FakeServer> {
  const s = await startFakeServer(opts);
  servers.push(s);
  return s;
}

const SHOTS = process.env.AKARI_DESKTOP_SHOTS;
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function openSettings(page: Page, section?: string) {
  await page.getByRole('button', { name: '設定', exact: true }).click();
  await page.locator('#settings-title').waitFor();
  if (section) await page.getByRole('button', { name: section, exact: true }).click();
}

/** 鍵を保存済みの接続先が1つある置き場。 */
async function homeWithKey(srv: FakeServer): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-desktop-'));
  await saveConfig(
    configSchema.parse({
      endpoints: [
        {
          id: 'ep_fake',
          name: '試験サーバ',
          baseUrl: srv.url,
          apiKeyRef: 'key_fake',
          defaultModel: 'fake-model',
          timeoutMs: 5000,
        },
      ],
      activeEndpointId: 'ep_fake',
    }),
    home,
  );
  await saveCredentials({ schemaVersion: 1, keys: { key_fake: SECRET } }, home);
  return home;
}

test('設定画面で接続先を足すと、モデル一覧が出て、判定でき、CLI からも見える', async () => {
  const srv = await server({ apiKey: SECRET, models: ['text-embedding-small', 'fake-model'] });
  const home = await makeHome(null);
  const { app, page } = await launch(home);
  try {
    // サイドバーの「接続先: 未登録」から、設定の接続先を開ける
    await page.getByRole('button', { name: /接続先: 未登録/ }).click();
    await page.locator('#settings-endpoints').waitFor();
    await page.getByText('まだ登録されていません。').waitFor();
    await page.getByRole('button', { name: '接続先を追加' }).click();

    const form = page.getByRole('form', { name: '接続先を追加' });
    await form.getByLabel('名前').fill('ローカル試験');
    // 鍵を先に選んでおく（このサーバは鍵が無いと 401）
    await form.getByLabel('この PC に保存する').check();
    await form.getByLabel('鍵', { exact: true }).fill(SECRET);
    await form.getByText('平文で').waitFor(); // 平文で保存されることを画面に書く
    await form.getByLabel('ベースURL').fill(srv.url);
    await form.getByLabel('ベースURL').blur(); // URL を入れると一覧を取りに行く
    await form.getByText('サーバのモデル 2 件から選べます。').waitFor();
    // 埋め込みモデルが先頭にあっても、会話に使えそうなものが選ばれる
    assert.equal(await form.getByLabel('既定のモデル').inputValue(), 'fake-model');
    await shot(page, 'settings-add');
    await form.getByRole('button', { name: '追加する' }).click();

    const card = page.getByRole('listitem', { name: '接続先 ローカル試験' });
    await card.getByText('使用中').waitFor();
    await card.getByText('この PC に保存済み').waitFor();
    await card.getByText('まだ判定していません').waitFor();

    await card.getByRole('button', { name: '判定する' }).click();
    await card.getByText('判定しました（fake-model）。結果を保存しました。').waitFor();
    await card.getByText(/^fake-model: 道具/).waitFor();
    await shot(page, 'settings-endpoints');

    // 保存されたもの（CLI と同じ形）
    const { config } = await loadConfig(home);
    const ep = config.endpoints[0]!;
    assert.equal(ep.name, 'ローカル試験');
    assert.equal(ep.defaultModel, 'fake-model');
    assert.equal(config.activeEndpointId, ep.id);
    assert.ok(ep.capabilities.byModel['fake-model'], '判定結果が保存されている');
    const creds = JSON.parse(await fs.readFile(path.join(home, 'credentials.json'), 'utf8'));
    assert.equal(creds.keys[ep.apiKeyRef!], SECRET);
    if (process.platform !== 'win32') {
      const st = await fs.stat(path.join(home, 'credentials.json'));
      assert.equal(st.mode & 0o777, 0o600);
    }

    // CLI からも見える
    const cli = await run(process.execPath, [CLI, 'config', 'endpoints', 'list'], {
      env: { ...process.env, AKARI_HOME: home, NO_COLOR: '1' },
    });
    assert.match(cli.stdout, /ローカル試験/);
    assert.match(cli.stdout, /fake-model/);
    assert.doesNotMatch(cli.stdout, new RegExp(SECRET));

    // 会話に戻って送ると、その接続先と鍵で届く
    await page.getByRole('button', { name: '会話に戻る' }).click();
    await page.locator('.endpoint-name', { hasText: 'ローカル試験' }).waitFor();
    await sendMessage(page, 'やあ');
    await page.locator('.msg-meta', { hasText: 'fake-model' }).waitFor();
    assert.equal(srv.lastAuthorization, `Bearer ${SECRET}`);
  } finally {
    await app.close();
  }
});

test('鍵は画面へ戻らない。編集で「今のまま」なら鍵は変わらず、削除すると保存した鍵も消える', async () => {
  const srv = await server({ apiKey: SECRET });
  const home = await homeWithKey(srv);
  const { app, page } = await launch(home);
  try {
    await openSettings(page);
    const card = page.getByRole('listitem', { name: '接続先 試験サーバ' });
    await card.getByText('この PC に保存済み').waitFor();
    await card.getByRole('button', { name: '判定する' }).click();
    await card.getByText(/判定しました/).waitFor();

    // 橋から取れるものすべてに、鍵の値が入っていない
    const seen = await page.evaluate(async () => {
      const a = window.akari;
      const s = await a.settings();
      const m = await a.listModels({
        baseUrl: 'http://127.0.0.1:1/v1',
        key: { mode: 'keep' },
        endpointId: 'ep_fake',
      });
      const info = await a.info();
      return JSON.stringify([s, m, info]) + document.documentElement.outerHTML;
    });
    assert.ok(!seen.includes(SECRET), '鍵の値が画面側に出ている');
    // 「今のまま」の鍵は、別のサーバの一覧を取るときには付けない
    const other = await server();
    const r = await page.evaluate(
      (url) =>
        window.akari.listModels({ baseUrl: url, key: { mode: 'keep' }, endpointId: 'ep_fake' }),
      other.url,
    );
    assert.equal(r.ok, true);
    assert.equal(other.lastAuthorization, null);

    // 編集フォームにも鍵の値は入らない。待ち上限だけ変えて保存
    await card.getByRole('button', { name: '編集' }).click();
    const form = page.getByRole('form', { name: '試験サーバ を編集' });
    assert.equal(await form.getByLabel(/今のまま/).isChecked(), true);
    await form.getByText('詳しい設定').click();
    await form.getByLabel('最初の応答までの待ち上限（秒）').fill('42');
    assert.ok(!(await page.content()).includes(SECRET));
    await form.getByRole('button', { name: '保存する' }).click();
    await card.getByText('この PC に保存済み').waitFor();
    const { config } = await loadConfig(home);
    assert.equal(config.endpoints[0]!.timeoutMs, 42_000);
    assert.ok(config.endpoints[0]!.capabilities.byModel['fake-model'], '判定結果は残る');
    let creds = JSON.parse(await fs.readFile(path.join(home, 'credentials.json'), 'utf8'));
    assert.equal(creds.keys.key_fake, SECRET);

    // 削除は確認してから。保存した鍵も消す
    await card.getByRole('button', { name: '削除' }).click();
    await card.getByText('この PC に保存した鍵も消えます。').waitFor();
    await card.getByRole('button', { name: '削除する' }).click();
    await page.getByText('まだ登録されていません。').waitFor();
    creds = JSON.parse(await fs.readFile(path.join(home, 'credentials.json'), 'utf8'));
    assert.deepEqual(creds.keys, {});
    assert.deepEqual((await loadConfig(home)).config.endpoints, []);
  } finally {
    await app.close();
  }
});

test('見た目はその場で変わり、設定に保存される', async () => {
  const home = await makeHome(null);
  const { app, page } = await launch(home);
  try {
    await openSettings(page, '見た目');
    const html = page.locator('html');
    await page.getByText('ダーク', { exact: true }).click();
    await assertAttr(page, 'data-theme', 'dark');
    await page.getByText('詰める', { exact: true }).click();
    await assertAttr(page, 'data-density', 'compact');
    await page.getByText('大きめ', { exact: true }).click();
    await page.waitForFunction(
      () => Math.abs(parseFloat(getComputedStyle(document.documentElement).fontSize) - 16.1) < 0.05,
    );
    await shot(page, 'settings-appearance-dark');
    await page.getByText('ライト', { exact: true }).click();
    await assertAttr(page, 'data-theme', 'light');
    const { config } = await loadConfig(home);
    assert.deepEqual(config.ui, {
      ...config.ui,
      theme: 'light',
      density: 'compact',
      fontScale: 1.15,
    });
    assert.equal(await html.getAttribute('data-density'), 'compact');
  } finally {
    await app.close();
  }
});

test('診断を書き出すと、選んだ場所に鍵の入っていないファイルができる', async () => {
  const srv = await server({ apiKey: SECRET });
  const home = await homeWithKey(srv);
  const target = path.join(home, 'out', 'diag.txt');
  await fs.mkdir(path.dirname(target));
  const { app, page } = await launch(home);
  try {
    // 保存先を選ぶ画面の代わりに、決めた場所を返す
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as never;
    }, target);
    await openSettings(page, '問題の報告');
    await page.getByRole('button', { name: '診断を書き出す' }).click();
    await page.getByText('書き出しました。').waitFor({ timeout: 30_000 });
    await page.getByText(target).waitFor();
    await shot(page, 'settings-report');
    const text = await fs.readFile(target, 'utf8');
    assert.match(text, /# Akari 診断/);
    assert.match(text, /試験サーバ/);
    assert.match(text, /Electron: /);
    assert.ok(!text.includes(SECRET), '診断に鍵が入っている');
  } finally {
    await app.close();
  }
});

test('新しい版で作られた設定なら、設定画面は見るだけになり理由を出す', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const file = path.join(home, 'config.json');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...raw, schemaVersion: 99 }));
  const before = await fs.readFile(file, 'utf8');
  const { app, page } = await launch(home);
  try {
    await openSettings(page);
    await page
      .getByText(/新しいバージョンのAkariで作られた設定のため/)
      .first()
      .waitFor();
    assert.equal(await page.getByRole('button', { name: '接続先を追加' }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '編集' }).isDisabled(), true);
    await page.getByRole('button', { name: '見た目', exact: true }).click();
    assert.equal(await page.getByLabel('ダーク').isDisabled(), true);
    // 橋から直接頼んでも書かない
    const r = await page.evaluate(() => window.akari.setAppearance({ theme: 'dark' }));
    assert.equal(r.ok, false);
    assert.equal(await fs.readFile(file, 'utf8'), before);
  } finally {
    await app.close();
  }
});

async function assertAttr(page: Page, name: string, value: string) {
  await page.waitForFunction(
    ([n, v]) => document.documentElement.getAttribute(n!) === v,
    [name, value],
  );
}
