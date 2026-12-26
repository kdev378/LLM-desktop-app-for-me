import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import { configSchema, saveConfig } from '@akari/core';

/**
 * デスクトップを実際に起動して確かめるための道具。
 * - 偽の OpenAI 互換サーバ（送った文で振る舞いを変える）
 * - 置き場（AKARI_HOME）を一時フォルダにした起動
 *
 * Linux で画面が無いときは xvfb-run の下で動かす（testing.md）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(here, '../..');
const require = createRequire(import.meta.url);
const ELECTRON = require('electron') as unknown as string;

export type FakeServer = {
  url: string;
  requests: number;
  /** 最後に受け取った messages の role の並び。 */
  lastRoles: string[];
  /** 最後に受け取った Authorization ヘッダ。 */
  lastAuthorization: string | null;
  /** 最後に受け取った messages（送った形をそのまま）。 */
  lastMessages: Array<{ role: string; content: unknown }>;
  close: () => Promise<void>;
};

type Plan = { chunks: string[]; delayMs: number; reasoning?: string[] };

function planFor(userText: string, n: number, continuing: boolean): Plan {
  // 「続ける」: 途中までの応答が末尾に来る
  if (continuing) {
    if (userText.includes('RESTART')) {
      // 続きに対応していないサーバのふり（最初から書き直す）
      return { chunks: ['段落1の文。', '段落2の文。', '段落3の文。'], delayMs: 10 };
    }
    return { chunks: ['（続き）', '最後の段落です。'], delayMs: 10 };
  }
  if (userText.includes('COUNT')) return { chunks: [`答え${n}`], delayMs: 5 };
  if (userText.includes('SLOW')) {
    return {
      chunks: Array.from({ length: 400 }, (_, i) => `段落${i + 1}の文。`),
      delayMs: 50,
    };
  }
  if (userText.includes('XSS')) {
    return {
      chunks: [
        '危ない文字列の見本です。\n\n',
        '<script>window.__pwned = 1</script>\n\n',
        '文中の <img src="x" onerror="window.__pwned = 2"> も。\n\n',
        '[押すと危ないリンク](javascript:window.__pwned=3) と ',
        '[普通のリンク](https://example.com/page)\n\n',
        '![外の画像](https://example.com/track.png)\n\n',
        '```ts\nconst answer: number = 42; // 答え\n```\n',
      ],
      delayMs: 5,
    };
  }
  if (userText.includes('THINK')) {
    return { reasoning: ['まず考えます。', 'よし。'], chunks: ['考えた結果です。'], delayMs: 5 };
  }
  return { chunks: ['こんにちは。', '**Akari** です。', '\n\n- 一つ目\n- 二つ目\n'], delayMs: 10 };
}

export type FakeServerOptions = {
  /** 指定すると、この鍵が Bearer で来ないかぎり 401 を返す。 */
  apiKey?: string;
  /** /models が返すモデル。既定は fake-model だけ。 */
  models?: string[];
  /** 指定すると、最後に使った量（usage）を返す。 */
  usage?: { prompt: number; completion: number };
};

export async function startFakeServer(opts: FakeServerOptions = {}): Promise<FakeServer> {
  const state = {
    requests: 0,
    lastRoles: [] as string[],
    lastAuthorization: null as string | null,
    lastMessages: [] as Array<{ role: string; content: unknown }>,
  };
  const models = opts.models ?? ['fake-model'];
  const server = http.createServer((req, res) => {
    state.lastAuthorization = req.headers.authorization ?? null;
    if (opts.apiKey && req.headers.authorization !== `Bearer ${opts.apiKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model' })) }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      state.requests++;
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> };
        const last = [...parsed.messages].reverse().find((m) => m.role === 'user');
        state.lastRoles = parsed.messages.map((m) => m.role);
        state.lastMessages = parsed.messages;
        // 画像付きの発言は配列で来る。文字の部分で振る舞いを決める
        const lastText = Array.isArray(last?.content)
          ? (last.content as Array<{ type: string; text?: string }>)
              .map((p) => p.text ?? '')
              .join('')
          : String(last?.content ?? '');
        const plan = planFor(
          lastText,
          state.requests,
          parsed.messages.at(-1)?.role === 'assistant',
        );
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        let closed = false;
        res.on('close', () => (closed = true));
        const send = (delta: Record<string, unknown>, finish: string | null = null) =>
          res.write(
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
          );
        for (const r of plan.reasoning ?? []) {
          if (closed) return;
          send({ reasoning_content: r });
          await sleep(plan.delayMs);
        }
        for (const c of plan.chunks) {
          if (closed) return;
          send({ content: c });
          await sleep(plan.delayMs);
        }
        send({}, 'stop');
        if (opts.usage) {
          const { prompt, completion } = opts.usage;
          res.write(
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'fake-model', choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } })}\n\n`,
          );
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return state.requests;
    },
    get lastRoles() {
      return state.lastRoles;
    },
    get lastAuthorization() {
      return state.lastAuthorization;
    },
    get lastMessages() {
      return state.lastMessages;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function makeHome(
  endpoint: { baseUrl: string; defaultModel?: string; vision?: 'auto' | 'yes' | 'no' } | null,
) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-desktop-'));
  const config = configSchema.parse(
    endpoint
      ? {
          endpoints: [
            {
              id: 'ep_fake',
              name: '試験サーバ',
              baseUrl: endpoint.baseUrl,
              defaultModel: endpoint.defaultModel ?? null,
              timeoutMs: 5000,
              ...(endpoint.vision ? { capabilities: { vision: endpoint.vision } } : {}),
            },
          ],
          activeEndpointId: 'ep_fake',
        }
      : {},
  );
  await saveConfig(config, home);
  return home;
}

/**
 * 外のブラウザで開くリンク（shell.openExternal）を、試験では本当に開かないための xdg-open。
 * 本物を使うと、CI の機械ではブラウザが立ち上がったまま残り、試験のプロセスが終わらなくなった。
 * Linux の Electron は PATH の xdg-open を呼ぶので、何もしないものを先に置く。
 */
let opener: string | null = null;
async function noopOpener(): Promise<string> {
  if (opener) return opener;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-e2e-bin-'));
  await fs.writeFile(path.join(dir, 'xdg-open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  opener = dir;
  return dir;
}

export async function launch(
  home: string,
  extraEnv: Record<string, string> = {},
): Promise<{ app: ElectronApplication; page: Page }> {
  const args = [APP_DIR];
  // root で動かす試験の環境では、Chromium の OS 側の閉じ込めが使えない。
  // 画面側の閉じ込め（Node が無いこと・橋が細いこと）は、この指定に関係なく効いている
  if (process.getuid?.() === 0) args.unshift('--no-sandbox');
  const app = await _electron.launch({
    executablePath: ELECTRON,
    args,
    env: {
      ...process.env,
      PATH: `${await noopOpener()}${path.delimiter}${process.env.PATH ?? ''}`,
      ...extraEnv,
      AKARI_HOME: home,
    } as Record<string, string>,
    timeout: 30_000,
  });
  // 生成の始まった直後に閉じると、まれに Electron が終わらないことがある（試験の道具が
  // デバッガをつないだまま閉じたとき。止まったプロセスは CPU を使わず待っている）。
  // 原因が分かるまでは、15秒待って終わらなければ強制終了し、そのことを必ず出す（黙って隠さない）
  const close = app.close.bind(app);
  app.close = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>(
      (r) => (timer = setTimeout(() => r('timeout'), 15_000)),
    );
    const result = await Promise.race([close().then(() => 'closed' as const), timedOut]);
    clearTimeout(timer);
    if (result === 'timeout') {
      process.stderr.write(
        `[harness] 警告: Electron が閉じなかったため強制終了しました（AKARI_HOME=${home}）\n`,
      );
      app.process().kill('SIGKILL');
    }
  };
  const page = await app.firstWindow();
  await page.waitForSelector('.composer textarea');
  return { app, page };
}

export async function sendMessage(page: Page, text: string): Promise<void> {
  const box = page.locator('.composer textarea');
  await box.fill(text);
  await box.press('Enter');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export type RecordingProxy = { url: string; seen: string[]; close: () => Promise<void> };

/** 頼まれた接続先を記録するだけで、どこへもつながない代理（プロキシ）。外への通信を見張る。 */
export async function startRecordingProxy(): Promise<RecordingProxy> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? '');
    res.writeHead(403);
    res.end();
  });
  server.on('connect', (req, socket) => {
    seen.push(`CONNECT ${req.url ?? ''}`);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
