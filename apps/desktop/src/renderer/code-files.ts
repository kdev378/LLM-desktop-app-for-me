import type { GitMark } from '../shared/api';

/**
 * Code の画面の、表示に依らない小物（docs/spec/11-roadmap.md「P8b」）。
 * ファイル一覧からツリーを組む・`@` の絞り込み・コードブロックの見出しからパスを取る。
 */

export type TreeDir = { kind: 'dir'; name: string; path: string; children: TreeNode[] };
export type TreeFile = { kind: 'file'; name: string; path: string };
export type TreeNode = TreeDir | TreeFile;

/** パスの一覧から入れ子のツリーを作る。フォルダを先に、それぞれ名前順。 */
export function buildTree(files: string[]): TreeNode[] {
  const root: TreeDir = { kind: 'dir', name: '', path: '', children: [] };
  const dirs = new Map<string, TreeDir>([['', root]]);
  for (const file of files) {
    const parts = file.split('/');
    let parent = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join('/');
      let dir = dirs.get(path);
      if (!dir) {
        dir = { kind: 'dir', name: parts[i]!, path, children: [] };
        dirs.set(path, dir);
        parent.children.push(dir);
      }
      parent = dir;
    }
    parent.children.push({ kind: 'file', name: parts[parts.length - 1]!, path: file });
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) =>
      a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name),
    );
    for (const n of nodes) if (n.kind === 'dir') sort(n.children);
  };
  sort(root.children);
  return root.children;
}

/** 変更のあるファイルを含むフォルダ（ツリーで印を付ける）。 */
export function changedDirs(changes: Array<{ path: string }>): Set<string> {
  const out = new Set<string>();
  for (const c of changes) {
    const parts = c.path.split('/');
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join('/'));
  }
  return out;
}

/**
 * 打った文字でファイルを絞り込む。名前の先頭一致 → 名前に含む → パスに含む → 飛び飛びに含む の順に並べる。
 * 大文字小文字は区別しない。
 */
export function matchFiles(files: string[], query: string, limit = 8): string[] {
  const q = query.toLowerCase();
  if (q === '') return files.slice(0, limit);
  const scored: Array<{ file: string; score: number }> = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    let score: number;
    if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    else if (isSubsequence(q, lower)) score = 3;
    else continue;
    scored.push({ file, score });
  }
  scored.sort(
    (a, b) => a.score - b.score || a.file.length - b.file.length || (a.file < b.file ? -1 : 1),
  );
  return scored.slice(0, limit).map((s) => s.file);
}

function isSubsequence(q: string, text: string): boolean {
  let i = 0;
  for (let j = 0; j < text.length && i < q.length; j++) if (text[j] === q[i]) i++;
  return i === q.length;
}

/**
 * 入力欄のカーソルの直前にある `@語`。`@` は行頭か空白の後で、語に空白を含まない。
 * 無ければ null。
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1]!)) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query)) return null;
  return { start: at, query };
}

/**
 * コードブロックの見出し（```` ```ts src/a.ts ```` の言語の後ろ）からファイルのパスを取る。
 * パスが無いものには「このファイルへ適用」を出さない（どこへ書くか推測しない。06-work-and-code.md）。
 * 受け付ける形: `ts src/a.ts` / `src/a.ts`（言語なし）/ `ts:src/a.ts` / `ts title="src/a.ts"` / `file=src/a.ts`
 */
export function codeBlockPath(lang: string | null, meta: string | null): string | null {
  const candidates: string[] = [];
  if (lang) {
    const colon = lang.indexOf(':');
    if (colon > 0) candidates.push(lang.slice(colon + 1));
    else if (looksLikePath(lang)) candidates.push(lang);
  }
  for (const token of (meta ?? '').trim().split(/\s+/)) {
    if (token === '') continue;
    const m = /^(?:title|file|filename|path)=["']?([^"']+)["']?$/.exec(token);
    candidates.push(m ? m[1]! : token);
  }
  for (const c of candidates) {
    const p = c.replace(/^["']|["']$/g, '');
    if (looksLikePath(p) && isRelativeSafe(p)) return p.replace(/^\.\//, '');
  }
  return null;
}

/** ファイル名らしいか（拡張子か区切りがある。言語名の `ts` や `bash` は当たらない）。 */
function looksLikePath(s: string): boolean {
  if (s.length > 300 || s.startsWith('-') || s.includes('://')) return false;
  if (!/^[\p{L}\p{N}_.\-/@+~]+$/u.test(s)) return false;
  return (
    /\.[A-Za-z0-9]{1,12}$/.test(s) || /\//.test(s) || /^(Makefile|Dockerfile|LICENSE)$/.test(s)
  );
}

/** 作業フォルダからの相対パスとして素直か（絶対パス・`..` を含むものは出さない。メインでも確かめる）。 */
function isRelativeSafe(s: string): boolean {
  if (s.startsWith('/') || s.startsWith('~') || /^[A-Za-z]:/.test(s)) return false;
  return !s.split('/').includes('..');
}

export const GIT_MARK_LABEL: Record<GitMark, string> = {
  M: '変更',
  A: '追加',
  D: '削除',
  R: '名前の変更',
  '?': '未追跡',
  U: '衝突',
};
