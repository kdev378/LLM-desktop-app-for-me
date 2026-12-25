import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  ATTACHMENT_LIMITS,
  ConversationStore,
  buildApiMessages,
  classifyAttachment,
  cleanAttachmentName,
  createProvider,
  isSafeDataRef,
  resolveImages,
  textOf,
  toApiMessages,
} from '../dist/index.js';
import { startFakeServer } from './fake-server.ts';

/**
 * 添付。仕様: docs/spec/04-chat.md「添付」/ docs/spec/07-data.md「添付」
 * 種類を中身で決めること、会話の外のファイルを読ませないこと、送る形を見る。
 */

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const utf8 = (s: string) => new TextEncoder().encode(s);

test('種類は拡張子ではなく中身で決める', () => {
  // 拡張子が .txt でも中身が PNG なら画像
  const png = classifyAttachment('note.txt', PNG);
  assert.equal(png.kind, 'image');
  assert.equal(png.kind === 'image' && png.mimeType, 'image/png');
  const jpeg = classifyAttachment('photo', JPEG);
  assert.equal(jpeg.kind === 'image' && jpeg.mimeType, 'image/jpeg');
  // 拡張子が .png でも中身がテキストならテキスト
  const text = classifyAttachment('fake.png', utf8('ただの文字'));
  assert.equal(text.kind, 'text');
  assert.equal(text.kind === 'text' && text.textExcerpt, 'ただの文字');
});

test('PDF・バイナリ・UTF-8 でないもの・空・大きすぎるものは理由付きで断る', () => {
  const cases: Array<[string, Uint8Array, RegExp]> = [
    ['a.pdf', utf8('%PDF-1.7\n...'), /PDF はまだ付けられません/],
    ['a.bin', Uint8Array.from([1, 2, 0, 3]), /テキストでも対応する画像/],
    ['a.txt', Uint8Array.from([0x82, 0xa0, 0x82, 0xa2]), /UTF-8 のテキストとして読めない/],
    ['empty.txt', new Uint8Array(0), /空のファイル/],
    ['big.txt', new Uint8Array(ATTACHMENT_LIMITS.maxBytes + 1).fill(0x61), /上限/],
  ];
  for (const [name, data, why] of cases) {
    const c = classifyAttachment(name, data);
    assert.equal(c.kind, 'unsupported', name);
    assert.match(c.kind === 'unsupported' ? c.reason : '', why, name);
    assert.match(c.kind === 'unsupported' ? c.reason : '', new RegExp(name.replace('.', '\\.')));
  }
});

test('テキストは先頭 256KB までを送り、切ったことを残す。BOM は落とす', () => {
  const big = classifyAttachment('log.txt', utf8('あ'.repeat(100_000))); // 300KB
  assert.equal(big.kind, 'text');
  if (big.kind !== 'text') return;
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.textExcerpt) <= ATTACHMENT_LIMITS.textExcerptBytes);
  // 文字の途中で切らない
  assert.ok(!big.textExcerpt.includes('\ufffd'));
  const bom = classifyAttachment('bom.csv', utf8('\ufeffa,b'));
  assert.equal(bom.kind === 'text' && bom.textExcerpt, 'a,b');
  assert.equal(bom.kind === 'text' && bom.ext, 'csv');
});

test('名前からパスと制御文字を落とす', () => {
  assert.equal(cleanAttachmentName('C:\\Users\\me\\メモ.txt'), 'メモ.txt');
  assert.equal(cleanAttachmentName('../../etc/passwd'), 'passwd');
  assert.equal(cleanAttachmentName('a\u0000b\nc.txt'), 'abc.txt');
  assert.equal(cleanAttachmentName(''), '名前のないファイル');
});

test('dataRef はその会話の添付だけを指せる', () => {
  assert.equal(isSafeDataRef('01ABC', '01ABC.files/01XYZ.png'), true);
  assert.equal(isSafeDataRef('01ABC', '01DEF.files/01XYZ.png'), false);
  assert.equal(isSafeDataRef('01ABC', '01ABC.files/../../secret.png'), false);
  assert.equal(isSafeDataRef('01ABC', '01ABC.files/sub/x.png'), false);
  assert.equal(isSafeDataRef('01ABC', '/etc/passwd'), false);
});

async function tmpStore() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'akari-attach-'));
  return { root, store: new ConversationStore(root) };
}

test('添付を会話のフォルダへコピーし、メッセージに入れて読み戻せる', async () => {
  const { root, store } = await tmpStore();
  const conv = await store.create({ kind: 'chat', workspace: null });
  const img = await conv.saveAttachment('/home/me/画面.png', PNG);
  const file = await conv.saveAttachment('memo.md', utf8('# 見出し\n本文'));
  assert.equal(img.type, 'image');
  assert.equal(img.name, '画面.png');
  assert.match(img.dataRef, new RegExp(`^${conv.id}\\.files/[0-9A-Z]+\\.png$`));
  assert.equal(file.type, 'file');
  // 実体は会話のフォルダにあり、読み戻せる
  const back = await conv.readAttachment(img.dataRef);
  assert.deepEqual(new Uint8Array(back), PNG);
  const stat = await fs.stat(path.join(root, 'conversations', img.dataRef));
  if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600);
  // 会話の外は読ませない
  await assert.rejects(conv.readAttachment('../config.json'), /添付の参照が正しくありません/);
  // PDF は保存せずに断る
  await assert.rejects(conv.saveAttachment('a.pdf', utf8('%PDF-1.4')), /PDF/);

  await conv.append({
    role: 'user',
    content: [{ type: 'text', text: 'これ見て' }, img, file],
  });
  // 開き直しても形が残る
  const again = await store.open(conv.id);
  const m = again.thread()[0]!;
  assert.deepEqual(m.content.slice(1), [img, file]);
  // 表示・検索用の文字では名前の印になる。題には印を入れない
  assert.equal(textOf(m.content), 'これ見て[画像: 画面.png][添付: memo.md]');
  assert.equal(again.header.title, 'これ見て');
  // 本文が無ければ、添付の名前が題になる
  const only = await store.create({ kind: 'chat', workspace: null });
  await only.append({ role: 'user', content: [file] });
  assert.equal(only.header.title, '[添付: memo.md]');
  // ゴミ箱へ移すと添付も一緒に動き、戻すと読める
  await store.trash(conv.id);
  await store.restore(conv.id);
  const restored = await store.open(conv.id);
  assert.deepEqual(new Uint8Array(await restored.readAttachment(img.dataRef)), PNG);
});

test('送る本文にはテキストの添付の中身を埋め込み、画像は印と参照を付ける', async () => {
  const { store } = await tmpStore();
  const conv = await store.create({ kind: 'chat', workspace: null });
  const img = await conv.saveAttachment('a.png', PNG);
  const file = await conv.saveAttachment('memo.txt', utf8('中身です'));
  await conv.append({ role: 'user', content: [{ type: 'text', text: '質問' }, file, img] });
  const [msg] = toApiMessages(conv.thread());
  assert.equal(msg!.role, 'user');
  assert.equal(
    msg!.content,
    '質問\n\n<<<添付ファイル: memo.txt>>>\n中身です\n<<<ここまで: memo.txt>>>\n（「memo.txt」は添付した時点の中身です。その後に変わっていることがあります）\n\n[画像: a.png]',
  );
  assert.deepEqual(msg!.images, [{ mimeType: 'image/png', dataRef: img.dataRef, name: 'a.png' }]);
});

test('切ったテキストの添付は、切ったことを本文に書く', async () => {
  const { store } = await tmpStore();
  const conv = await store.create({ kind: 'chat', workspace: null });
  const file = await conv.saveAttachment('big.log', utf8('x'.repeat(300 * 1024)));
  await conv.append({ role: 'user', content: [file] });
  const [msg] = toApiMessages(conv.thread());
  assert.match(
    msg!.content,
    /「big\.log」は長いため、先頭の 256 KB だけ送っています。以降は省きました/,
  );
});

test('画像は送る直前に読む。読めない接続先・読めない実体では送らず、本文に書く', async () => {
  const messages = [
    {
      role: 'user' as const,
      content: '見て\n\n[画像: a.png]',
      images: [{ mimeType: 'image/png', dataRef: 'X.files/A.png', name: 'a.png' }],
    },
  ];
  const yes = await resolveImages(messages, { vision: true, read: async () => PNG });
  assert.equal(yes[0]!.images![0]!.data, Buffer.from(PNG).toString('base64'));
  assert.equal(yes[0]!.content, '見て\n\n[画像: a.png]');

  const no = await resolveImages(messages, {
    vision: false,
    read: async () => assert.fail('読めない接続先では実体を読まない'),
  });
  assert.equal(no[0]!.images, undefined);
  assert.equal(
    no[0]!.content,
    '見て\n\n[画像: a.png（この接続先は「画像を読める」の設定でないため送っていません）]',
  );

  const gone = await resolveImages(messages, {
    vision: true,
    read: async () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(gone[0]!.images, undefined);
  assert.match(gone[0]!.content, /添付の実体が読めなかったため送っていません/);
});

test('続けて並んだ利用者の発言を1つにまとめるとき、画像も引き継ぐ', () => {
  const merged = buildApiMessages([
    { role: 'user', content: 'A', images: [{ mimeType: 'image/png', dataRef: 'r1', name: '1' }] },
    { role: 'user', content: 'B', images: [{ mimeType: 'image/png', dataRef: 'r2', name: '2' }] },
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(
    merged[0]!.images!.map((i) => i.dataRef),
    ['r1', 'r2'],
  );
});

test('画像は OpenAI 互換の image_url（data URL）として送る', async () => {
  const s = await startFakeServer({ kind: 'text', chunks: ['ok'] });
  const ep = {
    id: 'ep_test',
    name: 'テスト',
    baseUrl: s.url,
    apiKeyRef: null,
    defaultModel: 'm',
    headers: {},
    timeoutMs: 5000,
    externalConsent: false,
    apiKey: null,
    isExternal: false,
    capabilities: {
      tools: 'auto',
      vision: 'yes',
      usageReported: false,
      streamsToolCalls: false,
      probedAt: null,
      probedModel: null,
    },
  } as never;
  const b64 = Buffer.from(PNG).toString('base64');
  for await (const _ of createProvider(ep).chat({
    model: 'm',
    messages: [
      { role: 'user', content: '前の発言' },
      { role: 'assistant', content: '前の応答' },
      {
        role: 'user',
        content: '見て',
        images: [{ mimeType: 'image/png', name: 'a.png', data: b64 }],
      },
    ],
  })) {
    // 流し切る
  }
  const body = s.requests.at(-1)!.body as { messages: Array<{ role: string; content: unknown }> };
  // 画像の無い発言は、これまでどおり文字列のまま
  assert.equal(body.messages[0]!.content, '前の発言');
  assert.deepEqual(body.messages[2]!.content, [
    { type: 'text', text: '見て' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
  ]);
  // 内部の項目（images）は送らない
  assert.equal('images' in body.messages[2]!, false);
  await s.close();
});

test('上限は設定（attachments）で変えられる。範囲外の値は設定として受け付けない', async () => {
  const { configSchema, attachmentLimits } = await import('../dist/index.js');
  const defaults = configSchema.parse({}).attachments;
  assert.deepEqual(defaults, { maxFileMB: 10, textLimitKB: 256, perMessage: 10 });
  assert.deepEqual(attachmentLimits(defaults), ATTACHMENT_LIMITS);

  const small = attachmentLimits({ maxFileMB: 1, textLimitKB: 1, perMessage: 2 });
  const big = classifyAttachment('big.bin', new Uint8Array(1024 * 1024 + 1).fill(0x61), small);
  assert.match(big.kind === 'unsupported' ? big.reason : '', /上限（1\.0 MB）/);
  const text = classifyAttachment('t.txt', utf8('a'.repeat(2000)), small);
  assert.equal(text.kind === 'text' && text.textExcerpt.length, 1024);
  assert.equal(text.kind === 'text' && text.truncated, true);

  for (const bad of [
    { maxFileMB: 0 },
    { maxFileMB: 101 },
    { textLimitKB: 4097 },
    { perMessage: 51 },
  ]) {
    assert.equal(configSchema.safeParse({ attachments: bad }).success, false, JSON.stringify(bad));
  }
});

test('添付は文脈の約25%まで: 付けた順に充て、収まらない分は先頭だけ・中身なしにする。添付した時点の写しと書く', async () => {
  const { renderFilesForModel, fileBudgetChars } = await import('../dist/index.js');
  const part = (name: string, n: number) => ({
    type: 'file' as const,
    name,
    mimeType: 'text/plain',
    dataRef: `x/${name}`,
    bytes: n,
    textExcerpt: 'あ'.repeat(n),
    truncated: false,
  });
  const budget = fileBudgetChars(8192)!;
  assert.equal(budget, Math.floor(8192 * 0.25 * 2.2));
  const [a, b, c] = renderFilesForModel(
    [part('a.txt', 1000), part('b.txt', 10_000), part('c.txt', 10)],
    budget,
  );
  assert.match(a!, /添付した時点の中身です/);
  assert.doesNotMatch(a!, /省きました/, '収まるものはそのまま');
  assert.match(b!, /文脈に収まるよう、先頭の .* だけ送っています/);
  assert.ok(b!.length < 10_000);
  assert.match(c!, /\[添付: c\.txt（文脈に収まらないため、中身は送っていません）\]/);
  // 文脈長が分からなければ絞らない
  assert.doesNotMatch(renderFilesForModel([part('b.txt', 10_000)], null)[0]!, /省きました/);
});
