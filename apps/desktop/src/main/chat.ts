import {
  ConversationStore,
  chatTurn,
  createProvider,
  getProviderError,
  isAkariError,
  isLikelyChatModel,
  loadConfig,
  resolveEndpoint,
  textOf,
  toApiMessages,
  ulid,
  type ChatMessage,
  type Conversation,
  type Logger,
  type ResolvedEndpoint,
  type StoredMessage,
} from '@akari/core';
import type {
  AppInfo,
  ChatEvent,
  ConversationSummary,
  ConversationView,
  DisplayMessage,
  RunState,
  SendRequest,
  SendResult,
  UiError,
} from '../shared/api.js';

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
};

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
    return items.map((h) => ({
      id: h.id,
      title: h.title,
      updatedAt: h.updatedAt,
      messageCount: h.messageCount,
      running: this.runs.has(h.id),
    }));
  }

  async open(id: string): Promise<ConversationView> {
    const conv = await this.conversation(id);
    if (conv.header.kind !== 'chat') {
      throw new UserFacingError({
        message: 'この会話はエージェント（akari run）の会話です。Chat 画面ではまだ開けません。',
      });
    }
    return this.view(conv);
  }

  async send(req: SendRequest): Promise<SendResult> {
    const text = req.text;
    if (text.trim() === '') throw new UserFacingError({ message: '送る内容が空です。' });
    if (text.length > MAX_TEXT_LENGTH) {
      throw new UserFacingError({ message: '長すぎて送れません（100万文字まで）。' });
    }
    if (req.conversationId !== null && this.runs.has(req.conversationId)) {
      throw new UserFacingError({
        message: 'この会話は生成中です。終わるか、停止してから送ってください。',
      });
    }

    // 設定は毎回読み直す（CLI で接続先を変えた直後でも、それが使われるように）
    const { config } = await loadConfig(this.root);
    if (config.endpoints.length === 0) throw new UserFacingError(noEndpointError());
    let endpoint: ResolvedEndpoint;
    try {
      endpoint = await resolveEndpoint(config, null, this.root);
    } catch (err) {
      throw new UserFacingError(toUiError(err));
    }
    const provider = createProvider(endpoint, { logger: this.logger });
    const model = await this.pickModel(endpoint, () => provider.listModels());

    // 新しい会話は、送る準備ができてから作る（失敗して空の会話が残らないように）
    const conv =
      req.conversationId === null
        ? await this.store.create({
            kind: 'chat',
            workspace: null,
            settings: { endpointId: endpoint.id, model },
          })
        : await this.conversation(req.conversationId);
    if (conv.header.kind !== 'chat') {
      throw new UserFacingError({ message: 'エージェントの会話には、ここから送れません。' });
    }
    if (conv.readOnly) {
      throw new UserFacingError({
        message: 'この会話は新しい版の Akari で保存されているため、書き込めません。',
        hint: 'Akari を更新してください。',
      });
    }
    if (this.runs.has(conv.id)) {
      throw new UserFacingError({ message: 'この会話は生成中です。' });
    }
    this.openConversations.set(conv.id, conv);

    const messages: ChatMessage[] = [];
    const system = conv.header.settings.systemPrompt;
    if (system) messages.push({ role: 'system', content: system });
    messages.push(...toApiMessages(conv.thread(), { dropFailedTurns: true }));
    messages.push({ role: 'user', content: text });

    const state: RunState = {
      runId: ulid(),
      conversationId: conv.id,
      phase: 'queued',
      startedAt: Date.now(),
      userText: text,
      text: '',
      reasoning: '',
    };
    const controller = new AbortController();
    const run: ActiveRun = { state, controller, done: Promise.resolve() };
    this.runs.set(conv.id, run);
    this.emit({ type: 'started', run: { ...state } });
    run.done = this.execute(run, conv, endpoint, provider, model, messages, config.generation);
    return { conversationId: conv.id, runId: state.runId };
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

  private async execute(
    run: ActiveRun,
    conv: Conversation,
    endpoint: ResolvedEndpoint,
    provider: ReturnType<typeof createProvider>,
    model: string,
    messages: ChatMessage[],
    generation: { temperature: number; maxTokens: number | null; reasoning: string },
  ): Promise<void> {
    const { state, controller } = run;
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
        await save(() =>
          conv.append({ role: 'user', content: [{ type: 'text', text: state.userText }] }),
        );
        reason = 'aborted';
        return;
      }
      this.setPhase(run, 'waiting');
      this.logger.info('desktop.run.start', { ...ids, endpointId: endpoint.id, model });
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
        { recorder: conv.recorder({ model, endpointId: endpoint.id }), save },
      )) {
        switch (ev.type) {
          case 'text':
            if (state.phase !== 'streaming') this.setPhase(run, 'streaming');
            state.text += ev.text;
            this.emit({ type: 'text', ...ids, text: ev.text });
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

  private view(conv: Conversation): ConversationView {
    const run = this.runs.get(conv.id);
    let thread = conv.thread().filter((m) => m.role === 'user' || m.role === 'assistant');
    // 生成中は、今回送った文を RunState.userText として別に渡す。保存済みの同じ文は二重に出さない
    const last = thread.at(-1);
    if (run && last?.role === 'user' && Date.parse(last.meta.createdAt) >= run.state.startedAt) {
      thread = thread.slice(0, -1);
    }
    return {
      id: conv.id,
      title: conv.header.title,
      readOnly: conv.readOnly,
      messages: thread.map(toDisplay),
      problems: conv.problems.map((p) => p.message),
      run: run ? { ...run.state } : null,
    };
  }

  /** モデルの決め方: 接続先の既定 > 前に決めたもの > サーバの一覧で最初の会話向けのモデル。 */
  private async pickModel(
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
  return {
    id: m.id,
    role: m.role === 'user' ? 'user' : 'assistant',
    text: textOf(m.content),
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
