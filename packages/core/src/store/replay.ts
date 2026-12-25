import { buildApiMessages, type TranscriptEntry } from '../agent/transcript.js';
import type { ChatMessage } from '../provider/types.js';
import { fileBudgetChars, imageMarker } from './attachments.js';
import { apiTextOf, imagesOf, type StoredMessage } from './conversations.js';

/**
 * 保存したメッセージを、実行エンジンが持つ生の記録の形へ移す。
 * 組み立ての規則は buildApiMessages（agent/transcript.ts）に一本化してある。
 */
export function toTranscript(
  thread: StoredMessage[],
  opts: { windowTokens?: number | null } = {},
): TranscriptEntry[] {
  // 添付は1つの発言で文脈の一定割合まで（文脈長が分からなければ絞らない。06-work-and-code.md）
  const budget = fileBudgetChars(opts.windowTokens);
  return thread.map((m) => ({
    id: m.id,
    role: m.role,
    text: apiTextOf(m.content, budget),
    ...(m.role === 'user' && imagesOf(m.content).length > 0 ? { images: imagesOf(m.content) } : {}),
    ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    ...(m.toolCalls && m.toolCalls.length > 0 ? { toolCalls: m.toolCalls } : {}),
    ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolName !== undefined ? { toolName: m.toolName } : {}),
    ...(m.ok !== undefined ? { ok: m.ok } : {}),
    ...(m.origin !== undefined ? { origin: m.origin } : {}),
    ...(m.meta.source ? { source: m.meta.source } : {}),
    ...(m.meta.error ? { failed: true } : {}),
  }));
}

/** 保存した道筋から、モデルへ送るメッセージを組み立てる（システムプロンプトは含めない）。 */
export function toApiMessages(
  thread: StoredMessage[],
  opts: { dropFailedTurns?: boolean; windowTokens?: number | null } = {},
): ChatMessage[] {
  return buildApiMessages(toTranscript(thread, { windowTokens: opts.windowTokens ?? null }), opts);
}

/**
 * 送る直前に、画像の実体を読み込む（07-data.md「添付」）。
 * 画像を読める接続先でなければ送らず、印に「送っていません」と書き足す。読めない画像も同じく書く。
 */
export async function resolveImages(
  messages: ChatMessage[],
  opts: { vision: boolean; read: (dataRef: string) => Promise<Uint8Array> },
): Promise<ChatMessage[]> {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (!m.images || m.images.length === 0) {
      out.push(m);
      continue;
    }
    let content = m.content;
    const images: NonNullable<ChatMessage['images']> = [];
    for (const img of m.images) {
      const name = img.name ?? '名前のないファイル';
      const marker = imageMarker(name);
      const note = (why: string) => {
        const replaced = `[画像: ${name}（${why}）]`;
        content = content.includes(marker)
          ? content.replace(marker, replaced)
          : `${content}\n\n${replaced}`;
      };
      if (img.data) {
        images.push(img);
        continue;
      }
      if (!opts.vision) {
        note('この接続先は「画像を読める」の設定でないため送っていません');
        continue;
      }
      try {
        const bytes = await opts.read(img.dataRef ?? '');
        images.push({ mimeType: img.mimeType, name, data: Buffer.from(bytes).toString('base64') });
      } catch {
        note('添付の実体が読めなかったため送っていません');
      }
    }
    const { images: _drop, ...rest } = m;
    out.push({ ...rest, content, ...(images.length > 0 ? { images } : {}) });
  }
  return out;
}

/**
 * 画像を送らない場面（作業のエージェント実行は画像を読み込まない）で、画像を外し、印に「送っていません」と書く。
 * 外さないと、実体の無い画像は provider で黙って落ち、モデルは「[画像: …]」の印だけを見て戸惑う。
 */
export function withoutImages(messages: ChatMessage[], why: string): ChatMessage[] {
  return messages.map((m) => {
    if (!m.images || m.images.length === 0) return m;
    let content = m.content;
    for (const img of m.images) {
      const name = img.name ?? '名前のないファイル';
      const marker = imageMarker(name);
      const replaced = `[画像: ${name}（${why}）]`;
      content = content.includes(marker)
        ? content.replace(marker, replaced)
        : `${content}\n\n${replaced}`;
    }
    const { images: _drop, ...rest } = m;
    return { ...rest, content };
  });
}
