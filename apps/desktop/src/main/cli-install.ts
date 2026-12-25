import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '@akari/core';
import type { CliStatus } from '../shared/api.js';
import { UserFacingError } from './chat.js';

/**
 * アプリに入っている CLI を、ターミナルから `akari` で呼べるようにする（docs/spec/09-security.md「P9 で決めたこと」）。
 *
 * - macOS:   /usr/local/bin/akari にリンクを置く（書けなければ管理者のパスワードを聞く）
 * - Linux:   ~/.local/bin/akari にリンクを置く（AppImage は場所が毎回変わるので対象外）
 * - Windows: アプリの bin フォルダを、ユーザーの PATH に足す
 *
 * どれも「やめる」で元に戻せる。自分が置いたもの以外は消さない・上書きしない。
 */

const run = promisify(execFile);

export type CliInstallOptions = {
  packaged: boolean;
  resourcesPath: string;
  logger: Logger;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
};

export class CliInstaller {
  private readonly platform: NodeJS.Platform;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: CliInstallOptions) {
    this.platform = opts.platform ?? process.platform;
    this.home = opts.home ?? os.homedir();
    this.env = opts.env ?? process.env;
  }

  /** アプリの中の呼び出し口（resources/bin/akari または akari.cmd）。 */
  private launcher(): string {
    return path.join(
      this.opts.resourcesPath,
      'bin',
      this.platform === 'win32' ? 'akari.cmd' : 'akari',
    );
  }

  /** リンクを置く場所（macOS / Linux）。 */
  private linkPath(): string {
    return this.platform === 'darwin'
      ? '/usr/local/bin/akari'
      : path.join(this.home, '.local', 'bin', 'akari');
  }

  async status(): Promise<CliStatus> {
    if (!this.opts.packaged) {
      return unavailable(
        'ソースから動かしているため使えません。CLI は pnpm build のあと、apps/cli で npm link すると akari で呼べます。',
      );
    }
    if (this.platform === 'linux' && this.env.APPIMAGE) {
      return unavailable(
        'AppImage は起動のたびに場所が変わるため、CLI をつなげません。CLI も使うなら .deb を入れてください。',
      );
    }
    const launcher = this.launcher();
    if (!(await exists(launcher))) {
      return unavailable(`アプリの中に CLI が見つかりません（${launcher}）。入れ直してください。`);
    }
    if (this.platform === 'win32') return this.windowsStatus(launcher);

    const link = this.linkPath();
    const current = await fs.readlink(link).catch(() => null);
    if (current !== null && path.resolve(path.dirname(link), current) === launcher) {
      return { state: 'installed', where: link, note: this.pathNote(), needsAdmin: false };
    }
    if (current !== null || (await exists(link))) {
      return {
        state: 'conflict',
        where: link,
        note: `${link} にはほかのものがあります。消してよいものか確かめてから、手で消してください（Akari は上書きしません）。`,
        needsAdmin: false,
      };
    }
    return {
      state: 'not-installed',
      where: link,
      note: null,
      needsAdmin: this.platform === 'darwin' && !(await writable(path.dirname(link))),
    };
  }

  async install(): Promise<CliStatus> {
    const s = await this.status();
    if (s.state === 'installed') return s;
    if (s.state !== 'not-installed')
      throw new UserFacingError({ message: s.note ?? 'つなげません。' });
    const launcher = this.launcher();
    if (this.platform === 'win32') {
      const user = await this.readUserPath();
      await this.writeUserPath([...splitPath(user), path.dirname(launcher)].join(';'));
    } else {
      const link = this.linkPath();
      try {
        await fs.mkdir(path.dirname(link), { recursive: true });
        await fs.symlink(launcher, link);
      } catch (err) {
        if (this.platform !== 'darwin' || !isPermission(err)) throw err;
        await asAdmin(
          `/bin/mkdir -p ${shQuote(path.dirname(link))} && /bin/ln -s ${shQuote(launcher)} ${shQuote(link)}`,
        );
      }
    }
    this.opts.logger.info('desktop.cli.installed', { platform: this.platform });
    return this.status();
  }

  async uninstall(): Promise<CliStatus> {
    const s = await this.status();
    if (s.state !== 'installed') return s;
    if (this.platform === 'win32') {
      const dir = path.dirname(this.launcher());
      const user = await this.readUserPath();
      await this.writeUserPath(
        splitPath(user)
          .filter((p) => !samePath(p, dir))
          .join(';'),
      );
    } else {
      const link = this.linkPath();
      try {
        await fs.unlink(link);
      } catch (err) {
        if (this.platform !== 'darwin' || !isPermission(err)) throw err;
        await asAdmin(`/bin/rm -f ${shQuote(link)}`);
      }
    }
    this.opts.logger.info('desktop.cli.uninstalled', { platform: this.platform });
    return this.status();
  }

  // ---- Linux / macOS ----

  /** リンクの置き場が PATH に入っていないときの案内。 */
  private pathNote(): string | null {
    const dir = path.dirname(this.linkPath());
    const dirs = (this.env.PATH ?? '').split(path.delimiter);
    if (dirs.some((d) => samePath(d, dir)))
      return '新しく開いたターミナルで akari と打てば動きます。';
    return `${dir} が PATH に入っていないようです。シェルの設定（~/.bashrc など）に export PATH="${dir}:$PATH" を足してください。`;
  }

  // ---- Windows ----

  private async windowsStatus(launcher: string): Promise<CliStatus> {
    const dir = path.dirname(launcher);
    const user = await this.readUserPath();
    const on = splitPath(user).some((p) => samePath(p, dir));
    return {
      state: on ? 'installed' : 'not-installed',
      where: dir,
      note: on
        ? '新しく開いたターミナル（PowerShell やコマンドプロンプト）で akari と打てば動きます。開いたままのものには効きません。'
        : null,
      needsAdmin: false,
    };
  }

  private async readUserPath(): Promise<string> {
    const { stdout } = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Environment]::GetEnvironmentVariable('Path','User')",
      ],
      { windowsHide: true },
    );
    return stdout.trim();
  }

  /** 値は環境変数で渡す（コマンドの文に埋め込まないので、引用の崩れが起きない）。 */
  private async writeUserPath(value: string): Promise<void> {
    await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Environment]::SetEnvironmentVariable('Path', $env:AKARI_NEW_PATH, 'User')",
      ],
      { windowsHide: true, env: { ...process.env, AKARI_NEW_PATH: value } },
    );
  }
}

function unavailable(reason: string): CliStatus {
  return { state: 'unavailable', where: null, note: reason, needsAdmin: false };
}

export function splitPath(value: string): string[] {
  return value
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, '');
  return process.platform === 'win32' || /^[a-z]:\\/i.test(a)
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b);
}

async function exists(p: string): Promise<boolean> {
  return fs.lstat(p).then(
    () => true,
    () => false,
  );
}

async function writable(dir: string): Promise<boolean> {
  return fs.access(dir, fs.constants.W_OK).then(
    () => true,
    () => false,
  );
}

function isPermission(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM' || code === 'ENOENT';
}

/** sh の引数として安全に包む。 */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** macOS: 管理者のパスワードを聞いてから実行する。断られたら、分かる言葉で返す。 */
async function asAdmin(command: string): Promise<void> {
  const script = `do shell script "${command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" with administrator privileges`;
  try {
    await run('/usr/bin/osascript', ['-e', script]);
  } catch (err) {
    const msg = String((err as { stderr?: string }).stderr ?? (err as Error).message);
    if (/-128|cancel/i.test(msg))
      throw new UserFacingError({ message: '取り消しました。何も変えていません。' });
    throw new UserFacingError({ message: `管理者として実行できませんでした: ${msg.trim()}` });
  }
}
