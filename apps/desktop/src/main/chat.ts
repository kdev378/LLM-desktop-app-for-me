import {
  ConversationStore,
  ProjectStore,
  chatSystemPrompt,
  fitProjectContext,
  chatTurn,
  estimateTokens,
  windowTokensFor,
  createProvider,
  reasoningReplaySaver,
  getProviderError,
  isAkariError,
  isLikelyChatModel,
  loadConfig,
  resolveEndpoint,
  resolveImages,
  textOf,
  toApiMessages,
  ulid,
  classifyAttachment,
  cleanAttachmentName,
  attachmentLimits,
  type AttachmentLimits,
  type ChatMessage,
  type ContentPart,
  type FilePart,
  type ImagePart,
  type Conversation,
  type ConversationRecorder,
  type Logger,
  type ResolvedEndpoint,
  type StoredMessage,
} from '@akari/core';
import type {
  AppInfo,
  AttachmentInfo,
  AttachmentInput,
  AttachmentRef,
  AttachmentView,
  ChatEvent,
  ContextMeter,
  ConversationSummary,
  ConversationView,
  DisplayMessage,
  EditRequest,
  MessageRequest,
  RunState,
  SearchResult,
  SendRequest,
  TrashItem,
  SendResult,
  UiError,
} from '../shared/api.js';
import { contextView, endpointForSend, projectForSend } from './projects.js';

/**
 * デスクトップの Chat の中身。会話の読み書きと生成はすべてここ（メインプロセス）で行い、
 * 画面には表示用の写しと出来事だけを渡す（docs/spec/01-architecture.md「状態の持ち主」）。
 *
 * - 1つの会話で同時に走る生成は1つだけ。別の会話どうしは上限まで同時に走る（超えた分は待つ）
 * - 生成は画面の再読み込みで止まらない。開き直すと、途中経過から表示を戻せる
 * - 途中経過の保存と、落ちたときの回収は core（chatTurn と ConversationStore）が行う
 */

const MAX_TEXT_LENGTH = 1_000_000;

export class UserFacingError extends Error {
  readonly ui: UiError;
  constructor(ui: UiError) {
    super(ui.message);
    this.ui = ui;
  }
}

type ActiveRun = {
  state: RunState;
  controller: AbortController;
  done: Promise<void>;
  /** 生成中に、保存済みのメッセージをどこまで表示するか（その先は生成中の表示で見せる）。 */
  viewLeaf: string | null;
};

/** 生成を始めるのに要るもの。送信・編集・再生成・「続ける」で共通。 */
type Prepared = {
  conv: Conversation;
  endpoint: ResolvedEndpoint;
  provider: ReturnType<typeof createProvider>;
  model: string;
  generation: { temperature: number; maxTokens: number | null; reasoning: string };
  /** 送る先のモデルの文脈長。添付と資料をこの一定割合までに絞る。分からなければ null。 */
  window: number | null;
  /** 送るシステムプロンプト（プロジェクトの指示と資料 → 会話の指示）。 */
  system: string | undefined;
  /** 入っているプロジェクトが見つからないときの知らせ（無しで続ける）。 */
  notice?: string;
};

type RunPlan = {
  /** 画面に出す、今回の利用者の発言。再生成と「続ける」では空。 */
  userText: string;
  /** 生成中の表示の書き出し（「続ける」では、止まった応答の本文）。 */
  initialText: string;
  messages: ChatMessage[];
  recorder: ConversationRecorder;
  recordUser: boolean;
  viewLeaf: string | null;
  /** 待っている間に止められたときに、送った文を残す（入力を失わせない）。 */
  keepUserOnCancel: (() => Promise<unknown>) | null;
  /** 「続ける」の元の本文。サーバが続きではなく最初から書き直したかを見分けるため。 */
  continuesFrom?: string;
};

/** 「続ける」を出す止まり方（停止・アプリの終了・長さの上限）。 */
const CONTINUABLE = new Set(['aborted', 'length']);

export type ChatServiceOptions = {
  root: string;
  logger: Logger;
  /** 出来事を画面へ送る。 */
  emit: (event: ChatEvent) => void;
  maxConcurrent?: number;
};

export class ChatService {
  private readonly root: string;
  private readonly logger: Logger;
  private readonly emit: (event: ChatEvent) => void;
  private readonly store: ConversationStore;
  private readonly maxConcurrent: number;
  /** 会話ID → 実行中の生成。 */
  private readonly runs = new Map<string, ActiveRun>();
  /** 生成中の会話は、同じ Conversation を使い続ける（読み直すと途中経過を回収してしまうため）。 */
  private readonly openConversations = new Map<string, Conversation>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  /** 接続先ごとに、決めたモデル（毎回一覧を取らないため）。 */
  private readonly modelCache = new Map<string, string>();

  constructor(opts: ChatServiceOptions) {
    this.root = opts.root;
    this.logger = opts.logger;
    this.emit = opts.emit;
    this.store = new ConversationStore(opts.root);
    this.maxConcurrent = opts.maxConcurrent ?? 4;
  }

  async info(version: string): Promise<AppInfo> {
    const { config, problems } = await loadConfig(this.root);
    let endpoint: AppInfo['endpoint'] = null;
    let endpointProblem: UiError | null = null;
    if (config.endpoints.length === 0) {
      endpointProblem = noEndpointError();
    } else {
      try {
        const ep = await resolveEndpoint(config, null, this.root);
        endpoint = {
          name: ep.name,
          model: ep.defaultModel ?? this.modelCache.get(ep.id) ?? null,
          external: ep.isExternal,
        };
      } catch (err) {
        endpointProblem = toUiError(err);
      }
    }
    return {
      version,
      platform: process.platform,
      ui: { theme: config.ui.theme, density: config.ui.density, fontScale: config.ui.fontScale },
      endpoint,
      endpointProblem,
      configProblems: problems.map((p) => p.message),
    };
  }

  async list(): Promise<ConversationSummary[]> {
    const { items, problems } = await this.store.list({ kind: 'chat' });
    for (const p of problems) this.logger.warn('desktop.list.problem', { message: p.message });
    const names = await projectNames(this.root);
    return items.map((h) => ({
      id: h.id,
      title: h.title,
      updatedAt: h.updatedAt,
      messageCount: h.messageCount,
      running: this.runs.has(h.id),
      project:
        h.projectId && names.has(h.projectId)
          ? { id: h.projectId, name: names.get(h.projectId)! }
          : null,
    }));
  }

  /** 生成中か（プロジェクトへ移す・ゴミ箱へ移すのを断るため）。 */
  isRunning(id: string): boolean {
    return this.runs.has(id);
  }

  async open(id: string): Promise<ConversationView> {
    const conv = await this.conversation(id);
    if (conv.header.kind !== 'chat') {
      throw new UserFacingError({
        message: 'この会話はエージェント（akari run）の会話です。Chat 画面ではまだ開けません。',
      });
    }
    return this.fullView(conv);
  }

  /** 表示（プロジェクトの指示と資料を、量の見積もりと入力欄の上の表示に入れる）。 */
  private async fullView(conv: Conversation): Promise<ConversationView> {
    const { config } = await loadConfig(this.root);
    const project = await projectForSend(this.root, config, conv.header);
    const window = await this.contextWindow(conv);
    // 資料は文脈長に合わせて絞る。外したものは入力欄の上の表示に出る
    const materials = project.send ? fitProjectContext(project.send.context, window) : null;
    return this.view(
      conv,
      window,
      chatSystemPrompt(materials, conv.header.settings.systemPrompt),
      materials ? contextView(materials) : null,
    );
  }

  /** タイトルと本文を探す（04-chat.md「検索」）。デスクトップの会話だけ。 */
  async search(query: string): Promise<SearchResult[]> {
    const { items, problems } = await this.store.search(query, { kind: 'chat', limit: 50 });
    for (const p of problems) this.logger.warn('desktop.search.problem', { message: p.message });
    return items.map((h) => ({
      id: h.header.id,
      title: h.header.title,
      updatedAt: h.header.updatedAt,
      snippet: h.snippet,
      running: this.runs.has(h.header.id),
    }));
  }

  /** ゴミ箱へ移す（07-data.md「削除」）。生成中は移さない（書き込み先が消えるため）。 */
  async trash(id: string): Promise<void> {
    const conv = await this.conversation(id);
    this.assertIdle(conv.id);
    if (conv.header.kind !== 'chat') {
      throw new UserFacingError({ message: 'エージェントの会話は、ここからは消せません。' });
    }
    try {
      const r = await this.store.trash(conv.id);
      this.logger.info('desktop.conversation.trashed', { conversationId: r.id, purged: r.purged });
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    this.openConversations.delete(conv.id);
  }

  async listTrash(): Promise<TrashItem[]> {
    return (await this.store.listTrash()).map((t) => ({ ...t }));
  }

  async restore(id: string): Promise<TrashItem[]> {
    try {
      await this.store.restore(id);
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    this.logger.info('desktop.conversation.restored', { conversationId: id });
    return this.listTrash();
  }

  /** ゴミ箱を空にする。「削除」と打ったものでなければ消さない（08-ui.md「破壊的操作の見せ方」）。 */
  async emptyTrash(confirm: string): Promise<{ removed: number }> {
    if (confirm !== '削除') {
      throw new UserFacingError({ message: '確認の文字が違うため、空にしませんでした。' });
    }
    const removed = await this.store.emptyTrash();
    this.logger.info('desktop.trash.emptied', { removed });
    return { removed };
  }

  async send(req: SendRequest): Promise<SendResult> {
    const attachments = req.attachments ?? [];
    if (attachments.length > 0) return this.sendWithAttachments(req, attachments);
    const text = checkText(req.text);
    if (req.conversationId !== null) this.assertIdle(req.conversationId);
    // 新しい会話は、送る準備ができてから作る（失敗して空の会話が残らないように）
    const p = await this.prepare(req.conversationId, req.projectId ?? null);
    const { conv } = p;
    const leaf = conv.header.activeLeafId;
    return this.startRun(p, {
      userText: text,
      initialText: '',
      messages: [...this.history(conv, leaf, p.system, p.window), { role: 'user', content: text }],
      recorder: conv.recorder({ model: p.model, endpointId: p.endpoint.id }),
      recordUser: true,
      viewLeaf: leaf,
      keepUserOnCancel: () => conv.append({ role: 'user', content: [{ type: 'text', text }] }),
    });
  }

  /**
   * 添付付きの発言を送る（04-chat.md「添付」）。発言を先に保存してから、再生成と同じ道で応答を作る
   * （送る内容の末尾が、保存した添付付きの発言になる）。
   */
  private async sendWithAttachments(
    req: SendRequest,
    attachments: AttachmentInput[],
  ): Promise<SendResult> {
    const text = typeof req.text === 'string' ? req.text : '';
    if (text.length > MAX_TEXT_LENGTH) {
      throw new UserFacingError({ message: '長すぎて送れません（100万文字まで）。' });
    }
    if (req.conversationId !== null) this.assertIdle(req.conversationId);
    // 付けられるかを先に全部確かめる（途中で断って、空の会話や半端な添付を残さない）
    const { config } = await loadConfig(this.root);
    const vision = activeVision(config);
    const limits = attachmentLimits(config.attachments);
    if (attachments.length > limits.perMessage) {
      throw new UserFacingError({
        message: `添付は1つの発言に ${limits.perMessage} 個までです。`,
        hint: '上限は設定の attachments.perMessage で変えられます。',
      });
    }
    for (const a of attachments) checkAttachmentFor(a, vision, limits);
    const p = await this.prepare(req.conversationId, req.projectId ?? null);
    const { conv } = p;
    const parts: ContentPart[] = text.trim() === '' ? [] : [{ type: 'text', text }];
    try {
      for (const a of attachments) parts.push(await conv.saveAttachment(a.name, a.data, limits));
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    return this.sendParts(p, parts, conv.header.activeLeafId);
  }

  /** 保存してから応答を作る（添付付き）。parent の子として発言を足す。 */
  private async sendParts(
    p: Prepared,
    parts: ContentPart[],
    parent: string | null,
  ): Promise<SendResult> {
    const { conv } = p;
    const user = await conv.append({ role: 'user', content: parts }, { parentId: parent });
    return this.startRun(p, {
      userText: '',
      initialText: '',
      messages: this.history(conv, user.id, p.system, p.window),
      recorder: conv.recorder({ model: p.model, endpointId: p.endpoint.id, parentId: user.id }),
      recordUser: false,
      viewLeaf: user.id,
      keepUserOnCancel: null,
    });
  }

  /** 付ける前の確かめ。付けられないものは理由を返す。 */
  async checkAttachment(input: AttachmentInput): Promise<AttachmentInfo> {
    const { config } = await loadConfig(this.root);
    const vision = activeVision(config);
    const limits = attachmentLimits(config.attachments);
    const name = cleanAttachmentName(input.name);
    const c = classifyAttachment(name, input.data, limits);
    if (c.kind === 'unsupported') throw new UserFacingError(unsupportedError(c.reason));
    return {
      kind: c.kind,
      name,
      bytes: c.bytes,
      truncated: c.kind === 'text' && c.truncated,
      vision,
      perMessage: limits.perMessage,
    };
  }

  /** 画像の添付を画面に見せるために読む。 */
  async readAttachment(ref: AttachmentRef): Promise<{ mimeType: string; data: Uint8Array }> {
    const conv = await this.conversation(ref.conversationId);
    const part = conv
      .all()
      .flatMap((m) => m.content)
      .find((c): c is ImagePart => c.type === 'image' && c.dataRef === ref.dataRef);
    if (!part) throw new UserFacingError({ message: 'その添付はこの会話にありません。' });
    try {
      return {
        mimeType: part.mimeType,
        data: new Uint8Array(await conv.readAttachment(part.dataRef)),
      };
    } catch (err) {
      throw new UserFacingError({
        message: `添付「${part.name}」を読めませんでした。`,
        detail: (err as Error).message,
      });
    }
  }

  /** 自分の発言を書き直して送り直す。元の発言と、それに続く会話は消さない（兄弟の枝になる）。 */
  async edit(req: EditRequest): Promise<SendResult> {
    this.assertIdle(req.conversationId);
    const p = await this.prepare(req.conversationId);
    const { conv } = p;
    const target = this.message(conv, req.messageId);
    if (target.role !== 'user') {
      throw new UserFacingError({ message: '編集できるのは自分の発言だけです。' });
    }
    // 添付は引き継ぐ（同じ実体を指す。複製しない）。添付があれば本文は空でもよい
    const kept = target.content.filter((c) => c.type !== 'text');
    if (kept.length > 0) {
      const t = typeof req.text === 'string' ? req.text : '';
      if (t.length > MAX_TEXT_LENGTH) {
        throw new UserFacingError({ message: '長すぎて送れません（100万文字まで）。' });
      }
      const parts: ContentPart[] = t.trim() === '' ? kept : [{ type: 'text', text: t }, ...kept];
      return this.sendParts(p, parts, target.parentId);
    }
    const text = checkText(req.text);
    const parent = target.parentId;
    return this.startRun(p, {
      userText: text,
      initialText: '',
      messages: [
        ...this.history(conv, parent, p.system, p.window),
        { role: 'user', content: text },
      ],
      recorder: conv.recorder({ model: p.model, endpointId: p.endpoint.id, parentId: parent }),
      recordUser: true,
      viewLeaf: parent,
      keepUserOnCancel: () =>
        conv.append({ role: 'user', content: [{ type: 'text', text }] }, { parentId: parent }),
    });
  }

  /** 同じ発言への応答をもう一度作る。前の応答は消さない（兄弟の枝になる）。 */
  async regenerate(req: MessageRequest): Promise<SendResult> {
    this.assertIdle(req.conversationId);
    const p = await this.prepare(req.conversationId);
    const { conv } = p;
    const target = this.message(conv, req.messageId);
    const question = target.parentId ? conv.get(target.parentId) : undefined;
    if (target.role !== 'assistant' || question?.role !== 'user') {
      throw new UserFacingError({ message: 'この応答は再生成できません。' });
    }
    return this.startRun(p, {
      userText: '',
      initialText: '',
      messages: this.history(conv, question.id, p.system, p.window),
      recorder: conv.recorder({ model: p.model, endpointId: p.endpoint.id, parentId: question.id }),
      recordUser: false,
      viewLeaf: question.id,
      keepUserOnCancel: null,
    });
  }

  /** 止まった応答の続きを、同じ応答に書き足す（04-chat.md「停止」）。 */
  async continue(req: MessageRequest): Promise<SendResult> {
    this.assertIdle(req.conversationId);
    const p = await this.prepare(req.conversationId);
    const { conv } = p;
    const target = this.message(conv, req.messageId);
    if (!canContinue(conv, target)) {
      throw new UserFacingError({ message: 'この応答には続きを書けません。' });
    }
    const baseText = textOf(target.content);
    return this.startRun(p, {
      userText: '',
      initialText: baseText,
      // 途中までの応答を末尾にそのまま渡し、続きを書かせる
      messages: this.history(conv, target.id, p.system, p.window),
      recorder: conv.continuationRecorder(target.id, {
        model: p.model,
        endpointId: p.endpoint.id,
      }),
      recordUser: false,
      viewLeaf: target.parentId,
      keepUserOnCancel: null,
      continuesFrom: baseText,
    });
  }

  /** 表示する枝を切り替える。指定した版から、その枝のいちばん新しい末端までを表示する。 */
  async selectBranch(req: MessageRequest): Promise<ConversationView> {
    this.assertIdle(req.conversationId);
    const conv = await this.conversation(req.conversationId);
    this.assertWritable(conv);
    this.message(conv, req.messageId);
    try {
      await conv.setActiveLeaf(conv.latestLeaf(req.messageId));
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    return this.fullView(conv);
  }

  stop(runId: string): void {
    for (const run of this.runs.values()) {
      if (run.state.runId === runId) run.controller.abort();
    }
  }

  /** 終了の前に、走っている生成をすべて止め、止まったことを記録し終えるまで待つ。 */
  async stopAll(timeoutMs: number): Promise<void> {
    const all = [...this.runs.values()];
    for (const run of all) run.controller.abort();
    await Promise.race([
      Promise.allSettled(all.map((r) => r.done)),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  get runningCount(): number {
    return this.runs.size;
  }

  private assertIdle(conversationId: string): void {
    if (this.runs.has(conversationId)) {
      throw new UserFacingError({
        message: 'この会話は生成中です。終わるか、停止してから操作してください。',
      });
    }
  }

  private assertWritable(conv: Conversation): void {
    if (conv.header.kind !== 'chat') {
      throw new UserFacingError({ message: 'エージェントの会話には、ここから書き込めません。' });
    }
    if (conv.readOnly) {
      throw new UserFacingError({
        message: 'この会話は新しい版の Akari で保存されているため、書き込めません。',
        hint: 'Akari を更新してください。',
      });
    }
  }

  private message(conv: Conversation, id: unknown): StoredMessage {
    const m = typeof id === 'string' ? conv.get(id) : undefined;
    if (!m) throw new UserFacingError({ message: '指定のメッセージがこの会話にありません。' });
    return m;
  }

  /**
   * 接続先とモデルを決め、会話を用意する。プロジェクトの会話なら、その既定の接続先とモデル、
   * 指示と資料を使う（06-work-and-code.md「P8c で決めたこと」）。
   */
  private async prepare(
    conversationId: string | null,
    newProjectId: string | null = null,
  ): Promise<Prepared> {
    // 設定は毎回読み直す（CLI で接続先を変えた直後でも、それが使われるように）
    const { config } = await loadConfig(this.root);
    if (config.endpoints.length === 0) throw new UserFacingError(noEndpointError());
    const existing = conversationId === null ? null : await this.conversation(conversationId);
    if (
      existing === null &&
      newProjectId !== null &&
      !(await new ProjectStore(this.root).get(newProjectId).catch(() => null))
    ) {
      throw new UserFacingError({ message: 'プロジェクトが見つかりません。' });
    }
    const project = await projectForSend(this.root, config, {
      projectId: existing ? existing.header.projectId : newProjectId,
    });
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
    const window = windowTokensFor(config, endpoint.id, model);
    const conv =
      existing ??
      (await this.store.create({
        kind: 'chat',
        workspace: null,
        settings: { endpointId: endpoint.id, model },
        projectId: newProjectId,
      }));
    this.assertWritable(conv);
    if (this.runs.has(conv.id)) {
      throw new UserFacingError({ message: 'この会話は生成中です。' });
    }
    return {
      conv,
      endpoint,
      provider,
      model,
      generation: config.generation,
      window,
      system: chatSystemPrompt(
        project.send ? fitProjectContext(project.send.context, window) : null,
        conv.header.settings.systemPrompt,
      ),
      ...(project.notice ? { notice: project.notice } : {}),
    };
  }

  /** システムプロンプトと、leaf までの道筋を API の形で。 */
  private history(
    conv: Conversation,
    leaf: string | null,
    system: string | undefined,
    window: number | null = null,
  ): ChatMessage[] {
    const messages: ChatMessage[] = [];
    if (system) messages.push({ role: 'system', content: system });
    // 添付は文脈の一定割合までに絞って送る（06-work-and-code.md）
    if (leaf !== null)
      messages.push(
        ...toApiMessages(conv.thread(leaf), { dropFailedTurns: true, windowTokens: window }),
      );
    return messages;
  }

  private startRun(p: Prepared, plan: RunPlan): SendResult {
    const { conv } = p;
    this.openConversations.set(conv.id, conv);
    const state: RunState = {
      runId: ulid(),
      conversationId: conv.id,
      phase: 'queued',
      startedAt: Date.now(),
      userText: plan.userText,
      text: plan.initialText,
      reasoning: '',
    };
    const controller = new AbortController();
    const run: ActiveRun = {
      state,
      controller,
      done: Promise.resolve(),
      viewLeaf: plan.viewLeaf,
    };
    this.runs.set(conv.id, run);
    this.emit({ type: 'started', run: { ...state } });
    // 始まりの知らせは前の知らせを消すため、その後に出す
    if (p.notice) {
      this.emit({ type: 'notice', runId: state.runId, conversationId: conv.id, message: p.notice });
    }
    run.done = this.execute(run, p, plan);
    return { conversationId: conv.id, runId: state.runId };
  }

  private async execute(run: ActiveRun, p: Prepared, plan: RunPlan): Promise<void> {
    const { conv, endpoint, provider, model, generation } = p;
    const { state, controller } = run;
    let added = '';
    let prefillChecked = plan.continuesFrom === undefined;
    const ids = { runId: state.runId, conversationId: state.conversationId };
    let reason: 'done' | 'aborted' | 'error' = 'error';
    let reachable = true;
    let saveWarned = false;
    const save = async (task: () => Promise<unknown>) => {
      try {
        await task();
      } catch (err) {
        this.logger.error('desktop.save.failed', { conversationId: conv.id, error: String(err) });
        if (saveWarned) return;
        saveWarned = true;
        this.emit({
          type: 'notice',
          ...ids,
          message: `会話の保存に失敗しました。生成は続けますが、記録が欠けます: ${(err as Error).message}`,
        });
      }
    };

    const acquired = await this.acquire(controller.signal);
    try {
      if (!acquired) {
        // 待っている間に止められた。送った文は消さずに残す（入力を失わせない）
        const keep = plan.keepUserOnCancel;
        if (keep) await save(keep);
        reason = 'aborted';
        return;
      }
      this.setPhase(run, 'waiting');
      this.logger.info('desktop.run.start', { ...ids, endpointId: endpoint.id, model });
      // 画像の実体は送る直前に読む。読めない接続先なら送らず、本文にそう書く（07-data.md「添付」）
      const messages = await resolveImages(plan.messages, {
        vision: endpoint.capabilities.vision === 'yes',
        read: (ref) => conv.readAttachment(ref),
      });
      const reasoningLevel =
        generation.reasoning === 'auto'
          ? undefined
          : (generation.reasoning as 'off' | 'low' | 'medium' | 'high');
      for await (const ev of chatTurn(
        provider,
        model,
        messages,
        {
          temperature: generation.temperature,
          maxTokens: generation.maxTokens,
          ...(reasoningLevel ? { reasoning: reasoningLevel } : {}),
        },
        controller.signal,
        { recorder: plan.recorder, save, recordUser: plan.recordUser },
      )) {
        switch (ev.type) {
          case 'text':
            if (state.phase !== 'streaming') this.setPhase(run, 'streaming');
            state.text += ev.text;
            this.emit({ type: 'text', ...ids, text: ev.text });
            if (!prefillChecked) {
              added += ev.text;
              if (added.trim().length >= PREFILL_PROBE) {
                prefillChecked = true;
                if (looksRestarted(plan.continuesFrom ?? '', added)) {
                  this.logger.warn('desktop.continue.restarted', ids);
                  this.emit({ type: 'notice', ...ids, message: RESTARTED_NOTICE });
                }
              }
            }
            break;
          case 'reasoning':
            if (state.phase !== 'streaming') this.setPhase(run, 'streaming');
            state.reasoning += ev.text;
            this.emit({ type: 'reasoning', ...ids, text: ev.text });
            break;
          case 'notice':
            this.emit({ type: 'notice', ...ids, message: ev.message });
            break;
          case 'done':
            reason = ev.reason === 'aborted' ? 'aborted' : 'done';
            break;
          case 'error':
            reason = ev.error.kind === 'aborted' ? 'aborted' : 'error';
            reachable = ev.error.kind !== 'unreachable';
            this.logger.warn('desktop.run.error', { ...ids, kind: ev.error.kind });
            break;
          default:
            break;
        }
      }
      if (!reachable) this.modelCache.delete(endpoint.id);
    } catch (err) {
      // chatTurn の外で起きた想定外の失敗。黙らずに残す
      this.logger.error('desktop.run.crashed', { ...ids, error: String(err) });
      this.emit({
        type: 'notice',
        ...ids,
        message: `生成の途中で想定外の失敗が起きました: ${(err as Error).message}`,
      });
      reason = 'error';
    } finally {
      if (acquired) this.release();
      this.runs.delete(conv.id);
      this.logger.info('desktop.run.end', { ...ids, reason });
      this.emit({ type: 'ended', ...ids, reason, reachable });
    }
  }

  private setPhase(run: ActiveRun, phase: RunState['phase']): void {
    run.state.phase = phase;
    this.emit({
      type: 'phase',
      runId: run.state.runId,
      conversationId: run.state.conversationId,
      phase,
    });
  }

  /** 同時実行の枠を取る。止められたら false。 */
  private acquire(signal: AbortSignal): Promise<boolean> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const wake = () => {
        signal.removeEventListener('abort', onAbort);
        this.active++;
        resolve(true);
      };
      const onAbort = () => {
        const i = this.waiting.indexOf(wake);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(wake);
    });
  }

  private release(): void {
    this.active--;
    const next = this.waiting.shift();
    if (next) next();
  }

  private async conversation(id: string): Promise<Conversation> {
    if (typeof id !== 'string' || !/^[0-9A-Z]{1,40}$/.test(id)) {
      throw new UserFacingError({ message: '会話の指定が正しくありません。' });
    }
    // 生成中の会話は読み直さない（同じプロセスの途中経過を「落ちた応答」として回収してしまうため）
    if (this.runs.has(id)) {
      const cached = this.openConversations.get(id);
      if (cached) return cached;
    }
    try {
      const conv = await this.store.open(id);
      this.openConversations.set(conv.id, conv);
      return conv;
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
  }

  /**
   * 次に送る先のモデルの文脈長。送るときと同じく今の接続先を使う（会話を作ったときの接続先ではない）。
   * モデルが決まっていなければ、この会話で最後に答えたモデル。分からなければ null。
   */
  private async contextWindow(conv: Conversation): Promise<number | null> {
    try {
      const { config } = await loadConfig(this.root);
      const ep = await resolveEndpoint(config, null, this.root);
      const leaf = conv.header.activeLeafId;
      const last = (leaf === null ? [] : [...conv.thread(leaf)])
        .reverse()
        .find((m) => m.role === 'assistant' && m.meta.model);
      const model = ep.defaultModel ?? this.modelCache.get(ep.id) ?? last?.meta.model;
      return model ? windowTokensFor(config, ep.id, model) : null;
    } catch {
      return null;
    }
  }

  /**
   * 次に送るときに読ませる量（04-chat.md「トークン数の表示」）。
   * 最後にサーバが数えた応答があれば、その「送った量＋書いた量」に、それより後の分の概算を足す。
   * 書いた量には思考も含まれる（次は送らない）ので、多めに出る。警告には多めのほうが安全。
   * サーバが数えていなければ、全部を文字数から概算する。
   */
  private meter(
    conv: Conversation,
    leaf: string | null,
    window: number | null,
    system: string | undefined,
  ): ContextMeter | null {
    if (leaf === null) return null;
    const thread = conv.thread(leaf);
    let k = -1;
    for (let i = thread.length - 1; i >= 0; i--) {
      const m = thread[i]!;
      if (m.role === 'assistant' && m.meta.usage && !m.meta.error && m.meta.usage.prompt > 0) {
        k = i;
        break;
      }
    }
    if (k < 0) {
      return {
        tokens: estimateTokens(this.history(conv, leaf, system, window)),
        estimated: true,
        contextTokens: window,
      };
    }
    const usage = thread[k]!.meta.usage!;
    const rest = toApiMessages(thread.slice(k + 1), {
      dropFailedTurns: true,
      windowTokens: window,
    });
    return {
      tokens: usage.prompt + usage.completion + (rest.length > 0 ? estimateTokens(rest) : 0),
      estimated: rest.length > 0,
      contextTokens: window,
    };
  }

  private view(
    conv: Conversation,
    window: number | null,
    system: string | undefined = conv.header.settings.systemPrompt,
    project: ConversationView['project'] = null,
  ): ConversationView {
    const run = this.runs.get(conv.id);
    // 生成中は、生成を始めた位置までを保存済みとして出し、その先（今回の発言と応答）は
    // RunState から出す。同じ文を二重に出さないため
    const leaf = run ? run.viewLeaf : conv.header.activeLeafId;
    const thread = leaf === null ? [] : conv.thread(leaf);
    const writable = !conv.readOnly && conv.header.kind === 'chat';
    const messages = thread
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => {
        const d = toDisplay(m);
        const siblings = conv.children(m.parentId);
        if (siblings.length > 1) {
          const i = siblings.findIndex((x) => x.id === m.id);
          d.branch = {
            index: i + 1,
            count: siblings.length,
            ...(i > 0 ? { prevId: siblings[i - 1]!.id } : {}),
            ...(i < siblings.length - 1 ? { nextId: siblings[i + 1]!.id } : {}),
          };
        }
        if (writable) {
          if (m.role === 'user') d.canEdit = true;
          if (m.role === 'assistant' && m.parentId && conv.get(m.parentId)?.role === 'user') {
            d.canRegenerate = true;
          }
          if (!run && canContinue(conv, m)) d.canContinue = true;
        }
        return d;
      });
    return {
      id: conv.id,
      title: conv.header.title,
      readOnly: conv.readOnly,
      messages,
      problems: conv.problems.map((p) => p.message),
      run: run ? { ...run.state } : null,
      meter: this.meter(conv, leaf, window, system),
      project,
    };
  }

  /** モデルの決め方: 接続先の既定 > 前に決めたもの > サーバの一覧で最初の会話向けのモデル。 */
  /** 接続先が変わった・消えた。決めておいたモデルを忘れる（次の送信で選び直す）。 */
  forgetEndpoint(id: string): void {
    this.modelCache.delete(id);
  }

  /** 接続先で使うモデル。作業（work.ts）とも共有する（控えを分けないため）。 */
  async pickModel(
    endpoint: ResolvedEndpoint,
    listModels: () => Promise<Array<{ id: string }>>,
  ): Promise<string> {
    if (endpoint.defaultModel) return endpoint.defaultModel;
    const cached = this.modelCache.get(endpoint.id);
    if (cached) return cached;
    let ids: string[];
    try {
      ids = (await listModels()).map((m) => m.id);
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    // 先頭をそのまま使わない。埋め込みモデルが混ざる環境があるため（02-provider.md）
    const first = ids.find((m) => isLikelyChatModel(m)) ?? ids[0];
    if (!first) {
      throw new UserFacingError({
        message: `接続先 "${endpoint.name}" にモデルが1件もありません。`,
        hint: 'サーバ側にモデルを入れるか、接続先の既定のモデルを設定してください。',
      });
    }
    this.modelCache.set(endpoint.id, first);
    return first;
  }
}

function toDisplay(m: StoredMessage): DisplayMessage {
  const attachments = m.content
    .filter((c): c is ImagePart | FilePart => c.type === 'image' || c.type === 'file')
    .map((c): AttachmentView => ({
      kind: c.type,
      name: c.name,
      bytes: c.bytes,
      dataRef: c.dataRef,
      truncated: c.type === 'file' && c.truncated === true,
    }));
  return {
    id: m.id,
    role: m.role === 'user' ? 'user' : 'assistant',
    // 添付は本文に混ぜず、別に見せる
    text: m.content
      .filter((c) => c.type === 'text')
      .map((c) => (c as { text: string }).text)
      .join(''),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    createdAt: m.meta.createdAt,
    ...(m.meta.model ? { model: m.meta.model } : {}),
    ...(m.meta.durationMs !== undefined ? { durationMs: m.meta.durationMs } : {}),
    ...(m.meta.usage ? { outputTokens: m.meta.usage.completion } : {}),
    ...(m.meta.finishReason ? { finishReason: m.meta.finishReason } : {}),
    ...(m.meta.interrupted ? { interrupted: true } : {}),
    ...(m.meta.error
      ? {
          error: {
            message: m.meta.error.message,
            kind: m.meta.error.kind,
            ...(m.meta.error.status !== undefined ? { status: m.meta.error.status } : {}),
            ...(m.meta.error.bodyExcerpt ? { detail: m.meta.error.bodyExcerpt } : {}),
          },
        }
      : {}),
  };
}

/** 今の接続先が画像を読めるか（利用者が選んだもの）。接続先が無ければ「分からない」。 */
function activeVision(
  config: Awaited<ReturnType<typeof loadConfig>>['config'],
): 'auto' | 'yes' | 'no' {
  const ep = config.endpoints.find((e) => e.id === config.activeEndpointId) ?? config.endpoints[0];
  return ep?.capabilities.vision ?? 'auto';
}

/** 送る前の確かめ。画面でも確かめているが、画面を通さずに頼まれても同じに断る。 */
function checkAttachmentFor(
  a: AttachmentInput,
  vision: 'auto' | 'yes' | 'no',
  limits: AttachmentLimits,
): void {
  const c = classifyAttachment(cleanAttachmentName(a.name), a.data, limits);
  if (c.kind === 'unsupported') throw new UserFacingError(unsupportedError(c.reason));
  if (c.kind === 'image' && vision !== 'yes') throw new UserFacingError(visionError(vision));
}

/** 付けられない理由。大きすぎるときだけ、上限を変えられる場所を添える。 */
function unsupportedError(reason: string): UiError {
  return /上限/.test(reason)
    ? { message: reason, hint: '上限は設定の attachments.maxFileMB で変えられます（最大 100MB）。' }
    : { message: reason };
}

export function visionError(vision: 'auto' | 'no'): UiError {
  return vision === 'no'
    ? {
        message: 'この接続先は画像を読めない設定です。画像は付けられません。',
        hint: '読めるモデルなら、設定の接続先で「画像を読めるか」を「読める」に変えてください。',
      }
    : {
        message: 'この接続先が画像を読めるか分かりません。',
        hint: '設定の接続先で「画像を読めるか」を選ぶと付けられます（読めないモデルに送っても、適当に答えることがあるため、自動では決めません）。',
      };
}

function checkText(text: unknown): string {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new UserFacingError({ message: '送る内容が空です。' });
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new UserFacingError({ message: '長すぎて送れません（100万文字まで）。' });
  }
  return text;
}

/** 止まった応答で、今の枝の末端にあり、本文があるものだけ続きを書ける。 */
function canContinue(conv: Conversation, m: StoredMessage): boolean {
  return (
    m.role === 'assistant' &&
    conv.header.activeLeafId === m.id &&
    !m.meta.error &&
    CONTINUABLE.has(m.meta.finishReason ?? '') &&
    textOf(m.content).trim() !== ''
  );
}

/** 続きの出だしを何文字見て、書き直しかを判断するか。 */
const PREFILL_PROBE = 12;
const RESTARTED_NOTICE =
  'この接続先は「続きから書く」に対応していないようです。応答が最初から書き直されている可能性があります。' +
  '必要なら停止して「再生成」を使ってください。';

/**
 * サーバが続きではなく最初から書き直したか。続きの出だしが、元の本文の出だしと同じなら書き直し。
 * 偶然の一致を避けるため、空白を除いて一定の長さ以上で比べる。
 */
export function looksRestarted(base: string, added: string): boolean {
  const norm = (t: string) => t.replace(/\s+/g, '');
  const head = norm(added).slice(0, PREFILL_PROBE);
  return head.length >= PREFILL_PROBE && norm(base).startsWith(head);
}

function noEndpointError(): UiError {
  return {
    message: '接続先が1つも登録されていません。',
    hint: '今は CLI で登録してください: akari config endpoints add --name "ローカル" --url http://localhost:11434/v1（設定画面は次の段階で作ります）',
  };
}

export function toUiError(err: unknown): UiError {
  if (err instanceof UserFacingError) return err.ui;
  const pe = getProviderError(err);
  if (pe) {
    return { message: pe.message, ...(pe.bodyExcerpt ? { detail: pe.bodyExcerpt } : {}) };
  }
  if (isAkariError(err)) {
    return {
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.detail ? { detail: err.detail } : {}),
    };
  }
  return { message: `想定外の失敗です: ${err instanceof Error ? err.message : String(err)}` };
}

/** プロジェクトの ID から名前へ（会話の一覧に名前を添えるため）。読めなければ空。 */
export async function projectNames(root: string): Promise<Map<string, string>> {
  try {
    const { items } = await new ProjectStore(root).list();
    return new Map(items.map((p) => [p.id, p.name]));
  } catch {
    return new Map();
  }
}
