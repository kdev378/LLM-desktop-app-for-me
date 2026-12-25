import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  loadConfig,
  saveConfig,
  defaultConfig,
  addEndpoint,
  removeEndpoint,
  findEndpoint,
  isExternalUrl,
  loadCredentials,
  saveCredentials,
  resolveKey,
  readJson,
  updateConfig,
  withProbeResult,
  endpointKeyRef,
  reasoningReplaySaver,
} from '../dist/index.js';

async function tmpHome(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'akari-test-'));
}

test('設定が無ければ既定で始まり、問題は報告されない', async () => {
  const home = await tmpHome();
  const { config, problems, readOnly } = await loadConfig(home);
  assert.equal(problems.length, 0);
  assert.equal(readOnly, false);
  assert.equal(config.agent.permissionMode, 'ask');
  assert.equal(config.agent.maxSteps, 25);
  assert.deepEqual(config.endpoints, []);
});

test('保存した設定を読み直せる。末尾スラッシュは除去される', async () => {
  const home = await tmpHome();
  const { config } = addEndpoint(defaultConfig(), {
    name: 'ローカル',
    baseUrl: 'http://localhost:11434/v1/',
  });
  await saveConfig(config, home);
  const { config: back } = await loadConfig(home);
  assert.equal(back.endpoints.length, 1);
  assert.equal(back.endpoints[0].baseUrl, 'http://localhost:11434/v1');
  assert.equal(back.activeEndpointId, back.endpoints[0].id);
});

test('壊れたJSONは退避され、既定で起動し、退避先が報告される', async () => {
  const home = await tmpHome();
  await fs.writeFile(path.join(home, 'config.json'), '{ これはJSONではない');
  const { config, problems } = await loadConfig(home);
  assert.equal(config.agent.maxSteps, 25);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].kind, 'recovered');
  const files = await fs.readdir(home);
  assert.ok(
    files.some((f) => f.startsWith('config.broken-')),
    '退避ファイルが残っているはず',
  );
});

test('未知の未来バージョンは読み取り専用になる', async () => {
  const home = await tmpHome();
  await fs.writeFile(
    path.join(home, 'config.json'),
    JSON.stringify({ schemaVersion: 99, endpoints: [] }),
  );
  const { readOnly, problems } = await loadConfig(home);
  assert.equal(readOnly, true);
  assert.equal(problems[0].kind, 'future-version');
});

test('不正な値を黙って既定へ差し替えず、何が不正かを報告する', async () => {
  const home = await tmpHome();
  await fs.writeFile(
    path.join(home, 'config.json'),
    JSON.stringify({ schemaVersion: 1, agent: { maxSteps: 9999 } }),
  );
  const { problems } = await loadConfig(home);
  assert.equal(problems[0].kind, 'invalid');
  assert.match(problems[0].detail ?? '', /maxSteps/);
});

test('有効範囲を外れた設定は保存を拒否する', async () => {
  const home = await tmpHome();
  const bad = { ...defaultConfig(), generation: { temperature: 99, topP: 1, maxTokens: null } };
  await assert.rejects(() => saveConfig(bad as never, home), /有効な範囲/);
});

test('URLでないベースURLは接続先として受け付けない', () => {
  assert.throws(() => addEndpoint(defaultConfig(), { name: 'x', baseUrl: 'ollama:11434' }), /不正/);
});

test('同じ名前の接続先は追加できない', () => {
  const { config } = addEndpoint(defaultConfig(), {
    name: 'ローカル',
    baseUrl: 'http://localhost:1/v1',
  });
  assert.throws(
    () => addEndpoint(config, { name: 'ローカル', baseUrl: 'http://localhost:2/v1' }),
    /既にあります/,
  );
});

test('選択中の接続先を消すと、残りの先頭が選ばれる', () => {
  let c = addEndpoint(defaultConfig(), { name: 'a', baseUrl: 'http://localhost:1/v1' }).config;
  c = addEndpoint(c, { name: 'b', baseUrl: 'http://localhost:2/v1' }).config;
  assert.equal(c.activeEndpointId, c.endpoints[0].id);
  const after = removeEndpoint(c, 'a');
  assert.equal(after.endpoints.length, 1);
  assert.equal(after.activeEndpointId, after.endpoints[0].id);
});

test('名前でもIDでも接続先を引ける', () => {
  const { config, endpoint } = addEndpoint(defaultConfig(), {
    name: 'ローカル',
    baseUrl: 'http://localhost:1/v1',
  });
  assert.equal(findEndpoint(config, 'ローカル')?.id, endpoint.id);
  assert.equal(findEndpoint(config, endpoint.id)?.id, endpoint.id);
  assert.equal(findEndpoint(config, '無い名前'), null);
});

test('存在しない接続先を指していたら報告して選び直す', async () => {
  const home = await tmpHome();
  const { config } = addEndpoint(defaultConfig(), { name: 'a', baseUrl: 'http://localhost:1/v1' });
  await saveConfig({ ...config, activeEndpointId: 'ep_missing' }, home);
  const loaded = await loadConfig(home);
  assert.equal(loaded.problems[0].kind, 'invalid');
  assert.equal(loaded.config.activeEndpointId, loaded.config.endpoints[0].id);
});

test('localhost は外部と判定しない', () => {
  assert.equal(isExternalUrl('http://localhost:11434/v1'), false);
  assert.equal(isExternalUrl('http://127.0.0.1:8080/v1'), false);
  assert.equal(isExternalUrl('http://mybox.local:8000/v1'), false);
  assert.equal(isExternalUrl('https://api.openai.com/v1'), true);
});

test('鍵はパーミッション600で保存される', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX のみ');
  const home = await tmpHome();
  await saveCredentials({ schemaVersion: 1, keys: { ep_x: 'sk-abcdefghijklmnop' } }, home);
  const st = await fs.stat(path.join(home, 'credentials.json'));
  assert.equal(st.mode & 0o777, 0o600);
});

test('env: 参照は環境変数から解決し、未設定なら黙って鍵なしにしない', () => {
  const creds = { schemaVersion: 1 as const, keys: {} };
  process.env.AKARI_TEST_KEY = 'sk-fromenv1234567890';
  assert.deepEqual(resolveKey('env:AKARI_TEST_KEY', creds), {
    kind: 'value',
    value: 'sk-fromenv1234567890',
    source: 'env',
    ref: 'env:AKARI_TEST_KEY',
  });
  delete process.env.AKARI_TEST_KEY;
  assert.deepEqual(resolveKey('env:AKARI_TEST_KEY', creds), {
    kind: 'missing-env',
    ref: 'env:AKARI_TEST_KEY',
    varName: 'AKARI_TEST_KEY',
  });
});

test('パーミッションが緩い credentials.json は警告される', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX のみ');
  const home = await tmpHome();
  await saveCredentials({ schemaVersion: 1, keys: { a: 'sk-abcdefghijklmnop' } }, home);
  await fs.chmod(path.join(home, 'credentials.json'), 0o644);
  const { permissionWarning } = await loadCredentials(home);
  assert.match(permissionWarning ?? '', /パーミッション/);
});

test('原子的書き込みで一時ファイルが残らない', async () => {
  const home = await tmpHome();
  await saveConfig(defaultConfig(), home);
  assert.deepEqual(await fs.readdir(home), ['config.json']);
  assert.equal((await readJson(path.join(home, 'config.json'))).status, 'ok');
});

test('updateConfig は保存の直前に読み直し、別の書き込みを古い写しで消さない', async () => {
  const home = await tmpHome();
  const first = addEndpoint(defaultConfig(), { name: 'A', baseUrl: 'http://localhost:1/v1' });
  await saveConfig(first.config, home);
  // 画面が A だけの写しを持っている間に、CLI が B を足した
  const stale = (await loadConfig(home)).config;
  const cli = addEndpoint(stale, { name: 'B', baseUrl: 'http://localhost:2/v1' });
  await saveConfig(cli.config, home);
  await updateConfig((c) => ({ ...c, ui: { ...c.ui, theme: 'dark' } }), home);
  const after = (await loadConfig(home)).config;
  assert.deepEqual(
    after.endpoints.map((e) => e.name),
    ['A', 'B'],
  );
  assert.equal(after.ui.theme, 'dark');
});

test('updateConfig は読み取り専用の設定と、不正な項目のある設定を書き換えない', async () => {
  const home = await tmpHome();
  const file = path.join(home, 'config.json');
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 999, ui: { theme: 'light' } }));
  await assert.rejects(
    updateConfig((c) => c, home),
    (e: Error & { code?: string }) => e.code === 'config.readOnly',
  );
  const broken = JSON.stringify({ schemaVersion: 1, agent: { maxSteps: 9999 } });
  await fs.writeFile(file, broken);
  await assert.rejects(
    updateConfig((c) => ({ ...c, ui: { ...c.ui, theme: 'dark' } }), home),
    (e: Error & { code?: string }) => e.code === 'config.invalidFile',
  );
  // 利用者のファイルは元のまま
  assert.equal(await fs.readFile(file, 'utf8'), broken);
});

test('判定の結果はモデルごとに残り、手で指定した文脈長が優先される', () => {
  const { config, endpoint } = addEndpoint(defaultConfig(), {
    name: 'L',
    baseUrl: 'http://localhost:1/v1',
  });
  const base = {
    reachable: true,
    models: [],
    usageReported: true,
    streamsToolCalls: false,
    notes: [],
  };
  const a = withProbeResult(
    config,
    endpoint.id,
    { ...base, tools: 'native', contextTokens: 8192, testedModel: 'm1' },
    { probedAt: 't1' },
  );
  const b = withProbeResult(
    a,
    endpoint.id,
    { ...base, tools: 'prompted', contextTokens: null, testedModel: 'm2' },
    { probedAt: 't2', contextTokens: 4096 },
  );
  const caps = b.endpoints[0]!.capabilities;
  assert.equal(caps.tools, 'prompted');
  assert.equal(caps.probedModel, 'm2');
  assert.equal(caps.byModel.m1!.contextTokens, 8192);
  assert.equal(caps.byModel.m2!.contextTokens, 4096);
  assert.equal(caps.byModel.m2!.probedAt, 't2');
});

test('鍵の保存名は記号を _ に置き換える', () => {
  assert.equal(endpointKeyRef('ローカル LM'), 'key______LM');
  assert.equal(endpointKeyRef('open-ai_2'), 'key_open-ai_2');
});

test('「履歴の思考も送る」は覚えて保存し、判定し直すと忘れる', async () => {
  const home = await tmpHome();
  const { config, endpoint } = addEndpoint(defaultConfig(), {
    name: 'K2',
    baseUrl: 'http://localhost:1/v1',
  });
  await saveConfig(config, home);
  assert.equal(endpoint.capabilities.replayReasoning, false, '既定は送らない');
  reasoningReplaySaver(endpoint.id, home)();
  // 保存は待たずに返る（送るのを止めない）。書き終わるまで待つ
  let saved = false;
  for (let i = 0; i < 50 && !saved; i++) {
    await new Promise((r) => setTimeout(r, 20));
    saved = (await loadConfig(home)).config.endpoints[0]!.capabilities.replayReasoning;
  }
  assert.equal(saved, true);
  const reprobed = withProbeResult((await loadConfig(home)).config, endpoint.id, {
    reachable: true,
    models: [],
    usageReported: false,
    streamsToolCalls: false,
    notes: [],
    tools: 'native',
    contextTokens: null,
    testedModel: 'k2',
  });
  assert.equal(reprobed.endpoints[0]!.capabilities.replayReasoning, false);
});
