import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { akariHome } from '../util/paths.js';

/**
 * 作業フォルダの境界。ツールが触ってよい範囲を決める唯一の場所。
 * 仕様: docs/spec/05-agent.md「パス境界」
 *
 * ここが破れると、作業フォルダの外のファイルが壊れる。
 * 実装で迷ったら、必ず厳しい側（拒否）へ倒す。
 */

export type AccessMode = 'read' | 'write';

export type ResolveOk = {
  ok: true;
  /** シンボリックリンクを解決した実体の絶対パス。実際に触るのはこれ。 */
  absolute: string;
  /** 作業フォルダからの相対パス。表示と記録に使う。 */
  relative: string;
  /** 実体が既に存在するか。 */
  exists: boolean;
};

export type ResolveDenied = {
  ok: false;
  reason: 'outside' | 'denied' | 'invalid';
  /** モデルへ返す文言。理由が分かれば別の手を採れる。 */
  message: string;
  /** 秘密のファイルだから断った（request_secret_access で許可を求められる）。 */
  secret?: boolean;
};

export type ResolveResult = ResolveOk | ResolveDenied;

/** 読み取りを禁じるファイル名。鍵や資格情報が入りやすいもの。 */
const SECRET_FILE_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i, // .env, .env.local, .env.production（見本は下で外す）
  /^env$/i,
  /.\.env$/i, // production.env など、拡張子が .env のもの（env.ts・config.env.ts は当たらない）
  /^credentials\.json$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx)$/i,
];

/** 鍵や資格情報が入りうるファイル名か。ファイルの道具とコマンドの閉じ込め（sandbox.ts）で同じ規則を使う。 */
export function isSecretName(base: string): boolean {
  if (ENV_SAMPLE.test(base)) return false;
  return SECRET_FILE_PATTERNS.some((re) => re.test(base));
}

/** 公開用の見本（.env.example など）。中身は見本なので読ませる（2026-12-22 オーナー了承）。 */
const ENV_SAMPLE = /^\.env(\..+)?\.(example|sample|template|dist)$/i;

/** 書き込みを禁じるディレクトリ（作業フォルダからの相対）。 */
const NO_WRITE_DIRS = ['.git'];

export class Workspace {
  /** 利用者が指定した作業フォルダ（シンボリックリンク解決済み）。 */
  readonly root: string;
  private readonly akariRoot: string;
  /** 利用者が読み取りを許した秘密のファイル（絶対パス）。その実行の間だけ。 */
  private granted = new Set<string>();
  /** 設定 agent.sandbox.allowWorkspaceSecrets。真なら秘密のファイルも読める。 */
  private secretsAllowed = false;

  private constructor(root: string, akariRoot: string) {
    this.root = root;
    this.akariRoot = akariRoot;
  }

  /**
   * 作業フォルダを開く。範囲が広すぎる場所は開かせない（docs/spec/06-work-and-code.md）。
   */
  static async open(dir: string, akariHomeDir = akariHome()): Promise<Workspace> {
    const requested = path.resolve(dir);
    let real: string;
    try {
      real = await fs.realpath(requested);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'ENOENT') throw new Error(`作業フォルダがありません: ${requested}`);
      throw new Error(`作業フォルダを開けません: ${requested} (${e.code ?? e.message})`);
    }
    const st = await fs.stat(real);
    if (!st.isDirectory())
      throw new Error(`作業フォルダがディレクトリではありません: ${requested}`);

    const akariReal = await fs.realpath(akariHomeDir).catch(() => path.resolve(akariHomeDir));

    const forbidden = await forbiddenRoots(akariReal);
    for (const [bad, why] of forbidden) {
      if (samePath(real, bad)) {
        throw new Error(`${why}を作業フォルダにはできません: ${requested}`);
      }
    }
    // Akari のデータディレクトリの中も不可。ただし、実行ごとの git worktree
    // （<データ>/worktrees/<実行ID>、12-harness-api.md「作業の隔離」）だけは作業フォルダにできる
    if (isInside(akariReal, real) && !isRunWorktree(akariReal, real)) {
      throw new Error(`Akari のデータの中を作業フォルダにはできません: ${requested}`);
    }
    return new Workspace(real, akariReal);
  }

  /** Akari のデータの場所（実体のパス）。 */
  get dataRoot(): string {
    return this.akariRoot;
  }

  /** 設定で、秘密のファイルを読めるようにするか。 */
  setSecretsAllowed(allowed: boolean): void {
    this.secretsAllowed = allowed;
  }

  /** 利用者が読み取りを許した秘密のファイル。request_secret_access から。 */
  grantSecret(absolute: string): void {
    this.granted.add(absolute);
  }

  get grantedSecrets(): string[] {
    return [...this.granted];
  }

  /** 実行の区切りで、許可を消す（許可はその実行の間だけ）。 */
  clearGrants(): void {
    this.granted.clear();
  }

  /** テスト用。実在チェックを飛ばして組み立てる。 */
  static forTesting(root: string, akariHomeDir: string): Workspace {
    return new Workspace(path.resolve(root), path.resolve(akariHomeDir));
  }

  /**
   * ツールの引数のパスを、実際に触ってよい絶対パスへ解決する。
   *
   * 1. 作業フォルダ基準で絶対化する
   * 2. 存在する最も深い祖先まで realpath する（シンボリックリンクを解く）
   * 3. 結果が作業フォルダの配下かを、区切り境界で比較する
   * 4. 禁止規則に当たらないか見る
   */
  async resolve(input: string, mode: AccessMode): Promise<ResolveResult> {
    if (typeof input !== 'string' || input.trim() === '') {
      return { ok: false, reason: 'invalid', message: 'パスが空です。' };
    }
    if (input.includes('\0')) {
      return { ok: false, reason: 'invalid', message: 'パスに使えない文字が含まれています。' };
    }

    const absolute = path.resolve(this.root, input);
    const resolved = await realpathBestEffort(absolute);

    if (!isInsideOrSame(this.root, resolved.real)) {
      return {
        ok: false,
        reason: 'outside',
        message: `作業フォルダの外です: ${input}（作業フォルダ: ${this.root}）。この外は読み書きできません。`,
      };
    }

    // Akari 自身のデータは、作業フォルダの中に置かれていても触らせない。
    // 作業フォルダそのものが worktree（データの中）なら、外へ出ないことは上で確かめてある
    if (
      isInsideOrSame(this.akariRoot, resolved.real) &&
      !isRunWorktree(this.akariRoot, this.root)
    ) {
      return {
        ok: false,
        reason: 'denied',
        message: 'Akari 自身の設定・データは触れません。',
      };
    }

    const relative = path.relative(this.root, resolved.real);
    const denied = this.checkRules(relative, mode, resolved.real);
    if (denied) return denied;

    return {
      ok: true,
      absolute: resolved.real,
      relative: relative === '' ? '.' : relative,
      exists: resolved.exists,
    };
  }

  /**
   * resolve で確かめたファイルへ書く（docs/spec/05-agent.md「書き込みの仕方」、2026-12-26）。
   * 同じフォルダの一時ファイルに書き終えてから差し替える。途中で失敗しても、半分だけ書かれたファイルは表に出ない。
   * 差し替える直前に、フォルダがすり替わって作業フォルダの外を指していないかを確かめ直す（確かめてから書くまでのすき間を狭める）。
   * 元のファイルの権限（実行できる等）は引き継ぐ。ファイルの実体は新しくなるので、ハードリンクは切れる。
   */
  async writeFile(absolute: string, content: string): Promise<void> {
    const dir = path.dirname(absolute);
    await fs.mkdir(dir, { recursive: true });
    const dirReal = await fs.realpath(dir);
    const assertInside = async () => {
      const now = await fs.realpath(dir);
      if (now !== dirReal || !isInsideOrSame(this.root, now)) {
        throw new Error(
          '書き込み先のフォルダが途中で変わりました（作業フォルダの外を指しています）',
        );
      }
      const st = await fs.lstat(absolute).catch(() => null);
      if (st?.isSymbolicLink()) {
        throw new Error('書き込み先が途中でリンクに変わりました');
      }
      return st;
    };
    const existing = await assertInside();
    // 差し替えなら書き込み禁止のファイルも置き換えられてしまう。直接書いていたときと同じく、書けないファイルは断る
    if (existing) await fs.access(absolute, fs.constants.W_OK);
    const mode = existing ? existing.mode & 0o7777 : 0o666;
    const tmp = path.join(
      dir,
      `.${path.basename(absolute)}.akari-${randomBytes(4).toString('hex')}.tmp`,
    );
    try {
      // wx: 既にあれば失敗する（同じ名前のリンクを置かれても、その先へは書かない）
      const handle = await fs.open(tmp, 'wx', mode);
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (existing) await fs.chmod(tmp, mode).catch(() => undefined);
      await assertInside();
      try {
        await fs.rename(tmp, absolute);
      } catch (err) {
        // Windows では、他のプログラムが開いているファイルへは差し替えられない。そのときは直接書く
        // （失敗したら、呼び出し側が控えから元に戻す）
        const code = (err as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
          throw err;
        }
        await fs.writeFile(absolute, content, 'utf8');
      }
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private checkRules(relative: string, mode: AccessMode, real: string): ResolveDenied | null {
    const segments = relative.split(path.sep).filter((s) => s !== '');
    const base = segments[segments.length - 1] ?? '';

    if (mode === 'write') {
      for (const dir of NO_WRITE_DIRS) {
        if (segments[0] === dir) {
          return {
            ok: false,
            reason: 'denied',
            message: `${dir}/ の中は書き換えられません。git の操作は run_command で行ってください。`,
          };
        }
      }
    }

    if (mode === 'read' && !this.secretsAllowed && !this.granted.has(real) && isSecretName(base)) {
      return {
        ok: false,
        reason: 'denied',
        secret: true,
        message:
          `${base} は鍵や資格情報が入りうるため読めません。` +
          '作業に要るなら、request_secret_access で理由を添えて利用者に許可を求められます。',
      };
    }
    return null;
  }
}

// ---- 補助 ----

/**
 * 存在しないパスでも realpath 相当を得る。
 * 存在する最も深い祖先を realpath し、残りの区間をつなぐ。
 * write_file が新しいファイルを作る場合に必要。
 */
async function realpathBestEffort(absolute: string): Promise<{ real: string; exists: boolean }> {
  try {
    return { real: await fs.realpath(absolute), exists: true };
  } catch {
    /* 下で祖先を辿る */
  }
  const parts: string[] = [];
  let current = absolute;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) {
      // 根まで来た。解決できないのでそのまま返す
      return { real: path.resolve(absolute), exists: false };
    }
    parts.unshift(path.basename(current));
    current = parent;
    try {
      const realParent = await fs.realpath(current);
      return { real: path.join(realParent, ...parts), exists: false };
    } catch {
      /* さらに上へ */
    }
  }
}

/** 大文字小文字を区別しないOSでの比較のため。 */
function normalizeForCompare(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized;
}

export function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

/**
 * child が parent の配下か。文字列の前方一致ではなく、区切りを境界として比較する。
 * これをしないと /work と /workspace を取り違える。
 */
export function isInside(parent: string, child: string): boolean {
  const p = normalizeForCompare(parent);
  const c = normalizeForCompare(child);
  if (p === c) return false;
  const withSep = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(withSep);
}

export function isInsideOrSame(parent: string, child: string): boolean {
  return samePath(parent, child) || isInside(parent, child);
}

/** 作業フォルダにしてはいけない場所。範囲が広すぎて取り消しが現実的でない。 */
/** <データ>/worktrees/<実行ID> そのものか。worktrees 自体や、その中の深い場所は含めない。 */
function isRunWorktree(akariRoot: string, dir: string): boolean {
  const rel = path.relative(path.join(akariRoot, 'worktrees'), dir);
  return /^[0-9A-Z]{26}$/.test(rel);
}

async function forbiddenRoots(akariReal: string): Promise<Array<[string, string]>> {
  const home = os.homedir();
  const list: Array<[string, string]> = [
    [path.parse(process.cwd()).root, 'ドライブの根'],
    [home, 'ホームディレクトリそのもの'],
    [akariReal, 'Akari のデータディレクトリ'],
  ];
  if (process.platform !== 'win32') {
    list.push(
      ['/', 'ルート'],
      ['/etc', 'システム設定'],
      ['/usr', 'システム領域'],
      ['/var', 'システム領域'],
    );
  }
  const out: Array<[string, string]> = [];
  for (const [p, why] of list) {
    out.push([await fs.realpath(p).catch(() => p), why]);
  }
  return out;
}
