import { BUILTIN_MODELS, alive, readHelperInfo, readInstalledModel } from '@akari/embed';

/**
 * 内蔵の埋め込みモデルの様子（読むだけ）。仕様: docs/spec/14-memory.md
 * `akari index model status` と設定画面の「記憶」で同じものを見せるため、ここに置く。
 */

export type BuiltinModelStatus = {
  models: Array<{
    id: string;
    source: string;
    installed: { revision: string; fileSha256: string } | null;
  }>;
  /** 埋め込みの係。止まっていれば null。 */
  helper: {
    pid: number;
    model: string;
    runtime: 'node' | 'wasm';
    startedAt: string;
    /** 係が速い方式を使えず、遅い方式で動いている理由。 */
    fallbackReason?: string;
  } | null;
};

export async function builtinModelStatus(dataRoot: string): Promise<BuiltinModelStatus> {
  const models = await Promise.all(
    BUILTIN_MODELS.map(async (e) => {
      const installed = await readInstalledModel(dataRoot, e.id);
      return {
        id: e.id,
        source: e.source,
        installed: installed
          ? { revision: installed.revision, fileSha256: installed.fileSha256 }
          : null,
      };
    }),
  );
  const info = await readHelperInfo(dataRoot);
  const live = info && alive(info.pid) ? info : null;
  let helper: BuiltinModelStatus['helper'] = null;
  if (live) {
    const identity = await helperIdentity(live.port, live.token);
    helper = {
      pid: live.pid,
      model: live.model,
      runtime: live.runtime,
      startedAt: live.startedAt,
      ...(identity?.fallbackReason ? { fallbackReason: identity.fallbackReason } : {}),
    };
  }
  return { models, helper };
}

async function helperIdentity(
  port: number,
  token: string,
): Promise<{ fallbackReason?: string } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/akari/embedding-identity`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
    return res.ok ? ((await res.json()) as { fallbackReason?: string }) : null;
  } catch {
    return null;
  }
}
