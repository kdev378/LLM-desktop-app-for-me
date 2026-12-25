import fs from 'node:fs/promises';
import {
  ChangeJournal,
  ConversationStore,
  applyContent,
  attachmentLimits,
  previewApply,
  Session,
  Workspace,
  agentExtraTools,
  createBlockFilter,
  createProvider,
  reasoningReplaySaver,
  decideToolsMode,
  describeSandbox,
  detectSandbox,
  diffJournal,
  formatUnifiedDiff,
  loadConfig,
  prepareAgentTools,
  saveConfig,
  summarizeArgs,
  textOf,
  toTranscript,
  toolNamesFor,
  updateEndpoint,
  windowTokensFor,
  type ApprovalOption,
  type Config,
  type AttachmentLimits,
  type Conversation,
  type FilePart,
  type Logger,
  type ResolvedEndpoint,
  type RunEvent,
  type StoredMessage,
  type ToolPreview,
  renderProjectFiles,
  fitProjectContext,
} from '@akari/core';
import { contextView, endpointForSend, projectForSend, type ProjectSend } from './projects.js';
import { projectNames } from './chat.js';
import type {
  ApplyConfirm,
  ApplyPreviewView,
  ApplyRequest,
  ApplyResult,
  ApproveRequest,
  ContinueWorkRequest,
  FileDiffView,
  FolderInfo,
  RunRef,
  StartWorkRequest,
  StartWorkResult,
  UndoView,
  WorkAttachmentInput,
  WorkAttachmentView,
  WorkChoice,
  WorkDecision,
  WorkEvent,
  WorkPermission,
  WorkPreview,
  WorkPush,
  WorkSummary,
  WorkView,
} from '../shared/api.js';
import { UserFacingError, toUiError } from './chat.js';
import { checkWorkText, openWorkspace, readWorkspaceAttachment } from './code.js';

/**
 * デスクトップの「作業」（エージェント実行）。仕様: docs/spec/11-roadmap.md「P8 の設計」、05-agent.md
 *
 * - 保存は akari run と同じ（kind: "agent" の会話と、実行ごとの変更記録）。CLI の作業もここで開ける
 * - 実行はメインが持つ。画面を再読み込みしても止まらない。実行中の出来事は手元に貯め、開き直すと渡す
 * - 終わった作業を開くと、保存した会話から表示を作り直す（承認のやり取りや差分は保存していない）
 * - 1つの作業で同時に走る実行は1つだけ
 */

const MAX_PROMPT = 100_000;
const MAX_FEEDBACK = 2_000;
/** 実行中に貯める、1回の呼び出しの出力の上限（画面の表示用。モデルへ渡す量は別に決まっている）。 */
const OUTPUT_KEEP = 256 * 1024;
/** 承認の前に見せる差分の上限。 */
const DIFF_KEEP = 200 * 1024;
/** 作り直した表示で見せる、道具の結果の長さ。 */
const STORED_OUTPUT_KEEP = 4 * 1024;

type ActiveWork = {
  workId: string;
  runId: string;
  session: Session | null;
  conv: Conversation;
  /** 画面へ渡した出来事。再読み込みしたらこれを渡す。 */
  log: WorkEvent[];
  outputBytes: Map<string, number>;
  /** 承認待ちの呼び出しと、その選択肢（「この実行中は〜」の範囲を取り出すため）。 */
  pending: Map<string, ApprovalOption[]>;
  stopRequested: boolean;
  /** 画面へ渡した最後の出来事の番号。 */
  seq: number;
  done: Promise<void>;
};

export type WorkServiceOptions = {
  root: string;
  logger: Logger;
  emit: (push: WorkPush) => void;
  /** 接続先からモデルを決める（Chat と同じ決め方・同じ控え）。 */
  pickModel: (
    endpoint: ResolvedEndpoint,
    listModels: () => Promise<Array<{ id: string }>>,
  ) => Promise<string>;
};

export class WorkService {
  private readonly root: string;
  private readonly logger: Logger;
  private readonly emit: (push: WorkPush) => void;
  private readonly pickModel: WorkServiceOptions['pickModel'];
  private readonly store: ConversationStore;
  private readonly active = new Map<string, ActiveWork>();
  /** 続きを始める準備中の作業（同じ作業を2つ同時に始めないため）。 */
  private readonly starting = new Set<string>();
  /** 判定結果の書き込みを1本にまとめる（同時に書いて片方を失わないように）。 */
  private configWrites: Promise<void> = Promise.resolve();
  /** 出来事の通し番号（アプリ全体で増え続ける）。 */
  private seq = 0;

  constructor(opts: WorkServiceOptions) {
    this.root = opts.root;
    this.logger = opts.logger;
    this.emit = opts.emit;
    this.pickModel = opts.pickModel;
    this.store = new ConversationStore(opts.root);
  }

  get runningCount(): number {
    return this.active.size;
  }

  async list(): Promise<WorkSummary[]> {
    const { items, problems } = await this.store.list({ kind: 'agent' });
    for (const p of problems) this.logger.warn('desktop.work.list.problem', { message: p.message });
    const names = await projectNames(this.root);
    return items.map((h) => ({
      id: h.id,
      title: h.title,
      workspace: h.workspace ?? '',
      updatedAt: h.updatedAt,
      state: this.stateOf(h.id),
      project:
        h.projectId && names.has(h.projectId)
          ? { id: h.projectId, name: names.get(h.projectId)! }
          : null,
    }));
  }

  /** 実行中・始めている途中か（プロジェクトへ移す・ゴミ箱へ移すのを断るため）。 */
  isBusy(id: string): boolean {
    return this.active.has(id) || this.starting.has(id);
  }

  /** 次の実行で入れるプロジェクトの指示と資料。 */
  private async projectView(conv: Conversation): Promise<WorkView['project']> {
    const { config } = await loadConfig(this.root);
    const p = await projectForSend(this.root, config, conv.header);
    return p.send ? contextView(p.send.context) : null;
  }

  async open(id: string): Promise<WorkView> {
    const live = this.active.get(checkId(id));
    if (live) {
      return {
        id: live.workId,
        title: live.conv.header.title,
        workspace: live.conv.header.workspace ?? '',
        events: [...live.log],
        running: { runId: live.runId, waiting: live.pending.size > 0 },
        fromStore: false,
        seq: live.seq,
        project: await this.projectView(live.conv),
      };
    }
    const conv = await this.openStored(id);
    return {
      id: conv.id,
      title: conv.header.title,
      workspace: conv.header.workspace ?? '',
      events: await this.rebuild(conv),
      running: null,
      fromStore: true,
      seq: this.seq,
      project: await this.projectView(conv),
    };
  }

  /** 最近の作業フォルダ。作業の会話の workspace から（新しい保存は作らない）。 */
  async recentFolders(): Promise<string[]> {
    const { items } = await this.store.list({ kind: 'agent' });
    const seen = new Set<string>();
    const out: string[] = [];
    for (const h of items) {
      if (!h.workspace || seen.has(h.workspace)) continue;
      seen.add(h.workspace);
      const st = await fs.stat(h.workspace).catch(() => null);
      if (st?.isDirectory()) out.push(h.workspace);
      if (out.length >= 8) break;
    }
    return out;
  }

  /** 作業フォルダにできるかと、コマンドの閉じ込めの様子。広すぎるフォルダは CLI と同じく断る。 */
  async checkFolder(dir: string): Promise<FolderInfo> {
    const workspace = await this.openWorkspace(dir);
    const { config } = await loadConfig(this.root);
    const status =
      config.agent.sandbox.mode === 'off'
        ? ({ active: false, reason: 'agent.sandbox.mode が off' } as const)
        : await detectSandbox();
    return {
      path: workspace.root,
      sandbox: describeSandbox(status),
      sandboxActive: status.active,
      commandsBlocked: !status.active && config.agent.sandbox.mode === 'required',
    };
  }

  async start(req: StartWorkRequest): Promise<StartWorkResult> {
    const prompt = checkPrompt(req.prompt);
    const permission = checkPermission(req.permission);
    const workspace = await this.openWorkspace(req.workspace);
    const projectId = typeof req.projectId === 'string' ? req.projectId : null;
    const setup = await this.setup(projectId);
    if (projectId !== null && !setup.project) {
      throw new UserFacingError({ message: 'プロジェクトが見つかりません。' });
    }
    // 付けたファイルは送るときに読む。読めないものがあれば始めない（黙って外さない）
    const files = await readAttachments(req.attachments, workspace, setup.config);
    // 準備ができてから会話を作る（失敗して空の作業が残らないように）
    return this.launch(
      () =>
        this.store.create({
          kind: 'agent',
          workspace: workspace.root,
          settings: { endpointId: setup.endpoint.id, model: setup.model },
          projectId,
        }),
      workspace,
      permission,
      prompt,
      setup,
      files,
    );
  }

  async continue(req: ContinueWorkRequest): Promise<StartWorkResult> {
    const prompt = checkPrompt(req.prompt);
    const permission = checkPermission(req.permission);
    const id = checkId(req.workId);
    if (this.active.has(id) || this.starting.has(id)) {
      throw new UserFacingError({ message: 'この作業は実行中です。終わってから続けてください。' });
    }
    this.starting.add(id);
    try {
      const conv = await this.openStored(id);
      if (!conv.header.workspace) {
        throw new UserFacingError({
          message: 'この作業には作業フォルダの記録がないため、続けられません。',
        });
      }
      const workspace = await this.openWorkspace(conv.header.workspace);
      const setup = await this.setup(conv.header.projectId);
      const files = await readAttachments(req.attachments, workspace, setup.config);
      return await this.launch(async () => conv, workspace, permission, prompt, setup, files);
    } finally {
      this.starting.delete(id);
    }
  }

  approve(req: ApproveRequest): void {
    const live = this.active.get(checkId(req.workId));
    const options = live?.pending.get(req.callId);
    if (!live || !live.session || !options) {
      throw new UserFacingError({ message: 'この承認はもう締め切られています。' });
    }
    const decision = toDecision(options, req.decision, req.feedback);
    if (!decision)
      throw new UserFacingError({ message: 'この呼び出しには、その選択肢はありません。' });
    if (!live.session.approve(req.callId, decision)) {
      throw new UserFacingError({ message: 'この承認はもう締め切られています。' });
    }
    live.pending.delete(req.callId);
  }

  stop(workId: string): void {
    const live = this.active.get(checkId(workId));
    if (!live) return;
    live.stopRequested = true;
    live.session?.abort();
  }

  /** 終わる前に、走っている実行を止めて記録し終える。 */
  async stopAll(timeoutMs: number): Promise<void> {
    const waits = [...this.active.values()].map((w) => {
      this.stop(w.workId);
      return w.done;
    });
    await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  async undo(ref: RunRef): Promise<UndoView> {
    if (this.active.has(checkId(ref.workId)) || this.starting.has(ref.workId)) {
      throw new UserFacingError({
        message: '実行中は元に戻せません。止めるか、終わるのを待ってください。',
      });
    }
    const journal = await this.journalFor(ref);
    const r = await journal.undo();
    this.logger.info('desktop.work.undo', {
      runId: ref.runId,
      restored: r.restored.length,
      skipped: r.skipped.length,
    });
    return {
      restored: r.restored,
      skipped: r.skipped.map((s) => ({ path: s.path, reason: s.reason })),
    };
  }

  async diff(ref: RunRef): Promise<FileDiffView[]> {
    const journal = await this.journalFor(ref);
    return (await diffJournal(journal)).map((d) => ({
      path: d.path,
      diff:
        d.diff.length > DIFF_KEEP
          ? d.diff.slice(0, DIFF_KEEP) + '\n…（長いため省きました）'
          : d.diff,
      ...(d.note ? { note: d.note } : {}),
    }));
  }

  /** 「このファイルへ適用」の差分。応答を出した実行の作業フォルダで見る。 */
  async previewApply(req: ApplyRequest): Promise<ApplyPreviewView> {
    const { workspace } = await this.applyTarget(req);
    try {
      const p = await previewApply(workspace, req.path, req.content);
      const truncated = p.diff.length > DIFF_KEEP;
      return {
        path: p.path,
        exists: p.exists,
        diff: truncated ? p.diff.slice(0, DIFF_KEEP) : p.diff,
        truncated,
        unchanged: p.unchanged,
        expected: p.beforeSha256,
      };
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
  }

  /** 書く。その実行の変更記録に入れるので、「すべて元に戻す」で戻せる。 */
  async apply(req: ApplyConfirm): Promise<ApplyResult> {
    const { workspace, journal } = await this.applyTarget(req);
    try {
      const changedFiles = await applyContent(
        workspace,
        journal,
        req.path,
        req.content,
        req.expected,
      );
      const path = changedFiles[0] ?? req.path;
      this.logger.info('desktop.work.apply', { workId: req.workId, runId: req.runId });
      return { path, changedFiles };
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
  }

  private async applyTarget(
    req: ApplyRequest,
  ): Promise<{ workspace: Workspace; journal: ChangeJournal }> {
    const id = checkId(req.workId);
    if (this.active.has(id) || this.starting.has(id)) {
      throw new UserFacingError({
        message: '実行中は適用できません。終わってから適用してください。',
      });
    }
    const journal = await this.journalFor(req);
    const conv = await this.openStored(id);
    if (!conv.header.workspace) {
      throw new UserFacingError({ message: 'この作業には作業フォルダの記録がありません。' });
    }
    const workspace = await this.openWorkspace(conv.header.workspace);
    return { workspace, journal };
  }

  // ---------------- 実行 ----------------

  private async setup(projectId: string | null): Promise<Setup> {
    // 設定は毎回読み直す（CLI で変えた直後でも、それが使われるように）
    const { config } = await loadConfig(this.root);
    if (config.endpoints.length === 0) {
      throw new UserFacingError({
        message: '接続先がまだありません。',
        hint: '設定の「接続先」で、使うサーバを追加してください。',
      });
    }
    const project = await projectForSend(this.root, config, { projectId });
    let endpoint: ResolvedEndpoint;
    let projectModel: string | null;
    try {
      ({ endpoint, model: projectModel } = await endpointForSend(
        this.root,
        config,
        project.send?.project ?? null,
      ));
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    const provider = createProvider(endpoint, {
      logger: this.logger,
      onReasoningReplay: reasoningReplaySaver(endpoint.id, this.root, this.logger),
    });
    const model = projectModel ?? (await this.pickModel(endpoint, () => provider.listModels()));
    return {
      config,
      endpoint,
      provider,
      model,
      project: project.send,
      projectNotice: project.notice ?? null,
    };
  }

  /**
   * 道具の準備をしてから会話を決め、実行を始める。始まったら（最初の出来事を待たずに）返す。
   * 始まる前の失敗は、画面の操作への答えとして返す。
   */
  private async launch(
    getConversation: () => Promise<Conversation>,
    workspace: Workspace,
    permission: WorkPermission,
    prompt: string,
    { config, endpoint, provider, model, project, projectNotice }: Setup,
    files: ReadAttachment[],
  ): Promise<StartWorkResult> {
    const scope = 'all' as const;
    const toolNames = toolNamesFor(scope);
    let decision: Awaited<ReturnType<typeof decideToolsMode>>;
    let prepared: Awaited<ReturnType<typeof prepareAgentTools>>;
    try {
      decision = await decideToolsMode({
        config,
        endpoint,
        provider,
        model,
        toolNames,
        forced: config.agent.toolsMode === 'auto' ? null : config.agent.toolsMode,
        save: (next) => this.saveCapabilities(endpoint.id, next),
      });
      prepared = await prepareAgentTools({
        config,
        root: this.root,
        scope,
        workspaceRoot: workspace.root,
        logger: this.logger,
      });
    } catch (err) {
      throw err instanceof UserFacingError ? err : new UserFacingError(toUiError(err));
    }

    let live: ActiveWork;
    let session: Session;
    let parts: FilePart[];
    try {
      const conv = await getConversation();
      // 付けたファイルは会話の添付として写しを残す（07-data.md「添付」。CLI で続けても同じ中身が渡る）
      const limits = attachmentLimits(config.attachments);
      parts = [];
      for (const f of files) {
        parts.push(
          (await conv.saveAttachment(f.name, f.data, limits, { keepPath: f.keepPath })) as FilePart,
        );
      }
      const compaction = conv.latestCompaction();
      const reasoning = config.generation.reasoning;
      const window = windowTokensFor(config, endpoint.id, model);
      session = Session.create({
        provider,
        model,
        workspace,
        root: this.root,
        transcript: toTranscript(conv.thread(), { windowTokens: window }),
        ...(compaction ? { compaction } : {}),
        recorder: conv.recorder({ model, endpointId: endpoint.id }),
        conversationId: conv.id,
        context: {
          settings: config.context,
          windowTokens: window,
          endpointId: endpoint.id,
        },
        permissionMode: permission,
        ...(project
          ? {
              projectInstructions: project.context.instructions,
              // 資料は文脈長に合わせて絞る（06-work-and-code.md）
              projectFiles: renderProjectFiles(fitProjectContext(project.context, window)),
            }
          : {}),
        toolNames,
        extraTools: agentExtraTools(prepared, scope),
        maxSteps: config.agent.maxSteps,
        toolsMode: decision.effective,
        sandbox: config.agent.sandbox,
        ...(reasoning !== 'auto' ? { reasoning } : {}),
        limits: {
          commandTimeoutMs: config.agent.commandTimeoutMs,
          toolOutputLimitBytes: config.agent.toolOutputLimitBytes,
          deniedCommands: config.agent.deniedCommands,
        },
        logger: this.logger,
      });
      live = {
        workId: conv.id,
        runId: session.runId,
        session,
        conv,
        log: await this.rebuild(conv),
        outputBytes: new Map(),
        pending: new Map(),
        stopRequested: false,
        seq: this.seq,
        done: Promise.resolve(),
      };
    } catch (err) {
      await prepared.close();
      throw err instanceof UserFacingError ? err : new UserFacingError(toUiError(err));
    }
    this.active.set(live.workId, live);
    // 実行が始まってから出す知らせ（どの道具を渡せなかったか等）。run-start と発言の後に並べる
    const notices: WorkEvent[] = [
      ...decision.notes.map((message): WorkEvent => ({ type: 'notice', level: 'info', message })),
      ...decision.warnings.map((message): WorkEvent => ({
        type: 'notice',
        level: 'warn',
        message,
      })),
      ...prepared.notices.map((n): WorkEvent => ({ type: 'notice', ...n })),
      ...(projectNotice
        ? [{ type: 'notice', level: 'warn', message: projectNotice } satisfies WorkEvent]
        : []),
    ];
    live.done = this.drive(
      live,
      session,
      permission,
      prompt,
      parts,
      decision.mode === 'prompted',
      notices,
    )
      .catch((err) => this.logger.warn('desktop.work.crashed', { message: String(err) }))
      .finally(async () => {
        await prepared.close();
        this.active.delete(live.workId);
        this.logger.info('desktop.work.end', { workId: live.workId, runId: session.runId });
      });
    return { workId: live.workId, runId: session.runId };
  }

  private async drive(
    live: ActiveWork,
    session: Session,
    permission: WorkPermission,
    prompt: string,
    parts: FilePart[],
    prompted: boolean,
    notices: WorkEvent[],
  ): Promise<void> {
    const ids = { workId: live.workId, runId: session.runId };
    this.logger.info('desktop.work.start', { ...ids, permission });
    const filter = prompted ? createBlockFilter() : null;
    const flushText = () => {
      const rest = filter?.flush() ?? '';
      if (rest.trim() !== '') this.push(live, { type: 'text', text: rest });
    };
    let ended = false;
    try {
      for await (const ev of session.send(prompt, { attachments: parts })) {
        if (ev.type === 'text-delta') {
          const shown = filter ? filter.feed(ev.text) : ev.text;
          if (shown !== '') this.push(live, { type: 'text', text: shown });
          continue;
        }
        if (ev.type === 'tool-call' || ev.type === 'run-end') flushText();
        if (ev.type === 'approval-request') live.pending.set(ev.callId, ev.options);
        if (ev.type === 'approval-resolved') live.pending.delete(ev.callId);
        const mapped = this.toWorkEvent(ev, permission, session.runId);
        if (mapped) this.push(live, mapped);
        if (ev.type === 'run-start') {
          this.push(live, {
            type: 'user',
            text: prompt,
            ...(parts.length > 0 ? { attachments: parts.map(attachmentView) } : {}),
          });
          for (const n of notices) this.push(live, n);
          if (live.stopRequested) session.abort();
        }
        if (ev.type === 'run-end') ended = true;
      }
    } catch (err) {
      const ui = toUiError(err);
      this.logger.warn('desktop.work.failed', { ...ids, message: ui.message });
      this.push(live, { type: 'notice', level: 'warn', message: ui.message });
    } finally {
      live.pending.clear();
      live.session = null;
    }
    if (!ended) {
      this.push(live, {
        type: 'run-end',
        runId: session.runId,
        reason: 'error',
        changedFiles: [],
        error: '実行が途中で終わりました。',
      });
    }
  }

  private push(live: ActiveWork, event: WorkEvent): void {
    if (event.type === 'tool-output') {
      const used = live.outputBytes.get(event.callId) ?? 0;
      if (used >= OUTPUT_KEEP) return;
      const room = OUTPUT_KEEP - used;
      const text =
        event.text.length > room
          ? event.text.slice(0, room) + '\n…（長いため以降は省きます）\n'
          : event.text;
      live.outputBytes.set(event.callId, used + text.length);
      event = { ...event, text };
    }
    // 細切れの本文は1つにまとめて貯める（再読み込みで渡す量を減らす）
    const last = live.log[live.log.length - 1];
    if (
      last &&
      ((last.type === 'text' && event.type === 'text') ||
        (last.type === 'reasoning' && event.type === 'reasoning') ||
        (last.type === 'tool-output' &&
          event.type === 'tool-output' &&
          last.callId === event.callId))
    ) {
      live.log[live.log.length - 1] = { ...last, text: last.text + event.text } as WorkEvent;
    } else {
      live.log.push(event);
    }
    live.seq = ++this.seq;
    this.emit({ workId: live.workId, seq: live.seq, event });
  }

  private toWorkEvent(ev: RunEvent, permission: WorkPermission, runId: string): WorkEvent | null {
    switch (ev.type) {
      case 'run-start':
        return {
          type: 'run-start',
          runId: ev.runId,
          workspace: ev.workspace,
          model: ev.model,
          permission,
          sandbox: ev.sandbox ? describeSandbox(ev.sandbox) : null,
          instructionFiles: ev.instructionFiles,
        };
      case 'reasoning-delta':
        return { type: 'reasoning', text: ev.text };
      case 'tool-call':
        return {
          type: 'tool-call',
          callId: ev.callId,
          name: ev.name,
          summary: summarizeArgs(ev.args),
          risk: ev.risk,
          ...(ev.preview ? { preview: toPreview(ev.preview) } : {}),
        };
      case 'approval-request':
        return {
          type: 'approval',
          callId: ev.callId,
          name: ev.name,
          prompt: ev.prompt,
          choices: ev.options.map((o): WorkChoice => ({
            decision: o.decision.kind,
            label: o.label,
          })),
          ...(ev.preview ? { preview: toPreview(ev.preview) } : {}),
        };
      case 'approval-resolved':
        return { type: 'approval-resolved', callId: ev.callId, decision: ev.decision.kind };
      case 'tool-output':
        return { type: 'tool-output', callId: ev.callId, text: ev.text };
      case 'tool-result':
        return { type: 'tool-result', callId: ev.callId, ok: ev.ok, summary: ev.summary };
      case 'compaction-start':
        return {
          type: 'notice',
          level: 'info',
          message: `文脈が約${ev.beforeTokens.toLocaleString()}トークン${ev.estimated ? '（概算）' : ''}になったため、古い ${ev.turns} 手を圧縮しています…`,
        };
      case 'compaction-end':
        return {
          type: 'notice',
          level: ev.fallback ? 'warn' : 'info',
          message: ev.fallback
            ? `圧縮しました（約${ev.afterTokens.toLocaleString()}トークン）。モデルが圧縮版を書けなかった分は、機械的な要約で残しています。`
            : `圧縮しました（約${ev.afterTokens.toLocaleString()}トークン）。`,
        };
      case 'notice':
        return { type: 'notice', level: ev.level, message: ev.message };
      case 'user-message':
        return { type: 'user', text: ev.text };
      case 'run-end':
        return {
          type: 'run-end',
          runId,
          reason: ev.reason,
          changedFiles: ev.changedFiles,
          error: ev.error ? (typeof ev.error === 'string' ? ev.error : ev.error.message) : null,
        };
      default:
        return null;
    }
  }

  // ---------------- 保存から作り直す ----------------

  /** 保存した会話から、表示の出来事を作り直す。実行の区切りは各メッセージの runId で見分ける。 */
  private async rebuild(conv: Conversation): Promise<WorkEvent[]> {
    const events: WorkEvent[] = [];
    const runs = new Map(conv.header.runs.map((r) => [r.runId, r]));
    let current: string | null = null;
    const endRun = async () => {
      if (!current) return;
      const journal = await ChangeJournal.load(current, this.root).catch(() => null);
      const summary = runs.get(current);
      events.push({
        type: 'run-end',
        runId: current,
        reason: summary?.reason ?? (summary?.endedAt ? 'done' : 'interrupted'),
        changedFiles: journal?.changedFiles() ?? [],
        error: null,
      });
      current = null;
    };
    for (const m of conv.thread()) {
      const runId = m.meta.runId ?? null;
      if (runId !== current) {
        await endRun();
        if (runId) {
          current = runId;
          const summary = runs.get(runId);
          events.push({
            type: 'run-start',
            runId,
            workspace: conv.header.workspace ?? '',
            model: summary?.model ?? m.meta.model ?? '',
            permission: null,
            sandbox: null,
            instructionFiles: [],
          });
        }
      }
      events.push(...storedEvents(m));
    }
    await endRun();
    return events;
  }

  // ---------------- 小物 ----------------

  private stateOf(id: string): WorkSummary['state'] {
    const live = this.active.get(id);
    if (!live) return null;
    return live.pending.size > 0 ? 'waiting' : 'running';
  }

  private async openStored(id: string): Promise<Conversation> {
    let conv: Conversation;
    try {
      conv = await this.store.open(checkId(id));
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    if (conv.header.kind !== 'agent') {
      throw new UserFacingError({ message: 'これは作業ではなくチャットの会話です。' });
    }
    if (conv.readOnly) {
      throw new UserFacingError({
        message: 'この作業は新しい版の Akari で保存されたため、読むだけにしています。',
      });
    }
    return conv;
  }

  private openWorkspace(dir: string): Promise<Workspace> {
    return openWorkspace(dir, this.root);
  }

  private async journalFor(ref: RunRef): Promise<ChangeJournal> {
    // 実行中の会話は読み直さない（途中経過を「落ちた応答」として回収してしまうため）
    const conv = this.active.get(checkId(ref.workId))?.conv ?? (await this.openStored(ref.workId));
    const known = conv.header.runs.some((r) => r.runId === ref.runId);
    const journal = known ? await ChangeJournal.load(ref.runId, this.root) : null;
    if (!journal) throw new UserFacingError({ message: 'この実行の変更記録が見つかりません。' });
    return journal;
  }

  private saveCapabilities(endpointId: string, next: Config): Promise<void> {
    const task = async () => {
      const capabilities = next.endpoints.find((e) => e.id === endpointId)?.capabilities;
      if (!capabilities) return;
      const { config } = await loadConfig(this.root);
      const current = config.endpoints.find((e) => e.id === endpointId);
      if (!current) return;
      await saveConfig(
        updateEndpoint(config, endpointId, {
          capabilities: {
            ...capabilities,
            byModel: { ...current.capabilities.byModel, ...capabilities.byModel },
          },
        }),
        this.root,
      );
    };
    const run = this.configWrites.then(task);
    this.configWrites = run.catch(() => undefined);
    return run;
  }
}

type Setup = {
  config: Config;
  endpoint: ResolvedEndpoint;
  provider: ReturnType<typeof createProvider>;
  model: string;
  /** プロジェクトの作業なら、その指示と資料（06-work-and-code.md「P8c」）。 */
  project: ProjectSend | null;
  /** 入っているプロジェクトが見つからないときの知らせ（無しで続ける）。 */
  projectNotice: string | null;
};

type ReadAttachment = { name: string; data: Uint8Array; keepPath: boolean };

/**
 * 付けたファイルを読む（11-roadmap.md「P8b」）。作業フォルダのものは道具と同じ規則で読み、
 * 外から付けたものは画面が読んだ中身を使う。どちらもテキストだけ。
 */
async function readAttachments(
  inputs: WorkAttachmentInput[] | undefined,
  workspace: Workspace,
  config: Config,
): Promise<ReadAttachment[]> {
  if (!inputs || inputs.length === 0) return [];
  const limits: AttachmentLimits = attachmentLimits(config.attachments);
  if (inputs.length > limits.perMessage) {
    throw new UserFacingError({
      message: `添付は1回に ${limits.perMessage} 個までです。`,
      hint: '上限は設定の attachments.perMessage で変えられます。',
    });
  }
  const out: ReadAttachment[] = [];
  for (const a of inputs) {
    if (a.kind === 'workspace') {
      const f = await readWorkspaceAttachment(workspace, a.path, limits);
      out.push({ name: f.name, data: f.data, keepPath: true });
    } else {
      checkWorkText(a.name, a.data, limits);
      out.push({ name: a.name, data: a.data, keepPath: false });
    }
  }
  return out;
}

function attachmentView(p: FilePart): WorkAttachmentView {
  return { name: p.name, bytes: p.bytes, truncated: p.truncated };
}

/** 保存した1件を、表示の出来事へ。 */
function storedEvents(m: StoredMessage): WorkEvent[] {
  const out: WorkEvent[] = [];
  if (m.role === 'user') {
    // Akari 自身が足した注意（形式の誤りの知らせなど）は、利用者の発言として出さない
    if (m.meta.source === 'akari') {
      out.push({ type: 'notice', level: 'info', message: textOf(m.content) });
    } else {
      const files = m.content.filter((c): c is FilePart => c.type === 'file');
      const text = m.content
        .filter((c) => c.type === 'text')
        .map((c) => (c as { text: string }).text)
        .join('');
      out.push({
        type: 'user',
        text,
        ...(files.length > 0 ? { attachments: files.map(attachmentView) } : {}),
      });
    }
    return out;
  }
  if (m.role === 'assistant') {
    if (m.reasoning) out.push({ type: 'reasoning', text: m.reasoning });
    const text = m.origin === 'prompted' ? hideBlocks(textOf(m.content)) : textOf(m.content);
    if (text.trim() !== '') out.push({ type: 'text', text });
    for (const call of m.toolCalls ?? []) {
      let args: unknown = null;
      try {
        args = JSON.parse(call.argumentsRaw);
      } catch {
        args = null;
      }
      out.push({
        type: 'tool-call',
        callId: call.id,
        name: call.name,
        summary: summarizeArgs(args),
        risk: 'read',
      });
    }
    return out;
  }
  // 道具の結果。モデルへ渡した中身の先頭だけ見せる
  const callId = m.toolCallId ?? m.id;
  const body = textOf(m.content);
  if (body !== '') {
    out.push({
      type: 'tool-output',
      callId,
      text: body.length > STORED_OUTPUT_KEEP ? body.slice(0, STORED_OUTPUT_KEEP) + '\n…' : body,
    });
  }
  out.push({
    type: 'tool-result',
    callId,
    ok: m.ok !== false,
    summary: m.ok === false ? '失敗' : '完了',
  });
  return out;
}

function hideBlocks(text: string): string {
  const f = createBlockFilter();
  return f.feed(text) + f.flush();
}

function toPreview(p: ToolPreview): WorkPreview {
  switch (p.kind) {
    case 'diff': {
      const diff = formatUnifiedDiff(p.path, p.before, p.after);
      const truncated = diff.length > DIFF_KEEP;
      return {
        kind: 'diff',
        path: p.path,
        diff: truncated ? diff.slice(0, DIFF_KEEP) : diff,
        truncated,
      };
    }
    case 'command':
      return { kind: 'command', command: p.command, cwd: p.cwd };
    case 'delete':
      return { kind: 'delete', path: p.path, bytes: p.bytes };
    case 'text':
      return { kind: 'text', text: p.text.slice(0, DIFF_KEEP) };
  }
}

function toDecision(
  options: ApprovalOption[],
  choice: WorkDecision,
  feedback: string | undefined,
): ApprovalOption['decision'] | null {
  const option = options.find((o) => o.decision.kind === choice);
  if (!option) return null;
  if (option.decision.kind === 'deny') {
    const why = typeof feedback === 'string' ? feedback.trim().slice(0, MAX_FEEDBACK) : '';
    return why ? { kind: 'deny', feedback: why } : { kind: 'deny' };
  }
  return option.decision;
}

function checkId(id: unknown): string {
  if (typeof id !== 'string' || !/^[0-9A-Z]{1,40}$/.test(id)) {
    throw new UserFacingError({ message: '作業の指定が正しくありません。' });
  }
  return id;
}

function checkPrompt(text: unknown): string {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new UserFacingError({ message: 'やってほしいことを書いてください。' });
  }
  if (text.length > MAX_PROMPT) {
    throw new UserFacingError({ message: '指示が長すぎます（10万文字まで）。' });
  }
  return text;
}

function checkPermission(p: unknown): WorkPermission {
  if (p === 'ask' || p === 'autoEdit' || p === 'full') return p;
  throw new UserFacingError({ message: '権限の指定が正しくありません。' });
}
