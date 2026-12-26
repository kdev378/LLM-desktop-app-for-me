import fs from 'node:fs/promises';
import path from 'node:path';
import { ulid } from '../util/ids.js';
import { AkariError } from '../util/errors.js';
import { formatUnifiedDiff } from '../util/diff.js';
import type { Workspace } from '../tools/workspace.js';
import { looksBinary } from '../tools/walk.js';
import { sha256OfFile, type ChangeJournal } from './journal.js';

/**
 * 「このファイルへ適用」（docs/spec/06-work-and-code.md「差分の適用」）。
 * モデルがコードブロックだけを返したとき、利用者が差分を見てからファイルへ書く。
 * 書き込みはその応答を出した実行の変更記録に入れるので、「すべて元に戻す」で戻せる。
 */

export type ApplyPreview = {
  /** 作業フォルダからの相対パス。 */
  path: string;
  exists: boolean;
  diff: string;
  /** 見せたときの中身のハッシュ。書くときに変わっていないか確かめる。無ければ null。 */
  beforeSha256: string | null;
  /** 変わらない（同じ中身）。 */
  unchanged: boolean;
};

const MAX_APPLY_BYTES = 2 * 1024 * 1024;

async function target(workspace: Workspace, relPath: string) {
  const r = await workspace.resolve(relPath, 'write');
  if (!r.ok) throw new AkariError('apply.denied', r.message);
  if (r.relative === '.')
    throw new AkariError('apply.denied', 'ファイルのパスを指定してください。');
  if (r.exists) {
    const st = await fs.stat(r.absolute);
    if (!st.isFile()) {
      throw new AkariError('apply.denied', `${r.relative} はファイルではありません。`);
    }
  }
  return r;
}

/** 書く前の差分。 */
export async function previewApply(
  workspace: Workspace,
  relPath: string,
  content: string,
): Promise<ApplyPreview> {
  if (Buffer.byteLength(content) > MAX_APPLY_BYTES) {
    throw new AkariError('apply.tooLarge', '中身が大きすぎるため、適用できません（2MB まで）。');
  }
  const r = await target(workspace, relPath);
  let before = '';
  if (r.exists) {
    const buf = await fs.readFile(r.absolute);
    if (looksBinary(buf)) {
      throw new AkariError('apply.binary', `${r.relative} はバイナリのため、適用できません。`);
    }
    before = buf.toString('utf8');
  }
  const rel = r.relative.split(path.sep).join('/');
  return {
    path: rel,
    exists: r.exists,
    diff: formatUnifiedDiff(rel, before, content),
    beforeSha256: await sha256OfFile(r.absolute),
    unchanged: r.exists && before === content,
  };
}

/**
 * 書く。見せた後にファイルが変わっていたら書かない（見ていない変更を上書きしない）。
 * 書いたら、変更記録が持つ変更ファイルの一覧を返す。
 */
export async function applyContent(
  workspace: Workspace,
  journal: ChangeJournal,
  relPath: string,
  content: string,
  expectedSha256: string | null,
): Promise<string[]> {
  const r = await target(workspace, relPath);
  const current = await sha256OfFile(r.absolute);
  if (current !== expectedSha256) {
    throw new AkariError(
      'apply.changed',
      `${r.relative} は差分を見せた後に変わりました。もう一度「このファイルへ適用」から差分を確かめてください。`,
    );
  }
  const pending = await journal.before(
    `apply-${ulid()}`,
    r.exists ? 'modify' : 'create',
    r.relative,
    r.absolute,
  );
  try {
    await workspace.writeFile(r.absolute, content);
  } catch (err) {
    const problem = await journal.rollback(pending);
    throw new AkariError(
      'apply.failed',
      `書き込みに失敗しました: ${(err as Error).message}` +
        (problem ? `\n${problem}` : '（ファイルは元のままです）'),
    );
  }
  await journal.commit(pending);
  return journal.changedFiles();
}
