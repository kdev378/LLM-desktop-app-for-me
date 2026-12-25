import {
  ConversationStore,
  ProjectStore,
  attachmentLimits,
  loadConfig,
  projectOfConversation,
  resolveEndpoint,
  type Config,
  type ConversationHeader,
  type Logger,
  type Project,
  type ProjectContext,
  type ResolvedEndpoint,
} from '@akari/core';
import type {
  AttachmentInput,
  ProjectContextView,
  ProjectInput,
  ProjectSummary,
  ProjectView,
  TrashItem,
} from '../shared/api.js';
import { UserFacingError, toUiError } from './chat.js';
import { openWorkspace } from './code.js';

/**
 * プロジェクト（docs/spec/06-work-and-code.md「P8c で決めたこと」、07-data.md「プロジェクト」）。
 * 保存は core の ProjectStore。ここは画面に渡す形と、生成中・実行中の会話を守る確かめ。
 */

/** 表示する資料の中身の上限。 */
const READ_LIMIT = 1024 * 1024;

export type ProjectServiceOptions = {
  root: string;
  logger: Logger;
  /** 生成中・実行中の会話か（チャットと作業の両方）。移す・ゴミ箱へ移すのを断るため。 */
  isBusy: (conversationId: string) => boolean;
};

export class ProjectService {
  private readonly root: string;
  private readonly logger: Logger;
  private readonly isBusy: (conversationId: string) => boolean;
  readonly store: ProjectStore;
  private readonly conversations: ConversationStore;

  constructor(opts: ProjectServiceOptions) {
    this.root = opts.root;
    this.logger = opts.logger;
    this.isBusy = opts.isBusy;
    this.store = new ProjectStore(opts.root);
    this.conversations = new ConversationStore(opts.root);
  }

  async list(): Promise<ProjectSummary[]> {
    const { items, problems } = await this.store.list();
    for (const p of problems) this.logger.warn('desktop.projects.problem', { message: p });
    const counts = await this.counts();
    return items.map((p) => ({ id: p.id, name: p.name, conversationCount: counts.get(p.id) ?? 0 }));
  }

  async open(id: string): Promise<ProjectView> {
    return this.view(await this.get(id));
  }

  async create(name: unknown): Promise<ProjectView> {
    if (typeof name !== 'string') throw new UserFacingError({ message: '名前を入れてください。' });
    const p = await this.guard(() => this.store.create({ name }));
    this.logger.info('desktop.project.created', { projectId: p.id });
    return this.view(p);
  }

  async update(id: string, input: ProjectInput): Promise<ProjectView> {
    await this.get(id);
    // 作業フォルダは作業を始めるときと同じ確かめをして、実体パスで残す（広すぎる場所は断る）
    const workspace =
      input.workspace === null || input.workspace.trim() === ''
        ? null
        : (await openWorkspace(input.workspace.trim(), this.root)).root;
    const p = await this.guard(() =>
      this.store.update(id, {
        name: input.name,
        description: input.description,
        instructions: input.instructions,
        workspace,
        defaults: {
          ...(input.defaults.endpointId ? { endpointId: input.defaults.endpointId } : {}),
          ...(input.defaults.model ? { model: input.defaults.model } : {}),
          ...(input.defaults.permission ? { permissionMode: input.defaults.permission } : {}),
        },
      }),
    );
    return this.view(p);
  }

  async addFile(id: string, file: AttachmentInput): Promise<ProjectView> {
    await this.get(id);
    const { config } = await loadConfig(this.root);
    const { project } = await this.guard(() =>
      this.store.addFile(id, file.name, file.data, attachmentLimits(config.attachments)),
    );
    return this.view(project);
  }

  async removeFile(id: string, fileId: string): Promise<ProjectView> {
    await this.get(id);
    return this.view(await this.guard(() => this.store.removeFile(id, fileId)));
  }

  async setIncluded(id: string, fileId: string, include: boolean): Promise<ProjectView> {
    await this.get(id);
    return this.view(await this.guard(() => this.store.setFileIncluded(id, fileId, include)));
  }

  async readFile(
    id: string,
    fileId: string,
  ): Promise<{ name: string; text: string; truncated: boolean }> {
    const p = await this.get(id);
    const f = p.attachments.find((x) => x.id === fileId);
    if (!f) throw new UserFacingError({ message: '資料が見つかりません。' });
    const text = await this.guard(() => this.store.readFile(p, f));
    const truncated = text.length > READ_LIMIT;
    return { name: f.name, text: truncated ? text.slice(0, READ_LIMIT) : text, truncated };
  }

  async trash(id: string): Promise<void> {
    await this.get(id);
    const r = await this.guard(() => this.store.trash(id, this.conversations, this.isBusy));
    this.logger.info('desktop.project.trashed', {
      projectId: r.id,
      conversations: r.conversationCount,
    });
  }

  async restore(id: string): Promise<void> {
    const r = await this.guard(() => this.store.restore(id, this.conversations));
    this.logger.info('desktop.project.restored', {
      projectId: r.id,
      conversations: r.restoredConversations,
      skipped: r.skippedConversations,
    });
  }

  async listTrash(): Promise<TrashItem[]> {
    return (await this.store.listTrash()).map((t) => ({
      id: t.id,
      title: t.name,
      kind: 'project' as const,
      messageCount: t.conversationCount,
      withProject: false,
      deletedAt: t.deletedAt,
      purgeAt: t.purgeAt,
    }));
  }

  emptyTrash(): Promise<number> {
    return this.store.emptyTrash();
  }

  async context(id: string): Promise<ProjectContextView> {
    const p = await this.get(id);
    return contextView(await this.store.context(p, await this.limits()));
  }

  /** 会話をプロジェクトへ移す・外す。生成中・実行中は移さない（書き込み中の見出しと食い違うため）。 */
  async move(conversationId: string, projectId: string | null): Promise<void> {
    if (this.isBusy(conversationId)) {
      throw new UserFacingError({ message: 'この会話は生成中・実行中のため、移せません。' });
    }
    if (projectId !== null) await this.get(projectId);
    const conv = await this.guard(() => this.conversations.open(conversationId));
    if (conv.readOnly) {
      throw new UserFacingError({
        message: '新しい版の Akari で保存された会話のため、移せません。',
      });
    }
    await conv.setProject(projectId);
    this.logger.info('desktop.conversation.moved', { conversationId, projectId });
  }

  private async get(id: string): Promise<Project> {
    if (typeof id !== 'string' || !/^[0-9A-Z]{1,40}$/.test(id)) {
      throw new UserFacingError({ message: 'プロジェクトの指定が正しくありません。' });
    }
    const p = await this.guard(() => this.store.get(id));
    if (!p) throw new UserFacingError({ message: 'プロジェクトが見つかりません。' });
    return p;
  }

  private async view(p: Project): Promise<ProjectView> {
    const { items } = await this.conversations.list({ projectId: p.id });
    const perm = p.defaults.permissionMode;
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      instructions: p.instructions,
      workspace: p.workspace,
      defaults: {
        endpointId: p.defaults.endpointId ?? null,
        model: p.defaults.model ?? null,
        permission: perm === 'ask' || perm === 'autoEdit' || perm === 'full' ? perm : null,
      },
      files: p.attachments.map((f) => ({
        id: f.id,
        name: f.name,
        bytes: f.bytes,
        includeByDefault: f.includeByDefault,
        supported: f.kind === 'text',
      })),
      conversations: items.map((h) => ({
        id: h.id,
        title: h.title,
        kind: h.kind,
        updatedAt: h.updatedAt,
        running: this.isBusy(h.id),
      })),
      context: contextView(await this.store.context(p, await this.limits())),
      readOnly: p.schemaVersion > 1,
    };
  }

  private async counts(): Promise<Map<string, number>> {
    const { items } = await this.conversations.list();
    const counts = new Map<string, number>();
    for (const h of items) {
      if (h.projectId) counts.set(h.projectId, (counts.get(h.projectId) ?? 0) + 1);
    }
    return counts;
  }

  private async limits() {
    return attachmentLimits((await loadConfig(this.root)).config.attachments);
  }

  /** core の失敗（名前の重なり・上限など）を、画面に出せる形にする。 */
  private async guard<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (err) {
      throw err instanceof UserFacingError ? err : new UserFacingError(toUiError(err));
    }
  }
}

export function contextView(ctx: ProjectContext): ProjectContextView {
  return {
    projectId: ctx.project.id,
    projectName: ctx.project.name,
    hasInstructions: ctx.instructions.trim() !== '',
    files: ctx.files.map((f) => ({ name: f.name, bytes: f.bytes, truncated: f.truncated })),
    totalBytes: ctx.totalBytes,
    excluded: ctx.excluded,
  };
}

/** 送るときのプロジェクトの指示と資料。会話がプロジェクトに入っていなければ null。 */
export type ProjectSend = {
  project: Project;
  context: ProjectContext;
};

/**
 * 会話（または作る会話）のプロジェクトを読む。見つからなければ notice を返し、無しで続ける。
 */
export async function projectForSend(
  root: string,
  config: Config,
  header: Pick<ConversationHeader, 'projectId'>,
): Promise<{ send: ProjectSend | null; notice?: string }> {
  const store = new ProjectStore(root);
  const { project, notice } = await projectOfConversation(store, header);
  if (!project) return notice ? { send: null, notice } : { send: null };
  return {
    send: { project, context: await store.context(project, attachmentLimits(config.attachments)) },
  };
}

/**
 * 送る先の接続先。プロジェクトに既定の接続先があり、まだ登録されていればそれ、無ければ今選んでいる接続先
 * （06-work-and-code.md「接続先とモデル」）。モデルは、その接続先がプロジェクトの既定のときだけ既定のモデル。
 */
export async function endpointForSend(
  root: string,
  config: Config,
  project: Project | null,
): Promise<{ endpoint: ResolvedEndpoint; model: string | null }> {
  const wanted = project?.defaults.endpointId;
  const useProject = !!wanted && config.endpoints.some((e) => e.id === wanted);
  const endpoint = await resolveEndpoint(config, useProject ? wanted! : null, root);
  const model =
    useProject && project?.defaults.model && endpoint.id === wanted ? project.defaults.model : null;
  return { endpoint, model };
}
