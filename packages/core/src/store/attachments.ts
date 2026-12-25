import { sliceBytes } from '../agent/prompt.js';
import type { AttachmentSettings } from '../config/schema.js';
import { CHARS_PER_TOKEN } from '../context/budget.js';

/**
 * 会話の添付（docs/spec/07-data.md「添付」、04-chat.md「添付」）。
 * 種類は拡張子ではなく中身で決める。ここは判定と文字への書き出しだけで、ファイルは読み書きしない。
 */

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export type ImagePart = {
  type: 'image';
  mimeType: ImageMime;
  /** "<会話ID>.files/<ULID>.png"。conversations/ からの相対パス。 */
  dataRef: string;
  name: string;
  bytes: number;
};

export type FilePart = {
  type: 'file';
  name: string;
  mimeType: string;
  dataRef: string;
  bytes: number;
  /** モデルへ送る中身。先頭 256KB まで。 */
  textExcerpt: string;
  truncated: boolean;
};

/** 添付の上限（バイトに直したもの）。設定の attachments から作る（03-config.md）。 */
export type AttachmentLimits = {
  /** 1つの発言に付けられる数。 */
  perMessage: number;
  /** 1つのファイルの大きさ。 */
  maxBytes: number;
  /** テキスト系で送る量。 */
  textExcerptBytes: number;
};

/** 設定が無いときの上限（設定の既定と同じ値）。 */
export const ATTACHMENT_LIMITS: AttachmentLimits = {
  perMessage: 10,
  maxBytes: 10 * 1024 * 1024,
  textExcerptBytes: 256 * 1024,
};

/** 設定（MB / KB）から上限を作る。 */
export function attachmentLimits(s: AttachmentSettings): AttachmentLimits {
  return {
    perMessage: s.perMessage,
    maxBytes: s.maxFileMB * 1024 * 1024,
    textExcerptBytes: s.textLimitKB * 1024,
  };
}

export type AttachmentClass =
  | { kind: 'image'; mimeType: ImageMime; ext: string; bytes: number }
  | {
      kind: 'text';
      mimeType: string;
      ext: string;
      bytes: number;
      textExcerpt: string;
      truncated: boolean;
    }
  | { kind: 'unsupported'; reason: string };

const IMAGE_SIGNATURES: Array<{ mime: ImageMime; ext: string; test: (b: Uint8Array) => boolean }> =
  [
    {
      mime: 'image/png',
      ext: 'png',
      test: (b) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x),
    },
    {
      mime: 'image/jpeg',
      ext: 'jpg',
      test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    },
    {
      mime: 'image/gif',
      ext: 'gif',
      test: (b) => ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a',
    },
    {
      mime: 'image/webp',
      ext: 'webp',
      test: (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP',
    },
  ];

function ascii(b: Uint8Array, start: number, len: number): string {
  return String.fromCharCode(...b.subarray(start, start + len));
}

/** 表示用の大きさ。 */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 名前と中身から、付けられるか・何として付けるかを決める。 */
export function classifyAttachment(
  name: string,
  data: Uint8Array,
  limits: AttachmentLimits = ATTACHMENT_LIMITS,
): AttachmentClass {
  if (data.length > limits.maxBytes) {
    return {
      kind: 'unsupported',
      reason: `「${name}」は ${formatBytes(data.length)} あり、上限（${formatBytes(limits.maxBytes)}）を超えています。`,
    };
  }
  const image = IMAGE_SIGNATURES.find((s) => s.test(data));
  if (image) return { kind: 'image', mimeType: image.mime, ext: image.ext, bytes: data.length };
  if (ascii(data, 0, 5) === '%PDF-') {
    return {
      kind: 'unsupported',
      reason: `「${name}」は PDF です。PDF はまだ付けられません（未対応）。`,
    };
  }
  if (data.length === 0 || data.includes(0)) {
    return {
      kind: 'unsupported',
      reason:
        data.length === 0
          ? `「${name}」は空のファイルです。`
          : `「${name}」はテキストでも対応する画像（PNG・JPEG・GIF・WebP）でもないため、付けられません（未対応）。`,
    };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return {
      kind: 'unsupported',
      reason: `「${name}」は UTF-8 のテキストとして読めないため、付けられません（未対応）。`,
    };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const excerpt = sliceBytes(text, limits.textExcerptBytes);
  return {
    kind: 'text',
    mimeType: 'text/plain',
    ext: textExt(name),
    bytes: data.length,
    textExcerpt: excerpt,
    truncated: excerpt.length < text.length,
  };
}

/** コピーの拡張子。安全な文字だけ残す（名前は表示用に別に持つ）。 */
function textExt(name: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name);
  return m ? m[1]!.toLowerCase() : 'txt';
}

/** 表示用の名前。パスの部分と制御文字を落とし、長すぎれば切る。 */
export function cleanAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (cleaned === '' ? '名前のないファイル' : cleaned).slice(0, 200);
}

/** 作業フォルダのファイルの名前（相対パス）。区切りを `/` に揃え、制御文字を落とす。 */
export function cleanAttachmentPath(rel: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = rel
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .split(/[\\/]+/)
    .filter((s) => s !== '' && s !== '.')
    .join('/');
  return (cleaned === '' ? '名前のないファイル' : cleaned).slice(0, 300);
}

/** dataRef がその会話の添付を指しているか（会話の外のファイルを読ませない）。 */
export function isSafeDataRef(conversationId: string, ref: string): boolean {
  const prefix = `${conversationId}.files/`;
  if (!ref.startsWith(prefix)) return false;
  const rest = ref.slice(prefix.length);
  return /^[0-9A-Za-z]+\.[0-9a-z]{1,10}$/.test(rest);
}

/** 画像の印。送るときも表示でも使う。 */
export function imageMarker(name: string): string {
  return `[画像: ${name}]`;
}

/** テキスト系の添付を、モデルへ送る本文に書き出す。 */
/**
 * 添付・資料に充ててよい文脈の割合（2026-12-25、06-work-and-code.md）。
 * システムプロンプトと最初・最新の発言は圧縮で縮まないので、ここが大きいと1手目から溢れる。
 */
export const FILE_WINDOW_SHARE = 0.25;

/** 文脈長から、添付・資料に充ててよい文字数。文脈長が分からなければ null（文脈では絞らない）。 */
export function fileBudgetChars(windowTokens: number | null | undefined): number | null {
  if (!windowTokens || windowTokens <= 0) return null;
  return Math.floor(windowTokens * FILE_WINDOW_SHARE * CHARS_PER_TOKEN);
}

/** 文字数で先頭を切る（サロゲートペアの途中で切らない）。 */
function sliceChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, end);
}

/**
 * 添付をモデルへ送る形にする。添付した時点の写しであることを書く（作業フォルダのファイルは、その後に書き換わることがある）。
 * maxChars を渡すと、文脈に収まるよう先頭だけにする（0 以下なら中身を送らない）。
 */
export function renderFileForModel(part: FilePart, maxChars?: number): string {
  const snapshot = `（「${part.name}」は添付した時点の中身です。その後に変わっていることがあります）`;
  if (maxChars !== undefined && maxChars <= 0) {
    return `[添付: ${part.name}（文脈に収まらないため、中身は送っていません）]`;
  }
  const fitted = maxChars !== undefined ? sliceChars(part.textExcerpt, maxChars) : part.textExcerpt;
  const cut = fitted.length < part.textExcerpt.length;
  const sent = formatBytes(new TextEncoder().encode(fitted).length);
  return (
    `<<<添付ファイル: ${part.name}>>>\n${fitted}\n<<<ここまで: ${part.name}>>>\n${snapshot}` +
    (cut
      ? `\n（「${part.name}」は文脈に収まるよう、先頭の ${sent} だけ送っています。以降は省きました）`
      : part.truncated
        ? // 上限は設定で変わるので、実際に送った量を書く
          `\n（「${part.name}」は長いため、先頭の ${sent} だけ送っています。以降は省きました）`
        : '')
  );
}

/**
 * 1つの発言の添付を、合わせて budgetChars に収まるよう描く。付けた順に充て、残りが無ければ中身を送らない。
 * budgetChars が null なら絞らない。
 */
export function renderFilesForModel(parts: FilePart[], budgetChars: number | null): string[] {
  if (budgetChars === null) return parts.map((p) => renderFileForModel(p));
  let left = budgetChars;
  return parts.map((p) => {
    const out = renderFileForModel(p, left);
    left -= Math.min(left, p.textExcerpt.length);
    return out;
  });
}
