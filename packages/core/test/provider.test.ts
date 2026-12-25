import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatTurn, createLogger, createProvider, getProviderError } from '../dist/index.js';
import { startFakeServer } from './fake-server.ts';

function endpoint(url: string, over: Record<string, unknown> = {}) {
  return {
    id: 'ep_test',
    name: 'テスト',
    baseUrl: url,
    apiKeyRef: null,
    defaultModel: 'test-model',
    headers: {},
    timeoutMs: 5000,
    externalConsent: false,
    apiKey: null,
    isExternal: false,
    capabilities: {
      tools: 'auto',
      vision: 'auto',
      usageReported: false,
      streamsToolCalls: false,
      probedAt: null,
      probedModel: null,
    },
    ...over,
  } as never;
}

async function collect(gen: AsyncIterable<unknown>) {
  const out: unknown[] = [];
  for await (const ev of gen) out.push(ev);
  return out as Array<Record<string, unknown>>;
}

const req = { model: 'test-model', messages: [{ role: 'user' as const, content: 'hi' }] };

test('モデル一覧を取得できる', async () => {
  const s = await startFakeServer();
  s.setModels(['zeta', 'alpha']);
  const models = await createProvider(endpoint(s.url)).listModels();
  assert.equal(models.length, 2);
  assert.equal(models[0].ownedBy, 'fake');
  await s.close();
});

test('本文をトークン単位で流し、finish で終わる', async () => {
  const s = await startFakeServer({ kind: 'text', chunks: ['こん', 'にちは'], usage: true });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  assert.equal(events[0].type, 'start');
  assert.deepEqual(
    events.filter((e) => e.type === 'text-delta').map((e) => e.text),
    ['こん', 'にちは'],
  );
  const finish = events.at(-1)!;
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason, 'stop');
  assert.deepEqual(finish.usage, { prompt: 11, completion: 22, total: 33 });
  await s.close();
});

test('ツール呼び出しの断片を連結して1回で出す', async () => {
  const s = await startFakeServer({
    kind: 'toolCall',
    name: 'read_file',
    argChunks: ['{"path"', ':"a.ts"}'],
  });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  const calls = events.filter((e) => e.type === 'tool-call');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'read_file');
  assert.equal(calls[0].argumentsRaw, '{"path":"a.ts"}');
  assert.equal(events.at(-1)!.reason, 'tool_calls');
  await s.close();
});

test('stream_options を拒否されたら1度だけ外して再送する', async () => {
  const s = await startFakeServer({
    kind: 'rejectStreamOptions',
    then: { kind: 'text', chunks: ['ok'] },
  });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  assert.deepEqual(
    events.filter((e) => e.type === 'text-delta').map((e) => e.text),
    ['ok'],
  );
  const chatReqs = s.requests.filter((r) => r.path.endsWith('/chat/completions'));
  assert.equal(chatReqs.length, 2);
  assert.ok((chatReqs[0].body as Record<string, unknown>).stream_options);
  assert.equal((chatReqs[1].body as Record<string, unknown>).stream_options, undefined);
  await s.close();
});

test('401 は unauthorized として分類する', async () => {
  const s = await startFakeServer({
    kind: 'status',
    status: 401,
    body: '{"error":{"message":"bad key"}}',
  });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  const err = events.at(-1)!;
  assert.equal(err.type, 'error');
  assert.equal((err.error as Record<string, unknown>).kind, 'unauthorized');
  await s.close();
});

test('SSEでない200応答は incompatible として分類する', async () => {
  const s = await startFakeServer({ kind: 'notSse', body: '<html>nginx</html>' });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  const err = events.at(-1)!;
  assert.equal(err.type, 'error');
  assert.equal((err.error as Record<string, unknown>).kind, 'incompatible');
  await s.close();
});

test('stream:true を無視して一括JSONを返すサーバでも本文を取り出す', async () => {
  const s = await startFakeServer({ kind: 'jsonCompletion', content: 'まとめて返した' });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  assert.deepEqual(
    events.filter((e) => e.type === 'text-delta').map((e) => e.text),
    ['まとめて返した'],
  );
  assert.equal(events.at(-1)!.reason, 'stop');
  await s.close();
});

test('トークンを受け取った後に切断されたら、再試行せず受信済みを残す', async () => {
  const s = await startFakeServer({ kind: 'cutOff', chunks: ['途中', 'まで'] });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  assert.deepEqual(
    events.filter((e) => e.type === 'text-delta').map((e) => e.text),
    ['途中', 'まで'],
  );
  // 再送していない = リクエストは1回だけ
  assert.equal(s.requests.filter((r) => r.path.endsWith('/chat/completions')).length, 1);
  await s.close();
});

test('到達できない接続先は unreachable になる', async () => {
  const events = await collect(createProvider(endpoint('http://127.0.0.1:1/v1')).chat(req));
  const err = events.at(-1)!;
  assert.equal(err.type, 'error');
  assert.equal((err.error as Record<string, unknown>).kind, 'unreachable');
});

test('中断すると aborted になり、以降のイベントが出ない', async () => {
  const s = await startFakeServer({ kind: 'hang' });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const events = await collect(createProvider(endpoint(s.url)).chat(req, ac.signal));
  const last = events.at(-1)!;
  assert.equal(last.type, 'error');
  assert.equal((last.error as Record<string, unknown>).kind, 'aborted');
  await s.close();
});

test('Authorization ヘッダに鍵が載る', async () => {
  const s = await startFakeServer();
  await createProvider(endpoint(s.url, { apiKey: 'sk-testkey1234567890' })).listModels();
  assert.equal(s.requests[0].headers.authorization, 'Bearer sk-testkey1234567890');
  await s.close();
});

test('listModels の失敗は ProviderError を持った例外になる', async () => {
  try {
    await createProvider(endpoint('http://127.0.0.1:1/v1')).listModels();
    assert.fail('例外になるはず');
  } catch (err) {
    assert.equal(getProviderError(err)?.kind, 'unreachable');
  }
});

test('本文に混ざった <think> は思考として分けて流す', async () => {
  const s = await startFakeServer({
    kind: 'text',
    chunks: ['<thi', 'nk>ここは', '思考</th', 'ink>答えは', '2です。'],
  });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  const text = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('');
  const reasoning = events
    .filter((e) => e.type === 'reasoning-delta')
    .map((e) => e.text)
    .join('');
  assert.equal(text, '答えは2です。');
  assert.equal(reasoning, 'ここは思考');
  await s.close();
});

test('思考タグが無い応答は、チャンクの区切りどおりに流れる', async () => {
  // 思考の切り出しのために出力を溜め込んでいないことの確認
  const s = await startFakeServer({ kind: 'text', chunks: ['一', '二', '三'] });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  assert.deepEqual(
    events.filter((e) => e.type === 'text-delta').map((e) => e.text),
    ['一', '二', '三'],
  );
  await s.close();
});

test('モデル一覧はサーバの順序を保つ（並べ替えない）', async () => {
  const s = await startFakeServer();
  s.setModels(['zeta', 'alpha', 'mid']);
  const models = await createProvider(endpoint(s.url)).listModels();
  assert.deepEqual(
    models.map((m) => m.id),
    ['zeta', 'alpha', 'mid'],
    'サーバの順序には意味がある（読み込み中のモデルが先頭など）ので並べ替えない',
  );
  await s.close();
});

// ---------------- 待ち時間（ローカルサーバのモデル読み込み） ----------------

/**
 * ローカルのサーバは、モデルを読み込み終わるまで応答ヘッダを返さないことがある。
 * その待ちを「接続できない」と切ってはいけない。
 * 仕様: docs/spec/02-provider.md「段階別のタイムアウト」
 */

test('応答ヘッダが遅れても、接続先の待ち上限までは待つ', async () => {
  const s = await startFakeServer({
    kind: 'slowHeaders',
    delayMs: 300,
    then: { kind: 'text', chunks: ['読み込めた'] },
  });
  const events = await collect(createProvider(endpoint(s.url, { timeoutMs: 3000 })).chat(req));
  const text = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('');
  assert.equal(text, '読み込めた', 'モデルの読み込み待ちで切らない');
  assert.ok(!events.some((e) => e.type === 'error'), 'エラーにしない');
  await s.close();
});

test('待ち上限を超えたら、延ばし方を添えて止める', async () => {
  const s = await startFakeServer({
    kind: 'slowHeaders',
    delayMs: 5000,
    then: { kind: 'text', chunks: ['間に合わない'] },
  });
  const events = await collect(createProvider(endpoint(s.url, { timeoutMs: 1000 })).chat(req));
  const err = events.at(-1)!;
  assert.equal(err.type, 'error');
  const e = err.error as Record<string, string>;
  assert.equal(e.kind, 'unreachable');
  assert.match(e.message, /1 秒以内に来ませんでした/, '実際の上限を出す');
  assert.match(e.message, /config endpoints set --timeout/, '直し方を出す');
  await s.close();
});

// ---------------- 思考量の指定 ----------------

/**
 * 思考（reasoning）の量。サーバによって受け付ける口が違い、
 * 理解しないサーバは 400 を返す。仕様: docs/spec/02-provider.md「思考量の指定」
 */

test('off はテンプレート側の切り替えで送る', async () => {
  const s = await startFakeServer();
  await collect(createProvider(endpoint(s.url)).chat({ ...req, reasoning: 'off' }));
  const body = s.requests.at(-1)!.body as Record<string, unknown>;
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(body.reasoning_effort, undefined, '両方は送らない');
  await s.close();
});

test('low / medium / high は reasoning_effort で送る', async () => {
  const s = await startFakeServer();
  for (const level of ['low', 'medium', 'high'] as const) {
    await collect(createProvider(endpoint(s.url)).chat({ ...req, reasoning: level }));
    const body = s.requests.at(-1)!.body as Record<string, unknown>;
    assert.equal(body.reasoning_effort, level);
    assert.equal(body.chat_template_kwargs, undefined);
  }
  await s.close();
});

test('指定しなければ何も送らない（サーバの既定に任せる）', async () => {
  const s = await startFakeServer();
  await collect(createProvider(endpoint(s.url)).chat(req));
  const body = s.requests.at(-1)!.body as Record<string, unknown>;
  assert.equal(body.reasoning_effort, undefined);
  assert.equal(body.chat_template_kwargs, undefined);
  await s.close();
});

test('受け付けないサーバでは外して送り直し、効かないことを知らせる', async () => {
  const s = await startFakeServer({
    kind: 'rejectParam',
    param: 'reasoning_effort',
    then: { kind: 'text', chunks: ['思考なしで答えます'] },
  });
  const events = await collect(createProvider(endpoint(s.url)).chat({ ...req, reasoning: 'high' }));
  const notice = events.find((e) => e.type === 'notice');
  assert.ok(notice, '黙って落とさない');
  assert.match(notice!.message as string, /reasoning_effort/);
  assert.match(notice!.message as string, /思考量の指定は効きません/, '何が効かないかを言う');
  const text = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('');
  assert.equal(text, '思考なしで答えます', '外したうえで生成は成功する');
  // 2回目のリクエストには載っていないこと
  assert.equal((s.requests.at(-1)!.body as Record<string, unknown>).reasoning_effort, undefined);
  await s.close();
});

test('送っていないパラメータを名指しされても、無限に送り直さない', async () => {
  // reasoning を指定していないので reasoning_effort は載っていない。
  // それでも名前が出てくる 400 に対して、落とすものが無いまま回り続けないこと。
  const s = await startFakeServer({
    kind: 'status',
    status: 400,
    body: JSON.stringify({ error: { message: "unknown field 'reasoning_effort'" } }),
  });
  const events = await collect(createProvider(endpoint(s.url)).chat(req));
  assert.equal(events.at(-1)!.type, 'error');
  assert.ok(s.requests.length <= 4, `送り直しすぎ: ${s.requests.length}回`);
  await s.close();
});

// ---------------- モデル一覧の時間切れ ----------------

/**
 * 中断されるまで返らない fetch。中断されたら本物と同じ AbortError を投げる。
 * 本物の通信中はソケットがプロセスを生かしているが、ここには無いので、
 * 待っている間だけイベントループを保つ（タイマーは unref されている）。
 */
function hangingFetch(): typeof fetch {
  return ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      const keep = setInterval(() => {}, 1000);
      init?.signal?.addEventListener('abort', () => {
        clearInterval(keep);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    })) as unknown as typeof fetch;
}

test('モデル一覧の時間切れを「中断しました」と報告しない', async () => {
  // 実際に OpenRouter（464件）で、初回の一覧取得が時間切れなのに
  // 「中断しました」と出て、利用者が止めたように見えた
  const p = createProvider(endpoint('http://127.0.0.1:1/v1'), {
    fetchImpl: hangingFetch(),
    listTimeoutMs: 100,
  });
  const err = await p.listModels().then(
    () => null,
    (e: unknown) => getProviderError(e),
  );
  assert.ok(err);
  assert.equal(err.kind, 'unreachable', '時間切れは「繋がらない」の側（終了コード4）');
  assert.match(err.message, /モデル一覧が .* 秒以内に返りませんでした/);
  assert.doesNotMatch(err.message, /中断/);
});

test('利用者が止めたときは、モデル一覧でも「中断」と報告する', async () => {
  const p = createProvider(endpoint('http://127.0.0.1:1/v1'), {
    fetchImpl: hangingFetch(),
    listTimeoutMs: 10_000,
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const err = await p.listModels(ac.signal).then(
    () => null,
    (e: unknown) => getProviderError(e),
  );
  assert.equal(err?.kind, 'aborted');
});

test('一度断られた任意パラメータは、同じ接続先では以後送らない（毎回の送り直しをしない）', async () => {
  const s = await startFakeServer({
    kind: 'rejectStreamOptions',
    then: { kind: 'text', chunks: ['ok'] },
  });
  const p = createProvider(endpoint(s.url));
  const first = await collect(p.chat(req));
  assert.equal(first.filter((e) => e.type === 'notice').length, 1);
  const second = await collect(p.chat(req));
  assert.equal(second.filter((e) => e.type === 'notice').length, 0, '2回目は知らせない');
  const chatReqs = s.requests.filter((r) => r.path.endsWith('/chat/completions'));
  assert.equal(chatReqs.length, 3, '1回目は送り直しで2通、2回目は1通');
  assert.equal((chatReqs[2]!.body as Record<string, unknown>).stream_options, undefined);
  await s.close();
});

test('判定では温度を送らず、思考を切るよう頼む', async () => {
  const s = await startFakeServer({ kind: 'text', chunks: ['呼びません'] });
  await createProvider(endpoint(s.url)).probe('test-model');
  const probe = s.requests.find((r) => r.path.endsWith('/chat/completions'))!;
  const body = probe.body as Record<string, unknown>;
  assert.equal(body.temperature, undefined);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  await s.close();
});

test('判定がエラーで「判定できない」になったら、覚えずに次回また判定する', async () => {
  const { resolveToolsMode } = await import('../dist/index.js');
  const provider = {
    endpointId: 'ep',
    async listModels() {
      return [{ id: 'm' }];
    },
    async probe() {
      return {
        reachable: true,
        models: [],
        contextTokens: null,
        tools: 'none',
        usageReported: false,
        streamsToolCalls: false,
        testedModel: 'm',
        notes: [],
        error: { kind: 'server_error', message: '503', endpointId: 'ep' },
      };
    },
  } as never;
  const r = await resolveToolsMode(provider, { tools: 'auto', probedModel: null }, 'm');
  assert.equal(r.mode, 'none');
  assert.equal('capabilities' in r ? r.capabilities : undefined, undefined, '保存しない');
  assert.equal('modelCapability' in r ? r.modelCapability : undefined, undefined);
  assert.match(r.notes.join('\n'), /次回に判定し直します/);
});

test('履歴の思考を求める接続先（IFM の K2）には、求められてから思考を付けて送り直し、以後も付ける', async () => {
  const s = await startFakeServer({
    kind: 'requireReasoningReplay',
    then: { kind: 'text', chunks: ['あかり1223'] },
  });
  const p = createProvider(endpoint(s.url));
  const history = {
    model: 'test-model',
    messages: [
      { role: 'user' as const, content: '合言葉は？' },
      { role: 'assistant' as const, content: 'あかり1223', reasoning: '覚えている合言葉を返す' },
      { role: 'user' as const, content: 'もう一度' },
      { role: 'assistant' as const, content: 'あかり1223' },
      { role: 'user' as const, content: 'さらにもう一度' },
    ],
  };
  const first = await collect(p.chat(history));
  assert.equal(
    first.find((e) => e.type === 'error'),
    undefined,
    '失敗で終わらない',
  );
  assert.ok(first.some((e) => e.type === 'notice' && /思考も一緒に送る/.test(String(e.message))));
  assert.equal(
    first
      .filter((e) => e.type === 'text-delta')
      .map((e) => e.text)
      .join(''),
    'あかり1223',
  );
  const chats = s.requests.filter((r) => r.path.endsWith('/chat/completions'));
  assert.equal(chats.length, 2);
  const resent = (chats[1]!.body as { messages: Array<Record<string, unknown>> }).messages.filter(
    (m) => m.role === 'assistant',
  );
  assert.deepEqual(
    resent.map((m) => m.reasoning_content),
    ['覚えている合言葉を返す', ''],
    '思考の無い応答には空文字',
  );
  // 2回目からは最初から付ける（422 を挟まない）
  const second = await collect(p.chat(history));
  assert.equal(second.filter((e) => e.type === 'notice').length, 0);
  assert.equal(s.requests.filter((r) => r.path.endsWith('/chat/completions')).length, 3);
  await s.close();
});

test('求められなければ、履歴の思考は送らない（入力の reasoning_content を断るサーバがある）', async () => {
  const s = await startFakeServer({ kind: 'text', chunks: ['ok'] });
  await collect(
    createProvider(endpoint(s.url)).chat({
      model: 'test-model',
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b', reasoning: '思考' },
        { role: 'user', content: 'c' },
      ],
    }),
  );
  const body = s.requests.find((r) => r.path.endsWith('/chat/completions'))!.body as {
    messages: Array<Record<string, unknown>>;
  };
  assert.ok(body.messages.every((m) => !('reasoning_content' in m) && !('reasoning' in m)));
  await s.close();
});

test('ログが trace のときだけ、送った本文と受け取った本文を残す（鍵は残さない）', async () => {
  const s = await startFakeServer({ kind: 'text', chunks: ['秘密の', '答え'] });
  const ep = endpoint(s.url, { apiKey: 'sk-test-SECRET-123' });
  const lines: string[] = [];
  const traceLogger = createLogger({ level: 'trace', sink: (l) => lines.push(l) });
  await collect(createProvider(ep, { logger: traceLogger }).chat(req));
  const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const sent = events.find((e) => e.event === 'provider.request.body');
  const got = events.find((e) => e.event === 'provider.response.body');
  assert.ok(sent && got);
  assert.match(JSON.stringify(sent.body), /"hi"/);
  assert.equal(got.text, '秘密の答え');
  assert.ok(!lines.join('\n').includes('SECRET-123'), '鍵はログに入らない');

  const infoLines: string[] = [];
  const infoLogger = createLogger({ level: 'debug', sink: (l) => infoLines.push(l) });
  await collect(createProvider(ep, { logger: infoLogger }).chat(req));
  assert.ok(!infoLines.join('\n').includes('秘密の'), 'debug 以下では本文を残さない');
  assert.ok(!infoLines.join('\n').includes('"hi"'));
  await s.close();
});

// ---------------- 見直し Round 2（R1・R4・R5） ----------------

test('名前を言わずに断る（Extra inputs are not permitted）サーバでも、chat_template_kwargs を外して送り直す', async () => {
  const s = await startFakeServer({
    kind: 'rejectParamWith',
    param: 'chat_template_kwargs',
    status: 422,
    message: 'Extra inputs are not permitted',
    then: { kind: 'text', chunks: ['通りました'] },
  });
  const events = await collect(createProvider(endpoint(s.url)).chat({ ...req, reasoning: 'off' }));
  assert.equal(
    events.find((e) => e.type === 'error'),
    undefined,
    '失敗で終わらない',
  );
  assert.ok(
    events.some((e) => e.type === 'notice' && /chat_template_kwargs/.test(String(e.message))),
  );
  assert.equal(
    (s.requests.at(-1)!.body as Record<string, unknown>).chat_template_kwargs,
    undefined,
  );
  await s.close();
});

test('中身の名前（enable_thinking）だけで断られても、chat_template_kwargs を外す', async () => {
  const s = await startFakeServer({
    kind: 'rejectParamWith',
    param: 'chat_template_kwargs',
    status: 400,
    message: 'Unknown field: enable_thinking',
    then: { kind: 'text', chunks: ['通りました'] },
  });
  const events = await collect(createProvider(endpoint(s.url)).chat({ ...req, reasoning: 'off' }));
  assert.equal(
    events.find((e) => e.type === 'error'),
    undefined,
  );
  const chats = s.requests.filter((r) => r.path.endsWith('/chat/completions'));
  assert.equal(chats.length, 2, '1つ外して1回だけ送り直す');
  await s.close();
});

test('[DONE] の後に接続が閉じなくても、待ち続けずに終わる', async () => {
  const s = await startFakeServer({ kind: 'doneNoClose', chunks: ['おわり'] });
  const started = Date.now();
  const events = await collect(createProvider(endpoint(s.url, { timeoutMs: 60_000 })).chat(req));
  assert.ok(Date.now() - started < 3000, `終わるまで ${Date.now() - started}ms`);
  assert.equal(events.at(-1)!.type, 'finish');
  assert.equal(
    events
      .filter((e) => e.type === 'text-delta')
      .map((e) => e.text)
      .join(''),
    'おわり',
  );
  await s.close();
});

test('「履歴の思考も送る」を覚えていれば最初から付けて送り、求められたときは知らせる（覚えるため）', async () => {
  const s = await startFakeServer({
    kind: 'requireReasoningReplay',
    then: { kind: 'text', chunks: ['ok'] },
  });
  const history = {
    model: 'test-model',
    messages: [
      { role: 'user' as const, content: 'a' },
      { role: 'assistant' as const, content: 'b', reasoning: '考え' },
      { role: 'user' as const, content: 'c' },
    ],
  };
  // 覚えていない: 1回断られてから付ける。そのとき知らせが来る
  let told = 0;
  const fresh = createProvider(endpoint(s.url), { onReasoningReplay: () => told++ });
  assert.equal(fresh.replaysReasoning, false);
  await collect(fresh.chat(history));
  assert.equal(told, 1);
  assert.equal(fresh.replaysReasoning, true);
  // 覚えている（設定に入っている）: 最初の1回から付ける（断られない）
  const before = s.requests.length;
  const remembered = createProvider(
    endpoint(s.url, {
      capabilities: {
        tools: 'auto',
        vision: 'auto',
        usageReported: false,
        streamsToolCalls: false,
        probedAt: null,
        probedModel: null,
        replayReasoning: true,
      },
    }),
    { onReasoningReplay: () => told++ },
  );
  const events = await collect(remembered.chat(history));
  assert.equal(
    events.find((e) => e.type === 'notice'),
    undefined,
    '送り直しの知らせが出ない',
  );
  assert.equal(s.requests.length - before, 1, '1回で通る');
  assert.equal(told, 1, 'もう知らせない');
  await s.close();
});

test('会話を続けて送るとき、前の応答の思考も履歴に残る（履歴の思考を求める接続先で、空の思考を送らない）', async () => {
  const s = await startFakeServer({
    kind: 'requireReasoningReplay',
    then: { kind: 'text', chunks: ['ok'] },
  });
  // 1回目の応答は思考つき（<think> で届く）
  s.setBehavior({ kind: 'text', chunks: ['<think>前の考え</think>答え1'] });
  const p = createProvider(endpoint(s.url));
  const messages: Parameters<typeof chatTurn>[2] = [{ role: 'user', content: 'a' }];
  for await (const _ of chatTurn(p, 'test-model', messages, { temperature: 0, maxTokens: null })) {
    // 流すだけ
  }
  assert.equal(messages.at(-1)!.reasoning, '前の考え', '思考を落とさない');
  // 2回目: 履歴の思考を求める接続先。1回目の思考がそのまま送られる
  s.setBehavior({ kind: 'requireReasoningReplay', then: { kind: 'text', chunks: ['答え2'] } });
  messages.push({ role: 'user', content: 'b' });
  for await (const _ of chatTurn(p, 'test-model', messages, { temperature: 0, maxTokens: null })) {
    // 流すだけ
  }
  const sent = (s.requests.at(-1)!.body as { messages: Array<Record<string, unknown>> }).messages;
  assert.equal(sent.find((m) => m.role === 'assistant')!.reasoning_content, '前の考え');
  await s.close();
});
