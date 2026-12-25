import { pruneBackups } from '../agent/journal.js';
import { ConversationStore } from './conversations.js';
import { ProjectStore } from './projects.js';

/**
 * 起動時の片付け（docs/spec/07-data.md「バックアップ」「削除」、11-roadmap.md「P9」）。
 * 30日を過ぎたゴミ箱の会話・プロジェクトと、保持期間（30日 / 合計1GB）を超えた変更前のバックアップを消す。
 * どれかが失敗しても、ほかは続ける（片付けの失敗で起動を止めない）。
 */
export type HousekeepingResult = {
  trashedConversations: number;
  trashedProjects: number;
  backups: number;
  errors: string[];
};

export async function housekeeping(root: string): Promise<HousekeepingResult> {
  const result: HousekeepingResult = {
    trashedConversations: 0,
    trashedProjects: 0,
    backups: 0,
    errors: [],
  };
  const note = (what: string, err: unknown) =>
    result.errors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  try {
    result.trashedConversations = await new ConversationStore(root).purgeTrash();
  } catch (err) {
    note('trash.conversations', err);
  }
  try {
    result.trashedProjects = await new ProjectStore(root).purgeTrash();
  } catch (err) {
    note('trash.projects', err);
  }
  try {
    result.backups = (await pruneBackups({ root })).length;
  } catch (err) {
    note('backups', err);
  }
  return result;
}
