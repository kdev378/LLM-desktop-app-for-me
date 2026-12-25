import { ConversationStore, ProjectStore, tildify } from '@akari/core';
import { createContext, type GlobalOptions } from '../context.js';
import { c, out, table, note } from '../term.js';

/**
 * akari projects — プロジェクトの一覧（docs/spec/10-cli.md）。作る・変える・消すのは画面で行う。
 */
export async function projectsListCommand(opts: GlobalOptions): Promise<void> {
  const ctx = await createContext(opts);
  const { items, problems } = await new ProjectStore(ctx.root).list();
  const { items: headers } = await new ConversationStore(ctx.root).list();
  const counts = new Map<string, number>();
  for (const h of headers) {
    if (h.projectId) counts.set(h.projectId, (counts.get(h.projectId) ?? 0) + 1);
  }
  const rows = items.map((p) => ({
    id: p.id,
    name: p.name,
    conversations: counts.get(p.id) ?? 0,
    workspace: p.workspace,
    files: p.attachments.length,
    includedFiles: p.attachments.filter((f) => f.includeByDefault).length,
  }));
  if (ctx.json) {
    out(JSON.stringify({ projects: rows, problems }));
    return;
  }
  if (rows.length === 0) {
    out('プロジェクトはありません。デスクトップの画面で作れます。');
  } else {
    out(
      table(
        rows.map((r) => [
          r.name,
          String(r.conversations),
          r.workspace ? tildify(r.workspace) : c.dim('（なし）'),
          `${r.includedFiles} / ${r.files}`,
          r.id,
        ]),
        ['名前', '会話', '作業フォルダ', '資料（自動 / 全部）', 'ID'],
      ),
    );
    out(
      c.dim(
        '\nプロジェクトの中で始めるには: akari run --project <名前> "…" / akari chat --project <名前>',
      ),
    );
  }
  for (const p of problems) note(p);
}
