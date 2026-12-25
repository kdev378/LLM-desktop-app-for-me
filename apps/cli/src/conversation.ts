import {
  ConversationStore,
  getProviderError,
  isAkariError,
  toApiMessages,
  resolveImages,
  toTranscript,
  tildify,
  windowTokensFor,
  type ChatMessage,
  type TranscriptEntry,
  type Conversation,
  type ConversationKind,
  type ConversationSettings,
} from '@akari/core';
import type { CliContext } from './context.js';
import { note } from './term.js';
import { ExitError, EXIT } from './exit.js';

/**
 * run / chat が、どの会話に書くか・続きをどう読むかを決める。
 * 仕様: docs/spec/10-cli.md（-c / --conversation / --no-save）
 */

export type ConversationOptions = {
  continue?: boolean;
  conversation?: string;
  /** commander の --no-save は save === false になる */
  save?: boolean;
};

export type ConversationChoice = {
  /** 書き込む先。--no-save なら null。 */
  target: Conversation | null;
  /** 続きを始めるときの、これまでのやり取り（モデルへ送る形。chat 用。システムプロンプトは含まない）。 */
  history: ChatMessage[];
  /** 続きを始めるときの、これまでの生の記録（run 用。実行エンジンが組み立てる）。 */
  transcript: TranscriptEntry[];
  /** 続きから始めたか。 */
  continued: boolean;
  /** 読んだ会話（続きの場合）。保存しなくても設定の引き継ぎに使う。 */
  source: Conversation | null;
};

export async function chooseConversation(
  ctx: CliContext,
  opts: ConversationOptions,
  init: {
    kind: ConversationKind;
    workspace: string | null;
    settings: ConversationSettings;
    /** --project で選んだプロジェクト。新しい会話はそこに入り、-c はそこの直近を続ける。 */
    projectId?: string | null;
  },
  /** 今の接続先が「画像を読める」か。デスクトップで付けた画像を、続きで送るかを決める。 */
  vision = false,
): Promise<ConversationChoice> {
  const store = new ConversationStore(ctx.root);
  const save = opts.save !== false;

  if (opts.continue && opts.conversation) {
    throw new ExitError(EXIT.usage, '-c と --conversation は同時に使えません。');
  }

  let source: Conversation | null = null;
  if (opts.conversation) {
    source = await openOrExit(store, opts.conversation);
  } else if (opts.continue) {
    const latest = await store.latest({
      kind: init.kind,
      ...(init.workspace !== null ? { workspace: init.workspace } : {}),
      ...(init.projectId ? { projectId: init.projectId } : {}),
    });
    if (!latest) {
      throw new ExitError(
        EXIT.usage,
        init.projectId
          ? `このプロジェクトで続ける${init.kind === 'agent' ? '作業' : ' chat の会話'}がありません。`
          : init.kind === 'agent'
            ? `この作業フォルダ（${tildify(init.workspace ?? '')}）で続ける会話がありません。`
            : '続ける chat の会話がありません。',
        { hint: 'akari conversations で一覧を確認できます。' },
      );
    }
    source = await openOrExit(store, latest.id);
  }

  if (source) {
    if (source.header.kind !== init.kind) {
      throw new ExitError(
        EXIT.usage,
        `会話 ${source.id} は ${source.header.kind === 'agent' ? 'akari run' : 'akari chat'} の会話です。`,
        {
          hint: `続けるには ${source.header.kind === 'agent' ? 'akari run' : 'akari chat'} --conversation ${source.id}`,
        },
      );
    }
    // 前の会話は前のフォルダのファイルを前提にしている。混ぜない（10-cli.md）
    if (init.kind === 'agent' && source.header.workspace !== init.workspace) {
      throw new ExitError(
        EXIT.usage,
        `この会話の作業フォルダは ${tildify(source.header.workspace ?? '(なし)')} です。今の作業フォルダ（${tildify(init.workspace ?? '')}）では続けられません。`,
        { hint: `-C ${source.header.workspace ?? ''} を付けて実行してください。` },
      );
    }
    if (init.projectId && source.header.projectId !== init.projectId) {
      throw new ExitError(
        EXIT.usage,
        `会話 ${source.id} は、指定したプロジェクトに入っていません。`,
        { hint: '--project を外すと、その会話のプロジェクトのまま続けます。' },
      );
    }
    if (source.readOnly && save) {
      throw new ExitError(
        EXIT.usage,
        `会話 ${source.id} は新しい版の Akari で保存されているため、続きを書き込めません。`,
        { hint: 'Akari を更新するか、--no-save で読むだけにしてください。' },
      );
    }
    for (const p of source.problems) note(p.message);
  }

  // 添付は送る先のモデルの文脈の一定割合までに絞る（06-work-and-code.md）
  const { endpointId, model } = init.settings;
  const windowTokens = endpointId && model ? windowTokensFor(ctx.config, endpointId, model) : null;
  // 画像の実体は送る前に読む。読めない接続先なら、送らなかったと本文に書く（04-chat.md「添付」）
  const history = source
    ? await resolveImages(
        toApiMessages(source.thread(), { dropFailedTurns: init.kind === 'chat', windowTokens }),
        { vision, read: (ref) => source.readAttachment(ref) },
      )
    : [];
  const target = !save ? null : (source ?? (await store.create(init)));
  const transcript = source ? toTranscript(source.thread(), { windowTokens }) : [];
  return { target, history, transcript, continued: source !== null, source };
}

async function openOrExit(store: ConversationStore, id: string): Promise<Conversation> {
  try {
    return await store.open(id);
  } catch (err) {
    if (isAkariError(err) && err.code.startsWith('conversation.')) {
      throw new ExitError(EXIT.usage, err.message, {
        ...(err.hint ? { hint: err.hint } : {}),
        ...(err.detail ? { detail: err.detail } : {}),
      });
    }
    throw err;
  }
}

/** 保存に失敗しても会話そのものは続ける。ただし黙らない（最初の1回だけ知らせる）。 */
export function safeSaver(): (task: () => Promise<unknown>) => Promise<void> {
  let warned = false;
  return async (task) => {
    try {
      await task();
    } catch (err) {
      if (warned) return;
      warned = true;
      const pe = getProviderError(err);
      note(
        `会話の保存に失敗しました。続けますが、記録が欠けます: ${pe?.message ?? (err as Error).message}`,
      );
    }
  };
}
