import fs from 'node:fs/promises';
import {
  Workspace,
  attachmentLimits,
  classifyAttachment,
  formatBytes,
  gitDiff,
  listRepoFiles,
  loadConfig,
  looksBinary,
  type AttachmentLimits,
} from '@akari/core';
import type {
  CodeDiffView,
  CodeFileView,
  CodeListing,
  FileRef,
  WorkAttachmentView,
} from '../shared/api.js';
import { UserFacingError } from './chat.js';

/**
 * Code の画面（docs/spec/06-work-and-code.md「Code」、11-roadmap.md「P8b」）。
 * 作業フォルダのファイル一覧・git の様子・ファイルの中身（読むだけ）と、作業に付けるファイルの確かめ。
 *
 * - 作業フォルダは作業と同じ規則で開く（ホーム・`/`・Akari のデータは断る）
 * - ファイルは道具と同じ規則で読む（作業フォルダの外・秘密のファイルは読まない）
 * - git は読むだけ（core の listRepoFiles / gitDiff）
 */

/** 中身の表示で読む量。 */
const VIEW_LIMIT = 1024 * 1024;

export class CodeService {
  constructor(private readonly root: string) {}

  async files(dir: string): Promise<CodeListing> {
    const workspace = await openWorkspace(dir, this.root);
    const listing = await listRepoFiles(workspace.root);
    return {
      root: workspace.root,
      files: listing.files,
      truncated: listing.truncated,
      git: listing.git
        ? {
            branch: listing.git.branch,
            changes: listing.git.changes.map((c) => ({ path: c.path, status: c.status })),
          }
        : null,
      ...(listing.gitProblem ? { gitProblem: listing.gitProblem } : {}),
    };
  }

  async diff(dir: string): Promise<CodeDiffView | null> {
    const workspace = await openWorkspace(dir, this.root);
    const d = await gitDiff(workspace.root);
    if (!d) return null;
    return {
      diff: d.diff,
      truncated: d.truncated,
      untracked: d.untracked,
      ...(d.note ? { note: d.note } : {}),
    };
  }

  async read(ref: FileRef): Promise<CodeFileView> {
    const workspace = await openWorkspace(ref.workspace, this.root);
    const r = await resolveFile(workspace, ref.path);
    const path = toPosix(r.relative);
    if (r.bytes === 0) return { path, text: '', bytes: 0, truncated: false };
    const handle = await fs.open(r.absolute, 'r');
    let buf: Buffer;
    try {
      buf = Buffer.alloc(Math.min(r.bytes, VIEW_LIMIT));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      buf = buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    if (looksBinary(buf)) {
      return {
        path,
        text: null,
        bytes: r.bytes,
        truncated: false,
        note: 'テキストではないため、中身は表示しません。',
      };
    }
    return {
      path,
      text: new TextDecoder('utf-8').decode(buf),
      bytes: r.bytes,
      truncated: r.bytes > VIEW_LIMIT,
    };
  }

  /** 作業に付けられるか（付けるときにもう一度読んで確かめる）。 */
  async checkFile(ref: FileRef): Promise<WorkAttachmentView> {
    const workspace = await openWorkspace(ref.workspace, this.root);
    const { config } = await loadConfig(this.root);
    const file = await readWorkspaceAttachment(
      workspace,
      ref.path,
      attachmentLimits(config.attachments),
    );
    return { name: file.name, bytes: file.data.length, truncated: file.truncated };
  }
}

export async function openWorkspace(dir: unknown, root: string): Promise<Workspace> {
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new UserFacingError({ message: '作業フォルダを選んでください。' });
  }
  try {
    return await Workspace.open(dir, root);
  } catch (err) {
    throw new UserFacingError({
      message: err instanceof Error ? err.message : String(err),
      hint: '作業フォルダには、そのプロジェクトのフォルダを選んでください（ホームやドライブ全体は選べません）。',
    });
  }
}

async function resolveFile(
  workspace: Workspace,
  rel: unknown,
): Promise<{ absolute: string; relative: string; bytes: number }> {
  if (typeof rel !== 'string' || rel.trim() === '' || rel.length > 4096) {
    throw new UserFacingError({ message: 'ファイルの指定が正しくありません。' });
  }
  const r = await workspace.resolve(rel, 'read');
  if (!r.ok) {
    throw new UserFacingError(
      r.secret
        ? {
            message: `${rel} は鍵や資格情報が入りうるため、画面からは読めません。`,
            hint: '作業に要るなら、作業の中でモデルが許可を求めます（そのときに選べます）。',
          }
        : { message: r.message },
    );
  }
  if (!r.exists)
    throw new UserFacingError({
      message: `${rel} はありません（消されたか、名前が変わりました）。`,
    });
  const st = await fs.stat(r.absolute);
  if (!st.isFile()) throw new UserFacingError({ message: `${rel} はファイルではありません。` });
  return { absolute: r.absolute, relative: r.relative, bytes: st.size };
}

/**
 * 作業フォルダのファイルを、作業に付ける形で読む。テキストだけ（画像・PDF・バイナリは理由を添えて断る）。
 * 名前は作業フォルダからの相対パス（モデルがどこのファイルか分かるように）。
 */
export async function readWorkspaceAttachment(
  workspace: Workspace,
  rel: unknown,
  limits: AttachmentLimits,
): Promise<{ name: string; data: Uint8Array; truncated: boolean }> {
  const r = await resolveFile(workspace, rel);
  const name = toPosix(r.relative);
  if (r.bytes > limits.maxBytes) {
    throw new UserFacingError({
      message: `「${name}」は ${formatBytes(r.bytes)} あり、上限（${formatBytes(limits.maxBytes)}）を超えています。`,
      hint: '上限は設定の attachments.maxFileMB で変えられます。',
    });
  }
  const data = await fs.readFile(r.absolute);
  const c = checkWorkText(name, data, limits);
  return { name, data, truncated: c.truncated };
}

/** 作業に付けられるのはテキストだけ。 */
export function checkWorkText(
  name: string,
  data: Uint8Array,
  limits: AttachmentLimits,
): { truncated: boolean } {
  const c = classifyAttachment(name, data, limits);
  if (c.kind === 'image') {
    throw new UserFacingError({
      message: `「${name}」は画像です。作業には、まだテキストのファイルしか付けられません。`,
    });
  }
  if (c.kind === 'unsupported') throw new UserFacingError({ message: c.reason });
  return { truncated: c.truncated };
}

function toPosix(p: string): string {
  return p.split(/[\\/]/).join('/');
}
