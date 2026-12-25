import {
  ProjectStore,
  attachmentLimits,
  describeProjectContext,
  fitProjectContext,
  isAkariError,
  projectOfConversation,
  type ConversationHeader,
  type Project,
  type ProjectContext,
} from '@akari/core';
import type { CliContext } from './context.js';
import { note } from './term.js';
import { ExitError, EXIT } from './exit.js';

/**
 * run / chat の --project と、続ける会話のプロジェクト（docs/spec/10-cli.md、06-work-and-code.md「P8c」）。
 */

/** --project の名前か ID からプロジェクトを選ぶ。指定が無ければ null。 */
export async function pickProject(ctx: CliContext, nameOrId?: string): Promise<Project | null> {
  if (nameOrId === undefined) return null;
  try {
    return await new ProjectStore(ctx.root).resolve(nameOrId);
  } catch (err) {
    if (isAkariError(err) && err.code.startsWith('project.')) {
      throw new ExitError(EXIT.usage, err.message, err.hint ? { hint: err.hint } : {});
    }
    throw err;
  }
}

/** プロジェクトの既定の接続先。CLI の指定と環境変数が強い（03-config.md「優先順位」）。消えた接続先なら使わない。 */
export function projectEndpoint(
  ctx: CliContext,
  project: Project | null,
  explicit: string | undefined,
): string | undefined {
  if (explicit !== undefined || process.env.AKARI_ENDPOINT) return explicit;
  const id = project?.defaults.endpointId;
  if (!id) return undefined;
  if (ctx.config.endpoints.some((e) => e.id === id)) return id;
  note(`プロジェクト「${project!.name}」の既定の接続先が見つからないため、今の接続先を使います。`);
  return undefined;
}

/** プロジェクトの既定のモデル（その接続先のときだけ）。 */
export function projectModel(
  project: Project | null,
  endpointId: string,
  explicit: string | undefined,
): string | undefined {
  if (explicit !== undefined || process.env.AKARI_MODEL) return explicit;
  if (project?.defaults.model && project.defaults.endpointId === endpointId) {
    return project.defaults.model;
  }
  return undefined;
}

/**
 * 送る前に、会話のプロジェクトの指示と資料を読む。何を入れるかを1行で出す（送られているものを隠さない）。
 * 見つからないプロジェクトは知らせて、無しで続ける。
 */
export async function loadProjectContext(
  ctx: CliContext,
  header: Pick<ConversationHeader, 'projectId'>,
  opts: { announce: boolean; windowTokens?: number | null },
): Promise<ProjectContext | null> {
  const store = new ProjectStore(ctx.root);
  const { project, notice } = await projectOfConversation(store, header);
  if (notice) note(notice);
  if (!project) return null;
  // 資料は送る先のモデルの文脈の一定割合までに絞る。外したものは下の1行に出る
  const pc = fitProjectContext(
    await store.context(project, attachmentLimits(ctx.config.attachments)),
    opts.windowTokens,
  );
  if (opts.announce || pc.excluded.length > 0) note(describeProjectContext(pc));
  return pc;
}
