import { loadCredentials } from '../config/credentials.js';
import type { Config } from '../config/schema.js';
import { McpHub } from '../mcp/hub.js';
import { prepareMemory } from '../memory/setup.js';
import type { ToolSpec } from '../tools/types.js';
import type { Logger } from '../diagnostics/logger.js';
import { prepareWeb } from '../web/tools.js';
import { mcpToolsFor, type ToolScope } from './setup.js';

/**
 * エージェント実行に渡す、外の道具の下ごしらえ（MCP・記憶・Web）。
 * CLI の run・ハーネスAPI・デスクトップの作業の画面で共有する（11-roadmap.md「P8 の設計」）。
 * 使い口ごとに書くと、つなぐ条件や知らせの出し方が食い違うため。
 *
 * MCP サーバはこの実行の間だけつなぐ（13-mcp.md「起動と生存」）。終わったら close() を呼ぶ。
 */

export type AgentToolNotice = { level: 'info' | 'warn'; message: string };

export type PreparedAgentTools = {
  mcp: McpHub;
  /** memory_search。索引が無ければ null。 */
  memoryTool: ToolSpec | null;
  webTools: ToolSpec[];
  /** つなげなかった理由など。MCP → 記憶 → Web の順。黙って飛ばさないために、呼び出し側が必ず見せる。 */
  notices: AgentToolNotice[];
  close: () => Promise<void>;
};

export async function prepareAgentTools(opts: {
  config: Config;
  /** Akari の置き場（AKARI_HOME）。 */
  root: string;
  scope: ToolScope;
  /** MCP サーバを起動する場所（作業フォルダ）。 */
  workspaceRoot: string;
  /** 索引の元（worktree では元のリポジトリ）。既定は作業フォルダ。 */
  indexRoot?: string;
  /** 実行の最初に、変わったファイルだけ索引を更新するか。既定 true。 */
  autoUpdateMemory?: boolean;
  /** それぞれを用意するか（既定はすべて）。ハーネスAPI は、道具を名前で指定されたときに絞る。 */
  include?: { mcp?: boolean; memory?: boolean; web?: boolean };
  logger?: Logger;
}): Promise<PreparedAgentTools> {
  const { config, root, scope } = opts;
  const want = { mcp: true, memory: true, web: true, ...opts.include };
  const notices: AgentToolNotice[] = [];

  let mcp = McpHub.empty();
  if (want.mcp && scope !== 'off' && config.mcpServers.some((s) => s.enabled)) {
    const { credentials } = await loadCredentials(root);
    mcp = await McpHub.connect(config.mcpServers, {
      credentials,
      ...(opts.logger ? { logger: opts.logger } : {}),
      cwd: opts.workspaceRoot,
    });
    notices.push(...mcp.notices);
  }
  const close = () => mcp.close();
  try {
    const memory =
      want.memory && scope !== 'off'
        ? await prepareMemory({
            dataRoot: root,
            indexRoot: opts.indexRoot ?? opts.workspaceRoot,
            config,
            autoUpdate: opts.autoUpdateMemory ?? true,
            ...(opts.logger ? { logger: opts.logger } : {}),
          })
        : { tool: null, notices: [] };
    notices.push(...memory.notices);
    const web = want.web
      ? await prepareWeb({ settings: config.web, scope, root })
      : { tools: [], notices: [] };
    notices.push(...web.notices);
    return { mcp, memoryTool: memory.tool, webTools: web.tools, notices, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/** 範囲に合わせた、渡す外の道具の並び（MCP → 記憶 → Web）。 */
export function agentExtraTools(p: PreparedAgentTools, scope: ToolScope): ToolSpec[] {
  return [
    ...mcpToolsFor(p.mcp.tools, scope),
    ...(p.memoryTool ? [p.memoryTool] : []),
    ...p.webTools,
  ];
}
