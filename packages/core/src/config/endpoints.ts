import { AkariError } from '../util/errors.js';
import { shortId } from '../util/ids.js';
import { endpointSchema, describeIssues, type Config, type Endpoint } from './schema.js';
import { loadCredentials, resolveKey } from './credentials.js';
import { updateConfig } from './config.js';
import type { EndpointProbeResult } from '../provider/types.js';

/**
 * 接続先の操作と、実行用の形への解決。仕様: docs/spec/02-provider.md
 */

/** Provider が実際に使う形。鍵が解決済み。 */
export type ResolvedEndpoint = Endpoint & {
  apiKey: string | null;
  /** localhost 以外を指しているか。UIの「外部」表示と同意確認に使う。 */
  isExternal: boolean;
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

export function isExternalUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (LOCAL_HOSTS.has(host)) return false;
    if (host.endsWith('.local')) return false;
    return true;
  } catch {
    return true; // 判定できないものは外部として扱う（安全側）
  }
}

export function findEndpoint(config: Config, nameOrId?: string | null): Endpoint | null {
  if (nameOrId && nameOrId.trim() !== '') {
    const key = nameOrId.trim();
    return (
      config.endpoints.find((e) => e.id === key) ??
      config.endpoints.find((e) => e.name === key) ??
      config.endpoints.find((e) => e.name.toLowerCase() === key.toLowerCase()) ??
      null
    );
  }
  if (config.activeEndpointId) {
    return config.endpoints.find((e) => e.id === config.activeEndpointId) ?? null;
  }
  return config.endpoints[0] ?? null;
}

/**
 * 接続先を実行用へ解決する。
 * 鍵の参照が env: で環境変数が無い場合は、鍵なしへ黙って落とさずエラーにする。
 */
export async function resolveEndpoint(
  config: Config,
  nameOrId?: string | null,
  root?: string,
): Promise<ResolvedEndpoint> {
  const endpoint = findEndpoint(config, nameOrId);
  if (!endpoint) {
    throw new AkariError(
      'endpoint.notFound',
      nameOrId ? `接続先 "${nameOrId}" が見つかりません。` : '接続先が登録されていません。',
      { hint: 'akari config endpoints add --name <名前> --url <ベースURL> で登録してください。' },
    );
  }

  const { credentials } = await loadCredentials(root);
  const key = resolveKey(endpoint.apiKeyRef, credentials);
  if (key.kind === 'missing-env') {
    throw new AkariError(
      'endpoint.keyMissing',
      `接続先 "${endpoint.name}" の鍵が環境変数 ${key.varName} から取れませんでした。`,
      { hint: `${key.varName} を設定してから実行してください。` },
    );
  }

  return {
    ...endpoint,
    apiKey: key.kind === 'value' ? key.value : null,
    isExternal: isExternalUrl(endpoint.baseUrl),
  };
}

export type AddEndpointInput = {
  name: string;
  baseUrl: string;
  apiKeyRef?: string | null;
  defaultModel?: string | null;
  timeoutMs?: number;
};

/** 接続先を足した新しい Config を返す。呼び出し側が saveConfig する。 */
export function addEndpoint(
  config: Config,
  input: AddEndpointInput,
): { config: Config; endpoint: Endpoint } {
  const parsed = endpointSchema.safeParse({
    id: `ep_${shortId()}`,
    name: input.name,
    baseUrl: input.baseUrl,
    apiKeyRef: input.apiKeyRef ?? null,
    defaultModel: input.defaultModel ?? null,
    timeoutMs: input.timeoutMs ?? 300000,
  });
  if (!parsed.success) {
    throw new AkariError('endpoint.invalid', '接続先の内容が不正です。', {
      detail: describeIssues(parsed.error).join('\n'),
    });
  }
  const endpoint = parsed.data;
  if (config.endpoints.some((e) => e.name === endpoint.name)) {
    throw new AkariError(
      'endpoint.duplicateName',
      `同じ名前の接続先 "${endpoint.name}" が既にあります。`,
    );
  }
  const next: Config = {
    ...config,
    endpoints: [...config.endpoints, endpoint],
    activeEndpointId: config.activeEndpointId ?? endpoint.id,
  };
  return { config: next, endpoint };
}

export function removeEndpoint(config: Config, nameOrId: string): Config {
  const target = findEndpoint(config, nameOrId);
  if (!target) throw new AkariError('endpoint.notFound', `接続先 "${nameOrId}" が見つかりません。`);
  const endpoints = config.endpoints.filter((e) => e.id !== target.id);
  return {
    ...config,
    endpoints,
    activeEndpointId:
      config.activeEndpointId === target.id ? (endpoints[0]?.id ?? null) : config.activeEndpointId,
  };
}

export function updateEndpoint(config: Config, id: string, patch: Partial<Endpoint>): Config {
  return {
    ...config,
    endpoints: config.endpoints.map((e) => (e.id === id ? { ...e, ...patch } : e)),
  };
}

/**
 * 接続先の鍵を credentials.json に置くときのキー名。CLI と設定画面で同じ名前にする
 * （どちらで入れた鍵も、もう片方から差し替え・削除できるように）。
 */
export function endpointKeyRef(name: string): string {
  return `key_${name.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export type ProbeSaveOptions = {
  /** 手で指定した文脈長。判定で取れた値より優先する。 */
  contextTokens?: number | null;
  probedAt?: string;
};

/**
 * 判定の結果を接続先の capabilities に書き込んだ新しい Config を返す。呼び出し側が保存する。
 * `akari config endpoints probe` と設定画面の「判定する」で同じ書き方にするため、ここに置く。
 * - 上の tools / probedModel は「最後に判定したモデル」の写し
 * - byModel はモデルごとに残す（モデルを行き来しても判定し直さないため）
 */
export function withProbeResult(
  config: Config,
  endpointId: string,
  result: EndpointProbeResult,
  opts: ProbeSaveOptions = {},
): Config {
  const target = config.endpoints.find((e) => e.id === endpointId);
  if (!target)
    throw new AkariError('endpoint.notFound', `接続先 "${endpointId}" が見つかりません。`);
  const probedAt = opts.probedAt ?? new Date().toISOString();
  const manual = opts.contextTokens ?? null;
  return updateEndpoint(config, endpointId, {
    capabilities: {
      ...target.capabilities,
      tools: result.tools,
      usageReported: result.usageReported,
      streamsToolCalls: result.streamsToolCalls,
      probedAt,
      probedModel: result.testedModel,
      // 判定し直したら、送り方で覚えたことも忘れて初めから（次に求められればまた覚える）
      replayReasoning: false,
      byModel: {
        ...target.capabilities.byModel,
        ...(result.testedModel
          ? {
              [result.testedModel]: {
                tools: result.tools,
                usageReported: result.usageReported,
                streamsToolCalls: result.streamsToolCalls,
                contextTokens: manual ?? result.contextTokens,
                probedAt,
              },
            }
          : {}),
      },
    },
  });
}

/**
 * 「履歴の思考も送る」を覚える（provider の onReasoningReplay に渡す）。保存の失敗は実行を止めない。
 * 覚えないと、送るたびに作り直す provider（デスクトップ・CLI の1回ごとの実行）で、毎回 400/422 → 送り直しになる。
 */
export function reasoningReplaySaver(
  endpointId: string,
  root: string | undefined,
  logger?: { warn(event: string, data?: Record<string, unknown>): void },
): () => void {
  return () => {
    void updateConfig((c) => {
      const target = c.endpoints.find((e) => e.id === endpointId);
      if (!target || target.capabilities.replayReasoning) return c;
      return updateEndpoint(c, endpointId, {
        capabilities: { ...target.capabilities, replayReasoning: true },
      });
    }, root).catch((err: unknown) =>
      logger?.warn('provider.reasoningReplaySaveFailed', {
        endpointId,
        message: (err as Error).message,
      }),
    );
  };
}
