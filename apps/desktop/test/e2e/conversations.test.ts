import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, saveConfig } from '@akari/core';
import type { Page } from 'playwright-core';
import { launch, makeHome, sendMessage, startFakeServer, type FakeServer } from './harness.ts';

/**
 * 会話の検索・ゴミ箱・トークン数（docs/spec/11-roadmap.md「P7d の設計」）。
 */

const servers: FakeServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

const SHOTS = process.env.AKARI_DESKTOP_SHOTS;
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function talk(page: Page, text: string) {
  await page.getByRole('button', { name: /新しい会話/ }).click();
  await sendMessage(page, text);
  // 応答が保存され、一覧にタイトルが出るまで待つ
  await page.locator('.msg-assistant').last().getByText('二つ目').waitFor();
  await page.locator('.convitem-title', { hasText: text.slice(0, 10) }).waitFor();
}

const row = (page: Page, title: string) => page.locator('.convrow', { hasText: title });

test('検索で探せ、ゴミ箱へ移すと一覧から消え、設定のゴミ箱から戻せる。空にするには「削除」と打つ', async () => {
  const server = await startFakeServer();
  servers.push(server);
  const home = await makeHome({ baseUrl: server.url, defaultModel: 'fake-model' });
  const { app, page } = await launch(home);
  try {
    await talk(page, 'りんごの話をして');
    await talk(page, 'バナナの話をして');
    await talk(page, 'ＡＰＩの使い方を教えて');

    // Ctrl+K で検索欄へ。全角で書いたものも半角・小文字で探せる
    await page.locator('.composer textarea').click();
    await page.keyboard.press('Control+k');
    const box = page.getByRole('searchbox', { name: '会話を探す' });
    // 焦点は次の描画で移る（App.tsx の requestAnimationFrame）。その前に見ると、重いときに外れる
    await box.evaluate(
      (el) =>
        new Promise<void>((resolve, reject) => {
          const end = Date.now() + 5000;
          const check = () => {
            if (el === document.activeElement) resolve();
            else if (Date.now() > end) reject(new Error('Ctrl+K で検索欄に焦点が移らない'));
            else requestAnimationFrame(check);
          };
          check();
        }),
    );
    await box.fill('api');
    await page.getByRole('heading', { name: '検索結果 1 件' }).waitFor();
    await row(page, 'ＡＰＩの使い方').locator('.convitem-snippet').waitFor();

    // 本文（モデルの応答）でも当たる
    await box.fill('AKARI');
    await page.getByRole('heading', { name: '検索結果 3 件' }).waitFor();
    await page.locator('.convitem-snippet', { hasText: '**Akari** です' }).first().waitFor();
    await shot(page, 'search');
    await box.fill('みかん');
    await page.getByText('当てはまる会話はありません。').waitFor();
    await box.press('Escape');
    await page.getByRole('heading', { name: 'チャット' }).waitFor();

    // 「…」→ ゴミ箱へ移動。確認で件数を見せ、「やめる」なら何もしない
    await row(page, 'バナナ').hover();
    await row(page, 'バナナ').getByRole('button', { name: '「バナナの話をして」の操作' }).click();
    await row(page, 'バナナ').getByRole('button', { name: 'ゴミ箱へ移動' }).click();
    const dialog = page.getByRole('dialog', { name: 'ゴミ箱へ移動しますか？' });
    await dialog.getByText('2 件のメッセージ').waitFor();
    await shot(page, 'trash-confirm');
    await dialog.getByRole('button', { name: 'やめる' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await row(page, 'バナナ').count(), 1);

    await row(page, 'バナナ').hover();
    await row(page, 'バナナ').getByRole('button', { name: '「バナナの話をして」の操作' }).click();
    await row(page, 'バナナ').getByRole('button', { name: 'ゴミ箱へ移動' }).click();
    await dialog.getByRole('button', { name: 'ゴミ箱へ移動' }).click();
    await row(page, 'バナナ').waitFor({ state: 'detached' });
    const trashed = await fs.readdir(path.join(home, 'trash', 'conversations'));
    assert.equal(trashed.length, 1, '消さずにゴミ箱へ移っている');

    // 開いている会話を移すと、新しい会話の画面に戻る
    await row(page, 'ＡＰＩ').locator('.convitem').click();
    await page.getByRole('heading', { name: 'ＡＰＩの使い方を教えて', level: 1 }).waitFor();
    await row(page, 'ＡＰＩ')
      .getByRole('button', { name: /の操作$/ })
      .click();
    await row(page, 'ＡＰＩ').getByRole('button', { name: 'ゴミ箱へ移動' }).click();
    await dialog.getByRole('button', { name: 'ゴミ箱へ移動' }).click();
    await page.getByRole('heading', { name: '新しい会話', level: 1 }).waitFor();

    // 設定のゴミ箱: 一覧・元に戻す
    await page.getByRole('button', { name: '設定', exact: true }).click();
    await page.getByRole('button', { name: 'ゴミ箱', exact: true }).click();
    const banana = page.getByRole('listitem', { name: 'ゴミ箱 バナナの話をして' });
    await banana.getByText(/2 件のメッセージ・.* に削除・.* に自動で消えます/).waitFor();
    await shot(page, 'settings-trash');
    await banana.getByRole('button', { name: '元に戻す' }).click();
    await page.getByText('「バナナの話をして」を元に戻しました。').waitFor();
    await row(page, 'バナナ').waitFor();

    // 空にする: 「削除」と打つまで押せない。橋から直接頼んでも、違う文字なら消さない
    const forged = await page.evaluate(() => window.akari.emptyTrash('はい'));
    assert.equal(forged.ok, false);
    await page.getByRole('button', { name: 'ゴミ箱を空にする…' }).click();
    const confirm = page.getByRole('group', { name: 'ゴミ箱を空にする確認' });
    await confirm.getByText('ゴミ箱の 1 件を完全に消します。').waitFor();
    const go = confirm.getByRole('button', { name: '完全に消す' });
    assert.equal(await go.isDisabled(), true);
    await confirm.getByLabel('確かめるため「削除」と入力してください').fill('削除');
    await go.click();
    await page.getByText('1 件を完全に消しました。').waitFor();
    await page.getByText('ゴミ箱は空です。').waitFor();
    assert.deepEqual(await fs.readdir(path.join(home, 'trash', 'conversations')), []);
  } finally {
    await app.close();
  }
});

test('生成中の会話はゴミ箱へ移せない', async () => {
  const server = await startFakeServer();
  servers.push(server);
  const home = await makeHome({ baseUrl: server.url, defaultModel: 'fake-model' });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, 'SLOW な話');
    await page.locator('.convitem-running').waitFor();
    // 最初の応答が終わるまでタイトルは付かない（無題）。生成中の印で行を選ぶ
    const r = page.locator('.convrow', { has: page.locator('.convitem-running') });
    await r.hover();
    await r.getByRole('button', { name: /の操作$/ }).click();
    assert.equal(await r.getByRole('button', { name: 'ゴミ箱へ移動' }).isDisabled(), true);
    await r.getByText('生成中は移せません').waitFor();
    const id = await page.evaluate(async () => {
      const list = await window.akari.listConversations();
      return list.ok ? list.value[0]!.id : '';
    });
    const forged = await page.evaluate((cid) => window.akari.trashConversation(cid), id);
    assert.equal(forged.ok, false);
    await page.keyboard.press('Escape'); // 操作の欄を閉じる
    await page.keyboard.press('Escape'); // 生成を止める
    await page.locator('.convitem-running').waitFor({ state: 'detached' });
  } finally {
    await app.close();
  }
});

test('トークン数: サーバが数えなければ ~ 付きの概算、数えればその値。文脈長の8割を超えたら知らせる', async () => {
  const plain = await startFakeServer();
  const counted = await startFakeServer({ usage: { prompt: 900, completion: 50 } });
  servers.push(plain, counted);
  const home = await makeHome({ baseUrl: plain.url, defaultModel: 'fake-model' });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, 'こんにちは');
    const meter = page.locator('.meter');
    await meter.getByText(/^この会話: ~\d+ トークン/).waitFor();
    assert.match((await meter.getAttribute('title')) ?? '', /概算/);
    assert.equal(await page.locator('.meter-warn').count(), 0, '文脈長が分からなければ警告しない');

    // 数を返すサーバで、文脈長が分かっているモデルへ切り替える
    const { config } = await loadConfig(home);
    config.endpoints[0]!.baseUrl = counted.url;
    config.endpoints[0]!.capabilities.byModel = {
      'fake-model': {
        tools: 'prompted',
        usageReported: true,
        streamsToolCalls: false,
        contextTokens: 1000,
        probedAt: new Date().toISOString(),
      },
    };
    await saveConfig(config, home);
    await sendMessage(page, 'もう一度');
    await meter.getByText('この会話: 950 / 1,000 トークン').waitFor();
    await page.getByText('モデルが一度に読める量（文脈長）の 95% まで来ました。').waitFor();
    await shot(page, 'meter');
  } finally {
    await app.close();
  }
});
