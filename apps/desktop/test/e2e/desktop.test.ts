import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConversationStore } from '@akari/core';
import type { Page } from 'playwright-core';
import {
  launch,
  makeHome,
  sendMessage,
  sleep,
  startFakeServer,
  startRecordingProxy,
  type FakeServer,
} from './harness.ts';

/**
 * デスクトップを実際に起動して確かめる（docs/spec/11-roadmap.md P7 の「検証すること」）。
 * Linux で画面が無い環境では xvfb-run の下で動かす: xvfb-run -a pnpm --filter @akari/desktop test:e2e
 */

const servers: FakeServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function server(): Promise<FakeServer> {
  const s = await startFakeServer();
  servers.push(s);
  return s;
}

const SHOTS = process.env.AKARI_DESKTOP_SHOTS;
async function shot(page: import('playwright-core').Page, name: string) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

test('画面から require・Node・外部URLへ届かない。橋は決めた関数だけ', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const { app, page } = await launch(home);
  try {
    const probe = await page.evaluate(async () => {
      const w = window as unknown as Record<string, unknown>;
      const out: Record<string, unknown> = {
        require: typeof w.require,
        process: typeof w.process,
        module: typeof w.module,
        buffer: typeof w.Buffer,
        akariKeys: Object.keys(window.akari).sort(),
        ipcRenderer: 'ipcRenderer' in (window.akari as object),
        url: location.href,
      };
      try {
        await fetch('https://example.com/');
        out.fetchExternal = 'reached';
      } catch (err) {
        out.fetchExternal = `blocked: ${(err as Error).name}`;
      }
      try {
        await fetch('http://127.0.0.1:9/');
        out.fetchLocal = 'reached';
      } catch (err) {
        out.fetchLocal = `blocked: ${(err as Error).name}`;
      }
      out.windowOpen = window.open('https://example.com/') === null ? 'denied' : 'opened';
      const js = await window.akari.openExternal('javascript:alert(1)');
      const file = await window.akari.openExternal('file:///etc/passwd');
      out.openExternalJs = js.ok;
      out.openExternalFile = file.ok;
      return out;
    });
    assert.equal(probe.require, 'undefined');
    assert.equal(probe.process, 'undefined');
    assert.equal(probe.module, 'undefined');
    assert.equal(probe.buffer, 'undefined');
    assert.equal(probe.ipcRenderer, false);
    assert.deepEqual(probe.akariKeys, [
      'addEndpoint',
      'addProjectFile',
      'applyCode',
      'approveWork',
      'builtinStatus',
      'checkAttachment',
      'checkFolder',
      'checkWorkFile',
      'cliStatus',
      'codeDiff',
      'continueMessage',
      'continueWork',
      'copyText',
      'createProject',
      'diffWork',
      'editMessage',
      'emptyTrash',
      'exportDiagnostics',
      'info',
      'installCli',
      'listCodeFiles',
      'listConversations',
      'listModels',
      'listProjects',
      'listTrash',
      'listWork',
      'mcpAdd',
      'mcpCheck',
      'mcpConsent',
      'mcpPreview',
      'mcpRemove',
      'mcpUpdate',
      'memoryUpdate',
      'moveConversation',
      'onChatEvent',
      'onWorkEvent',
      'openConversation',
      'openExternal',
      'openProject',
      'openWork',
      'pickFolder',
      'previewApply',
      'probeEndpoint',
      'projectContext',
      'readAttachment',
      'readCodeFile',
      'readProjectFile',
      'recentFolders',
      'regenerate',
      'removeEndpoint',
      'removeProjectFile',
      'restoreConversation',
      'restoreProject',
      'searchConversations',
      'selectBranch',
      'send',
      'setAppearance',
      'setLogLevel',
      'setProjectFileIncluded',
      'settings',
      'startWork',
      'stop',
      'stopWork',
      'trashConversation',
      'trashProject',
      'undoWork',
      'uninstallCli',
      'updateEndpoint',
      'updateProject',
      'useEndpoint',
      'webCheck',
      'webPreview',
      'webUpdate',
    ]);
    // おかしな引数は、メインで値として断られる（例外で落ちない・何も書かない）
    const bad = await page.evaluate(async () => {
      const a = window.akari;
      const r = await Promise.all([
        a.regenerate({ conversationId: '../../etc', messageId: 'x' }),
        a.continueMessage({ conversationId: 'A'.repeat(500), messageId: 'x' }),
        a.selectBranch({ conversationId: 'NOPE', messageId: 'NOPE' }),
        a.editMessage({ conversationId: 'NOPE', messageId: 'NOPE', text: 1 as unknown as string }),
        // 足すときに「今の鍵のまま」は使えない・範囲外の見た目・無い接続先
        a.addEndpoint({
          name: 'x',
          baseUrl: 'http://localhost:1/v1',
          defaultModel: null,
          timeoutSec: 10,
          key: { mode: 'keep' },
        }),
        a.setAppearance({ theme: 'neon' as unknown as 'dark' }),
        a.setAppearance({ fontScale: 5 }),
        a.setLogLevel('verbose' as never),
        a.useEndpoint('NOPE'),
        // 引数の形が違う MCP・鍵を保存させようとする Web・無い接続先を指す記憶
        a.mcpPreview({
          input: { transport: 'stdio', name: 'x', command: 'ls', args: 'x' },
        } as never),
        a.webUpdate({
          input: {
            enabled: false,
            consent: 'perRun',
            provider: 'tavily',
            searxngUrl: 'http://localhost:8888',
            tavilyKey: { mode: 'save', value: 'k' },
          },
          agreedText: null,
        }),
        a.memoryUpdate({ enabled: true, source: 'endpoint', endpointId: 'NOPE', model: null }),
      ]);
      return r.map((x) => x.ok);
    });
    assert.deepEqual(bad, Array(12).fill(false));
    assert.match(String(probe.fetchExternal), /^blocked/);
    assert.match(String(probe.fetchLocal), /^blocked/);
    assert.equal(probe.windowOpen, 'denied');
    assert.equal(probe.openExternalJs, false);
    assert.equal(probe.openExternalFile, false);
    assert.equal(probe.url, 'akari://app/index.html');

    // 画面の移動を試みても、元の画面のまま
    await page.evaluate(() => {
      location.href = 'https://example.com/';
    });
    await sleep(500);
    assert.equal(page.url(), 'akari://app/index.html');

    // 配る場所の外のファイルは読めない
    const traversal = await page.evaluate(async () => {
      const res = await fetch('akari://app/%2e%2e/main/index.js').catch(() => null);
      return res ? res.status : 'error';
    });
    assert.ok(traversal === 404 || traversal === 'error', String(traversal));
  } finally {
    await app.close();
  }
});

test('送ると応答が少しずつ表示され、保存される。開き直しても残る', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  let { app, page } = await launch(home);
  try {
    await sendMessage(page, 'やあ');
    await page.locator('.msg-assistant .md', { hasText: 'Akari です' }).waitFor();
    await page.locator('.msg-meta', { hasText: 'fake-model' }).waitFor();
    // 太字・箇条書きが Markdown として描かれる
    assert.equal(await page.locator('.msg-assistant strong', { hasText: 'Akari' }).count(), 1);
    assert.equal(await page.locator('.msg-assistant li').count(), 2);
    // 一覧に出て、題は最初の発言
    await page.locator('.convitem', { hasText: 'やあ' }).waitFor();
    // 入力欄は空に戻る
    assert.equal(await page.locator('.composer textarea').inputValue(), '');
    // 接続先のランプが「応答あり」
    await page.locator('.lamp-ok').waitFor();
    await shot(page, 'chat');
  } finally {
    await app.close();
  }
  ({ app, page } = await launch(home));
  try {
    await page.locator('.convitem', { hasText: 'やあ' }).click();
    await page.locator('.msg-assistant .md', { hasText: 'Akari です' }).waitFor();
    assert.equal(await page.locator('.msg-user').count(), 1);
  } finally {
    await app.close();
  }
});

test('モデルの出力に <script> や onerror があっても実行されず、文字として見える', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url, defaultModel: 'fake-model' });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, 'XSS を見せて');
    await page.locator('.msg-meta', { hasText: 'fake-model' }).waitFor();
    const result = await page.evaluate(() => {
      const msg = document.querySelector('.msg-assistant');
      return {
        pwned: (window as unknown as { __pwned?: number }).__pwned ?? null,
        scripts: msg?.querySelectorAll('script').length ?? -1,
        imgs: msg?.querySelectorAll('img').length ?? -1,
        anchors: [...(msg?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href')),
        text: msg?.textContent ?? '',
        highlighted: msg?.querySelectorAll('.hljs-keyword').length ?? 0,
      };
    });
    assert.equal(result.pwned, null);
    assert.equal(result.scripts, 0);
    assert.equal(result.imgs, 0);
    assert.ok(result.text.includes('<script>window.__pwned = 1</script>'), result.text);
    assert.ok(result.text.includes('onerror'), result.text);
    // javascript: のリンクは a にならない。普通のリンクと画像（読み込まない）だけが a になる
    assert.deepEqual(result.anchors.sort(), [
      'https://example.com/page',
      'https://example.com/track.png',
    ]);
    // コードは色付けされる
    assert.ok(result.highlighted > 0);
    // 危ないリンクを押しても何も起きない
    await page.locator('.md-badlink', { hasText: '押すと危ないリンク' }).click();
    await sleep(200);
    assert.equal(
      await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned ?? null),
      null,
    );
    await shot(page, 'xss');
  } finally {
    await app.close();
  }
});

test('停止すると、それまでの応答を「途中で停止しました」の印つきで残す', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, 'SLOW で');
    await page.locator('.msg-live .md', { hasText: '段落3の文' }).waitFor();
    // 生成中は送信の代わりに停止が出る
    await page.locator('.composer button', { hasText: '停止' }).waitFor();
    await shot(page, 'streaming');
    // 停止ボタンを押して止める（押した後、焦点が入力欄へ戻ること）
    await page.locator('.composer button', { hasText: '停止' }).click();
    await page.locator('.endmark', { hasText: '途中で停止しました' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'composer-input');
    const text = await page.locator('.msg-assistant .md').last().innerText();
    assert.ok(text.includes('段落1の文'), text);
    assert.ok(!text.includes('段落400の文'), '最後まで流れていない');
    await page.locator('.composer button', { hasText: '送信' }).waitFor();
  } finally {
    await app.close();
  }
});

test('生成中にアプリを強制終了しても、それまでの応答が残る', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  let { app, page } = await launch(home);
  await sendMessage(page, 'SLOW で長く');
  await page.locator('.msg-live .md', { hasText: '段落20の文' }).waitFor();
  // 途中経過は 500ms ごとに保存される。保存の後まで待ってから落とす
  await sleep(1200);
  const seen = await page.locator('.msg-live .md').innerText();
  app.process().kill('SIGKILL');
  await new Promise((r) => app.process().once('exit', r));

  ({ app, page } = await launch(home));
  try {
    await page.locator('.convitem', { hasText: 'SLOW で長く' }).click();
    await page
      .locator('.endmark', { hasText: 'アプリが途中で終了したため、ここで止まっています' })
      .waitFor();
    const kept = await page.locator('.msg-assistant .md').last().innerText();
    assert.ok(kept.includes('段落20の文'), kept);
    // 落ちる直前に画面に出ていた分の大半が残っている（最後の保存から落ちるまでの分だけ欠けうる）
    assert.ok(kept.length >= seen.length * 0.5, `kept ${kept.length} / seen ${seen.length}`);
    await shot(page, 'recovered');
  } finally {
    await app.close();
  }
});

test('変換中の Enter では送らない。Shift+Enter は改行', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const { app, page } = await launch(home);
  try {
    const box = page.locator('.composer textarea');
    await box.fill('にほんご');
    // 変換の確定の Enter（isComposing / keyCode 229）を、入力欄へ直接送る
    await box.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
      );
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本語' }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, keyCode: 229 }));
    });
    await sleep(300);
    assert.equal(srv.requests, 0);
    assert.equal(await box.inputValue(), 'にほんご');
    await box.press('Shift+Enter');
    assert.equal(await box.inputValue(), 'にほんご\n');
    assert.equal(srv.requests, 0);
  } finally {
    await app.close();
  }
});

test('接続先が無いときは理由を出し、送れなかった文は消さない', async () => {
  const home = await makeHome(null);
  const { app, page } = await launch(home);
  try {
    await page.locator('.banner-error', { hasText: '接続先が1つも登録されていません' }).waitFor();
    await page.locator('.endpoint', { hasText: '未登録' }).waitFor();
    // 会話が0件でも、接続先の表示はサイドバーの一番下にある
    const layout = await page.evaluate(() => ({
      bottom: document.querySelector('.sidebar-bottom')?.getBoundingClientRect().bottom ?? 0,
      height: window.innerHeight,
    }));
    assert.ok(Math.abs(layout.bottom - layout.height) <= 1, JSON.stringify(layout));
    await sendMessage(page, '届かない文');
    await sleep(300);
    assert.equal(await page.locator('.composer textarea').inputValue(), '届かない文');
    assert.equal(await page.locator('.convitem').count(), 0);
    await shot(page, 'no-endpoint');
  } finally {
    await app.close();
  }
  // 下書きは次に開いたときも残っている
  const again = await launch(home);
  try {
    assert.equal(await again.page.locator('.composer textarea').inputValue(), '届かない文');
  } finally {
    await again.app.close();
  }
});

test('接続先に届かないときは、失敗を消さずに残し、ランプを赤にする', async () => {
  const home = await makeHome({ baseUrl: 'http://127.0.0.1:9/v1', defaultModel: 'm' });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, '届く？');
    await page.locator('.errorbox', { hasText: '応答に失敗しました' }).waitFor({ timeout: 20_000 });
    await page.locator('.lamp-down').waitFor();
    // 失敗も会話として保存される（自動で消えない）
    const files = await fs.readdir(path.join(home, 'conversations'));
    assert.ok(files.some((f) => f.endsWith('.messages.jsonl')));
    await shot(page, 'unreachable');
  } finally {
    await app.close();
  }
});

test('生成中に普通に閉じると、止めたことを記録してから終わる', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  let { app, page } = await launch(home);
  await sendMessage(page, 'SLOW で閉じる');
  await page.locator('.msg-live .md', { hasText: '段落5の文' }).waitFor();
  await app.close();

  ({ app, page } = await launch(home));
  try {
    await page.locator('.convitem', { hasText: 'SLOW で閉じる' }).click();
    await page.locator('.endmark', { hasText: '途中で停止しました' }).waitFor();
    assert.ok((await page.locator('.msg-assistant .md').last().innerText()).includes('段落5の文'));
  } finally {
    await app.close();
  }
});

test('生成中に画面を再読み込みしても、生成は続き、途中から表示が戻る', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, 'SLOW で再読み込み');
    await page.locator('.msg-live .md', { hasText: '段落5の文' }).waitFor();
    await page.reload();
    await page.waitForSelector('.composer textarea');
    await page.locator('.convitem', { hasText: 'SLOW で再読み込み' }).click();
    // 再読み込みの前に出ていた分も含めて、続きが伸びていく
    await page.locator('.msg-live .md', { hasText: '段落1の文' }).waitFor();
    await page.locator('.msg-live .md', { hasText: '段落60の文' }).waitFor();
    await page.locator('.composer button', { hasText: '停止' }).click();
    await page.locator('.endmark', { hasText: '途中で停止しました' }).waitFor();
  } finally {
    await app.close();
  }
});

test('起動して会話しても、アプリが自分から外へ通信しない（綴りの辞書の取得など）', async () => {
  const srv = await server();
  const proxy = await startRecordingProxy();
  const home = await makeHome({ baseUrl: srv.url });
  // Chromium は Linux では環境変数の代理を使う。外へ出ようとすれば、ここに記録される
  const { app, page } = await launch(home, {
    HTTPS_PROXY: proxy.url,
    HTTP_PROXY: proxy.url,
    https_proxy: proxy.url,
    http_proxy: proxy.url,
    // 手元の模擬サーバだけは代理を通さない（NODE_USE_ENV_PROXY=1 の環境では、メインの通信も代理に乗るため）
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  });
  try {
    await sendMessage(page, 'やあ');
    await page.locator('.msg-meta', { hasText: 'fake-model' }).waitFor();
    // 本文は同梱の書体で描かれる（OS に入っている書体ではなく、アプリの中から読んだもの）
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '.msg-user .bubble',
    });
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
    assert.ok(
      fonts.some((f) => f.isCustomFont && /Noto Sans JP/.test(f.familyName)),
      JSON.stringify(fonts),
    );
    await sleep(3000);
    assert.deepEqual(proxy.seen, []);
  } finally {
    await app.close();
    await proxy.close();
  }
});

test('開いている間に CLI で作った会話も、窓に戻ると一覧に出る', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const { app, page } = await launch(home);
  try {
    await page.locator('.sidebar-empty', { hasText: 'まだ何もありません。' }).waitFor();
    const conv = await new ConversationStore(home).create({ kind: 'chat', workspace: null });
    await conv.append({ role: 'user', content: [{ type: 'text', text: 'CLI からの会話' }] });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.locator('.convitem', { hasText: 'CLI からの会話' }).waitFor();
  } finally {
    await app.close();
  }
});

// ---------------- 枝・編集・再生成・「続ける」（P7b） ----------------

const answers = (page: Page) => page.locator('.msg-assistant:not(.msg-live) .md');

test('再生成すると前の答えを残したまま 2 / 2 になり、切り替えた枝は開き直しても保たれる', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  let { app, page } = await launch(home);
  try {
    await sendMessage(page, 'COUNT 質問');
    await page.locator('.msg-meta', { hasText: 'fake-model' }).waitFor();
    assert.equal(await answers(page).last().innerText(), '答え1');

    await page.locator('.msg-assistant button', { hasText: '再生成' }).click();
    await page.locator('.msg-assistant .md', { hasText: '答え2' }).waitFor();
    await page.locator('.msg-assistant .branch', { hasText: '2 / 2' }).waitFor();
    // 利用者の発言は二重に出ない
    assert.equal(await page.locator('.msg-user .bubble').count(), 1);

    await page.getByRole('button', { name: '前の版' }).click();
    await page.locator('.msg-assistant .branch', { hasText: '1 / 2' }).waitFor();
    assert.equal(await answers(page).last().innerText(), '答え1');

    await app.close();
    ({ app, page } = await launch(home));
    await page.locator('.convitem').first().click();
    await page.locator('.msg-assistant .branch', { hasText: '1 / 2' }).waitFor();
    assert.equal(await answers(page).last().innerText(), '答え1');
  } finally {
    await app.close();
  }
});

test('発言を編集すると新しい枝で送り直し、元の発言とその後の会話は残る', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, 'COUNT 最初の質問');
    await page.locator('.msg-meta', { hasText: 'fake-model' }).waitFor();
    await sendMessage(page, 'COUNT 次の質問');
    await page.locator('.msg-meta', { hasText: 'fake-model' }).nth(1).waitFor();

    const first = page.locator('.msg-user', { hasText: '最初の質問' });
    await first.hover();
    await first.getByRole('button', { name: '編集' }).click();
    const box = page.getByRole('textbox', { name: '書き直す発言' });
    await box.fill('COUNT 直した質問');
    await box.press('Enter');

    await page.locator('.msg-assistant .md', { hasText: '答え3' }).waitFor();
    await page.locator('.msg-user .branch', { hasText: '2 / 2' }).waitFor();
    const bubbles = await page.locator('.msg-user .bubble').allInnerTexts();
    assert.deepEqual(bubbles, ['COUNT 直した質問']);

    // 元の枝へ戻ると、元の発言と、その後のやり取りがそのまま出る
    await page.locator('.msg-user').getByRole('button', { name: '前の版' }).click();
    await page.locator('.msg-user .branch', { hasText: '1 / 2' }).waitFor();
    assert.deepEqual(await page.locator('.msg-user .bubble').allInnerTexts(), [
      'COUNT 最初の質問',
      'COUNT 次の質問',
    ]);
    assert.deepEqual(await answers(page).allInnerTexts(), ['答え1', '答え2']);

    // Esc で編集をやめると、何も送られない
    const before = srv.requests;
    await page.locator('.msg-user').first().hover();
    await page.locator('.msg-user').first().getByRole('button', { name: '編集' }).click();
    await page.getByRole('textbox', { name: '書き直す発言' }).press('Escape');
    await page.getByRole('textbox', { name: '書き直す発言' }).waitFor({ state: 'detached' });
    assert.equal(srv.requests, before);
  } finally {
    await app.close();
  }
});

test('「続ける」は止まった応答に同じ吹き出しで書き足し、途中までの応答を末尾にそのまま渡す', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  let { app, page } = await launch(home);
  try {
    await sendMessage(page, 'SLOW で書いて');
    await page.locator('.msg-live .md', { hasText: '段落3の文' }).waitFor();
    // 生成中は再生成などを押せない（ボタンは出ていない・または押せない）
    await page.locator('.composer button', { hasText: '停止' }).click();
    await page.locator('.endmark', { hasText: '途中で停止しました' }).waitFor();

    await page.getByRole('button', { name: '続ける' }).click();
    await page.locator('.msg-assistant .md', { hasText: '最後の段落です。' }).waitFor();
    await page.locator('.composer button', { hasText: '送信' }).waitFor();
    assert.deepEqual(srv.lastRoles, ['user', 'assistant'], '途中までの応答が末尾に来る');

    const all = await answers(page).allInnerTexts();
    assert.equal(all.length, 1, '応答は1件のまま');
    assert.ok(all[0]!.startsWith('段落1の文。'), all[0]);
    assert.ok(all[0]!.includes('（続き）最後の段落です。'), all[0]);
    assert.equal(await page.locator('.endmark').count(), 0, '止まった印は消える');
    // 続きを書いた応答も、再生成できる
    await page.locator('.msg-assistant button', { hasText: '再生成' }).waitFor();

    await app.close();
    ({ app, page } = await launch(home));
    await page.locator('.convitem').first().click();
    await page.locator('.msg-assistant .md', { hasText: '最後の段落です。' }).waitFor();
    assert.equal(await answers(page).count(), 1);
    assert.equal(await page.locator('.banner').count(), 0, '読み直しても知らせは出ない');
  } finally {
    await app.close();
  }
});

test('続きではなく最初から書き直すサーバでは、そのことを知らせる', async () => {
  const srv = await server();
  const home = await makeHome({ baseUrl: srv.url });
  const { app, page } = await launch(home);
  try {
    await sendMessage(page, 'SLOW RESTART');
    await page.locator('.msg-live .md', { hasText: '段落4の文' }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.endmark', { hasText: '途中で停止しました' }).waitFor();
    await page.getByRole('button', { name: '続ける' }).click();
    await page.locator('.banner', { hasText: '「続きから書く」に対応していない' }).waitFor();
  } finally {
    await app.close();
  }
});
