import { ulid } from '../util/ids.js';
import type {
  ChatEvent,
  ChatMessage,
  FinishReason,
  Provider,
  ProviderError,
  ReasoningLevel,
  Usage,
} from '../provider/types.js';
import type { ConversationRecorder } from './recorder.js';

/**
 * 道具なしの1往復。ヘッドレス（akari chat）、対話画面の道具なしの会話
 * （docs/spec/17-interactive.md「作業フォルダにできない場所で起動したとき」）、
 * デスクトップの Chat 画面（docs/spec/04-chat.md）で共有する。
 * 画面には何も出さず、起きたことを順に返す。表示は呼び出し側が決める。
 *
 * messages には送る文脈を渡す。最後は利用者の発言であること。
 * 終わると応答を messages に足す（失敗して何も届かなければ足さない）。
 */

const INFLIGHT_INTERVAL_MS = 500;
const INFLIGHT_BYTES = 4096;

export type ChatParams = {
  temperature: number;
  maxTokens: number | null;
  reasoning?: ReasoningLevel;
};

export type ChatRecord = {
  recorder: ConversationRecorder;
  save: (task: () => Promise<unknown>) => Promise<void>;
  /**
   * 末尾の発言を利用者の発言として記録するか（既定は記録する）。
   * 再生成と「続ける」では、送る内容の末尾はすでに保存済みのものなので記録しない。
   */
  recordUser?: boolean;
};

export type ChatTurnEvent =
  /** サーバから届いたそのままの出来事。--json はこれを出す（形を変えない）。 */
  | { type: 'provider'; event: ChatEvent }
  /** 送ったものが通らなかったなど、黙らずに伝えること。 */
  | { type: 'notice'; message: string }
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | {
      type: 'done';
      reason: FinishReason;
      usage?: Usage;
      text: string;
      reasoning: string;
      durationMs: number;
      firstTokenMs: number | null;
    }
  | {
      type: 'error';
      error: ProviderError;
      text: string;
      reasoning: string;
      durationMs: number;
    };

export async function* chatTurn(
  provider: Provider,
  model: string,
  messages: ChatMessage[],
  params: ChatParams,
  signal?: AbortSignal,
  record?: ChatRecord,
): AsyncGenerator<ChatTurnEvent, void, void> {
  const started = Date.now();
  let text = '';
  let reasoning = '';
  let firstTokenAt: number | null = null;
  // 1往復を1つの実行として記録する。終わり方を run と同じ形で残すため
  const turnId = ulid();
  const userText = messages.at(-1)?.content ?? '';
  // 途中経過は 500ms ごと、または 4KB 増えるごとにまとめて保存する（04-chat.md「保存の頻度」）。
  // 落ちても、その時点までの応答が残るように
  let lastInflightAt = Date.now();
  let lastInflightLength = 0;
  const saveInflight = async () => {
    if (!record) return;
    const length = text.length + reasoning.length;
    if (
      Date.now() - lastInflightAt < INFLIGHT_INTERVAL_MS &&
      length - lastInflightLength < INFLIGHT_BYTES
    )
      return;
    lastInflightAt = Date.now();
    lastInflightLength = length;
    await record.save(() => record.recorder.inflight(turnId, { text, reasoning, step: 1 }));
  };
  if (record) {
    await record.save(() => record.recorder.runStarted(turnId));
    if (record.recordUser !== false) {
      await record.save(() =>
        record.recorder.record(turnId, { id: ulid(), role: 'user', text: userText }),
      );
    }
  }

  for await (const ev of provider.chat(
    {
      model,
      messages,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      ...(params.reasoning ? { reasoning: params.reasoning } : {}),
    },
    signal,
  )) {
    yield { type: 'provider', event: ev };
    switch (ev.type) {
      case 'notice':
        yield { type: 'notice', message: ev.message };
        break;
      case 'text-delta':
        firstTokenAt ??= Date.now();
        text += ev.text;
        yield { type: 'text', text: ev.text };
        await saveInflight();
        break;
      case 'reasoning-delta':
        firstTokenAt ??= Date.now();
        reasoning += ev.text;
        yield { type: 'reasoning', text: ev.text };
        await saveInflight();
        break;
      case 'finish': {
        // 思考も残す（続けて送るとき、履歴の思考を求める接続先で空の思考にならないように。保存から再開したときと同じ形）
        messages.push({
          role: 'assistant',
          content: text,
          ...(reasoning !== '' ? { reasoning } : {}),
        });
        if (record) {
          await record.save(() =>
            record.recorder.record(turnId, {
              id: ulid(),
              role: 'assistant',
              text,
              ...(reasoning ? { reasoning } : {}),
              finishReason: ev.reason,
              ...(ev.usage ? { usage: ev.usage } : {}),
              durationMs: Date.now() - started,
              step: 1,
            }),
          );
          await record.save(() => record.recorder.inflight(turnId, null));
          await record.save(() =>
            record.recorder.runEnded(turnId, ev.reason === 'aborted' ? 'aborted' : 'done'),
          );
        }
        yield {
          type: 'done',
          reason: ev.reason,
          ...(ev.usage ? { usage: ev.usage } : {}),
          text,
          reasoning,
          durationMs: Date.now() - started,
          firstTokenMs: firstTokenAt === null ? null : firstTokenAt - started,
        };
        return;
      }
      case 'error': {
        if (text !== '')
          messages.push({
            role: 'assistant',
            content: text,
            ...(reasoning !== '' ? { reasoning } : {}),
          });
        if (record) {
          const aborted = ev.error.kind === 'aborted';
          await record.save(() =>
            record.recorder.record(turnId, {
              id: ulid(),
              role: 'assistant',
              text,
              ...(reasoning ? { reasoning } : {}),
              ...(aborted ? { finishReason: 'aborted' as const } : { error: ev.error }),
              durationMs: Date.now() - started,
              step: 1,
            }),
          );
          await record.save(() => record.recorder.inflight(turnId, null));
          await record.save(() => record.recorder.runEnded(turnId, aborted ? 'aborted' : 'error'));
        }
        yield { type: 'error', error: ev.error, text, reasoning, durationMs: Date.now() - started };
        return;
      }
      default:
        break;
    }
  }
}
