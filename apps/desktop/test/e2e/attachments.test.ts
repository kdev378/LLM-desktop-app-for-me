import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, saveConfig } from '@akari/core';
import type { Page } from 'playwright-core';
import { launch, makeHome, startFakeServer, type FakeServer } from './harness.ts';

/**
 * 添付（docs/spec/04-chat.md「添付」、11-roadmap.md P7e）。
 * 付ける3つの道（ボタン・ドラッグ＆ドロップ・貼り付け）、送る形、断るもの、表示を見る。
 */

const servers: FakeServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

const SHOTS = process.env.AKARI_DESKTOP_SHOTS;
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** 96×64 の本物の PNG（空と夕日の絵。表示で naturalWidth が 96 になる）。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAIAAABqVuVZAAABi0lEQVR42u3QN06DARCE0TkYd+E+iJqcc845p4Jgsm' +
    '3AGOhGHIPib6gW4V2ktRjp9TP60HFOMaDznGJA1wXFgO4LigE9lxQDei8pBvRdUQzov6IYMFCiGDBYohgwdE0xYPia' +
    'YsDIDcWA0Rs2i8/2FttfjGLslvn9mOa72GmM3zK5X9UpBK5j4o6ZNVCnEHUAk3dMq+E6hZAPmLpnTs46Bf8NTN8zoZ' +
    'A6BecTzDwwocBAzieYfWA2gXUKnjOYe2Q24YE8ZzD/yGzCA3nOYKHMbMIDec5gscxswgN5zmCpwmzCA3nOYLnCbMID' +
    'ec5gpcpswgN5zmC1ymzCA3nOYO2J2YQH8pzB+hOzCQ/kOYONZyYUWMf5BJvPTCgwkPMJtl6YU0gd/w1svzAtZ52QD9' +
    'ipMbOG60QdwG6NyTVQJ3Ade6/M71d1Yqex/8pm8WOavxjFQZ1iwGGdYsDRG8WA4zeKASfvFANO3ykGnH1QDGhtaxGD' +
    'AimQAimQAimQAimQAokCKZACKZACKZAC/S9f48ncoo/sqUYAAAAASUVORK5CYII=',
  'base64',
);

const fileInput = (page: Page) => page.locator('.composer input[type=file]');
const chips = (page: Page) => page.locator('.composer-attachments .attachment-chip');

/** 画面の中でファイルを作り、入力欄へ落とす（OS のドラッグの代わり）。 */
async function drop(page: Page, name: string, text: string) {
  await page.evaluate(
    ([n, t]) => {
      const dt = new DataTransfer();
      dt.items.add(new File([t!], n!, { type: 'text/plain' }));
      const target = document.querySelector('.composer')!;
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    },
    [name, text],
  );
}

/** 画像を貼り付ける（スクリーンショットを Ctrl+V したときと同じ形）。 */
async function pasteImage(page: Page, base64: string) {
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    const el = document.querySelector('.composer textarea')!;
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
  }, base64);
}

test('テキストと画像を付けて送ると、中身が埋め込まれ、画像は image_url で届く。開き直しても見え、編集でも引き継ぐ', async () => {
  const server = await startFakeServer();
  servers.push(server);
  const home = await makeHome({ baseUrl: server.url, defaultModel: 'fake-model', vision: 'yes' });
  const { app, page } = await launch(home);
  try {
    await fileInput(page).setInputFiles([
      { name: 'メモ.txt', mimeType: 'text/plain', buffer: Buffer.from('りんごは赤い。') },
      { name: '画面.png', mimeType: 'image/png', buffer: PNG },
    ]);
    await chips(page).nth(1).waitFor();
    assert.deepEqual(await chips(page).locator('.attachment-name').allTextContents(), [
      'メモ.txt',
      '画面.png',
    ]);
    // ドロップと貼り付けでも付く
    await drop(page, 'ドロップ.md', '# 落とした');
    await pasteImage(page, PNG.toString('base64'));
    await chips(page).nth(3).waitFor();
    // 外せる
    await page.getByRole('button', { name: '「ドロップ.md」を外す' }).click();
    await page.getByRole('button', { name: '「image.png」を外す' }).click();
    assert.equal(await chips(page).count(), 2);

    await page.locator('.composer textarea').fill('これを見て');
    await shot(page, 'attach-composer');
    await page.locator('.composer textarea').press('Enter');
    await page.locator('.msg-assistant').last().getByText('二つ目').waitFor();
    assert.equal(await chips(page).count(), 0, '送ったら入力欄の添付は空になる');

    // 送った形: 文字の部分にテキストの中身、続けて画像
    const user = server.lastMessages.at(-1)!;
    assert.equal(user.role, 'user');
    const parts = user.content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    assert.equal(parts[0]!.type, 'text');
    assert.match(
      parts[0]!.text!,
      /^これを見て\n\n<<<添付ファイル: メモ\.txt>>>\nりんごは赤い。\n<<<ここまで: メモ\.txt>>>/,
    );
    assert.match(parts[0]!.text!, /\[画像: 画面\.png\]$/);
    assert.equal(parts[1]!.type, 'image_url');
    assert.equal(parts[1]!.image_url!.url, `data:image/png;base64,${PNG.toString('base64')}`);

    // 実体は会話の .files/ にコピーされている
    const dir = path.join(home, 'conversations');
    const filesDir = (await fs.readdir(dir)).find((n) => n.endsWith('.files'))!;
    assert.equal((await fs.readdir(path.join(dir, filesDir))).length, 2);

    // 吹き出しの上に画像とファイルが出る（画像は本当に描けている）
    const userMsg = page.locator('.msg-user').first();
    const img = userMsg.locator('.msg-attachment-image img');
    await img.waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLImageElement>('.msg-attachment-image img');
      return el !== null && el.complete && el.naturalWidth === 96;
    });
    await userMsg.locator('.attachment-chip', { hasText: 'メモ.txt' }).waitFor();
    await userMsg.locator('.bubble', { hasText: 'これを見て' }).waitFor();
    await shot(page, 'attach-sent');

    // 開き直しても見える
    await page.reload();
    await page.locator('.convitem-title').first().click();
    await page.locator('.msg-attachment-image img').waitFor();

    // 本文を空にして編集しても、添付は引き継いで送り直せる
    await page.locator('.msg-user').first().hover();
    await page.getByRole('button', { name: '編集' }).click();
    const box = page.getByRole('form', { name: '発言の編集' }).locator('textarea');
    await box.fill('');
    await box.press('Enter');
    await page.getByText('2 / 2').first().waitFor();
    // 枝の表示は送る前に出るので、送り直しがサーバへ届くまで待つ（届く前に見ると、前の送信の中身を見てしまう）
    const firstText = () =>
      String(
        (server.lastMessages.at(-1)?.content as Array<{ text?: string }> | undefined)?.[0]?.text ??
          '',
      );
    for (const deadline = Date.now() + 15_000; !firstText().startsWith('<<<添付ファイル');) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const again = server.lastMessages.at(-1)!.content as Array<{ type: string; text?: string }>;
    assert.match(again[0]!.text!, /^<<<添付ファイル: メモ\.txt>>>/);
    assert.equal(again[1]!.type, 'image_url');
    // 複製はしない（同じ実体を指す）
    assert.equal((await fs.readdir(path.join(dir, filesDir))).length, 2);
  } finally {
    await app.close();
  }
});

test('PDF とバイナリは理由を出して断る。画像は「画像を読めるか」が決まるまで付けられず、設定で選べば付けられる', async () => {
  const server = await startFakeServer();
  servers.push(server);
  const home = await makeHome({ baseUrl: server.url, defaultModel: 'fake-model' });
  const { app, page } = await launch(home);
  try {
    await fileInput(page).setInputFiles([
      { name: '資料.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n') },
      {
        name: 'a.exe',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from([0x4d, 0x5a, 0, 0]),
      },
      { name: '写真.png', mimeType: 'image/png', buffer: PNG },
    ]);
    const problems = page.locator('.composer-problems');
    await problems.getByText(/「資料\.pdf」は PDF です。PDF はまだ付けられません/).waitFor();
    await problems.getByText(/「a\.exe」はテキストでも対応する画像/).waitFor();
    await problems
      .getByText(/「写真\.png」を付けられません。今の接続先が画像を読めるか分かりません/)
      .waitFor();
    assert.equal(await chips(page).count(), 0);
    await shot(page, 'attach-rejected');

    // 案内のボタンで接続先の設定へ。「読める」を選んで保存
    await page.getByRole('button', { name: '接続先の設定を開く' }).click();
    const card = page.getByRole('listitem', { name: '接続先 試験サーバ' });
    await card.getByRole('button', { name: '編集' }).click();
    const form = page.getByRole('form', { name: '試験サーバ を編集' });
    assert.equal(await form.getByLabel('画像を読めるか').inputValue(), 'auto');
    await form.getByLabel('画像を読めるか').selectOption('yes');
    await shot(page, 'attach-vision-setting');
    await form.getByRole('button', { name: '保存する' }).click();
    await form.waitFor({ state: 'detached' });
    assert.equal((await loadConfig(home)).config.endpoints[0]!.capabilities.vision, 'yes');

    await page.getByRole('button', { name: '会話に戻る' }).click();
    await fileInput(page).setInputFiles([{ name: '写真.png', mimeType: 'image/png', buffer: PNG }]);
    await chips(page).first().waitFor();

    // 「読めない」にすると、画面を通さずに送っても断る（メインでも確かめる）
    const { config } = await loadConfig(home);
    config.endpoints[0]!.capabilities.vision = 'no';
    await saveConfig(config, home);
    const r = await page.evaluate(
      (b64) =>
        window.akari.send({
          conversationId: null,
          text: '',
          attachments: [
            { name: 'x.png', data: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) },
          ],
        }),
      PNG.toString('base64'),
    );
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error.message : '', /画像を読めない設定です/);
    assert.equal(server.requests, 0, '断ったものはサーバへ送らない');
  } finally {
    await app.close();
  }
});

test('上限は設定（attachments）で変えられ、開き直さなくても次に付けるものから効く', async () => {
  const server = await startFakeServer();
  servers.push(server);
  const home = await makeHome({ baseUrl: server.url, defaultModel: 'fake-model' });
  const { app, page } = await launch(home);
  try {
    const big = Buffer.alloc(2 * 1024 * 1024, 0x61); // 2MB のテキスト
    await fileInput(page).setInputFiles([
      { name: '大きい.txt', mimeType: 'text/plain', buffer: big },
    ]);
    await chips(page).first().waitFor();
    await chips(page).first().getByText('長いため先頭だけ送ります').waitFor();
    await page.getByRole('button', { name: '「大きい.txt」を外す' }).click();

    // 1MB・1個までにする（akari config set attachments.maxFileMB 1 と同じ）
    const { config } = await loadConfig(home);
    config.attachments.maxFileMB = 1;
    config.attachments.perMessage = 1;
    await saveConfig(config, home);

    await fileInput(page).setInputFiles([
      { name: '大きい.txt', mimeType: 'text/plain', buffer: big },
    ]);
    const problems = page.locator('.composer-problems');
    await problems
      .getByText(/「大きい\.txt」は 2\.0 MB あり、上限（1\.0 MB）を超えています/)
      .waitFor();
    await problems.getByText(/attachments\.maxFileMB で変えられます/).waitFor();

    await fileInput(page).setInputFiles([
      { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') },
      { name: 'b.txt', mimeType: 'text/plain', buffer: Buffer.from('b') },
    ]);
    await problems
      .getByText('添付は1つの発言に 1 個までです。「b.txt」は付けていません。')
      .waitFor();
    assert.equal(await chips(page).count(), 1);
  } finally {
    await app.close();
  }
});
