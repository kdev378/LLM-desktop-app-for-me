import { formatPromptedResult } from './prompt.js';
import type { ChatMessage } from '../provider/types.js';
import type { RecordedToolCall } from './recorder.js';

/**
 * 生の記録の1件。実行エンジンはこれの列を正本として持ち、
 * モデルへ送るたびに buildApiMessages で組み立てる。仕様: docs/spec/04-chat.md「送信の流れ」
 *
 * 同じ関数で、その場で続けた場合も、保存した会話から続けた場合も組み立てる。
 * 送る内容が両者で食い違わないようにするため。
 */
export type TranscriptEntry = {
  /** ULID。保存したメッセージの ID と同じ。圧縮の根拠（sources）として指す。 */
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  /** 思考の出力。持っておく。送り返すのは接続先が求めたときだけ（provider が決める）。 */
  reasoning?: string;
  /** assistant が呼んだ道具。 */
  toolCalls?: RecordedToolCall[];
  // tool の結果
  toolCallId?: string;
  toolName?: string;
  ok?: boolean;
  origin?: 'native' | 'prompted';
  /** Akari がモデルへ伝えた文（利用者の発言ではない）。 */
  source?: 'akari';
  /** 生成に失敗した応答。送らない。 */
  failed?: boolean;
  /** 利用者の発言に付いた画像（会話の添付の参照）。実体は送る直前に読む（resolveImages）。 */
  images?: Array<{ mimeType: string; dataRef: string; name: string }>;
};

/**
 * 生の記録から、モデルへ送るメッセージを組み立てる（システムプロンプトは含めない）。
 *
 * - 思考出力は本文に混ぜない。`reasoning` として持たせ、載せるかは provider が決める
 * - 道具の結果は、呼ばれたときの形で再現する（本文ブロックなら利用者メッセージ、
 *   関数呼び出しなら role:"tool"）。今の接続先の方式とは関係ない
 * - 失敗した応答は送らない
 * - 結果の無い関数呼び出しには「実行されませんでした」を補う。
 *   無いまま送ると OpenAI互換APIは 400 を返す
 *
 * `dropFailedTurns`: 失敗した応答の直前の利用者メッセージも外す（chat 用）。
 * chat は失敗した往復を文脈から外す。利用者とモデルが交互でないと断るモデル（Gemma 系など）があるため。
 * エージェントの実行では外さない。外すと「何を頼んだか」ごと消え、続きを頼めなくなる。
 */
export function buildApiMessages(
  entries: TranscriptEntry[],
  opts: { dropFailedTurns?: boolean } = {},
): ChatMessage[] {
  const out: ChatMessage[] = [];
  // 直前の応答が出した関数呼び出しのうち、まだ結果が来ていないもの（呼ばれた順）
  let pending: Array<{ id: string; name: string }> = [];

  const flush = () => {
    for (const c of pending) {
      out.push({
        role: 'tool',
        toolCallId: c.id,
        name: c.name,
        content: '実行されませんでした（実行が途中で終わったため）。',
      });
    }
    pending = [];
  };

  for (const m of entries) {
    if (m.role === 'tool') {
      if (m.origin === 'prompted') {
        out.push({
          role: 'user',
          content: formatPromptedResult(m.toolName ?? '', m.ok === true, m.text),
        });
        continue;
      }
      // 対応する呼び出しが無い結果は送らない（送ると 400 になる）
      const i = pending.findIndex((c) => c.id === m.toolCallId);
      if (i < 0) continue;
      pending.splice(i, 1);
      out.push({
        role: 'tool',
        toolCallId: m.toolCallId ?? '',
        name: m.toolName ?? '',
        content: m.text,
      });
      continue;
    }

    flush();
    if (m.role === 'user') {
      out.push({
        role: 'user',
        content: m.text,
        ...(m.images && m.images.length > 0 ? { images: m.images.map((i) => ({ ...i })) } : {}),
      });
      continue;
    }
    // assistant
    if (m.failed) {
      const prev = out.at(-1);
      if (opts.dropFailedTurns && prev?.role === 'user') out.pop();
      continue;
    }
    const native = (m.toolCalls ?? []).filter((c) => c.origin === 'native');
    if (m.text === '' && native.length === 0) continue;
    out.push({
      role: 'assistant',
      content: m.text,
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
      ...(native.length > 0
        ? {
            toolCalls: native.map((c) => ({
              id: c.id,
              name: c.name,
              argumentsRaw: c.argumentsRaw,
            })),
          }
        : {}),
    });
    pending = native.map((c) => ({ id: c.id, name: c.name }));
  }
  flush();
  return mergeUserRuns(out);
}

/**
 * 続いた利用者メッセージを1つにまとめる。代替方式で道具を2つ以上呼んだときや、空の応答を飛ばしたときに
 * 利用者側が続けて並ぶ。利用者とモデルが交互でないと断る（または崩れる）テンプレートがあるため（Gemma 系など）。
 */
function mergeUserRuns(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const prev = out.at(-1);
    if (m.role === 'user' && prev?.role === 'user') {
      const images = [...(prev.images ?? []), ...(m.images ?? [])];
      out[out.length - 1] = {
        ...prev,
        content: `${prev.content}\n\n${m.content}`,
        ...(images.length > 0 ? { images } : {}),
      };
    } else out.push(m);
  }
  return out;
}
