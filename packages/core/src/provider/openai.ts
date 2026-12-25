import { SseParser, ToolCallBuffer } from './sse.js';
import { ThinkSplitter } from './think.js';
import { fetchLmStudioModels, mergeLmStudioInfo } from './lmstudio.js';
import {
  classifyHttp,
  classifyNetwork,
  excerpt,
  isRetriableBeforeFirstByte,
  providerError,
} from './errors.js';
import type {
  ChatEvent,
  ChatRequest,
  FinishReason,
  ModelInfo,
  OptionalParam,
  Provider,
  ProviderError,
  Usage,
} from './types.js';
import type { ResolvedEndpoint } from '../config/endpoints.js';
import type { Logger } from '../diagnostics/logger.js';

/**
 * モデル一覧の取得の上限（本文の受信まで含む）。
 * 生成の持ち時間（endpoint.timeoutMs）とは別にする。ローカルのサーバは
 * モデルの読み込み中に生成の応答を返さないことがあるが、一覧はその影響を受けない。
 * 10秒だと、OpenRouter のように数百件を返す接続先で初回に足りなかった。
 */
const LIST_TIMEOUT_MS = 30_000;
/** トークン間の上限。これを超えたら壊れているとみなす。 */
const IDLE_TIMEOUT_MS = 120_000;

type AbortReason = { akari: 'list-timeout' | 'first-token-timeout' | 'idle-timeout' };

/**
 * サーバによっては 400 で拒否する任意パラメータ。拒否されたら1つずつ落として送り直す。
 * 並びは落とす順序（影響の小さいものから）。
 */
const OPTIONAL_PARAMS = [
  'stream_options',
  'reasoning_effort',
  'chat_template_kwargs',
] as const satisfies readonly OptionalParam[];

/** 本文に名前が出なくても、その任意パラメータを指していると読める言葉。 */
const PARAM_ALIASES: Partial<Record<OptionalParam, RegExp>> = {
  // chat_template_kwargs の中身の名前だけを返すサーバがある（"Unknown field: enable_thinking"）
  chat_template_kwargs: /enable_thinking/i,
};

/** 「知らない項目がある」とだけ言う断り方（どの項目かは言わない）。 */
const UNKNOWN_FIELD =
  /unrecogni[sz]ed|unknown (field|param|argument|key|propert)|extra (inputs?|fields?)|additional ?properties|not permitted|unsupported (param|field|argument|propert)/i;

/** 名前を言わずに断られたときに落とす順（効き目の大きい・標準外のものから）。 */
const GENERIC_DROP_ORDER: readonly OptionalParam[] = [
  'chat_template_kwargs',
  'reasoning_effort',
  'stream_options',
];

/** 400/422 の本文から、断られた任意パラメータを1つ選ぶ。送っていないもの・落としたものは選ばない。 */
function rejectedParam(
  text: string,
  body: Record<string, unknown>,
  dropped: ReadonlySet<OptionalParam>,
  opts: { generic: boolean },
): OptionalParam | undefined {
  const live = (name: OptionalParam) => !dropped.has(name) && name in body;
  const named = OPTIONAL_PARAMS.find(
    (name) => live(name) && (new RegExp(name, 'i').test(text) || PARAM_ALIASES[name]?.test(text)),
  );
  if (named || !opts.generic || !UNKNOWN_FIELD.test(text)) return named;
  return GENERIC_DROP_ORDER.find(live);
}

/** 400/422 の本文が「履歴の応答に思考を付けて」と言っているか。 */
function asksForReasoningReplay(body: string): boolean {
  return (
    /thinking|reasoning/i.test(body) && /assistant/i.test(body) && /history|multi-?turn/i.test(body)
  );
}

/** 落としたときに何が効かなくなるかを、利用者の言葉で言う。 */
function describeDropped(name: OptionalParam): string {
  if (name === 'stream_options') return 'トークン数の報告が出なくなります';
  return '思考量の指定は効きません';
}

export type ProviderOptions = {
  logger?: Logger;
  /** テスト用の差し替え。既定はグローバル fetch。 */
  fetchImpl?: typeof fetch;
  /** モデル一覧の取得の上限。既定は30秒。テストで短くするための口。 */
  listTimeoutMs?: number;
  /**
   * 接続先が「履歴の思考も送って」と求めた（以後は送る）ときに呼ぶ。覚えておくため（reasoningReplaySaver）。
   * 覚えた値は次から endpoint.capabilities.replayReasoning で渡ってくる。
   */
  onReasoningReplay?: () => void;
};

export function createProvider(endpoint: ResolvedEndpoint, opts: ProviderOptions = {}): Provider {
  return new OpenAiCompatibleProvider(endpoint, opts);
}

class OpenAiCompatibleProvider implements Provider {
  readonly endpointId: string;
  private readonly ep: ResolvedEndpoint;
  private readonly log?: Logger;
  private readonly doFetch: typeof fetch;
  private readonly listTimeoutMs: number;
  /** この接続先が理解しなかった任意パラメータ。 */
  private readonly dropped = new Set<OptionalParam>();
  /** この接続先が、履歴の応答に思考を付けるよう求めた。 */
  private replayReasoning: boolean;
  private readonly onReasoningReplay?: () => void;

  constructor(endpoint: ResolvedEndpoint, opts: ProviderOptions) {
    this.listTimeoutMs = opts.listTimeoutMs ?? LIST_TIMEOUT_MS;
    this.ep = endpoint;
    this.endpointId = endpoint.id;
    this.log = opts.logger;
    this.doFetch = opts.fetchImpl ?? globalThis.fetch;
    this.replayReasoning = endpoint.capabilities?.replayReasoning === true;
    this.onReasoningReplay = opts.onReasoningReplay;
  }

  /** 履歴の応答に思考も載せて送っているか。見積もりに思考の分を数えるため（16-context.md）。 */
  get replaysReasoning(): boolean {
    return this.replayReasoning;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
      ...this.ep.headers,
    };
    // 追加ヘッダで Authorization を上書きさせない
    if (this.ep.apiKey) h['authorization'] = `Bearer ${this.ep.apiKey}`;
    return h;
  }

  private url(pathname: string): string {
    return `${this.ep.baseUrl}${pathname}`;
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const url = this.url('/models');
    // 本文の受信まで同じ持ち時間で見る。時間切れは「中断」ではなく時間切れとして報告する
    // （利用者が止めたのと区別しないと、何が起きたか分からない）。
    const timer = withTimeout(signal, this.listTimeoutMs, { akari: 'list-timeout' });
    let res: Response;
    let body: string;
    try {
      res = await this.doFetch(url, {
        method: 'GET',
        headers: this.headers(),
        signal: timer.signal,
      });
      body = await res.text();
    } catch (err) {
      throw toError(this.classifyAbort(err, timer.reason));
    } finally {
      timer.clear();
    }
    if (!res.ok) {
      throw toError(
        classifyHttp(res.status, body, {
          endpointId: this.endpointId,
          retryAfter: res.headers.get('retry-after'),
        }),
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw toError(
        providerError(
          'incompatible',
          '/models の応答がJSONではありません。OpenAI互換のURLか確認してください。',
          {
            endpointId: this.endpointId,
            bodyExcerpt: excerpt(body),
          },
        ),
      );
    }
    const data = (json as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      throw toError(
        providerError('incompatible', '/models の応答に data 配列がありません。', {
          endpointId: this.endpointId,
          bodyExcerpt: excerpt(body),
        }),
      );
    }
    const models = data
      .map((m): ModelInfo | null => {
        const rec = m as Record<string, unknown>;
        const id =
          typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : null;
        if (!id) return null;
        return {
          id,
          ownedBy: typeof rec.owned_by === 'string' ? rec.owned_by : undefined,
          created: typeof rec.created === 'number' ? rec.created : undefined,
          ...(readContextTokens(rec) !== null ? { contextTokens: readContextTokens(rec)! } : {}),
        };
      })
      .filter((m): m is ModelInfo => m !== null);
    // 並べ替えない。サーバの順序には意味があることが多く
    // （読み込み中のモデルが先頭など）、並べ替えると自動選択が的外れになる。
    // 表示のための並べ替えは呼び出し側で行う。

    // OpenAI互換の /models は文脈長を返さない。LM Studio なら独自の口から補える。
    // 取れなくても異常ではない（docs/spec/02-provider.md）。
    const extra = await fetchLmStudioModels(this.ep.baseUrl, {
      fetchImpl: this.doFetch,
      ...(signal ? { signal } : {}),
      ...(this.log ? { logger: this.log } : {}),
    });
    return mergeLmStudioInfo(models, extra);
  }

  async *chat(req: ChatRequest, signal?: AbortSignal): AsyncGenerator<ChatEvent, void, void> {
    // 接続確立前の失敗だけ再試行する。トークンを受け取った後は再試行しない。
    const delays = [0, 1000, 3000];
    let lastError: ProviderError | null = null;

    for (let attempt = 0; attempt < delays.length; attempt++) {
      const delay = delays[attempt]!;
      if (delay > 0) {
        this.log?.info('provider.retry', { attempt, delayMs: delay, endpointId: this.endpointId });
        await sleep(delay, signal);
      }
      let started = false;
      // trace のときだけ、受け取った本文を集めて終わりに残す
      const traced = this.log?.isEnabled('trace')
        ? { text: '', reasoning: '', toolCalls: [] as Array<{ name: string; arguments: string }> }
        : null;
      try {
        for await (const ev of this.chatOnce(req, signal)) {
          if (traced) {
            if (ev.type === 'text-delta') traced.text += ev.text;
            else if (ev.type === 'reasoning-delta') traced.reasoning += ev.text;
            else if (ev.type === 'tool-call')
              traced.toolCalls.push({ name: ev.name, arguments: ev.argumentsRaw });
            else if (ev.type === 'finish')
              this.log?.trace('provider.response.body', {
                endpointId: this.endpointId,
                model: req.model,
                reason: ev.reason,
                ...traced,
              });
          }
          if (ev.type === 'error') {
            if (!started && isRetriableBeforeFirstByte(ev.error) && attempt < delays.length - 1) {
              lastError = ev.error;
              break; // 再試行へ
            }
            yield ev;
            return;
          }
          if (ev.type === 'text-delta' || ev.type === 'reasoning-delta' || ev.type === 'tool-call')
            started = true;
          yield ev;
          if (ev.type === 'finish') return;
        }
        if (started) return;
        // started でないまま終わった = 再試行の余地あり
        if (attempt >= delays.length - 1) return;
      } catch (err) {
        const pe = classifyNetwork(err, {
          endpointId: this.endpointId,
          model: req.model,
          baseUrl: this.ep.baseUrl,
        });
        if (started || !isRetriableBeforeFirstByte(pe) || attempt >= delays.length - 1) {
          yield { type: 'error', error: pe };
          return;
        }
        lastError = pe;
      }
    }
    if (lastError) yield { type: 'error', error: lastError };
  }

  /**
   * 1回分の呼び出し。任意パラメータを理解しないサーバへの再送をここで行う。
   * 落とすたびに1回だけ送り直す。落としたことは黙らず、呼び出し側へ notice で伝える。
   */
  private async *chatOnce(
    req: ChatRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<ChatEvent, void, void> {
    // 一度断られた任意パラメータは、この接続先では以後送らない（毎回 400 → 送り直し → 知らせ、を繰り返さない）
    const dropped = this.dropped;
    // 落とせる数だけ再送の機会がある（+1 が最初の1回、+1 が履歴の思考を載せての送り直し）。
    for (let pass = 0; pass < OPTIONAL_PARAMS.length + 2; pass++) {
      const body = buildRequestBody(req, true, dropped, { replayReasoning: this.replayReasoning });
      // trace のときだけ、送る本文をそのまま残す（09-security.md「ログ」。鍵はヘッダにあり、ここには入らない）
      if (this.log?.isEnabled('trace')) {
        this.log.trace('provider.request.body', { endpointId: this.endpointId, body });
      }
      // 応答ヘッダまでと最初のトークンまでを、ひとつの持ち時間で見る。
      // 分けると「10秒で接続打ち切り」がモデルの読み込み待ちに当たってしまう。
      const timer = withTimeout(signal, this.ep.timeoutMs, { akari: 'first-token-timeout' });
      let res: Response;
      try {
        res = await this.doFetch(this.url('/chat/completions'), {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: timer.signal,
        });
      } catch (err) {
        timer.clear();
        yield { type: 'error', error: this.classifyAbort(err, timer.reason, req.model) };
        return;
      }

      if (!res.ok) {
        timer.clear();
        const text = await res.text().catch(() => '');
        // 理解されなかった任意パラメータを1つ落として送り直す。
        // 送っていないものは落とせない（無限に回らない）。
        const rejectable = res.status === 400 || res.status === 422;
        let reject = rejectable
          ? rejectedParam(text, body, dropped, { generic: false })
          : undefined;
        // 履歴の応答に思考を付けるよう求められた（IFM の K2: "Add a supported thinking field to each
        // assistant message in the multi-turn conversation history"）。以後この接続先では載せる
        if (
          !reject &&
          !this.replayReasoning &&
          (res.status === 400 || res.status === 422) &&
          asksForReasoningReplay(text) &&
          req.messages.some((m) => m.role === 'assistant')
        ) {
          this.replayReasoning = true;
          this.onReasoningReplay?.();
          this.log?.warn('provider.reasoningReplayRequested', {
            endpointId: this.endpointId,
            status: res.status,
          });
          yield {
            type: 'notice',
            message:
              'この接続先は、前の応答の思考も一緒に送るよう求めました。以後は思考も送ります（送る量が増えます）。',
          };
          continue;
        }
        // 名前を言わずに「知らない項目がある」とだけ断るサーバ（"Extra inputs are not permitted" など）。
        // 送った任意パラメータを、効き目の大きいものから1つずつ落として試す（落とすたびに知らせる）
        if (!reject && rejectable) reject = rejectedParam(text, body, dropped, { generic: true });
        if (reject) {
          this.log?.warn('provider.optionalParamRejected', {
            endpointId: this.endpointId,
            param: reject,
            status: res.status,
          });
          dropped.add(reject);
          yield {
            type: 'notice',
            message: `この接続先は ${reject} を受け付けませんでした。外して送り直します（${describeDropped(reject)}）。`,
          };
          continue;
        }
        yield {
          type: 'error',
          error: classifyHttp(res.status, text, {
            endpointId: this.endpointId,
            model: req.model,
            retryAfter: res.headers.get('retry-after'),
          }),
        };
        return;
      }

      yield { type: 'start', model: req.model };
      yield* this.readStream(res, req, timer);
      return;
    }
  }

  private async *readStream(
    res: Response,
    req: ChatRequest,
    timer: TimeoutHandle,
  ): AsyncGenerator<ChatEvent, void, void> {
    const contentType = res.headers.get('content-type') ?? '';

    // stream:true を無視して1回で返すサーバがある。JSONならそれとして扱う。
    if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
      timer.clear();
      const text = await res.text();
      yield* this.emitNonStreamed(text, req);
      return;
    }

    if (!res.body) {
      timer.clear();
      yield {
        type: 'error',
        error: providerError('incompatible', '応答に本文がありません。', {
          endpointId: this.endpointId,
          model: req.model,
        }),
      };
      return;
    }

    timer.reset(this.ep.timeoutMs, { akari: 'first-token-timeout' });

    const parser = new SseParser();
    const tools = new ToolCallBuffer();
    // 本文に混ざる <think> は、受け取った時点で思考として分けておく
    const think = new ThinkSplitter();
    const decoder = new TextDecoder();
    let finishReason: FinishReason = 'unknown';
    let usage: Usage | undefined;
    let sawAnyDelta = false;
    let sawAnyEvent = false;
    let firstBytes = '';

    const reader = res.body.getReader();
    // [DONE] を受け取ったら、接続が閉じるのを待たずに終える（閉じないサーバ・中継で待ち続けないように）
    let sawDone = false;
    try {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (err) {
          timer.clear();
          yield { type: 'error', error: this.classifyAbort(err, timer.reason, req.model) };
          return;
        }
        if (chunk.done) break;

        const text = decoder.decode(chunk.value, { stream: true });
        if (firstBytes.length < 200) firstBytes += text.slice(0, 200 - firstBytes.length);

        for (const ev of parser.push(text)) {
          sawAnyEvent = true;
          if (ev.data === '[DONE]') {
            timer.clear();
            sawDone = true;
            break;
          }
          let payload: OpenAiChunk;
          try {
            payload = JSON.parse(ev.data) as OpenAiChunk;
          } catch {
            continue; // 解釈できない行は飛ばす。壊れた1行で全体を落とさない。
          }
          if (payload.error) {
            timer.clear();
            yield {
              type: 'error',
              error: providerError('bad_request', describeUpstreamError(payload.error), {
                endpointId: this.endpointId,
                model: req.model,
                bodyExcerpt: excerpt(JSON.stringify(payload.error)),
              }),
            };
            return;
          }
          if (payload.usage) usage = toUsage(payload.usage);

          const choice = payload.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta ?? {};

          if (typeof delta.content === 'string' && delta.content !== '') {
            if (!sawAnyDelta) timer.reset(IDLE_TIMEOUT_MS, { akari: 'idle-timeout' });
            else timer.bump();
            sawAnyDelta = true;
            const split = think.push(delta.content);
            if (split.reasoning !== '') yield { type: 'reasoning-delta', text: split.reasoning };
            if (split.text !== '') yield { type: 'text-delta', text: split.text };
          }
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoning === 'string' && reasoning !== '') {
            if (!sawAnyDelta) timer.reset(IDLE_TIMEOUT_MS, { akari: 'idle-timeout' });
            else timer.bump();
            sawAnyDelta = true;
            yield { type: 'reasoning-delta', text: reasoning };
          }
          if (Array.isArray(delta.tool_calls)) {
            if (!sawAnyDelta) timer.reset(IDLE_TIMEOUT_MS, { akari: 'idle-timeout' });
            else timer.bump();
            sawAnyDelta = true;
            for (const tc of delta.tool_calls) tools.add(tc);
          }
          if (choice.finish_reason) finishReason = normalizeFinish(choice.finish_reason);
        }
        if (sawDone) break;
      }
    } finally {
      timer.clear();
      // 読み残しがあれば捨てて接続を閉じる（[DONE] の後に閉じないサーバでも、接続を残さない）
      if (sawDone) await reader.cancel().catch(() => undefined);
      reader.releaseLock?.();
    }

    const tail = think.flush();
    if (tail.reasoning !== '') yield { type: 'reasoning-delta', text: tail.reasoning };
    if (tail.text !== '') yield { type: 'text-delta', text: tail.text };
    if (think.unterminated) {
      this.log?.warn('provider.unterminatedThinkBlock', {
        endpointId: this.endpointId,
        model: req.model,
      });
    }

    for (const ev of parser.flush()) {
      if (ev.data && ev.data !== '[DONE]') {
        try {
          const payload = JSON.parse(ev.data) as OpenAiChunk;
          if (payload.usage) usage = toUsage(payload.usage);
        } catch {
          /* 末尾の壊れた行は無視 */
        }
      }
    }

    if (!sawAnyEvent) {
      yield {
        type: 'error',
        error: providerError(
          'incompatible',
          'SSEとして解釈できない応答が返りました。ベースURLがOpenAI互換のものか確認してください。',
          { endpointId: this.endpointId, model: req.model, bodyExcerpt: excerpt(firstBytes) },
        ),
      };
      return;
    }

    for (const call of tools.finish()) {
      yield { type: 'tool-call', id: call.id, name: call.name, argumentsRaw: call.argumentsRaw };
    }
    if (tools.size > 0 && finishReason === 'unknown') finishReason = 'tool_calls';
    yield { type: 'finish', reason: finishReason, ...(usage ? { usage } : {}) };
  }

  /** stream:true を無視して一括で返すサーバ向け。 */
  private async *emitNonStreamed(
    text: string,
    req: ChatRequest,
  ): AsyncGenerator<ChatEvent, void, void> {
    let payload: OpenAiChunk;
    try {
      payload = JSON.parse(text) as OpenAiChunk;
    } catch {
      yield {
        type: 'error',
        error: providerError('incompatible', '応答をJSONとして読めませんでした。', {
          endpointId: this.endpointId,
          model: req.model,
          bodyExcerpt: excerpt(text),
        }),
      };
      return;
    }
    if (payload.error) {
      yield {
        type: 'error',
        error: providerError('bad_request', describeUpstreamError(payload.error), {
          endpointId: this.endpointId,
          model: req.model,
          bodyExcerpt: excerpt(text),
        }),
      };
      return;
    }
    this.log?.warn('provider.nonStreamedResponse', {
      endpointId: this.endpointId,
      model: req.model,
    });
    const choice = payload.choices?.[0];
    const msg = choice?.message ?? choice?.delta;
    if (msg?.content) {
      const splitter = new ThinkSplitter();
      const a = splitter.push(msg.content);
      const b = splitter.flush();
      const reasoning = a.reasoning + b.reasoning;
      const body = a.text + b.text;
      if (reasoning !== '') yield { type: 'reasoning-delta', text: reasoning };
      if (body !== '') yield { type: 'text-delta', text: body };
    }
    const reasoning = msg?.reasoning_content ?? msg?.reasoning;
    if (typeof reasoning === 'string' && reasoning)
      yield { type: 'reasoning-delta', text: reasoning };
    if (Array.isArray(msg?.tool_calls)) {
      const buf = new ToolCallBuffer();
      msg.tool_calls.forEach((tc, i) => buf.add({ ...tc, index: tc.index ?? i }));
      for (const call of buf.finish()) {
        yield { type: 'tool-call', id: call.id, name: call.name, argumentsRaw: call.argumentsRaw };
      }
    }
    yield {
      type: 'finish',
      reason: choice?.finish_reason ? normalizeFinish(choice.finish_reason) : 'stop',
      ...(payload.usage ? { usage: toUsage(payload.usage) } : {}),
    };
  }

  private classifyAbort(err: unknown, reason: AbortReason | null, model?: string): ProviderError {
    if ((err as { name?: string })?.name === 'AbortError' && reason) {
      const map: Record<AbortReason['akari'], string> = {
        'list-timeout':
          `モデル一覧が ${Math.round(this.listTimeoutMs / 1000)} 秒以内に返りませんでした。` +
          '一覧が大きい接続先では、初回に時間がかかることがあります。もう一度試してください。\n' +
          'chat / run では -m でモデルを指定すると、一覧を取りに行かずに済みます。',
        'first-token-timeout':
          `最初の応答が ${Math.round(this.ep.timeoutMs / 1000)} 秒以内に来ませんでした。` +
          'モデルの読み込みや、長い入力の処理に時間がかかっている可能性があります。\n' +
          `待ち時間を延ばすには: akari config endpoints set --timeout ${Math.round((this.ep.timeoutMs / 1000) * 2)}`,
        'idle-timeout': `応答が ${IDLE_TIMEOUT_MS / 1000} 秒途切れました。`,
      };
      const kind = reason.akari === 'idle-timeout' ? 'incompatible' : 'unreachable';
      return providerError(kind, map[reason.akari], { endpointId: this.endpointId, model });
    }
    return classifyNetwork(err, { endpointId: this.endpointId, model, baseUrl: this.ep.baseUrl });
  }

  async probe(model?: string, signal?: AbortSignal) {
    const { probeEndpoint } = await import('./probe.js');
    return probeEndpoint(this, this.endpointId, model, signal);
  }
}

// ---------- 補助 ----------

type OpenAiToolCallDelta = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

type OpenAiMessageLike = {
  content?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  tool_calls?: OpenAiToolCallDelta[];
};

type OpenAiChunk = {
  choices?: Array<{
    delta?: OpenAiMessageLike;
    message?: OpenAiMessageLike;
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  error?: unknown;
};

/**
 * リクエストの本体を組み立てる。`dropped` に入っている任意パラメータは載せない。
 * サーバが理解しなかったものを落として送り直すため（docs/spec/02-provider.md）。
 */
export function buildRequestBody(
  req: ChatRequest,
  includeUsage: boolean,
  dropped: ReadonlySet<OptionalParam> = new Set(),
  opts: { replayReasoning?: boolean } = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    stream: true,
    messages: req.messages.map((m) => {
      const images = (m.images ?? []).filter((i) => typeof i.data === 'string');
      const out: Record<string, unknown> = {
        role: m.role,
        // 画像があるときだけ、本文を部品の並びにする（無ければ今までどおり文字列）
        content:
          images.length > 0
            ? [
                { type: 'text', text: m.content },
                ...images.map((i) => ({
                  type: 'image_url',
                  image_url: { url: `data:${i.mimeType};base64,${i.data}` },
                })),
              ]
            : m.content,
      };
      if (m.toolCalls && m.toolCalls.length > 0) {
        out.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.argumentsRaw },
        }));
      }
      if (m.toolCallId) out.tool_call_id = m.toolCallId;
      if (m.name) out.name = m.name;
      // 履歴の思考を求める接続先にだけ載せる。思考の無い応答には空文字を入れる（欠けていると断られる）。
      // 既定で載せないのは、入力に reasoning_content があると断るサーバがあるため
      if (opts.replayReasoning && m.role === 'assistant') out.reasoning_content = m.reasoning ?? '';
      return out;
    }),
  };
  if (includeUsage && !dropped.has('stream_options')) body.stream_options = { include_usage: true };
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.topP !== undefined) body.top_p = req.topP;
  if (req.maxTokens !== undefined && req.maxTokens !== null) body.max_tokens = req.maxTokens;
  if (req.stop && req.stop.length > 0) body.stop = req.stop;
  if (req.seed !== undefined) body.seed = req.seed;
  // 思考量。off はテンプレート側の切り替え、それ以外は OpenAI 系の口。
  // どちらも理解しないサーバがあるので、拒否されたら落として送り直す。
  if (req.reasoning === 'off') {
    if (!dropped.has('chat_template_kwargs'))
      body.chat_template_kwargs = { enable_thinking: false };
  } else if (req.reasoning !== undefined) {
    if (!dropped.has('reasoning_effort')) body.reasoning_effort = req.reasoning;
  }
  return body;
}

/**
 * サーバが文脈長を返していれば拾う。名前はサーバごとに違う。
 * vLLM は max_model_len、llama.cpp 系は n_ctx、LM Studio は max_context_length を使うことがある。
 * どれも無ければ null。推測しない。
 */
function readContextTokens(rec: Record<string, unknown>): number | null {
  for (const key of [
    'max_model_len',
    'max_context_length',
    'context_length',
    'n_ctx',
    'context_window',
  ]) {
    const v = rec[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
  }
  return null;
}

function normalizeFinish(reason: string): FinishReason {
  switch (reason) {
    case 'stop':
    case 'length':
    case 'tool_calls':
    case 'content_filter':
      return reason;
    case 'function_call':
      return 'tool_calls';
    default:
      return 'unknown';
  }
}

function toUsage(u: {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}): Usage {
  const prompt = u.prompt_tokens ?? 0;
  const completion = u.completion_tokens ?? 0;
  return { prompt, completion, total: u.total_tokens ?? prompt + completion };
}

function describeUpstreamError(error: unknown): string {
  if (typeof error === 'string') return error;
  const rec = error as { message?: unknown };
  if (typeof rec?.message === 'string') return rec.message;
  return 'サーバがエラーを返しました。';
}

function toError(pe: ProviderError): Error & { providerError: ProviderError } {
  const e = new Error(pe.message) as Error & { providerError: ProviderError };
  e.providerError = pe;
  return e;
}

export function getProviderError(err: unknown): ProviderError | null {
  const e = err as { providerError?: ProviderError };
  return e?.providerError ?? null;
}

type TimeoutHandle = {
  signal: AbortSignal;
  reason: AbortReason | null;
  reset(ms: number, reason: AbortReason): void;
  bump(): void;
  clear(): void;
};

/**
 * 呼び出し側の signal と、段階ごとのタイムアウトを1つの signal にまとめる。
 * どの段階で切れたかを reason に残し、エラー文言を分けられるようにする。
 */
function withTimeout(
  outer: AbortSignal | undefined,
  ms: number,
  reason: AbortReason,
): TimeoutHandle {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let currentMs = ms;
  let currentReason: AbortReason = reason;
  const handle: TimeoutHandle = {
    signal: controller.signal,
    reason: null,
    reset(nextMs, nextReason) {
      currentMs = nextMs;
      currentReason = nextReason;
      this.bump();
    },
    bump() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        handle.reason = currentReason;
        controller.abort();
      }, currentMs);
      timer.unref?.();
    },
    clear() {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
  handle.bump();
  if (outer) {
    if (outer.aborted) controller.abort();
    else
      outer.addEventListener(
        'abort',
        () => {
          handle.clear();
          controller.abort();
        },
        { once: true },
      );
  }
  return handle;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      },
      { once: true },
    );
  });
}
