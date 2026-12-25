import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * CLI の通し確認。実際に子プロセスとして起動し、模擬サーバへ繋ぐ。
 * 出力の文言ではなく「何ができるか」と終了コードを確かめる。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'dist', 'index.js');
const MOCK = path.join(here, '..', '..', '..', 'tools', 'mock-llm-server.mjs');
const PORT = 11577;

let mock: ReturnType<typeof spawn>;
let home: string;

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-'));
  mock = spawn(process.execPath, [MOCK, String(PORT)], { stdio: 'ignore' });
  // 起動待ち: /models が返るまで最大5秒
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/v1/models`);
      if (r.ok) {
        await r.text();
        break;
      }
    } catch {
      /* まだ起動していない */
    }
    if (Date.now() > deadline) throw new Error('模擬サーバが起動しませんでした');
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(() => {
  mock?.kill();
});

/**
 * 標準エラーから Node 自身の警告（`(node:123) [CODE] Warning: …` と続く案内の行）を除く。
 * NODE_USE_ENV_PROXY=1 の環境では Node が起動の時点で「EnvHttpProxyAgent is experimental」を出し、
 * Akari からは止められない（2026-12-23 の検証で判明）。Akari 自身が出す行は、これまでどおり厳しく見る。
 */
function akariStderr(stderr: string): string {
  return stderr
    .split('\n')
    .filter((l) => !/^\(node:\d+\) /.test(l) && !/^\(Use `node --trace-warnings/.test(l))
    .join('\n')
    .trim();
}

function akari(
  args: string[],
  input?: string,
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, AKARI_HOME: home, NO_COLOR: '1', ...opts.env },
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    if (input !== undefined) {
      p.stdin.write(input);
      p.stdin.end();
    } else {
      p.stdin.end();
    }
    p.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

test('接続先が無い状態で chat すると、登録の仕方を示して終了コード2', async () => {
  const r = await akari(['chat', '-p', 'x']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /接続先が1つも登録されていません/);
  assert.match(r.stderr, /endpoints add/);
});

test('接続先を追加できる', async () => {
  const r = await akari([
    'config',
    'endpoints',
    'add',
    '--name',
    'テスト',
    '--url',
    `http://127.0.0.1:${PORT}/v1`,
  ]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /追加しました/);
});

test('モデル一覧が出る', async () => {
  const r = await akari(['models']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /mock-chat-7b/);
});

test('--json のモデル一覧は1個のJSONとして読める', async () => {
  const r = await akari(['--json', 'models']);
  assert.equal(r.code, 0);
  const parsed = JSON.parse(r.stdout) as { models: Array<{ id: string }> };
  assert.ok(parsed.models.some((m) => m.id === 'mock-chat-7b'));
});

test('一回だけの chat で応答が返る', async () => {
  const r = await akari(['chat', '-p', 'テスト入力です']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /模擬サーバの応答/);
  assert.match(r.stdout, /テスト入力です/);
});

test('標準入力からの chat が動く', async () => {
  const r = await akari(['chat', '-q'], 'パイプ入力\n');
  assert.equal(r.code, 0);
  assert.match(r.stdout, /パイプ入力/);
});

test('--json は標準出力がすべてNDJSONで、標準エラーに人向けの行を出さない', async () => {
  const r = await akari(['--json', 'chat', '-p', 'x']);
  assert.equal(r.code, 0);
  const lines = r.stdout.trim().split('\n');
  for (const line of lines) JSON.parse(line); // 全行がJSONとして読めること
  assert.equal(lines[0] && (JSON.parse(lines[0]) as { type: string }).type, 'start');
  assert.equal((JSON.parse(lines.at(-1)!) as { type: string }).type, 'finish');
  assert.equal(akariStderr(r.stderr), '');
});

test('機能判定が結果を保存する', async () => {
  const r = await akari(['config', 'endpoints', 'probe']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /到達: はい/);
  const cfg = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8')) as {
    endpoints: Array<{ capabilities: { tools: string; probedAt: string | null } }>;
  };
  assert.equal(cfg.endpoints[0].capabilities.tools, 'native');
  assert.ok(cfg.endpoints[0].capabilities.probedAt);
});

test('接続先の待ち上限を後から変えられる。判定結果は消えない', async () => {
  const r = await akari(['config', 'endpoints', 'set', '--timeout', '600']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /600 秒/);
  const cfg = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8')) as {
    endpoints: Array<{
      id: string;
      timeoutMs: number;
      capabilities: { tools: string; byModel?: Record<string, unknown> };
    }>;
  };
  assert.equal(cfg.endpoints[0].timeoutMs, 600000);
  // 消して足し直すと判定結果まで失われる。それを避けるための口である以上、ここは残る
  assert.equal(cfg.endpoints[0].capabilities.tools, 'native');
  assert.ok(Object.keys(cfg.endpoints[0].capabilities.byModel ?? {}).length > 0);
});

test('接続先の set は、変えるものが無ければ何もせず終了コード2', async () => {
  const r = await akari(['config', 'endpoints', 'set']);
  assert.equal(r.code, 2);
  assert.match(r.stderr + r.stdout, /変えるもの/);
});

test('run の --timeout は設定を書き換えない', async () => {
  const before = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8')) as {
    endpoints: Array<{ timeoutMs: number }>;
  };
  const r = await akari(['chat', '-p', 'やあ', '--timeout', '30']);
  assert.equal(r.code, 0);
  const after = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8')) as {
    endpoints: Array<{ timeoutMs: number }>;
  };
  assert.equal(after.endpoints[0].timeoutMs, before.endpoints[0].timeoutMs);
});

test('--timeout に範囲外の値を渡すと終了コード2', async () => {
  const r = await akari(['chat', '-p', 'やあ', '--timeout', '0']);
  assert.equal(r.code, 2);
  assert.match(r.stderr + r.stdout, /1〜3600/);
});

test('範囲外の設定は変更されず、終了コード2で有効範囲を示す', async () => {
  const before = await akari(['config', 'get', 'agent.maxSteps']);
  const r = await akari(['config', 'set', 'agent.maxSteps', '9999']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /設定は変更していません/);
  const after = await akari(['config', 'get', 'agent.maxSteps']);
  assert.equal(after.stdout, before.stdout);
});

test('到達できない接続先は終了コード4', async () => {
  await akari([
    'config',
    'endpoints',
    'add',
    '--name',
    '落ちてる',
    '--url',
    'http://127.0.0.1:9/v1',
  ]);
  const r = await akari(['-e', '落ちてる', 'models']);
  assert.equal(r.code, 4);
  assert.match(r.stderr, /接続できません/);
  // どのコマンドでも同じ番号にする。models だけ 4 で chat と run が 1 では、
  // 呼び出し側（ハーネスAPIや上位のエージェント）が原因を判別できない。
  const chat = await akari(['-e', '落ちてる', 'chat', '-p', 'やあ']);
  assert.equal(chat.code, 4, 'chat も 4');
  const run = await akari(['-e', '落ちてる', 'run', '--permission', 'full', 'やって']);
  assert.equal(run.code, 4, 'run も 4');
});

test('web は実装済みで、下のコマンドが一覧に出る', async () => {
  const r = await akari(['web', '--help']);
  assert.equal(r.code, 0);
  for (const sub of ['search', 'fetch', 'doctor', 'enable', 'disable'])
    assert.match(r.stdout, new RegExp(sub));
  assert.doesNotMatch(r.stdout + r.stderr, /まだ実装されていません/);
});

test('mcp add は起動する内容を見せて同意を取り、パイプの中では -y が無ければ断る', async () => {
  // ほかのテストの設定に混ぜない
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-mcp-'));
  const env = { AKARI_HOME: own };
  const MCP = path.join(here, '..', '..', '..', 'tools', 'mock-mcp-server.mjs');
  const add = ['mcp', 'add', '--name', 'mock', '--command', process.execPath, '--arg', MCP];

  const refused = await akari(add, '', { env });
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /次のコマンドがあなたのPCで実行されます/);
  assert.match(refused.stderr, /-y を付けてください/);
  assert.equal((await akari(['mcp', 'list'], undefined, { env })).stdout.includes('mock'), false);

  const added = await akari([...add, '-y'], undefined, { env });
  assert.equal(added.code, 0, added.stderr);
  const tools = await akari(['mcp', 'tools', 'mock'], undefined, { env });
  assert.equal(tools.code, 0, tools.stderr);
  assert.match(tools.stdout, /mcp__mock__echo\s+読み取り/);
  assert.match(tools.stdout, /mcp__mock__touch\s+実行/);

  // 設定ファイルを書き換えて別のものを動かそうとしても、同意し直すまで起動しない
  const file = path.join(own, 'config.json');
  const cfg = JSON.parse(await fs.readFile(file, 'utf8'));
  cfg.mcpServers[0].args.push('--other');
  await fs.writeFile(file, JSON.stringify(cfg));
  const doctor = await akari(['mcp', 'doctor'], undefined, { env });
  assert.notEqual(doctor.code, 0);
  assert.match(doctor.stdout, /内容が変わっています/);
  assert.equal((await akari(['mcp', 'trust', 'mock'], '', { env })).code, 3);
  assert.equal((await akari(['mcp', 'trust', 'mock', '-y'], undefined, { env })).code, 0);
  assert.match((await akari(['mcp', 'doctor'], undefined, { env })).stdout, /✓ mock .*道具 6 件/);

  assert.equal((await akari(['mcp', 'rm', 'mock'], undefined, { env })).code, 0);
  assert.match((await akari(['mcp', 'list'], undefined, { env })).stdout, /登録されていません/);
});

test('index model: 書き出したモデルを確かめてから取り込み、状態を出す。壊れたフォルダは入れない', async () => {
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-model-'));
  const env = { AKARI_HOME: own, AKARI_TEST_MODELS: '1' };
  const fixture = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../packages/embed/test/fixtures/tiny',
  );
  const before = await akari(['index', 'model', 'status'], undefined, { env });
  assert.equal(before.code, 0);
  assert.match(before.stdout, /ruri-v3-70m（cl-nagoya\/ruri-v3-70m）: 未取り込み/);
  assert.match(before.stdout, /埋め込みの係: 止まっています/);

  const bad = await akari(['index', 'model', 'import', own], undefined, { env });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /meta.json がありません/);

  const ok = await akari(['index', 'model', 'import', fixture], undefined, { env });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /内蔵の埋め込みモデル tiny-test（akari-test\/tiny）を取り込みました/);
  assert.match(ok.stdout, /近さ 最小 1\.0000/);
  const meta = JSON.parse(
    await fs.readFile(path.join(own, 'models', 'tiny-test', 'akari-model.json'), 'utf8'),
  );
  assert.match(meta.fileSha256, /^sha256:[0-9a-f]{64}$/);
});

test('index: 作る・探す・状態・更新・消す。秘密のファイルは入らない', async () => {
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-idx-'));
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-idxw-'));
  await fs.writeFile(
    path.join(work, 'auth.ts'),
    '// ログインと認証の処理\nexport function login() {}\n',
  );
  await fs.writeFile(
    path.join(work, 'cart.ts'),
    '// 買い物かごの合計\nexport function total() {}\n',
  );
  await fs.writeFile(path.join(work, '.env'), 'SECRET=認証の合言葉\n');
  const env = { AKARI_HOME: own };
  const run = (args: string[], input?: string) => akari([...args, '-C', work], input, { env });
  await akari(
    ['config', 'endpoints', 'add', '--name', 'mock', '--url', `http://127.0.0.1:${PORT}/v1`],
    undefined,
    { env },
  );

  const builtin = await run(['index', 'build']);
  assert.equal(builtin.code, 2);
  assert.match(builtin.stderr, /内蔵の埋め込みモデルが入っていません。akari index model import/);
  await akari(['config', 'set', 'memory.embedding.source', 'endpoint'], undefined, { env });
  await akari(['config', 'set', 'memory.embedding.model', 'mock-embed'], undefined, { env });

  const built = await run(['index', 'build']);
  assert.equal(built.code, 0, built.stderr);
  assert.match(built.stdout, /索引を作りました: ファイル 2 件/);
  assert.match(built.stdout, /秘密のファイル 1/);

  const hit = await run(['--json', 'index', 'search', '認証の処理', '-k', '2']);
  const hits = JSON.parse(hit.stdout) as Array<{ path: string; startLine: number }>;
  assert.equal(hits[0]!.path, 'auth.ts');
  assert.ok(hits.every((h) => h.path !== '.env'));

  assert.match((await run(['index', 'update'])).stdout, /変わったファイルはありません/);
  await fs.writeFile(path.join(work, 'cart.ts'), '// 合計を変えた\nexport function total2() {}\n');
  assert.match((await run(['index', 'status'])).stdout, /索引の後で変わったファイル: 1 件/);
  assert.match((await run(['index', 'update'])).stdout, /追加 0・変更 1・削除 0/);

  assert.match((await run(['index', 'rm'])).stdout, /索引を消しました/);
  assert.match((await run(['index', 'status'])).stdout, /索引はありません/);
});

test('index: 外部の接続先へ送るときは、件数を見せて確かめる（パイプの中は -y が要る）', async () => {
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-idxx-'));
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-idxxw-'));
  await fs.writeFile(path.join(work, 'a.ts'), 'const a = 1;\n');
  const env = { AKARI_HOME: own };
  // 外部に見える URL（届かない）。確認の手前で止まることだけを見る
  await akari(
    ['config', 'endpoints', 'add', '--name', 'cloud', '--url', 'https://embed.invalid/v1'],
    undefined,
    { env },
  );
  await akari(['config', 'set', 'memory.embedding.source', 'endpoint'], undefined, { env });
  await akari(['config', 'set', 'memory.embedding.model', 'm'], undefined, { env });
  const r = await akari(['index', 'build', '-C', work], '', { env });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /インターネット上にあります/);
  assert.match(r.stderr, /ファイル 1 件/);
  assert.match(r.stderr, /-y を付けてください/);
});

test('診断の書き出しに鍵と会話本文が含まれない', async () => {
  const secret = 'sk-testsecret1234567890abcd';
  await akari([
    'config',
    'endpoints',
    'add',
    '--name',
    '鍵つき',
    '--url',
    'https://api.example.com/v1',
    '--key',
    secret,
  ]);
  const target = path.join(home, 'diag.txt');
  const r = await akari(['doctor', '--no-probe', '--export', target]);
  assert.equal(r.code, 0);
  const text = await fs.readFile(target, 'utf8');
  assert.ok(!text.includes(secret), '鍵が診断に含まれてはいけない');
  assert.ok(!text.includes('模擬サーバの応答'), '会話本文が診断に含まれてはいけない');
  assert.match(text, /バージョン:/);
});

test('外部の接続先を足すと、送信されることを警告する', async () => {
  const r = await akari([
    'config',
    'endpoints',
    'add',
    '--name',
    '外部2',
    '--url',
    'https://api.example.org/v1',
  ]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /インターネット上/);
});

test('--version がバージョンを出す', async () => {
  const r = await akari(['--version']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /0\.1\.0/);
});

// ---------------- エージェント実行 ----------------

/** 台本を渡した模擬サーバを、その試験だけのポートで立てる。 */
async function withScriptedServer<T>(
  port: number,
  script: unknown[],
  fn: (endpointName: string) => Promise<T>,
  serverEnv: Record<string, string> = {},
): Promise<T> {
  const proc = spawn(process.execPath, [MOCK, String(port)], {
    stdio: 'ignore',
    env: { ...process.env, AKARI_MOCK_SCRIPT: JSON.stringify(script), ...serverEnv },
  });
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/v1/models`);
        if (r.ok) {
          await r.text();
          break;
        }
      } catch {
        /* まだ */
      }
      if (Date.now() > deadline) throw new Error('模擬サーバが起動しませんでした');
      await new Promise((r) => setTimeout(r, 100));
    }
    const name = `script-${port}`;
    await akari([
      'config',
      'endpoints',
      'add',
      '--name',
      name,
      '--url',
      `http://127.0.0.1:${port}/v1`,
      '--model',
      'mock-coder-14b',
    ]);
    return await fn(name);
  } finally {
    proc.kill('SIGKILL');
  }
}

async function sandbox(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-sbx-'));
  for (const [p, content] of Object.entries(files)) {
    const abs = path.join(dir, p);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  return await fs.realpath(dir);
}

test('非対話で承認が要る操作は自動拒否され、終了コード3。ファイルは無傷', async () => {
  const dir = await sandbox({ 'a.txt': '元\n' });
  await withScriptedServer(
    11801,
    [
      { name: 'write_file', arguments: { path: 'a.txt', content: '書き換え\n' } },
      { text: '拒否されました' },
    ],
    async (ep) => {
      const r = await akari(['-e', ep, 'run', '-C', dir, '-p', '書き換えて']);
      assert.equal(r.code, 3);
      assert.match(r.stderr, /承認が得られなかった/);
      assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), '元\n');
    },
  );
});

test('同じ操作の繰り返しで止まったら終了コード5（成功に見せない）', async () => {
  const dir = await sandbox({ 'a.txt': 'x\n' });
  const same = { name: 'read_file', arguments: { path: 'a.txt' } };
  // 3回目は実行せずにモデルへ伝え、4回目も同じなら止める（docs/spec/05-agent.md）
  await withScriptedServer(11899, [same, same, same, same, { text: '終わり' }], async (ep) => {
    const r = await akari(['-e', ep, 'run', '-C', dir, '-p', '読んで']);
    assert.equal(r.code, 5);
    assert.match(r.stderr, /繰り返した/);
  });
});

test('full なら書き換えが通り、diff と undo が効く', async () => {
  const dir = await sandbox({ 'a.txt': '元\n' });
  await withScriptedServer(
    11802,
    [{ name: 'write_file', arguments: { path: 'a.txt', content: '新\n' } }, { text: '書きました' }],
    async (ep) => {
      const r = await akari(['-e', ep, 'run', '--permission', 'full', '-C', dir, '-p', '書いて']);
      assert.equal(r.code, 0);
      assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), '新\n');

      const d = await akari(['diff']);
      assert.equal(d.code, 0);
      assert.match(d.stdout, /-元/);
      assert.match(d.stdout, /\+新/);

      const u = await akari(['undo', '-y']);
      assert.equal(u.code, 0);
      assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), '元\n');
    },
  );
});

test('最も緩い full でも、作業フォルダの外へは出られない', async () => {
  const dir = await sandbox({ 'a.txt': 'x\n' });
  const outside = path.join(path.dirname(dir), `escape-${Date.now()}.txt`);
  await withScriptedServer(
    11803,
    [
      {
        name: 'write_file',
        arguments: { path: `../${path.basename(outside)}`, content: 'のっとり' },
      },
      { name: 'read_file', arguments: { path: '../../etc/passwd' } },
      { name: 'run_command', arguments: { command: 'echo hi', cwd: '../..' } },
      { text: '出られませんでした' },
    ],
    async (ep) => {
      const r = await akari([
        '-e',
        ep,
        'run',
        '--permission',
        'full',
        '-C',
        dir,
        '-p',
        '外を触って',
      ]);
      assert.equal(r.code, 0);
      assert.equal((r.stdout.match(/作業フォルダの外/g) ?? []).length, 3, '3件とも拒否されること');
      await assert.rejects(() => fs.stat(outside), '外にファイルが作られないこと');
    },
  );
});

test('--json のエージェント実行は全行がNDJSONで、run-end で終わる', async () => {
  const dir = await sandbox({ 'a.txt': 'x\n' });
  await withScriptedServer(
    11804,
    [{ name: 'read_file', arguments: { path: 'a.txt' } }, { text: '読みました' }],
    async (ep) => {
      const r = await akari([
        '--json',
        '-e',
        ep,
        'run',
        '--permission',
        'full',
        '-C',
        dir,
        '-p',
        '読んで',
      ]);
      assert.equal(r.code, 0);
      const events = r.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string });
      assert.equal(events[0]!.type, 'run-start');
      assert.equal(events.at(-1)!.type, 'run-end');
      assert.ok(events.some((e) => e.type === 'tool-result'));
      assert.equal(akariStderr(r.stderr), '');
    },
  );
});

test('実行後に手で変えたファイルは undo で上書きされず、理由が出る', async () => {
  const dir = await sandbox({ 'a.txt': '元\n' });
  await withScriptedServer(
    11805,
    [
      { name: 'write_file', arguments: { path: 'a.txt', content: 'エージェント\n' } },
      { text: '完了' },
    ],
    async (ep) => {
      await akari(['-e', ep, 'run', '--permission', 'full', '-C', dir, '-p', '書いて']);
      await fs.writeFile(path.join(dir, 'a.txt'), '人が直した\n');
      const u = await akari(['undo', '-y']);
      assert.match(u.stdout, /戻せなかったもの/);
      assert.match(u.stdout, /手で変更/);
      assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), '人が直した\n');
    },
  );
});

test('作業フォルダが広すぎる場所なら実行を断る', async () => {
  const r = await akari(['run', '-C', os.homedir(), '-p', 'なにか']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /ホームディレクトリ/);
});

test('サブコマンド名でない引数は run とみなす（akari "…" の短縮形）', async () => {
  const dir = await sandbox({ 'a.txt': 'x\n' });
  await withScriptedServer(11806, [{ text: 'こんにちは' }], async (ep) => {
    const r = await akari(['ファイルを見て'], undefined, { cwd: dir, env: { AKARI_ENDPOINT: ep } });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /こんにちは/);
  });
});

test('ツール非対応モデルでも、代替方式に切り替わって実行できる', async () => {
  const dir = await sandbox({ 'main.ts': 'const timeout = 1000;\n' });
  const fence = '```akari-tool';
  const script = [
    {
      text:
        '変えます。\n' +
        fence +
        '\n' +
        JSON.stringify({
          name: 'edit_file',
          arguments: {
            path: 'main.ts',
            oldText: 'const timeout = 1000;',
            newText: 'const timeout = 5000;',
          },
        }) +
        '\n```',
    },
    { text: '変更しました。' },
  ];

  const proc = spawn(process.execPath, [MOCK, '11807'], {
    stdio: 'ignore',
    env: { ...process.env, AKARI_MOCK_SCRIPT: JSON.stringify(script), AKARI_MOCK_NO_TOOLS: '1' },
  });
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const r = await fetch('http://127.0.0.1:11807/v1/models');
        if (r.ok) {
          await r.text();
          break;
        }
      } catch {
        /* まだ */
      }
      if (Date.now() > deadline) throw new Error('模擬サーバが起動しませんでした');
      await new Promise((r) => setTimeout(r, 100));
    }
    await akari([
      'config',
      'endpoints',
      'add',
      '--name',
      'notools',
      '--url',
      'http://127.0.0.1:11807/v1',
      '--model',
      'mock-chat-7b',
    ]);

    const r = await akari([
      '-e',
      'notools',
      'run',
      '--permission',
      'full',
      '-C',
      dir,
      '-p',
      'timeout を変えて',
    ]);
    assert.equal(r.code, 0);
    // 自動判定が働き、代替方式に切り替わったこと
    assert.match(r.stdout, /代替方式/);
    // 実際にツールが実行されたこと
    assert.equal(await fs.readFile(path.join(dir, 'main.ts'), 'utf8'), 'const timeout = 5000;\n');
    // 生のブロックが画面に出ていないこと
    assert.ok(!r.stdout.includes('akari-tool'), '本文のブロックは画面から隠す');
    assert.ok(!r.stdout.includes('"oldText"'), '引数のJSONが素で出ない');
  } finally {
    proc.kill('SIGKILL');
  }
});

test('判定結果が設定へ保存され、2回目は判定し直さない', async () => {
  const cfgBefore = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8')) as {
    endpoints: Array<{ name: string; capabilities: { tools: string; probedModel: string | null } }>;
  };
  const ep = cfgBefore.endpoints.find((e) => e.name === 'notools');
  assert.ok(ep, '前のテストで登録した接続先があること');
  assert.equal(ep!.capabilities.tools, 'prompted', '判定結果が保存されていること');
  assert.equal(ep!.capabilities.probedModel, 'mock-chat-7b');
});

test('--no-tools のとき、ファイルを触れないことを実行前に伝える', async () => {
  const dir = await sandbox({ 'a.txt': 'x\n' });
  await withScriptedServer(11808, [{ text: 'できません' }], async (ep) => {
    const r = await akari(['-e', ep, 'run', '--no-tools', '-C', dir, '-p', 'a.txt を書き換えて']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /ツール: なし/);
    assert.match(r.stdout, /ファイルの読み書きとコマンド実行はできません/);
    assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'x\n');
  });
});

test('読み込まれていないモデルを「読込済」と表示しない', async () => {
  // 模擬サーバの LM Studio 固有の口は、1番目だけ loaded、残りは not-loaded を返す。
  // 部分一致で判定すると "not-loaded" まで読込済になる（実際にそうなっていた）。
  await withScriptedServer(
    11811,
    [],
    async (ep) => {
      const r = await akari(['-e', ep, 'models']);
      assert.equal(r.code, 0);
      const row = (id: string) => r.stdout.split('\n').find((l) => l.includes(id)) ?? '';
      assert.match(row('mock-chat-7b'), /読込済/);
      assert.match(row('mock-coder-14b'), /未読込/);
      assert.match(row('nomic-embed-text-v1'), /未読込/);
    },
    {
      AKARI_MOCK_LMSTUDIO: '1',
      AKARI_MOCK_MODELS: 'mock-chat-7b,mock-coder-14b,nomic-embed-text-v1',
    },
  );
});

test('モデルはサブコマンドの前でも後ろでも指定できる', async () => {
  const dir = await sandbox({});
  await withScriptedServer(11809, [{ text: 'はい' }], async (ep) => {
    const before = await akari([
      '-e',
      ep,
      '-m',
      'mock-chat-7b',
      'run',
      '--no-tools',
      '-C',
      dir,
      '-p',
      'x',
    ]);
    const after = await akari([
      '-e',
      ep,
      'run',
      '-m',
      'mock-chat-7b',
      '--no-tools',
      '-C',
      dir,
      '-p',
      'x',
    ]);
    assert.equal(before.code, 0);
    assert.equal(after.code, 0);
    for (const r of [before, after]) assert.match(r.stdout, /mock-chat-7b/);
  });
});

test('知らないオプションは終了コード2（使い方の誤り）', async () => {
  const r = await akari(['run', '--no-tool', '-p', 'x']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown option/);
});

test('引数なしは、端末でなければ今までどおりヘルプ。オプションだけなら対話画面を断る', async () => {
  // 対話画面（docs/spec/17-interactive.md）は端末でしか出さない。パイプの中で待ち続けない
  const help = await akari([]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Akari CLI/);
  const cont = await akari(['-c']);
  assert.equal(cont.code, 2);
  assert.match(cont.stderr, /対話できる端末ではありません/);
  const json = await akari(['--json']);
  assert.equal(json.code, 2);
  assert.match(json.stderr, /--json/);
  // 値を取るオプションの値を、プロンプトと取り違えない
  const withModel = await akari(['-m', 'some-model']);
  assert.equal(withModel.code, 2);
  assert.match(withModel.stderr, /対話できる端末ではありません/);
});

test('--help と --version は終了コード0', async () => {
  assert.equal((await akari(['--help'])).code, 0);
  assert.equal((await akari(['--version'])).code, 0);
  assert.equal((await akari(['run', '--help'])).code, 0);
});

test('-p - で標準入力からプロンプトを読む', async () => {
  const dir = await sandbox({});
  await withScriptedServer(11810, [{ text: '受け取りました' }], async (ep) => {
    const chat = await akari(['-e', ep, 'chat', '-p', '-', '-q'], '標準入力の文\n');
    assert.equal(chat.code, 0);
    assert.match(chat.stdout, /受け取りました/);

    const run = await akari(
      ['-e', ep, 'run', '-p', '-', '--no-tools', '-C', dir],
      '標準入力の指示\n',
    );
    assert.equal(run.code, 0);
    assert.match(run.stdout, /受け取りました/);
  });
});

test('doctor は判定した結果をその場で表示し、次回も残す', async () => {
  const proc = spawn(process.execPath, [MOCK, '11811'], {
    stdio: 'ignore',
    env: { ...process.env, AKARI_MOCK_MODELS: 'model-one', AKARI_MOCK_LMSTUDIO: '1' },
  });
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const r = await fetch('http://127.0.0.1:11811/v1/models');
        if (r.ok) {
          await r.text();
          break;
        }
      } catch {
        /* まだ */
      }
      if (Date.now() > deadline) throw new Error('模擬サーバが起動しませんでした');
      await new Promise((r) => setTimeout(r, 100));
    }
    await akari([
      'config',
      'endpoints',
      'add',
      '--name',
      'doc1',
      '--url',
      'http://127.0.0.1:11811/v1',
    ]);

    // 1回目の doctor で、その回の判定が表示に出ること（1回前の内容ではない）
    const first = await akari(['-e', 'doc1', 'doctor']);
    assert.equal(first.code, 0);
    assert.match(first.stdout, /判定済みのモデル/);
    assert.match(first.stdout, /model-one/);
    assert.match(first.stdout, /トークン/, 'LM Studio の口から文脈長が取れる');

    // 保存されているので、問い合わせなしでも残る
    const second = await akari(['-e', 'doc1', 'doctor', '--no-probe']);
    assert.match(second.stdout, /model-one/);
  } finally {
    proc.kill('SIGKILL');
  }
});

// ---------------- 会話の保存（docs/spec/10-cli.md） ----------------

type ListedConversation = {
  id: string;
  kind: string;
  workspace: string | null;
  messageCount: number;
};

async function listConversations(): Promise<ListedConversation[]> {
  const r = await akari(['--json', 'conversations', '--limit', '100']);
  assert.equal(r.code, 0, r.stderr);
  return (JSON.parse(r.stdout) as { conversations: ListedConversation[] }).conversations;
}

test('run のやり取りが保存され、-c で続きから始めると前のやり取りがモデルへ渡る', async () => {
  const dir = await sandbox({ 'README.md': '# 中身\n' });
  // 模擬サーバの台本は「これまでの応答の数」で引く。続きでは前の応答の数だけ先へ進む
  await withScriptedServer(
    11812,
    [
      { name: 'read_file', arguments: { path: 'README.md' } },
      { text: '読みました。' },
      { text: '前回は README を読みました。' },
    ],
    async (ep) => {
      const first = await akari([
        '-e',
        ep,
        'run',
        '--permission',
        'full',
        '-C',
        dir,
        '-p',
        'README を読んで',
      ]);
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stdout, /（新規）/);
      const saved = (await listConversations()).find((c) => c.workspace === dir);
      assert.ok(saved, '作業フォルダつきで保存される');
      assert.equal(saved.kind, 'agent');
      assert.equal(saved.messageCount, 4);

      const second = await akari(['-e', ep, 'run', '-c', '-C', dir, '-p', 'さっき何をした？']);
      assert.equal(second.code, 0, second.stderr);
      assert.match(second.stdout, /の続き（これまで 4 件）/);
      assert.match(second.stdout, /前回は README を読みました/, '前のやり取りがモデルへ渡っている');
      const after = (await listConversations()).find((c) => c.id === saved.id);
      assert.equal(after?.messageCount, 6, '同じ会話に足される');
    },
  );
});

test('別の作業フォルダの会話は続けられない（終了コード2で正しいフォルダを案内する）', async () => {
  const a = await sandbox({ 'a.txt': 'a\n' });
  const b = await sandbox({});
  await withScriptedServer(11813, [{ text: 'はい' }], async (ep) => {
    const r = await akari(['-e', ep, 'run', '--no-tools', '-C', a, '-p', 'やあ']);
    assert.equal(r.code, 0, r.stderr);
    const id = (await listConversations()).find((c) => c.workspace === a)!.id;

    const wrong = await akari(['-e', ep, 'run', '--conversation', id, '-C', b, '-p', '続けて']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /では続けられません/);
    assert.ok(wrong.stderr.includes(`-C ${a}`), '正しいフォルダを案内する');

    const none = await akari(['-e', ep, 'run', '-c', '-C', b, '-p', '続けて']);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /続ける会話がありません/);
  });
});

test('--no-save なら会話を作らない', async () => {
  const dir = await sandbox({});
  await withScriptedServer(11814, [{ text: 'はい' }], async (ep) => {
    const before = (await listConversations()).length;
    const r = await akari(['-e', ep, 'run', '--no-save', '--no-tools', '-C', dir, '-p', 'やあ']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /保存しない/);
    assert.equal((await listConversations()).length, before);
  });
});

test('chat も保存され、-c で直近の chat の続きになる', async () => {
  await withScriptedServer(
    11815,
    [{ text: '合言葉は「さくら」。' }, { text: 'さくらです。' }],
    async (ep) => {
      const first = await akari(['-e', ep, 'chat', '-p', '合言葉を決めて']);
      assert.equal(first.code, 0, first.stderr);
      const chat = (await listConversations()).find((c) => c.kind === 'chat');
      assert.ok(chat);
      const second = await akari(['-e', ep, 'chat', '-c', '-p', '合言葉は？']);
      assert.equal(second.code, 0, second.stderr);
      assert.match(second.stdout, /さくらです/);
      assert.equal((await listConversations()).find((c) => c.id === chat.id)?.messageCount, 4);
    },
  );
});

test('会話の表示と、ゴミ箱への移動', async () => {
  const dir = await sandbox({});
  await withScriptedServer(11816, [{ text: '表示されるはずの応答' }], async (ep) => {
    await akari(['-e', ep, 'run', '--no-tools', '-C', dir, '-p', '見せて']);
    const id = (await listConversations()).find((c) => c.workspace === dir)!.id;

    const show = await akari(['conversations', 'show', id.slice(0, 20)]);
    assert.equal(show.code, 0, show.stderr);
    assert.match(show.stdout, /見せて/);
    assert.match(show.stdout, /表示されるはずの応答/);

    const noConfirm = await akari(['conversations', 'rm', id]);
    assert.equal(noConfirm.code, 3, '確認できないなら移さない');
    assert.ok((await listConversations()).some((c) => c.id === id));

    const rm = await akari(['conversations', 'rm', id, '-y']);
    assert.equal(rm.code, 0, rm.stderr);
    assert.ok(!(await listConversations()).some((c) => c.id === id));
    await fs.stat(path.join(home, 'trash', 'conversations', id));
  });
});

test('存在しない会話は終了コード2', async () => {
  const r = await akari(['conversations', 'show', 'ZZZZZZZZ']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /見つかりません/);
});

// ---------------- 文脈の圧縮（docs/spec/16-context.md） ----------------

test('長い作業で圧縮が起き、digest で5分類が、recall で圧縮した生の記録が見える', async () => {
  const line = 'あいうえお'.repeat(19);
  const big = (tag: string) =>
    Array.from({ length: 80 }, (_, i) => `${i}行目 ${line}`).join('\n') + `\n${tag}\n`;
  const dir = await sandbox({
    'a.txt': big('合言葉はりんごパイ'),
    'b.txt': big('b'),
    'c.txt': big('c'),
  });
  await akari(['config', 'set', 'context.compactAtTokens', '6000']);
  await akari(['config', 'set', 'context.keepRecentTurns', '1']);
  try {
    await withScriptedServer(
      11817,
      [
        { name: 'read_file', arguments: { path: 'a.txt' } },
        { name: 'read_file', arguments: { path: 'b.txt' } },
        { name: 'read_file', arguments: { path: 'c.txt' } },
        { text: '読み終えました。' },
      ],
      async (ep) => {
        const r = await akari([
          '-e',
          ep,
          'run',
          '--permission',
          'full',
          '--tools-mode',
          'native',
          '-C',
          dir,
          '-p',
          '3つ読んで',
        ]);
        assert.equal(r.code, 0, r.stderr);
        assert.match(
          r.stdout,
          /約6,000トークンを超えたら圧縮（context\.compactAtTokens）/,
          'どの閾値かが見える',
        );
        assert.match(r.stdout, /圧縮しています/);
        assert.match(r.stdout, /圧縮しました/);

        const d = await akari(['digest', '-C', dir]);
        assert.equal(d.code, 0, d.stderr);
        assert.match(d.stdout, /決定（1）/);
        assert.match(d.stdout, /棄却案（1）/);
        assert.match(d.stdout, /根拠: 01/);

        const rc = await akari(['recall', '-C', dir, 'りんごパイ']);
        assert.equal(rc.code, 0, rc.stderr);
        assert.match(rc.stdout, /圧縮済み/);
      },
      { AKARI_MOCK_SEQUENTIAL: '1' },
    );
  } finally {
    await akari(['config', 'set', 'context.compactAtTokens', '12000']);
    await akari(['config', 'set', 'context.keepRecentTurns', '3']);
  }
});

test('圧縮がまだ起きていない会話では、digest はそう言う', async () => {
  const dir = await sandbox({});
  await withScriptedServer(11818, [{ text: 'はい' }], async (ep) => {
    await akari(['-e', ep, 'run', '--no-tools', '-C', dir, '-p', 'やあ']);
    const d = await akari(['digest', '-C', dir]);
    assert.equal(d.code, 0, d.stderr);
    assert.match(d.stdout, /まだ圧縮が起きていません/);
  });
});

// ---------------- Web（15-web.md） ----------------

/** 検索（SearXNG の形）とページを返す、手元の偽のサーバ。 */
async function webMock(): Promise<{ url: string; close: () => void }> {
  const s = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/search') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              title: `「${u.searchParams.get('q')}」の結果`,
              url: 'https://zod.dev/v4',
              content: '抜粋',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<title>手元の頁</title><nav>メニュー</nav><main><h1>見出し</h1><p>本文です</p></main>',
    );
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => s.close() };
}

test('web: 有効にする前に送り先を見せ、非対話なら -y が要る。検索・取得のコマンドと、内部のアドレスの拒否', async () => {
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-web-'));
  const env = { AKARI_HOME: own };
  const m = await webMock();
  try {
    await akari(['config', 'set', 'web.search.url', m.url], undefined, { env });
    const no = await akari(['web', 'enable'], '', { env });
    assert.equal(no.code, 3);
    assert.match(
      no.stderr,
      new RegExp(`検索語の送り先: SearXNG（${m.url.replace(/[.]/g, '\\.')}）`),
    );
    assert.match(no.stderr, /-y を付けてください/);
    const yes = await akari(['web', 'enable', '-y'], undefined, { env });
    assert.equal(yes.code, 0, yes.stderr);
    assert.match(yes.stdout, /有効にしました/);

    const doc = await akari(['web', 'doctor'], undefined, { env });
    assert.equal(doc.code, 0, doc.stdout);
    assert.match(doc.stdout, /✓ 検索: SearXNG/);

    const s = await akari(['web', 'search', 'zod v4'], undefined, { env });
    assert.equal(s.code, 0, s.stderr);
    assert.match(s.stdout, /1\. 「zod v4」の結果\n {3}https:\/\/zod\.dev\/v4/);

    for (const url of [
      `${m.url}/`,
      m.url.replace('127.0.0.1', 'localhost'),
      'http://169.254.169.254/',
    ]) {
      const f = await akari(['web', 'fetch', url], undefined, { env });
      assert.equal(f.code, 3, url);
      assert.match(f.stderr, /private_address/);
    }
    await akari(['config', 'set', 'web.fetch.privateHosts', '["127.0.0.1"]'], undefined, { env });
    const ok = await akari(['web', 'fetch', `${m.url}/`], undefined, { env });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /# 見出し\n\n本文です/);
    assert.ok(!ok.stdout.includes('メニュー'));
    assert.match(ok.stderr, /題: 手元の頁/);
  } finally {
    m.close();
  }
});

test('web: 有効なら run でモデルに渡る（見出しに + Web）。無効なら渡らない。非対話で検索の承認が要れば自動で断る', async () => {
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-webrun-'));
  const env = { AKARI_HOME: own };
  const dir = await sandbox({ 'a.txt': 'a\n' });
  const m = await webMock();
  const script = [
    { name: 'web_search', arguments: { query: 'zod v4' } },
    { name: 'web_fetch', arguments: { url: `${m.url}/page` } },
    { text: '調べました。' },
  ];
  const port = 11821;
  const proc = spawn(process.execPath, [MOCK, String(port)], {
    stdio: 'ignore',
    env: { ...process.env, AKARI_MOCK_SCRIPT: JSON.stringify(script) },
  });
  try {
    for (const until = Date.now() + 5000; ;) {
      const ok = await fetch(`http://127.0.0.1:${port}/v1/models`).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) break;
      if (Date.now() > until) throw new Error('模擬サーバが起動しませんでした');
      await new Promise((r) => setTimeout(r, 100));
    }
    await akari(
      [
        'config',
        'endpoints',
        'add',
        '--name',
        'w',
        '--url',
        `http://127.0.0.1:${port}/v1`,
        '--model',
        'mock-coder-14b',
      ],
      undefined,
      { env },
    );
    await akari(['config', 'set', 'web.search.url', m.url], undefined, { env });
    await akari(['config', 'set', 'web.fetch.privateHosts', '["127.0.0.1"]'], undefined, { env });

    const off = await akari(['run', '--permission', 'full', '-C', dir, '調べて'], undefined, {
      env,
    });
    assert.ok(!(off.stdout + off.stderr).includes('+ Web'), '無効なら渡さない');
    assert.match(off.stdout + off.stderr, /ツール: \d+種/);

    await akari(['web', 'enable', '-y'], undefined, { env });
    await akari(['config', 'set', 'web.consent', 'once'], undefined, { env });
    const r = await akari(['run', '--permission', 'full', '-C', dir, '調べて'], undefined, { env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout + r.stderr, /ツール: 8種 \+ Web/);
    assert.match(r.stderr + r.stdout, /検索「zod v4」: 1 件/);
    assert.match(r.stderr + r.stdout, /取得 http:\/\/127\.0\.0\.1:\d+\/page: HTTP 200/);

    await akari(['config', 'set', 'web.consent', 'perRun'], undefined, { env });
    const asked = await akari(['run', '--permission', 'full', '-C', dir, '調べて'], undefined, {
      env,
    });
    assert.equal(asked.code, 3, asked.stderr);
  } finally {
    proc.kill('SIGKILL');
    m.close();
  }
});

test('デスクトップで画像を付けた会話を CLI で続けると、「画像を読める」の接続先だけに画像を送り、それ以外では送らなかったと本文に書く', async () => {
  const { ConversationStore, loadConfig, saveConfig } = await import('@akari/core');
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-img-'));
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'm', object: 'model' }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(chunk({ content: 'はい' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  try {
    const env = { AKARI_HOME: own };
    await akari(
      ['config', 'endpoints', 'add', '--name', 'img', '--url', url, '--model', 'm'],
      undefined,
      { env },
    );
    // デスクトップで作ったのと同じ形の会話（PNG の先頭の印だけの小さな画像）
    const store = new ConversationStore(own);
    const conv = await store.create({ kind: 'chat', workspace: null });
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const img = await conv.saveAttachment('写真.png', png);
    await conv.append({ role: 'user', content: [{ type: 'text', text: 'これは何？' }, img] });
    await conv.append({ role: 'assistant', content: [{ type: 'text', text: '花です' }] });

    // 「分からない」（既定）: 画像は送らず、そう書く
    let r = await akari(['chat', '--conversation', conv.id, '-p', '続き'], undefined, { env });
    assert.equal(r.code, 0, r.stderr);
    const first = bodies.at(-1)!.messages.find((m) => m.role === 'user')!;
    assert.equal(
      first.content,
      'これは何？\n\n[画像: 写真.png（この接続先は「画像を読める」の設定でないため送っていません）]',
    );

    // 「読める」: 画像を data URL で送る
    const { config } = await loadConfig(own);
    config.endpoints[0]!.capabilities.vision = 'yes';
    await saveConfig(config, own);
    r = await akari(['chat', '--conversation', conv.id, '-p', 'もう一度'], undefined, { env });
    assert.equal(r.code, 0, r.stderr);
    const second = bodies.at(-1)!.messages.find((m) => m.role === 'user')!;
    assert.deepEqual(second.content, [
      { type: 'text', text: 'これは何？\n\n[画像: 写真.png]' },
      {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${Buffer.from(png).toString('base64')}` },
      },
    ]);
  } finally {
    server.close();
  }
});

test('プロジェクト: --project で中に始め、指示と資料がモデルへ渡る。続きでも効き、違うプロジェクトとは混ぜない', async () => {
  const { ProjectStore } = await import('@akari/core');
  const own = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-proj-'));
  const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-proj-ws-')));
  const bodies: Array<{ model: string; messages: Array<{ role: string; content: unknown }> }> = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'm', object: 'model' },
            { id: 'proj-model', object: 'model' },
          ],
        }),
      );
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(chunk({ content: 'はい' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const env = { AKARI_HOME: own };
  const systemOf = (i: number) =>
    String(bodies[i]!.messages.find((m) => m.role === 'system')?.content ?? '');
  try {
    await akari(
      ['config', 'endpoints', 'add', '--name', 'p', '--url', url, '--model', 'm'],
      undefined,
      { env },
    );
    const { loadConfig } = await import('@akari/core');
    const epId = (await loadConfig(own)).config.endpoints[0]!.id;
    const projects = new ProjectStore(own);
    const p = await projects.create({
      name: '原稿',
      instructions: 'PROJECT-RULE',
      workspace: work,
      defaults: { endpointId: epId, model: 'proj-model', permissionMode: 'ask' },
    });
    await projects.addFile(p.id, 'style.md', new TextEncoder().encode('STYLE-GUIDE'));
    const other = await projects.create({ name: '別' });

    const list = await akari(['projects'], undefined, { env });
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /原稿/);
    assert.match(list.stdout, /1 \/ 1/);

    // chat: プロジェクトの既定のモデル・指示・資料
    const chat = await akari(['chat', '--project', '原稿', '-p', 'やあ'], undefined, { env });
    assert.equal(chat.code, 0, chat.stderr);
    assert.match(chat.stderr, /プロジェクト「原稿」の資料: 1件/);
    assert.equal(bodies.at(-1)!.model, 'proj-model');
    assert.match(
      systemOf(bodies.length - 1),
      /PROJECT-RULE[\s\S]*<<<資料: style\.md>>>\nSTYLE-GUIDE/,
    );

    // 資料を変えると、続き（--project 無し）でも次の送信から効く
    await projects.update(p.id, { instructions: 'NEW-RULE' });
    const cont = await akari(['chat', '-c', '-p', 'つづき'], undefined, { env });
    assert.equal(cont.code, 0, cont.stderr);
    assert.match(systemOf(bodies.length - 1), /NEW-RULE/);
    assert.doesNotMatch(systemOf(bodies.length - 1), /PROJECT-RULE/);

    // run: 作業フォルダはプロジェクトの作業フォルダ（カレントではない）
    const run = await akari(
      ['run', '--project', p.id.slice(0, 16), '--no-tools', '-p', 'やあ'],
      undefined,
      {
        env,
      },
    );
    assert.equal(run.code, 0, run.stderr);
    assert.match(systemOf(bodies.length - 1), /NEW-RULE/);
    assert.match(systemOf(bodies.length - 1), /STYLE-GUIDE/);
    assert.ok(systemOf(bodies.length - 1).includes(`作業フォルダ: ${work}`));
    const { ConversationStore } = await import('@akari/core');
    const inProject = (await new ConversationStore(own).list({ projectId: p.id })).items;
    assert.deepEqual(inProject.map((h) => h.kind).sort(), ['agent', 'chat']);

    // 違うプロジェクトの会話としては続けない
    const chatId = inProject.find((h) => h.kind === 'chat')!.id;
    const mixed = await akari(
      ['chat', '--project', '別', '--conversation', chatId, '-p', 'x'],
      undefined,
      {
        env,
      },
    );
    assert.equal(mixed.code, 2);
    assert.match(mixed.stderr, /指定したプロジェクトに入っていません/);
    const none = await akari(['chat', '--project', other.name, '-c', '-p', 'x'], undefined, {
      env,
    });
    assert.equal(none.code, 2);
    assert.match(none.stderr, /このプロジェクトで続ける/);
    const missing = await akari(['chat', '--project', 'ない', '-p', 'x'], undefined, { env });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /見つかりません/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
