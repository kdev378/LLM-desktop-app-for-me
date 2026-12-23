import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { ConversationStore, configSchema, saveConfig } from '@akari/core';
import { launch, sleep } from './harness.ts';

/**
 * 作業の画面（エージェント実行。docs/spec/11-roadmap.md「P8 の設計」P8a）。
 * 道具を呼ぶ偽のサーバを相手に、承認・拒否・取り消し・再読み込み・全部自動の確認を試す。
 *
 * 偽のサーバの振る舞い（最後のメッセージで決める）:
 * - 道具の結果が最後 → 「結果を受け取りました。」で終わる
 * - 発言に WRITE → write_file で hello.txt を書こうとする
 * - 発言に CMD → run_command で echo を実行しようとする
 * - それ以外 → 「はい。」
 */

type AgentServer = {
  url: string;
  bodies: Array<{ messages: Array<{ role: string; content: unknown }> }>;
  close: () => Promise<void>;
};

async function startAgentServer(): Promise<AgentServer> {
  const bodies: AgentServer['bodies'] = [];
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const body = JSON.parse(raw) as AgentServer['bodies'][number];
      bodies.push(body);
      const last = body.messages.at(-1)!;
      const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );
      const toolCall = (name: string, args: Record<string, unknown>) => {
        calls++;
        chunk({ content: '道具を使います。' });
        chunk({
          tool_calls: [
            {
              index: 0,
              id: `call_${calls}`,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        });
        chunk({}, 'tool_calls');
      };
      if (last.role === 'tool') {
        chunk({ content: '結果を受け取りました。' });
        chunk({}, 'stop');
      } else if (text.includes('WRITE')) {
        toolCall('write_file', { path: 'hello.txt', content: 'こんにちは\n' });
      } else if (text.includes('CMD')) {
        toolCall('run_command', { command: 'echo akari-e2e-output' });
      } else {
        await sleep(5);
        chunk({ content: 'はい。' });
        chunk({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

async function setup(server: AgentServer) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-desktop-work-'));
  // 道具は標準の方式で渡す（判定をしない）。この試験環境では閉じ込めが使えないので切る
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
  const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'akari-work-folder-')));
  await fs.writeFile(path.join(work, 'README.md'), '# 試験\n');
  return { home, work };
}

test('作業: 承認して書き、再読み込みしても承認待ちが戻り、すべて元に戻せる', async () => {
  const server = await startAgentServer();
  const { home, work } = await setup(server);
  const { app, page } = await launch(home);
  try {
    await page.getByRole('button', { name: '＋ 新しい作業' }).click();
    await page.getByLabel('作業フォルダ').fill(work);
    await page.getByLabel('作業フォルダ').press('Enter');
    // 始める前に、どこで・どの権限で・閉じ込めはあるかを見せる
    await page.getByText('で、権限「承認する」で始めます。').waitFor();
    await page.getByText('閉じ込めなし（agent.sandbox.mode が off）').waitFor();
    await page.getByText('コマンドは閉じ込めずに実行されます。').waitFor();

    await page.getByLabel('やってほしいこと').fill('WRITE あいさつのファイルを作って');
    await page.getByRole('button', { name: /始める/ }).click();

    // 承認の枠に差分が出て、進行の表示は「承認待ち」
    const approval = page.getByRole('group', { name: '「write_file」の承認' });
    await approval.waitFor();
    await approval.locator('.diff-add', { hasText: '+こんにちは' }).waitFor();
    await page.getByText('承認待ち: 「write_file」を行ってよいか').waitFor();
    assert.equal(
      await page.locator('.waiting').count(),
      0,
      '承認待ちの間は動いている表示を出さない',
    );
    // サイドバーにも「承認待ち」
    await page.locator('.convitem', { hasText: '承認待ち' }).waitFor();

    // 画面を再読み込みしても、実行は止まらず、承認待ちが戻る
    await page.reload();
    await page.waitForSelector('.composer textarea');
    await page.locator('.convitem', { hasText: '承認待ち' }).click();
    await approval.waitFor();
    assert.equal(
      await fs.stat(path.join(work, 'hello.txt')).then(
        () => true,
        () => false,
      ),
      false,
      '許可する前には書かない',
    );

    await approval.getByRole('button', { name: '許可', exact: true }).click();
    const end = page.getByRole('region', { name: '実行の終わり' });
    await end.getByText('完了').waitFor();
    await end.getByText('この実行で変更したファイル（1）').waitFor();
    assert.equal(await fs.readFile(path.join(work, 'hello.txt'), 'utf8'), 'こんにちは\n');
    await page.getByText('許可しました').waitFor();
    await page.getByText('結果を受け取りました。').waitFor();

    // 差分を見てから、すべて元に戻す（確認あり）
    await end.getByRole('button', { name: '差分を見る' }).click();
    await end.locator('.diff-add', { hasText: '+こんにちは' }).waitFor();
    await end.getByRole('button', { name: 'すべて元に戻す…' }).click();
    await end.getByRole('button', { name: '元に戻す', exact: true }).click();
    await end.getByText('戻しました（1）').waitFor();
    await end.getByText('✓ hello.txt').waitFor();
    assert.equal(
      await fs.stat(path.join(work, 'hello.txt')).then(
        () => true,
        () => false,
      ),
      false,
      '作ったファイルは消えて、実行の前に戻る',
    );

    // 同じ作業に続けて指示できる（同じ会話の続き）
    await page.getByLabel('続けて指示する').fill('ありがとう');
    await page.getByLabel('続けて指示する').press('Enter');
    await page.locator('.run-end').nth(1).getByText('完了').waitFor();
    await page.getByText('はい。').waitFor();
    const lastBody = server.bodies.at(-1)!;
    assert.ok(
      lastBody.messages.some(
        (m) => m.role === 'user' && String(m.content).includes('WRITE あいさつ'),
      ),
      '続きには、前の実行のやり取りが入る',
    );

    // 保存は akari run と同じ（kind: agent の会話。作業フォルダつき）
    const files = await fs.readdir(path.join(home, 'conversations'));
    const header = JSON.parse(
      await fs.readFile(
        path.join(
          home,
          'conversations',
          files.find((f) => /^[0-9A-Z]+\.json$/.test(f))!,
        ),
        'utf8',
      ),
    ) as { kind: string; workspace: string; runs: unknown[] };
    assert.equal(header.kind, 'agent');
    assert.equal(header.workspace, work);
    assert.equal(header.runs.length, 2);
  } finally {
    await app.close();
    await server.close();
  }
});

test('作業: 拒否の理由はモデルへ渡り、ファイルは書かない。開き直すと保存から表示を作り直す', async () => {
  const server = await startAgentServer();
  const { home, work } = await setup(server);
  const { app, page } = await launch(home);
  try {
    await page.getByRole('button', { name: '＋ 新しい作業' }).click();
    await page.getByLabel('作業フォルダ').fill(work);
    await page.getByLabel('作業フォルダ').press('Enter');
    await page.getByText('で、権限「承認する」で始めます。').waitFor();
    await page.getByLabel('やってほしいこと').fill('WRITE でも断る');
    await page.getByRole('button', { name: /始める/ }).click();

    const approval = page.getByRole('group', { name: '「write_file」の承認' });
    await approval.getByRole('button', { name: '拒否して理由を書く…' }).click();
    await approval.getByLabel('拒否する理由').fill('いまは作らないでください');
    await approval.getByRole('button', { name: '拒否する' }).click();
    await page.getByRole('region', { name: '実行の終わり' }).waitFor();
    await page.getByText('拒否しました').waitFor();

    const toolMsg = server.bodies
      .flatMap((b) => b.messages)
      .find((m) => m.role === 'tool' && String(m.content).includes('いまは作らないでください'));
    assert.ok(toolMsg, '拒否の理由がモデルへ渡る');
    assert.equal(
      await fs.stat(path.join(work, 'hello.txt')).then(
        () => true,
        () => false,
      ),
      false,
    );

    // 別の画面へ移って開き直すと、保存した記録から表示する（承認のやり取りは出ない）
    await page.getByRole('button', { name: '新しい会話' }).click();
    await page.locator('.convitem', { hasText: work.split(path.sep).at(-1)! }).click();
    await page.getByText('保存した記録から表示しています。').waitFor();
    await page.locator('.bubble', { hasText: 'WRITE でも断る' }).waitFor();
    await page.locator('.tool', { hasText: 'write_file' }).waitFor();
  } finally {
    await app.close();
    await server.close();
  }
});

test('作業: 全部自動は確かめてから選べ、コマンドの出力が流れる。広すぎるフォルダは断る', async () => {
  const server = await startAgentServer();
  const { home, work } = await setup(server);
  const { app, page } = await launch(home);
  try {
    await page.getByRole('button', { name: '＋ 新しい作業' }).click();

    // ホームは作業フォルダにできない
    await page.getByLabel('作業フォルダ').fill(os.homedir());
    await page.getByLabel('作業フォルダ').press('Enter');
    await page.getByText('を作業フォルダにはできません').waitFor();
    assert.equal(await page.getByRole('button', { name: /始める/ }).isDisabled(), true);

    await page.getByLabel('作業フォルダ').fill(work);
    await page.getByLabel('作業フォルダ').press('Enter');
    await page.getByText('で、権限「承認する」で始めます。').waitFor();

    // 全部自動は、何が自動になるかを見せて確かめる。やめれば元のまま
    // 確かめるまで選ばれない（check では状態が変わらないため click）
    await page.getByLabel('全部自動').click();
    const confirm = page.getByRole('group', { name: '全部自動の確認' });
    await confirm.getByText('コマンドの実行').waitFor();
    await confirm.getByRole('button', { name: 'やめる' }).click();
    await page.getByText('で、権限「承認する」で始めます。').waitFor();
    await page.getByLabel('全部自動').click();
    await confirm.getByRole('button', { name: '全部自動にする' }).click();
    await page.getByText('で、権限「全部自動」で始めます。').waitFor();

    await page.getByLabel('やってほしいこと').fill('CMD 何か出して');
    await page.getByRole('button', { name: /始める/ }).click();
    const end = page.getByRole('region', { name: '実行の終わり' });
    await end.getByText('完了').waitFor();
    // たずねずに実行し、出力が見える
    assert.equal(await page.getByRole('group', { name: /の承認$/ }).count(), 0);
    await page.locator('.tool', { hasText: 'run_command' }).getByText(/出力/).click();
    await page.locator('.tool-output', { hasText: 'akari-e2e-output' }).waitFor();
    await page.getByText('権限: 全部自動').waitFor();
  } finally {
    await app.close();
    await server.close();
  }
});

test('作業: akari run で作った作業も一覧に出て、開いて続けられる', async () => {
  const server = await startAgentServer();
  const { home, work } = await setup(server);
  // CLI（akari run）と同じ保存: kind agent・作業フォルダつき・実行の印のあるメッセージ
  const conv = await new ConversationStore(home).create({
    kind: 'agent',
    workspace: work,
    settings: { endpointId: 'ep_fake', model: 'fake-model' },
  });
  await conv.runStarted({
    runId: '01CLIRUN000000000000000000',
    model: 'fake-model',
    endpointId: 'ep_fake',
  });
  const meta = { runId: '01CLIRUN000000000000000000' };
  await conv.append({
    role: 'user',
    content: [{ type: 'text', text: 'CLI から頼んだこと' }],
    meta,
  });
  await conv.append({
    role: 'assistant',
    content: [{ type: 'text', text: 'CLI での答えです。' }],
    meta,
  });
  await conv.runEnded('01CLIRUN000000000000000000', 'done');

  const { app, page } = await launch(home);
  try {
    await page.locator('.convitem', { hasText: 'CLI から頼んだこと' }).click();
    await page.getByText('CLI での答えです。').waitFor();
    await page.getByRole('region', { name: '実行の終わり' }).getByText('完了').waitFor();

    await page.getByLabel('続けて指示する').fill('続きをお願い');
    await page.getByLabel('続けて指示する').press('Enter');
    await page.locator('.run-end').nth(1).getByText('完了').waitFor();
    const last = server.bodies.at(-1)!;
    assert.ok(
      last.messages.some(
        (m) => m.role === 'assistant' && String(m.content).includes('CLI での答え'),
      ),
      'CLI の作業のやり取りが、続きに入る',
    );
  } finally {
    await app.close();
    await server.close();
  }
});
