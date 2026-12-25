import fs from 'node:fs/promises';
import path from 'node:path';
import { ulid } from '../util/ids.js';
import { akariHome, paths } from '../util/paths.js';
import { readJson, writeJsonAtomic, withFileQueue } from '../util/json.js';
import { AkariError } from '../util/errors.js';
import type { FinishReason, ProviderError, Usage } from '../provider/types.js';
import type { RunEndReason } from '../agent/events.js';
import type { Compaction } from '../context/digest.js';
import type { ConversationRecorder, InflightPartial, RecordedMessage } from '../agent/recorder.js';
import {
  classifyAttachment,
  cleanAttachmentName,
  cleanAttachmentPath,
  imageMarker,
  isSafeDataRef,
  renderFilesForModel,
  type AttachmentLimits,
  type FilePart,
  type ImagePart,
} from './attachments.js';

/**
 * 会話の保存。仕様: docs/spec/04-chat.md / docs/spec/07-data.md
 *
 *   conversations/<id>.json            見出し（小さい。原子的に書き直す）
 *   conversations/<id>.messages.jsonl  メッセージ（1行1件、追記のみ）
 *   conversations/<id>.inflight.json   生成中の途中経過（終わったら消す）
 *
 * メッセージを追記だけにするのは、エージェントの会話が道具の出力で大きくなり、
 * 生の記録を消さない約束のため大きくなる一方だから。書き直す方式では
 * 保存の時間が大きさに比例する。
 */

export const CONVERSATION_SCHEMA_VERSION = 1;
const TITLE_LENGTH = 40;
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * 会話のファイルの権限。エージェントが読んだファイルの中身やコマンドの出力が入るので、
 * 鍵（credentials.json）と同じく本人だけが読めるようにする（POSIX のみ。Windows では効かない）。
 */
const FILE_MODE = 0o600;

/** 添付（04-chat.md、07-data.md「添付」）。デスクトップの Chat で付ける。 */
export type ContentPart = { type: 'text'; text: string } | ImagePart | FilePart;

export type StoredToolCall = {
  id: string;
  name: string;
  argumentsRaw: string;
  origin: 'native' | 'prompted';
};

export type MessageMeta = {
  createdAt: string;
  runId?: string;
  step?: number;
  model?: string;
  endpointId?: string;
  usage?: Usage;
  finishReason?: FinishReason;
  error?: ProviderError;
  durationMs?: number;
  source?: 'akari';
  synthetic?: 'aborted' | 'dropped';
  interrupted?: 'process-exit';
  /** 「続ける」で書き足した時刻。同じ ID の行を後から書き加えた印（07-data.md）。 */
  revisedAt?: string;
};

export type StoredMessage = {
  id: string;
  parentId: string | null;
  role: 'user' | 'assistant' | 'tool';
  content: ContentPart[];
  reasoning?: string;
  toolCalls?: StoredToolCall[];
  toolCallId?: string;
  toolName?: string;
  ok?: boolean;
  origin?: 'native' | 'prompted';
  meta: MessageMeta;
};

export type RunSummary = {
  runId: string;
  startedAt: string;
  endedAt?: string;
  /** 終わり方。成功した実行だけを数えたい用途（将来のスキル化など）のために残す。 */
  reason?: RunEndReason | 'interrupted';
  model: string;
  endpointId: string;
  /** 実行していたプロセス。落ちた実行を見分けるため。 */
  pid: number;
};

export type ConversationKind = 'chat' | 'agent';

export type ConversationSettings = {
  endpointId?: string;
  model?: string;
  systemPrompt?: string;
};

export type ConversationHeader = {
  schemaVersion: number;
  id: string;
  kind: ConversationKind;
  title: string;
  titleSource: 'auto' | 'manual';
  workspace: string | null;
  projectId: string | null;
  activeLeafId: string | null;
  messageCount: number;
  settings: ConversationSettings;
  runs: RunSummary[];
  /** 文脈の圧縮の記録（16-context.md）。読めない形のものも消さずに残す。 */
  compactions: unknown[];
  createdAt: string;
  updatedAt: string;
};

/** 読んだときに見つかった問題。黙って飛ばさず、呼び出し側が表示する。 */
export type LoadProblem = { conversationId: string; message: string };

type InflightFile = {
  schemaVersion: number;
  pid: number;
  runId: string;
  step: number;
  model?: string;
  endpointId?: string;
  startedAt: string;
  text: string;
  reasoning: string;
  /** 「続ける」の途中経過なら、書き足している先のメッセージ。text は書き足した後の全文。 */
  revises?: string;
};

/** 検索で当たった会話。snippet は本文で当たった箇所の前後（タイトルだけで当たったなら null）。 */
export type ConversationSearchHit = {
  header: ConversationHeader;
  snippet: string | null;
  messageId: string | null;
};

/** ゴミ箱の中の会話。見出しが読めなければ kind は null。 */
export type TrashedConversation = {
  id: string;
  title: string;
  kind: ConversationKind | null;
  messageCount: number;
  /** プロジェクトと一緒にゴミ箱へ移したもの。 */
  withProject: boolean;
  /** 消した時刻。印が読めなければ null（自動では消えない）。 */
  deletedAt: string | null;
  /** 自動で消える時刻。 */
  purgeAt: string | null;
};

/** 検索のための正規化。全角英数と半角カナをそろえ、大文字小文字を区別しない。 */
export function normalizeForSearch(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

const SNIPPET_BEFORE = 24;
const SNIPPET_AFTER = 56;

function snippetAround(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(text.length, at + length + SNIPPET_AFTER);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

export type NewMessage = Omit<StoredMessage, 'id' | 'parentId' | 'meta'> & {
  meta?: Omit<MessageMeta, 'createdAt'>;
};

/** 本文の文字列（表示・検索・タイトル用）。添付は名前の印だけ出す。 */
export function textOf(content: ContentPart[]): string {
  return content
    .map((p) =>
      p.type === 'text'
        ? p.text
        : p.type === 'image'
          ? imageMarker(partName(p))
          : `[添付: ${partName(p)}]`,
    )
    .join('');
}

/** モデルへ送る本文。テキスト系の添付は中身を埋め込み、画像は印を置く（実体は別に渡す）。 */
export function apiTextOf(content: ContentPart[], fileBudget: number | null = null): string {
  const text = content
    .filter((p) => p.type === 'text')
    .map((p) => (p as { text: string }).text)
    .join('');
  // テキスト系の添付は、合わせて文脈の一定割合までにする（fileBudget は文字数。null なら絞らない）
  const files = content.filter(
    (p): p is FilePart => p.type === 'file' && typeof p.textExcerpt === 'string',
  );
  const rendered = renderFilesForModel(files, fileBudget);
  let next = 0;
  const blocks = content.flatMap((p) => {
    if (p.type === 'file' && typeof p.textExcerpt === 'string') return [rendered[next++]!];
    if (p.type === 'image') return [imageMarker(partName(p))];
    if (p.type === 'file') return [`[添付: ${partName(p)}]`];
    return [];
  });
  return [text, ...blocks].filter((s) => s !== '').join('\n\n');
}

/** 送る画像の参照。 */
export function imagesOf(
  content: ContentPart[],
): Array<{ mimeType: string; dataRef: string; name: string }> {
  return content
    .filter((p): p is ImagePart => p.type === 'image' && typeof p.dataRef === 'string')
    .map((p) => ({ mimeType: p.mimeType, dataRef: p.dataRef, name: partName(p) }));
}

function partName(p: ImagePart | FilePart): string {
  return typeof p.name === 'string' && p.name !== '' ? p.name : '名前のないファイル';
}

export class Conversation {
  readonly header: ConversationHeader;
  /** 新しい版で書かれた会話。読むだけにして、書き込まない（07-data.md）。 */
  readonly readOnly: boolean;
  readonly problems: LoadProblem[];
  private readonly store: ConversationStore;
  private readonly messages = new Map<string, StoredMessage>();
  private inflightStartedAt: string | null = null;

  constructor(
    store: ConversationStore,
    header: ConversationHeader,
    messages: StoredMessage[],
    readOnly: boolean,
    problems: LoadProblem[],
  ) {
    this.store = store;
    this.header = header;
    this.readOnly = readOnly;
    this.problems = problems;
    for (const m of messages) this.messages.set(m.id, m);
  }

  get id(): string {
    return this.header.id;
  }

  get(id: string): StoredMessage | undefined {
    return this.messages.get(id);
  }

  /** すべてのメッセージ（ファイルの順）。 */
  all(): StoredMessage[] {
    return [...this.messages.values()];
  }

  /** 先頭から末端までの道筋。既定は今表示している枝。 */
  thread(leafId: string | null = this.header.activeLeafId): StoredMessage[] {
    const out: StoredMessage[] = [];
    const seen = new Set<string>();
    let cur = leafId ? this.messages.get(leafId) : undefined;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      out.push(cur);
      cur = cur.parentId ? this.messages.get(cur.parentId) : undefined;
    }
    return out.reverse();
  }

  /**
   * 1件足し、それを今の末端にする。既定は今の末端の子。parentId を渡すと、その子として
   * 枝を生やす（編集・再生成。04-chat.md「枝」）。ID を渡せばそれを使う（実行エンジンが振った ID）。
   */
  async append(
    input: NewMessage,
    opts: { id?: string; parentId?: string | null } = {},
  ): Promise<StoredMessage> {
    this.assertWritable();
    const parentId = opts.parentId === undefined ? this.header.activeLeafId : opts.parentId;
    if (parentId !== null && !this.messages.has(parentId)) {
      throw new AkariError(
        'conversation.noMessage',
        `メッセージ ${parentId} がこの会話にありません。`,
      );
    }
    const message: StoredMessage = {
      ...input,
      id: opts.id ?? ulid(),
      parentId,
      meta: { ...input.meta, createdAt: new Date().toISOString() },
    };
    await appendLine(this.store.messagesPath(this.id), JSON.stringify(message));
    this.messages.set(message.id, message);
    this.header.activeLeafId = message.id;
    this.header.messageCount = this.messages.size;
    if (this.header.titleSource === 'auto' && this.header.title === '' && message.role === 'user') {
      // 添付の印は題に入れない。本文が無ければ添付の名前で
      const plain = message.content
        .filter((c) => c.type === 'text')
        .map((c) => (c as { text: string }).text)
        .join('');
      this.header.title = makeTitle(plain.trim() !== '' ? plain : textOf(message.content));
    }
    await this.saveHeader();
    return message;
  }

  /**
   * 添付を会話のフォルダへコピーし、メッセージに入れるパートを返す（07-data.md「添付」）。
   * 付けられないもの（PDF・バイナリ・大きすぎる）は理由を添えて断る。
   */
  async saveAttachment(
    name: string,
    data: Uint8Array,
    limits?: AttachmentLimits,
    opts: { keepPath?: boolean } = {},
  ): Promise<ImagePart | FilePart> {
    this.assertWritable();
    // 作業フォルダのファイルは、どこのファイルかをモデルが分かるよう相対パスごと名前にする
    const shown = opts.keepPath ? cleanAttachmentPath(name) : cleanAttachmentName(name);
    const c = classifyAttachment(shown, data, limits);
    if (c.kind === 'unsupported') throw new AkariError('attachment.unsupported', c.reason);
    const dataRef = `${this.id}.files/${ulid()}.${c.ext}`;
    const file = path.join(this.store.dir, dataRef);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data, { mode: FILE_MODE });
    return c.kind === 'image'
      ? { type: 'image', mimeType: c.mimeType, dataRef, name: shown, bytes: c.bytes }
      : {
          type: 'file',
          name: shown,
          mimeType: c.mimeType,
          dataRef,
          bytes: c.bytes,
          textExcerpt: c.textExcerpt,
          truncated: c.truncated,
        };
  }

  /** 添付の実体を読む。その会話の添付を指していなければ読まない。 */
  async readAttachment(dataRef: string): Promise<Buffer> {
    if (!isSafeDataRef(this.id, dataRef)) {
      throw new AkariError(
        'attachment.badRef',
        `添付の参照が正しくありません: ${dataRef.slice(0, 80)}`,
      );
    }
    return fs.readFile(path.join(this.store.dir, dataRef));
  }

  /** ある位置の子（同じ親を持つ兄弟）。作られた順。parentId が null なら先頭の発言たち。 */
  children(parentId: string | null): StoredMessage[] {
    return [...this.messages.values()]
      .filter((m) => m.parentId === parentId)
      .sort((a, b) =>
        a.meta.createdAt === b.meta.createdAt
          ? a.id.localeCompare(b.id)
          : a.meta.createdAt.localeCompare(b.meta.createdAt),
      );
  }

  /** その枝の末端。各段で、いちばん新しく作られた子を辿る。 */
  latestLeaf(messageId: string): string {
    const seen = new Set<string>();
    let cur = messageId;
    for (;;) {
      seen.add(cur);
      const next = this.children(cur).at(-1);
      if (!next || seen.has(next.id)) return cur;
      cur = next.id;
    }
  }

  /** 表示する枝を変える（今の末端を移す）。メッセージは変えない。 */
  async setActiveLeaf(leafId: string | null): Promise<void> {
    this.assertWritable();
    if (leafId !== null && !this.messages.has(leafId)) {
      throw new AkariError(
        'conversation.noMessage',
        `メッセージ ${leafId} がこの会話にありません。`,
      );
    }
    this.header.activeLeafId = leafId;
    await this.saveHeader();
  }

  /**
   * 既存のメッセージを書き直した版を、同じ ID の行として書き加える（「続ける」）。
   * 元の行は消さない。読むときは後の行を使う（07-data.md）。枝と今の末端は変えない。
   */
  async revise(
    messageId: string,
    patch: Pick<StoredMessage, 'content'> & {
      reasoning?: string;
      meta: Omit<MessageMeta, 'createdAt' | 'revisedAt'>;
    },
  ): Promise<StoredMessage> {
    this.assertWritable();
    const old = this.messages.get(messageId);
    if (!old) {
      throw new AkariError(
        'conversation.noMessage',
        `メッセージ ${messageId} がこの会話にありません。`,
      );
    }
    const { reasoning: _oldReasoning, ...rest } = old;
    const message: StoredMessage = {
      ...rest,
      content: patch.content,
      ...(patch.reasoning ? { reasoning: patch.reasoning } : {}),
      meta: { ...patch.meta, createdAt: old.meta.createdAt, revisedAt: new Date().toISOString() },
    };
    await appendLine(this.store.messagesPath(this.id), JSON.stringify(message));
    this.messages.set(message.id, message);
    await this.saveHeader();
    return message;
  }

  /** 圧縮の記録を足す。生のメッセージは変えない（16-context.md）。 */
  async addCompaction(c: Compaction): Promise<void> {
    this.assertWritable();
    this.header.compactions.push(c);
    await this.saveHeader();
  }

  /** いちばん新しい圧縮の記録。形が読めないものは使わない（推測で補わない）。 */
  latestCompaction(): Compaction | null {
    for (let i = this.header.compactions.length - 1; i >= 0; i--) {
      const c = this.header.compactions[i] as Partial<Compaction> | undefined;
      if (
        c &&
        typeof c.id === 'string' &&
        Array.isArray(c.coveredMessageIds) &&
        typeof c.digest === 'object' &&
        c.digest !== null
      ) {
        return c as Compaction;
      }
    }
    return null;
  }

  /** プロジェクトへ移す・外す（06-work-and-code.md）。次の送信から、そのプロジェクトの指示と資料が効く。 */
  async setProject(projectId: string | null): Promise<void> {
    this.assertWritable();
    this.header.projectId = projectId;
    await this.saveHeader();
  }

  async updateSettings(patch: ConversationSettings): Promise<void> {
    this.assertWritable();
    this.header.settings = { ...this.header.settings, ...patch };
    await this.saveHeader();
  }

  async setTitle(title: string): Promise<void> {
    this.assertWritable();
    this.header.title = title;
    this.header.titleSource = 'manual';
    await this.saveHeader();
  }

  async runStarted(run: { runId: string; model: string; endpointId: string }): Promise<void> {
    this.assertWritable();
    this.header.runs.push({ ...run, startedAt: new Date().toISOString(), pid: process.pid });
    await this.saveHeader();
  }

  async runEnded(runId: string, reason: RunSummary['reason']): Promise<void> {
    this.assertWritable();
    const run = this.header.runs.find((r) => r.runId === runId);
    if (!run) return;
    run.endedAt = new Date().toISOString();
    run.reason = reason;
    await this.saveHeader();
  }

  /** 生成中の途中経過。落ちたときに、ここまでの応答を残すため（07-data.md）。 */
  async setInflight(
    partial:
      | (InflightPartial & { runId: string; model?: string; endpointId?: string; revises?: string })
      | null,
  ): Promise<void> {
    if (this.readOnly) return;
    const file = this.store.inflightPath(this.id);
    if (partial === null) {
      this.inflightStartedAt = null;
      await fs.rm(file, { force: true });
      return;
    }
    this.inflightStartedAt ??= new Date().toISOString();
    const data: InflightFile = {
      schemaVersion: CONVERSATION_SCHEMA_VERSION,
      pid: process.pid,
      startedAt: this.inflightStartedAt,
      ...partial,
    };
    await writeJsonAtomic(file, data, FILE_MODE);
  }

  /** 実行エンジンに渡す記録係。 */
  /**
   * parentId を渡すと、最初に記録するメッセージをその子にする（編集・再生成で枝を生やす）。
   * 2件目からは、いつもどおり今の末端の子になる。
   */
  recorder(opts: {
    model: string;
    endpointId: string;
    parentId?: string | null;
  }): ConversationRecorder {
    const { parentId, ...run } = opts;
    let branchFrom = parentId;
    return {
      runStarted: (runId) => this.runStarted({ runId, ...run }),
      runEnded: (runId, reason) => this.runEnded(runId, reason),
      inflight: (runId, partial) =>
        this.setInflight(partial === null ? null : { ...partial, runId, ...run }),
      record: async (runId, m) => {
        const at = branchFrom;
        branchFrom = undefined;
        await this.append(fromRecorded(m, runId, run), {
          id: m.id,
          ...(at !== undefined ? { parentId: at } : {}),
        });
      },
      compacted: (c) => this.addCompaction(c),
    };
  }

  /**
   * 止まった応答の続きを書く実行の記録係（「続ける」。04-chat.md「停止」）。
   * 新しいメッセージは作らず、元のメッセージに書き足した版を同じ ID で書き加える。
   * 途中経過も書き足した後の全文で残すので、途中で落ちても同じ吹き出しに残る。
   */
  continuationRecorder(
    baseId: string,
    opts: { model: string; endpointId: string },
  ): ConversationRecorder {
    const base = this.messages.get(baseId);
    if (!base || base.role !== 'assistant') {
      throw new AkariError('conversation.noMessage', `続きを書く応答 ${baseId} がありません。`);
    }
    const baseText = textOf(base.content);
    const baseReasoning = base.reasoning ?? '';
    const baseDuration = base.meta.durationMs ?? 0;
    return {
      runStarted: (runId) => this.runStarted({ runId, ...opts }),
      runEnded: (runId, reason) => this.runEnded(runId, reason),
      inflight: (runId, partial) =>
        this.setInflight(
          partial === null
            ? null
            : {
                ...partial,
                text: baseText + partial.text,
                reasoning: joinReasoning(baseReasoning, partial.reasoning),
                runId,
                ...opts,
                revises: baseId,
              },
        ),
      record: async (runId, m) => {
        // 続きの実行が記録するのは応答だけ（利用者の発言は足さない）
        if (m.role !== 'assistant') return;
        const reasoning = joinReasoning(baseReasoning, m.reasoning ?? '');
        await this.revise(baseId, {
          content: [{ type: 'text', text: baseText + m.text }],
          ...(reasoning ? { reasoning } : {}),
          meta: {
            runId,
            ...(base.meta.step !== undefined ? { step: base.meta.step } : {}),
            model: opts.model,
            endpointId: opts.endpointId,
            ...(m.usage ? { usage: m.usage } : {}),
            ...(m.finishReason ? { finishReason: m.finishReason } : {}),
            ...(m.error ? { error: m.error } : {}),
            durationMs: baseDuration + (m.durationMs ?? 0),
          },
        });
      },
      compacted: (c) => this.addCompaction(c),
    };
  }

  private assertWritable(): void {
    if (this.readOnly) {
      throw new AkariError(
        'conversation.readOnly',
        `会話 ${this.id} は新しい版の Akari で保存されているため、書き込めません。`,
        { hint: 'Akari を更新してください。' },
      );
    }
  }

  private async saveHeader(): Promise<void> {
    this.header.updatedAt = new Date().toISOString();
    await writeJsonAtomic(this.store.headerPath(this.id), this.header, FILE_MODE);
  }
}

function fromRecorded(
  m: RecordedMessage,
  runId: string,
  opts: { model: string; endpointId: string },
): NewMessage {
  const text = (t: string): ContentPart[] => [{ type: 'text', text: t }];
  if (m.role === 'user') {
    return {
      role: 'user',
      content: [...text(m.text), ...(m.attachments ?? [])],
      meta: { runId, ...(m.source ? { source: m.source } : {}) },
    };
  }
  if (m.role === 'assistant') {
    return {
      role: 'assistant',
      content: text(m.text),
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
      ...(m.toolCalls && m.toolCalls.length > 0
        ? {
            toolCalls: m.toolCalls.map((c) => ({
              id: c.id,
              name: c.name,
              argumentsRaw: c.argumentsRaw,
              origin: c.origin,
            })),
          }
        : {}),
      meta: {
        runId,
        step: m.step,
        model: opts.model,
        endpointId: opts.endpointId,
        ...(m.usage ? { usage: m.usage } : {}),
        ...(m.finishReason ? { finishReason: m.finishReason } : {}),
        ...(m.error ? { error: m.error } : {}),
        ...(m.durationMs !== undefined ? { durationMs: m.durationMs } : {}),
      },
    };
  }
  return {
    role: 'tool',
    content: text(m.content),
    toolCallId: m.toolCallId,
    toolName: m.toolName,
    ok: m.ok,
    origin: m.origin,
    meta: { runId, step: m.step, ...(m.synthetic ? { synthetic: m.synthetic } : {}) },
  };
}

export class ConversationStore {
  readonly root: string;

  constructor(root: string = akariHome()) {
    this.root = root;
  }

  get dir(): string {
    return paths.conversations(this.root);
  }

  headerPath(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  messagesPath(id: string): string {
    return path.join(this.dir, `${id}.messages.jsonl`);
  }

  inflightPath(id: string): string {
    return path.join(this.dir, `${id}.inflight.json`);
  }

  async create(init: {
    kind: ConversationKind;
    workspace: string | null;
    settings?: ConversationSettings;
    projectId?: string | null;
  }): Promise<Conversation> {
    const now = new Date().toISOString();
    const header: ConversationHeader = {
      schemaVersion: CONVERSATION_SCHEMA_VERSION,
      id: ulid(),
      kind: init.kind,
      title: '',
      titleSource: 'auto',
      workspace: init.workspace,
      projectId: init.projectId ?? null,
      activeLeafId: null,
      messageCount: 0,
      settings: init.settings ?? {},
      runs: [],
      compactions: [],
      createdAt: now,
      updatedAt: now,
    };
    await writeJsonAtomic(this.headerPath(header.id), header, FILE_MODE);
    return new Conversation(this, header, [], false, []);
  }

  /** 開く。ID は前方一致でよい。途中経過が残っていれば、落ちた応答として回収する。 */
  async open(idOrPrefix: string): Promise<Conversation> {
    const id = await this.resolveId(idOrPrefix);
    const problems: LoadProblem[] = [];
    const read = await readJson<Partial<ConversationHeader>>(this.headerPath(id));
    if (read.status !== 'ok') {
      throw new AkariError('conversation.unreadable', `会話 ${id} の見出しが読めません。`, {
        detail: read.status === 'unreadable' ? read.error.message : 'ファイルがありません',
      });
    }
    const header = normalizeHeader(read.value, id);
    const readOnly = header.schemaVersion > CONVERSATION_SCHEMA_VERSION;
    if (readOnly) {
      problems.push({
        conversationId: id,
        message: `新しい版（schemaVersion ${header.schemaVersion}）で保存された会話です。読むだけにします。`,
      });
    }

    const messages = await readMessages(this.messagesPath(id), id, problems);
    const conv = new Conversation(this, header, messages, readOnly, problems);
    header.messageCount = messages.length;

    if (!readOnly) await this.recover(conv, problems);
    return conv;
  }

  /** 落ちたプロセスの途中経過と、終わりの記録が無い実行を片付ける。 */
  private async recover(conv: Conversation, problems: LoadProblem[]): Promise<void> {
    const inflight = await readJson<InflightFile>(this.inflightPath(conv.id));
    if (inflight.status === 'ok') {
      const f = inflight.value;
      if (f.pid !== process.pid && isAlive(f.pid)) {
        problems.push({
          conversationId: conv.id,
          message: `この会話は別のプロセス（PID ${f.pid}）で実行中です。`,
        });
      } else if (f.revises && conv.get(f.revises)) {
        // 「続ける」の途中で落ちた。書き足した分までを、同じ吹き出しに残す
        const base = conv.get(f.revises)!;
        await conv.revise(f.revises, {
          content: [{ type: 'text', text: f.text ?? '' }],
          ...(f.reasoning ? { reasoning: f.reasoning } : {}),
          meta: {
            runId: f.runId,
            ...(base.meta.step !== undefined ? { step: base.meta.step } : {}),
            ...(f.model ? { model: f.model } : {}),
            ...(f.endpointId ? { endpointId: f.endpointId } : {}),
            ...(base.meta.durationMs !== undefined ? { durationMs: base.meta.durationMs } : {}),
            finishReason: 'aborted',
            interrupted: 'process-exit',
          },
        });
        await fs.rm(this.inflightPath(conv.id), { force: true });
        problems.push({
          conversationId: conv.id,
          message: 'プロセスが途中で終わった「続ける」を、そこまで書き足した応答として残しました。',
        });
      } else {
        await conv.append({
          role: 'assistant',
          content: [{ type: 'text', text: f.text ?? '' }],
          ...(f.reasoning ? { reasoning: f.reasoning } : {}),
          meta: {
            runId: f.runId,
            step: f.step,
            ...(f.model ? { model: f.model } : {}),
            ...(f.endpointId ? { endpointId: f.endpointId } : {}),
            finishReason: 'aborted',
            interrupted: 'process-exit',
          },
        });
        await fs.rm(this.inflightPath(conv.id), { force: true });
        problems.push({
          conversationId: conv.id,
          message: 'プロセスが途中で終わった応答を「途中で止まった応答」として残しました。',
        });
      }
    } else if (inflight.status === 'unreadable') {
      problems.push({
        conversationId: conv.id,
        message: `生成中の途中経過のファイルが読めません（${this.inflightPath(conv.id)}）。消さずに残しています。`,
      });
    }

    let changed = false;
    for (const run of conv.header.runs) {
      if (run.endedAt === undefined && run.pid !== process.pid && !isAlive(run.pid)) {
        run.reason = 'interrupted';
        run.endedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) await writeJsonAtomic(this.headerPath(conv.id), conv.header, FILE_MODE);
  }

  /** ID を確定させる。前方一致が複数に当たれば、候補を示して止める（推測しない）。 */
  async resolveId(idOrPrefix: string): Promise<string> {
    const wanted = idOrPrefix.trim().toUpperCase();
    if (wanted === '' || !/^[0-9A-Z]+$/.test(wanted)) {
      throw new AkariError('conversation.notFound', `会話 "${idOrPrefix}" が見つかりません。`);
    }
    const ids = await this.ids();
    if (ids.includes(wanted)) return wanted;
    const hits = ids.filter((id) => id.startsWith(wanted));
    if (hits.length === 1) return hits[0]!;
    if (hits.length === 0) {
      throw new AkariError('conversation.notFound', `会話 "${idOrPrefix}" が見つかりません。`, {
        hint: 'akari conversations で一覧を確認できます。',
      });
    }
    throw new AkariError(
      'conversation.ambiguous',
      `"${idOrPrefix}" に当たる会話が ${hits.length} 件あります。もう少し長く指定してください。`,
      { detail: hits.slice(0, 10).join('\n') },
    );
  }

  /** 見出しだけを読んで一覧にする。更新の新しい順。 */
  async list(
    filter: {
      kind?: ConversationKind;
      workspace?: string;
      /** そのプロジェクトの会話だけ。null ならプロジェクトに入っていない会話だけ。 */
      projectId?: string | null;
      limit?: number;
    } = {},
  ): Promise<{ items: ConversationHeader[]; problems: LoadProblem[] }> {
    const items: ConversationHeader[] = [];
    const problems: LoadProblem[] = [];
    for (const id of await this.ids()) {
      const read = await readJson<Partial<ConversationHeader>>(this.headerPath(id));
      if (read.status !== 'ok') {
        problems.push({ conversationId: id, message: `会話 ${id} の見出しが読めません。` });
        continue;
      }
      const h = normalizeHeader(read.value, id);
      if (filter.kind && h.kind !== filter.kind) continue;
      if (filter.workspace !== undefined && h.workspace !== filter.workspace) continue;
      if (filter.projectId !== undefined && h.projectId !== filter.projectId) continue;
      items.push(h);
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { items: filter.limit ? items.slice(0, filter.limit) : items, problems };
  }

  async latest(filter: {
    kind: ConversationKind;
    workspace?: string;
    projectId?: string | null;
  }): Promise<ConversationHeader | null> {
    return (await this.list({ ...filter, limit: 1 })).items[0] ?? null;
  }

  /**
   * ゴミ箱へ移す。消さない（07-data.md）。30日を過ぎたゴミ箱の会話は、このときに片付ける。
   */
  async trash(
    idOrPrefix: string,
    /** 削除の印に書き足すこと（プロジェクトと一緒に移したときの projectId など）。 */
    mark: Record<string, unknown> = {},
  ): Promise<{ id: string; messageCount: number; purged: number }> {
    const id = await this.resolveId(idOrPrefix);
    const read = await readJson<Partial<ConversationHeader>>(this.headerPath(id));
    const messageCount = read.status === 'ok' ? (read.value.messageCount ?? 0) : 0;
    const dest = path.join(this.trashDir, id);
    await fs.mkdir(dest, { recursive: true });
    for (const file of [this.headerPath(id), this.messagesPath(id), this.inflightPath(id)]) {
      await fs
        .rename(file, path.join(dest, path.basename(file)))
        .catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        });
    }
    const files = path.join(this.dir, `${id}.files`);
    await fs.rename(files, path.join(dest, `${id}.files`)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    await writeJsonAtomic(
      path.join(dest, 'deleted.json'),
      { ...mark, deletedAt: new Date().toISOString() },
      FILE_MODE,
    );
    const purged = await this.purgeTrash();
    return { id, messageCount, purged };
  }

  /** 30日を過ぎたゴミ箱の会話を消す。消した件数を返す。 */
  async purgeTrash(now: number = Date.now()): Promise<number> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.trashDir);
    } catch {
      return 0;
    }
    let purged = 0;
    for (const name of entries) {
      const marker = await readJson<{ deletedAt?: string }>(
        path.join(this.trashDir, name, 'deleted.json'),
      );
      // 印が読めないものは消さない（いつ消されたか分からないものを消さない）
      if (marker.status !== 'ok' || typeof marker.value.deletedAt !== 'string') continue;
      const at = Date.parse(marker.value.deletedAt);
      if (Number.isNaN(at) || now - at < TRASH_RETENTION_MS) continue;
      await fs.rm(path.join(this.trashDir, name), { recursive: true, force: true });
      purged += 1;
    }
    return purged;
  }

  /**
   * 会話を探す（04-chat.md「検索」）。タイトルと本文（利用者とモデルの発言。思考と道具の結果は除く）を、
   * 大文字小文字・全角半角を区別しない部分一致で。全部の会話ファイルを順に読む（索引は作らない）。
   * 読むだけで、途中経過の回収はしない（生成中の会話を壊さないため）。枝分かれした版も探す。
   */
  async search(
    query: string,
    filter: { kind?: ConversationKind; limit?: number } = {},
  ): Promise<{ items: ConversationSearchHit[]; problems: LoadProblem[] }> {
    const needle = normalizeForSearch(query.trim());
    const { items: headers, problems } = await this.list(filter.kind ? { kind: filter.kind } : {});
    if (needle === '') return { items: [], problems };
    const limit = filter.limit ?? 50;
    const hits: ConversationSearchHit[] = [];
    for (const header of headers) {
      if (hits.length >= limit) break;
      const title = normalizeForSearch(header.title);
      const messages = await readMessages(this.messagesPath(header.id), header.id, problems);
      let found: ConversationSearchHit | null = null;
      for (const m of messages) {
        if (m.role === 'tool' || m.meta.source === 'akari') continue;
        const original = textOf(m.content);
        const text = normalizeForSearch(original);
        const at = text.indexOf(needle);
        if (at >= 0) {
          // 長さが変わらなければ位置がそろうので、元の文で見せる（そろわなければ正規化した文で）
          const shown = text.length === original.length ? original : text;
          found = { header, snippet: snippetAround(shown, at, needle.length), messageId: m.id };
          break;
        }
      }
      if (!found && title.includes(needle)) found = { header, snippet: null, messageId: null };
      if (found) hits.push(found);
    }
    return { items: hits, problems };
  }

  /** ゴミ箱の中身。消した新しい順。印が読めないもの（いつ消したか分からない）も出す。 */
  async listTrash(): Promise<TrashedConversation[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.trashDir);
    } catch {
      return [];
    }
    const out: TrashedConversation[] = [];
    for (const id of names) {
      if (!/^[0-9A-Z]{1,40}$/.test(id)) continue;
      const dir = path.join(this.trashDir, id);
      const head = await readJson<Partial<ConversationHeader>>(path.join(dir, `${id}.json`));
      const mark = await readJson<{ deletedAt?: string; projectId?: string }>(
        path.join(dir, 'deleted.json'),
      );
      const deletedAt =
        mark.status === 'ok' && typeof mark.value.deletedAt === 'string'
          ? mark.value.deletedAt
          : null;
      const h = head.status === 'ok' ? normalizeHeader(head.value, id) : null;
      out.push({
        id,
        title: h?.title ?? '',
        kind: h?.kind ?? null,
        messageCount: h?.messageCount ?? 0,
        // プロジェクトと一緒にゴミ箱へ移したもの（プロジェクトを戻すと一緒に戻る）
        withProject: mark.status === 'ok' && typeof mark.value.projectId === 'string',
        deletedAt,
        purgeAt:
          deletedAt === null
            ? null
            : new Date(Date.parse(deletedAt) + TRASH_RETENTION_MS).toISOString(),
      });
    }
    out.sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''));
    return out;
  }

  /**
   * ゴミ箱から元の場所へ戻す（07-data.md「削除」）。同じ ID の会話がすでにあれば戻さない（上書きしない）。
   */
  async restore(id: string): Promise<{ id: string }> {
    if (!/^[0-9A-Z]{1,40}$/.test(id)) {
      throw new AkariError('conversation.notFound', `ゴミ箱に会話 "${id}" がありません。`);
    }
    const src = path.join(this.trashDir, id);
    let names: string[];
    try {
      names = await fs.readdir(src);
    } catch {
      throw new AkariError('conversation.notFound', `ゴミ箱に会話 "${id}" がありません。`);
    }
    const moving = names.filter((n) => n !== 'deleted.json');
    for (const n of moving) {
      if (await exists(path.join(this.dir, n))) {
        throw new AkariError(
          'conversation.restoreConflict',
          `同じ ID の会話（${id}）がすでにあるため、戻せません。`,
          { hint: '上書きはしません。ゴミ箱の中身はそのまま残しています。' },
        );
      }
    }
    await fs.mkdir(this.dir, { recursive: true });
    for (const n of moving) await fs.rename(path.join(src, n), path.join(this.dir, n));
    await fs.rm(src, { recursive: true, force: true });
    return { id };
  }

  /** ゴミ箱を空にする。消した件数を返す。 */
  async emptyTrash(): Promise<number> {
    let names: string[];
    try {
      names = await fs.readdir(this.trashDir);
    } catch {
      return 0;
    }
    for (const n of names)
      await fs.rm(path.join(this.trashDir, n), { recursive: true, force: true });
    return names.length;
  }

  private get trashDir(): string {
    return path.join(paths.trash(this.root), 'conversations');
  }

  private async ids(): Promise<string[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return [];
    }
    return names
      .filter((n) => /^[0-9A-Z]{26}\.json$/.test(n))
      .map((n) => n.slice(0, -'.json'.length));
  }
}

/** 足りない項目を補う。知らない項目は消さない。 */
function normalizeHeader(raw: Partial<ConversationHeader>, id: string): ConversationHeader {
  return {
    ...raw,
    schemaVersion: typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 1,
    id: raw.id ?? id,
    kind: raw.kind === 'chat' ? 'chat' : 'agent',
    title: typeof raw.title === 'string' ? raw.title : '',
    titleSource: raw.titleSource === 'manual' ? 'manual' : 'auto',
    workspace: typeof raw.workspace === 'string' ? raw.workspace : null,
    projectId: typeof raw.projectId === 'string' ? raw.projectId : null,
    activeLeafId: typeof raw.activeLeafId === 'string' ? raw.activeLeafId : null,
    messageCount: typeof raw.messageCount === 'number' ? raw.messageCount : 0,
    settings: raw.settings ?? {},
    runs: Array.isArray(raw.runs) ? raw.runs : [],
    compactions: Array.isArray(raw.compactions) ? raw.compactions : [],
    createdAt: raw.createdAt ?? new Date(0).toISOString(),
    updatedAt: raw.updatedAt ?? raw.createdAt ?? new Date(0).toISOString(),
  };
}

/** メッセージのファイルを読む。読めない行は飛ばし、何行目かを知らせる（行は消さない）。 */
async function readMessages(
  file: string,
  conversationId: string,
  problems: LoadProblem[],
): Promise<StoredMessage[]> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const lines = raw.split('\n');
  const endsWithNewline = raw.endsWith('\n');
  const byId = new Map<string, StoredMessage>();
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    const isLast = i === lines.length - 1 && !endsWithNewline;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      problems.push({
        conversationId,
        message: `${i + 1}行目が読めません${isLast ? '（最後の行。書き込みの途中で止まった可能性）' : ''}。ファイルには残しています。`,
      });
      return;
    }
    if (!isMessage(value)) {
      problems.push({
        conversationId,
        message: `${i + 1}行目はメッセージの形をしていません。ファイルには残しています。`,
      });
      return;
    }
    if (byId.has(value.id) && !value.meta.revisedAt) {
      problems.push({
        conversationId,
        message: `${i + 1}行目のメッセージ ${value.id} は前にもあります。後の行を使います。`,
      });
    }
    byId.set(value.id, value);
  });
  return [...byId.values()];
}

function isMessage(v: unknown): v is StoredMessage {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    typeof m.id === 'string' &&
    (m.parentId === null || typeof m.parentId === 'string') &&
    (m.role === 'user' || m.role === 'assistant' || m.role === 'tool') &&
    Array.isArray(m.content) &&
    typeof m.meta === 'object' &&
    m.meta !== null
  );
}

/**
 * 1行を追記する。直前の行が途中で切れていれば、まず改行を入れてから書く
 * （壊れた行に繋げて、正しい行まで読めなくしないため）。07-data.md「追記の規則」
 */
async function appendLine(file: string, line: string): Promise<void> {
  await withFileQueue(file, async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    let prefix = '';
    try {
      const st = await fs.stat(file);
      if (st.size > 0) {
        const h = await fs.open(file, 'r');
        try {
          const b = Buffer.alloc(1);
          await h.read(b, 0, 1, st.size - 1);
          if (b[0] !== 0x0a) prefix = '\n';
        } finally {
          await h.close();
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // 1回の書き込みで足す。別プロセスからの追記と1行の中で混ざりにくくするため。
    const buf = Buffer.from(prefix + line + '\n', 'utf8');
    const h = await fs.open(file, 'a', FILE_MODE);
    try {
      let written = 0;
      while (written < buf.length) {
        const r = await h.write(buf, written, buf.length - written);
        written += r.bytesWritten;
      }
      await h.datasync();
    } finally {
      await h.close();
    }
  });
}

function makeTitle(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > TITLE_LENGTH ? `${flat.slice(0, TITLE_LENGTH)}…` : flat;
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // 権限が無いだけなら生きている
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function joinReasoning(a: string, b: string): string {
  return a && b ? `${a}\n\n${b}` : a || b;
}
