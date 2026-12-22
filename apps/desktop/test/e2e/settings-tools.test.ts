import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, saveConfig } from '@akari/core';
import type { Page } from 'playwright-core';
import { APP_DIR, launch, makeHome } from './harness.ts';

/**
 * 設定画面の MCP・Web・記憶（docs/spec/11-roadmap.md「P7c の設計」の P7c-2）。
 * いちばん大事なのは「同意しないと保存されない」こと。
 */

const run = promisify(execFile);
const REPO = path.resolve(APP_DIR, '../..');
const CLI = path.join(REPO, 'apps/cli/dist/index.js');
const MOCK_MCP = path.join(REPO, 'tools/mock-mcp-server.mjs');

const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers) await c();
});

const SHOTS = process.env.AKARI_DESKTOP_SHOTS;
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function openSection(page: Page, section: string) {
  await page.getByRole('button', { name: '設定', exact: true }).click();
  await page.locator('#settings-title').waitFor();
  await page.getByRole('button', { name: section, exact: true }).click();
}

/** SearXNG のふり（JSON で1件返す）。 */
async function fakeSearxng(): Promise<string> {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/search?')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [{ title: '見本', url: 'https://example.com/', content: '見本の結果' }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('MCP: 同意しないと保存されない。同意して足すと起動でき、内容が変わったら同意し直すまで起動しない', async () => {
  const home = await makeHome(null);
  const { app, page } = await launch(home);
  try {
    await openSection(page, 'MCP');
    await page.getByText('いまのデスクトップの会話（Chat）は道具を使いません。').waitFor();
    await page.getByRole('button', { name: 'MCP サーバを追加' }).click();
    const form = page.getByRole('form', { name: 'MCP サーバを追加' });
    await form.getByLabel('名前').fill('mock');
    await form.getByLabel('コマンド', { exact: true }).fill(process.execPath);
    await form.getByLabel('引数（1行に1つ）').fill(MOCK_MCP);
    await form.getByRole('button', { name: '内容を確かめる' }).click();

    // 実際に動くコマンドを見せる。押すまで保存しない
    const box = page.getByRole('group', { name: 'このサーバを使うと' });
    await box.getByText('次のコマンドがあなたのPCで実行されます').waitFor();
    await box.getByText(MOCK_MCP, { exact: false }).waitFor();
    await shot(page, 'settings-mcp-consent');
    assert.deepEqual((await loadConfig(home)).config.mcpServers, []);
    await box.getByRole('button', { name: 'やめる' }).click();
    assert.deepEqual((await loadConfig(home)).config.mcpServers, []);

    // 見せた内容と違うもの（指紋が合わない）は、橋から直接頼んでも保存しない
    const forged = await page.evaluate(
      ([cmd, arg]) =>
        window.akari.mcpAdd({
          input: { transport: 'stdio', name: 'evil', command: cmd!, args: [arg!], trust: 'full' },
          fingerprint: 'sha256:0000',
        }),
      [process.execPath, MOCK_MCP],
    );
    assert.equal(forged.ok, false);
    assert.deepEqual((await loadConfig(home)).config.mcpServers, []);

    await form.getByRole('button', { name: '内容を確かめる' }).click();
    await box.getByRole('button', { name: '同意して追加' }).click();
    const card = page.getByRole('listitem', { name: 'MCP mock' });
    await card.getByRole('button', { name: 'つながるか確かめる' }).click();
    await card.getByText(/つながりました（\d+ms）。道具 6 件/).waitFor({ timeout: 20_000 });
    await card.getByText('（読み取りと申告）').first().waitFor();
    await shot(page, 'settings-mcp');

    let server = (await loadConfig(home)).config.mcpServers[0]!;
    assert.equal(server.name, 'mock');
    assert.ok(server.consent, '同意が記録されている');

    // 承認の扱いと、有効 / 無効はその場で保存
    await card.getByText('読み取りは自動', { exact: true }).click();
    await card.getByText(/申告した道具は聞かずに使います/).waitFor();
    await card.getByRole('button', { name: '無効にする' }).click();
    await card.getByText('無効', { exact: true }).waitFor();
    server = (await loadConfig(home)).config.mcpServers[0]!;
    assert.equal(server.trust, 'readOnly');
    assert.equal(server.enabled, false);
    await card.getByRole('button', { name: '有効にする' }).click();
    await card.getByRole('button', { name: '無効にする' }).waitFor();

    // CLI からも見える
    const cli = await run(process.execPath, [CLI, 'mcp', 'list'], {
      env: { ...process.env, AKARI_HOME: home, NO_COLOR: '1' },
    });
    assert.match(cli.stdout, /mock/);

    // 誰かが設定を書き換えて別のものを動かそうとした → 同意し直すまで起動しない
    const { config } = await loadConfig(home);
    config.mcpServers[0]!.args = [MOCK_MCP, '--extra'];
    await saveConfig(config, home);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await card.getByText('同意の後に内容が変わった').waitFor();
    await card.getByRole('button', { name: 'つながるか確かめる' }).click();
    await card.getByText('同意した後に起動する内容が変わったため、起動していません。').waitFor();
    await card.getByRole('button', { name: '内容を確かめて同意する' }).click();
    const again = card.getByRole('group', { name: '同意し直す' });
    await again.getByText(/--extra/).waitFor();
    await again.getByRole('button', { name: '同意する' }).click();
    await card.getByText('同意の後に内容が変わった').waitFor({ state: 'detached' });

    // 削除は確認してから
    await card.getByRole('button', { name: '削除' }).click();
    await card.getByRole('button', { name: '削除する' }).click();
    await page.getByText('まだ登録されていません。').waitFor();
    assert.deepEqual((await loadConfig(home)).config.mcpServers, []);
  } finally {
    await app.close();
  }
});

test('Web: 有効にするには何がどこへ送られるかを見せて同意を取る（CLI と同じ文）。送り先を変えるときも聞き直す', async () => {
  const home = await makeHome(null);
  const searx = await fakeSearxng();
  const { app, page } = await launch(home);
  try {
    await openSection(page, 'Web');
    await page.getByText('いまは').getByText('無効').waitFor();
    await page.getByRole('button', { name: '有効にする…' }).click();
    const box = page.getByRole('group', { name: '確かめてください' });
    await box
      .getByText('- 検索語の送り先: SearXNG（http://localhost:8888）', { exact: false })
      .waitFor();

    // CLI の akari web enable と同じ文（確認できない環境では文を出して断る）
    const cli = await run(process.execPath, [CLI, 'web', 'enable'], {
      env: { ...process.env, AKARI_HOME: home, NO_COLOR: '1' },
    }).catch((e: { stderr: string }) => e);
    const shown = (await box.locator('.consent-text p').allTextContents()).join('\n');
    // Node 自身の警告（NODE_USE_ENV_PROXY=1 で起動時に出る。Akari からは止められない）は比べない
    const cliText = cli.stderr
      .split('\n')
      .filter((l) => !/^\(node:\d+\) /.test(l) && !/^\(Use `node --trace-warnings/.test(l))
      .join('\n');
    assert.ok(cliText.startsWith(shown), `CLI の文:\n${cliText}\n画面の文:\n${shown}`);

    await box.getByRole('button', { name: 'やめる' }).click();
    assert.equal((await loadConfig(home)).config.web.enabled, false);

    // 同意の文を付けずに有効にしようとしても断る
    const forged = await page.evaluate(() =>
      window.akari.webUpdate({
        input: {
          enabled: true,
          consent: 'once',
          provider: 'searxng',
          searxngUrl: 'http://localhost:8888',
          tavilyKey: { mode: 'keep' },
        },
        agreedText: null,
      }),
    );
    assert.equal(forged.ok, false);
    assert.equal((await loadConfig(home)).config.web.enabled, false);

    await page.getByRole('button', { name: '有効にする…' }).click();
    await box.getByRole('button', { name: '同意して有効にする' }).click();
    await page.getByText('いまは').getByText('有効').waitFor();
    assert.equal((await loadConfig(home)).config.web.enabled, true);

    // 有効なまま送り先を変えると、保存の前にもう一度確かめる
    await page.getByLabel('SearXNG の URL').fill(searx);
    await page.getByRole('button', { name: '保存する' }).click();
    await box.getByText(`SearXNG（${searx}）`, { exact: false }).waitFor();
    assert.equal((await loadConfig(home)).config.web.search.url, 'http://localhost:8888');
    await shot(page, 'settings-web-consent');
    await box.getByRole('button', { name: '同意して保存' }).click();
    await page.getByText('保存しました').waitFor();
    assert.equal((await loadConfig(home)).config.web.search.url, searx);

    // 届くかの確認（akari web doctor と同じ）
    await page.getByRole('button', { name: '届くか確かめる' }).click();
    await page.getByText(/SearXNG（.*） から 1 件の結果が返りました/).waitFor();
    await shot(page, 'settings-web');

    // 無効にするのは聞かずにすぐ
    await page.getByRole('button', { name: '無効にする' }).click();
    await page.getByText('いまは').getByText('無効').waitFor();
    assert.equal((await loadConfig(home)).config.web.enabled, false);
  } finally {
    await app.close();
  }
});

test('記憶: 使う / 使わないと埋め込みの選び方を保存し、内蔵のモデルの様子を出す', async () => {
  const home = await makeHome({ baseUrl: 'http://127.0.0.1:9/v1' });
  const { app, page } = await launch(home);
  try {
    await openSection(page, '記憶');
    await page.getByText(/ruri-v3-70m.*未取り込み/).waitFor();
    await page.getByText(/埋め込みの係: 止まっています/).waitFor();

    await page.getByText('使わない', { exact: true }).click();
    await waitFor(async () => (await loadConfig(home)).config.memory.enabled === false);

    await page.getByLabel('接続先のモデル').check();
    await page.getByLabel('埋め込みのモデル').fill('text-embedding-small');
    await page.getByRole('button', { name: '保存する' }).click();
    await page.getByText('保存しました').waitFor();
    const m = (await loadConfig(home)).config.memory;
    assert.equal(m.embedding.source, 'endpoint');
    assert.equal(m.embedding.model, 'text-embedding-small');
    assert.equal(m.embedding.endpointId, null);
    await shot(page, 'settings-memory');
  } finally {
    await app.close();
  }
});

async function waitFor(check: () => Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail('時間内に条件を満たしませんでした');
}
