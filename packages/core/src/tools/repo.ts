import { execFile } from 'node:child_process';
import { walk } from './walk.js';

/**
 * 作業フォルダのファイル一覧と git の様子（docs/spec/06-work-and-code.md「Code」）。
 * デスクトップの Code の画面が使う。git は**読むだけ**で、書き換える操作は呼ばない。
 *
 * - git のリポジトリなら、一覧は `git ls-files` で取る。git が無視するフォルダ（node_modules など）は
 *   git 自身が読みに行かないので、大きなリポジトリでも速い
 * - git が無い・リポジトリでない・git が断った（所有者が違う等）ときは、道具と同じ規則で走査する
 * - リポジトリの設定から外のプログラムが動く口（fsmonitor・外部 diff・textconv）は塞いで呼ぶ（09-security.md）
 */

export type GitFileStatus = 'M' | 'A' | 'D' | 'R' | '?' | 'U';

export type RepoFile = { path: string };

export type GitInfo = {
  /** ブランチ名。detached HEAD なら null。 */
  branch: string | null;
  /** 作業フォルダからの相対パス（`/` 区切り）と印。 */
  changes: Array<{ path: string; status: GitFileStatus }>;
};

export type RepoListing = {
  /** 作業フォルダからの相対パス（`/` 区切り）。名前順。 */
  files: string[];
  truncated: boolean;
  /** git のリポジトリでなければ null。 */
  git: GitInfo | null;
  /** git の情報を読めなかった理由（リポジトリなのに git が動かないなど）。 */
  gitProblem?: string;
};

const GIT_TIMEOUT_MS = 10_000;
const MAX_LIST_BYTES = 64 * 1024 * 1024;
export const REPO_MAX_FILES = 20_000;

type GitResult = { ok: true; out: Buffer } | { ok: false; missing: boolean; message: string };

/** git を呼ぶ。シェルは通さない。外のプログラムが動く設定は止める。 */
export function runGit(
  root: string,
  args: string[],
  opts: { maxBuffer?: number } = {},
): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', ...args],
      {
        cwd: root,
        encoding: 'buffer',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer ?? MAX_LIST_BYTES,
        windowsHide: true,
        env: {
          ...process.env,
          // 索引の書き戻し（.git/index.lock）をしない。読むだけにする
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException;
          const missing = e.code === 'ENOENT';
          const text = Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : '';
          resolve({
            ok: false,
            missing,
            message: missing ? 'git が見つかりません' : (text.split('\n')[0] ?? '') || e.message,
          });
          return;
        }
        resolve({ ok: true, out: stdout as Buffer });
      },
    );
  });
}

function splitZ(buf: Buffer): string[] {
  return buf
    .toString('utf8')
    .split('\0')
    .filter((s) => s !== '');
}

/** 作業フォルダが git の作業ツリーの中か。中なら、リポジトリの根からの位置（末尾 `/` 付き、根なら ''）。 */
async function repoPrefix(
  root: string,
): Promise<
  { kind: 'repo'; prefix: string } | { kind: 'none' } | { kind: 'problem'; message: string }
> {
  const r = await runGit(root, ['rev-parse', '--is-inside-work-tree', '--show-prefix']);
  if (!r.ok) {
    if (r.missing || /not a git repository/i.test(r.message)) return { kind: 'none' };
    return { kind: 'problem', message: r.message };
  }
  const lines = r.out.toString('utf8').split('\n');
  if (lines[0]?.trim() !== 'true') return { kind: 'none' };
  return { kind: 'repo', prefix: lines[1]?.trim() ?? '' };
}

/** `git status --porcelain=v1 -z` の XY を、画面の印1文字にする。 */
function statusMark(xy: string): GitFileStatus {
  if (xy === '??') return '?';
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'U';
  if (xy.includes('R') || xy.includes('C')) return 'R';
  if (xy.includes('A')) return 'A';
  if (xy.includes('D')) return 'D';
  return 'M';
}

/** ブランチと変更（作業フォルダの中だけ）。リポジトリでなければ null。 */
export async function gitStatus(root: string): Promise<{ git: GitInfo | null; problem?: string }> {
  const where = await repoPrefix(root);
  if (where.kind === 'none') return { git: null };
  if (where.kind === 'problem') return { git: null, problem: where.message };
  const r = await runGit(root, [
    'status',
    '--porcelain=v1',
    '-z',
    '--branch',
    '--untracked-files=all',
    '--',
    '.',
  ]);
  if (!r.ok) return { git: null, problem: r.message };
  const parts = splitZ(r.out);
  let branch: string | null = null;
  const changes: GitInfo['changes'] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.startsWith('## ')) {
      const head = p.slice(3);
      if (head.startsWith('HEAD (no branch)')) branch = null;
      else {
        // "No commits yet on main" / "main...origin/main [ahead 1]"
        const name = head
          .replace(/^No commits yet on /, '')
          .split('...')[0]!
          .split(' ')[0]!;
        branch = name === '' ? null : name;
      }
      continue;
    }
    const xy = p.slice(0, 2);
    const file = p.slice(3);
    // 名前の変更とコピーは、元の名前が次の欄に続く
    if (xy.includes('R') || xy.includes('C')) i += 1;
    // porcelain のパスはリポジトリの根から。作業フォルダからの相対へ直す
    if (!file.startsWith(where.prefix)) continue;
    changes.push({ path: file.slice(where.prefix.length), status: statusMark(xy) });
  }
  return { git: { branch, changes } };
}

/**
 * 作業フォルダのファイル一覧と git の様子。
 * git のリポジトリなら git の一覧（無視されたものは入らない）、そうでなければ既定の除外で走査する。
 */
export async function listRepoFiles(
  root: string,
  opts: { maxFiles?: number } = {},
): Promise<RepoListing> {
  const max = opts.maxFiles ?? REPO_MAX_FILES;
  const status = await gitStatus(root);
  if (status.git) {
    const r = await runGit(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (r.ok) {
      const deleted = new Set(
        status.git.changes.filter((c) => c.status === 'D').map((c) => c.path),
      );
      const all = [...new Set(splitZ(r.out))].filter((f) => !deleted.has(f)).sort(byPath);
      return {
        files: all.slice(0, max),
        truncated: all.length > max,
        git: status.git,
      };
    }
    // 一覧だけ取れなかった。走査に切り替え、理由は残す
    const walked = await walkFiles(root, max);
    return { ...walked, git: status.git, gitProblem: r.message };
  }
  const walked = await walkFiles(root, max);
  return { ...walked, git: null, ...(status.problem ? { gitProblem: status.problem } : {}) };
}

async function walkFiles(
  root: string,
  max: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const res = await walk(root, { maxEntries: max });
  return {
    files: res.entries.map((e) => e.relative.split(/[\\/]/).join('/')).sort(byPath),
    truncated: res.truncated,
  };
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type GitDiff = {
  /** 作業ツリーと HEAD の差（作業フォルダの中だけ）。 */
  diff: string;
  truncated: boolean;
  /** 差分に出ない未追跡のファイル。 */
  untracked: string[];
  /** まだコミットが無いなど、差分を出せない理由。 */
  note?: string;
};

const DIFF_LIMIT = 1024 * 1024;

/** 「変更 N件」で見せる差分（`git diff HEAD` 相当）。リポジトリでなければ null。 */
export async function gitDiff(root: string): Promise<GitDiff | null> {
  const status = await gitStatus(root);
  if (!status.git) return null;
  const untracked = status.git.changes.filter((c) => c.status === '?').map((c) => c.path);
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok) {
    return { diff: '', truncated: false, untracked, note: 'まだコミットがありません。' };
  }
  const r = await runGit(
    root,
    ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--relative', 'HEAD', '--', '.'],
    { maxBuffer: DIFF_LIMIT * 8 },
  );
  if (!r.ok) return { diff: '', truncated: false, untracked, note: r.message };
  const text = r.out.toString('utf8');
  const truncated = text.length > DIFF_LIMIT;
  return { diff: truncated ? text.slice(0, DIFF_LIMIT) : text, truncated, untracked };
}
