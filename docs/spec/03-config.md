# 03 — 設定と資格情報

## 置き場所

| OS | 設定・データの根 |
|---|---|
| Windows | `%APPDATA%\Akari\` |
| macOS | `~/Library/Application Support/Akari/` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/akari/` |

環境変数 `AKARI_HOME` が設定されていれば、それを根として使う（テストと持ち運び用）。
デスクトップとCLIは**同じ根**を使う。片方で追加した接続先が、もう片方でそのまま見える。

```
<root>/
  config.json          # 設定。秘密を含まない
  credentials.json     # 鍵のみ。パーミッション 0600
  server.json          # ハーネスAPIのトークンとポート。パーミッション 0600
  conversations/
  projects/
  backups/             # 実行ごとの変更前バックアップと journal.json
  worktrees/           # 実行ごとの git worktree（12-harness-api.md）
  index/               # ベクトル索引（14-memory.md）
  models/              # 内蔵の埋め込みモデル（初回に取得。14-memory.md）
  logs/
  akari.lock           # 多重起動の検出用
```

## config.json

```jsonc
{
  "schemaVersion": 1,
  "endpoints": [
    {
      "id": "ep_local",
      "name": "ローカル (Ollama)",
      "baseUrl": "http://localhost:11434/v1",
      "apiKeyRef": null,
      "defaultModel": "qwen2.5-coder:14b",
      "headers": {},
      "timeoutMs": 300000,
      "capabilities": { "tools": "auto", "vision": "auto", "usageReported": false, "streamsToolCalls": false }
    }
  ],
  "activeEndpointId": "ep_local",
  "generation": { "temperature": 0.7, "topP": 1.0, "maxTokens": null },
  "context": {
    "mode": "auto", "compactAtRatio": 0.7, "compactAtTokens": 12000,
    "keepRecentTurns": 3, "digestModel": null, "digestReasoningTokens": 8192
  },
  "agent": {
    "permissionMode": "ask",
    "toolsMode": "auto",
    "maxSteps": 25,
    "commandTimeoutMs": 120000,
    "toolOutputLimitBytes": 100000,
    "allowedCommands": [],
    "deniedCommands": [
      "rm -rf /", "mkfs", "dd if=", "shutdown", "reboot", ":(){",
      "git push --force", "git push -f", "git reset --hard",
      "git commit --amend", "git rebase", "git filter-branch"
    ]
  },
  "ui": { "theme": "system", "style": "modern", "density": "comfortable", "fontScale": 1.0 },
  "logging": { "level": "info", "retainDays": 14 },
  "concurrency": { "maxParallelRuns": 4 }
}
```

`capabilities` には、判定や送信の結果として Akari が書く欄もある（手で書かなくてよい）。
`replayReasoning` は「履歴の応答に思考を付けて送る接続先」（02-provider.md「履歴の思考」）。既定は `false`、
断られて覚えたら `true` を保存し、判定し直すと `false` に戻す（2026-12-25）。

## 各設定の定義

| 名前 | 型 / 有効範囲 | 既定 | 適用範囲 | 効果 |
|---|---|---|---|---|
| `endpoints[].baseUrl` | URL文字列、`http`/`https` のみ | — | 接続先 | 全リクエストの前置き。末尾スラッシュは除去して保存 |
| `endpoints[].timeoutMs` | 1000〜3600000 | 300000 | 接続先 | リクエストから最初のトークンまでの待ち上限。`--timeout` / `AKARI_TIMEOUT` で1回だけ上書きできる |
| `endpoints[].capabilities.byModel` | モデル名→判定結果 | `{}` | 接続先 | モデルごとのツール対応。行き来しても判定し直さないため |
| `generation.reasoning` | `auto`/`off`/`low`/`medium`/`high` | `auto` | 全体（実行ごとに上書き可） | 思考の量。`auto` は何も送らない。`02-provider.md`「思考量の指定」 |
| `generation.temperature` | 0.0〜2.0 | 0.7 | 全体（会話で上書き可） | 大きいほど散らばる |
| `generation.topP` | 0.0〜1.0 | 1.0 | 同上 | — |
| `generation.maxTokens` | 1以上 または null | null | 同上 | null はサーバ既定に任せる |
| `agent.permissionMode` | `ask` / `autoEdit` / `full` | `ask` | 全体（実行ごとに上書き可） | `05-agent.md` で定義 |
| `agent.toolsMode` | `auto` / `native` / `prompted` / `both` | `auto` | 全体（実行ごとに上書き可） | 道具の渡し方。`auto` は判定に従う。`02-provider.md`「両対応（both）」 |
| `agent.maxSteps` | 1〜200 | 25 | 実行 | 上限に達したら停止し、理由を表示 |
| `agent.commandTimeoutMs` | 1000〜1800000 | 120000 | ツール実行 | 超えたらプロセスグループごと終了 |
| `agent.toolOutputLimitBytes` | 1000〜10000000 | 100000 | ツール実行 | 超過分は中央を省略し、省略した旨を明記 |
| `agent.deniedCommands` | 文字列配列（部分一致） | 下記 | ツール実行 | 一致したら承認画面すら出さずに拒否 |
| `agent.gitTools.enabled` | 真偽 | `false` | 全体 | git 書き込みツール群（`05-agent.md`）。設定でしか有効にならない |
| `agent.gitTools.allowPush` | 真偽 | `false` | git | `enabled` だけでは push できない。別の許可 |
| `agent.gitTools.allowedRemotes` | 文字列配列 | `[]` | git | push を許すリモート名。空なら push 不可 |
| `agent.gitTools.allowedBranches` | 文字列配列 | `[]` | git | push を許すブランチのパターン。空なら push 不可 |
| `attachments.maxFileMB` | 1〜100 | `10` | デスクトップの会話 | 添付1つの大きさの上限（MB）。画像は丸ごと送るので、大きいほど送る量も増える（`04-chat.md`「添付」） |
| `attachments.textLimitKB` | 1〜4096 | `256` | 同上 | テキスト系の添付で本文に入れて送る量（KB）。超えた分は省き、省いたと書く |
| `attachments.perMessage` | 1〜50 | `10` | 同上 | 1つの発言に付けられる数 |
| `ui.theme` | `light` / `dark` / `system` | `system` | 画面 | — |
| `ui.style` | `modern` / `classic` | `modern` | 画面 | 見た目の系統（`08-ui.md`） |
| `ui.density` | `comfortable` / `compact` | `comfortable` | 画面 | 行間と余白 |
| `logging.level` | `error`/`warn`/`info`/`debug`/`trace` | `info` | 全体 | 再起動なしで変更が効く |
| `memory.enabled` | 真偽 | `true` | 全体 | 索引があれば使う（`14-memory.md`）。索引は `akari index build` で作るまで無い |
| `memory.embedding.source` | `builtin`/`endpoint` | `builtin` | 索引 | 内蔵（Akari が CPU で動かす、版を固定したモデル）か外部か（`14-memory.md`） |
| `memory.embedding.model` | 文字列 または null | `null` | 索引 | 外部のときのモデル名。未指定なら索引を作れない。推測しない |
| `web.enabled` | 真偽 | `false` | 全体 | Web検索・取得の有効・無効（`15-web.md`） |
| `web.consent` | `perRun`/`once` | `perRun` | Web | 検索語を送る前の確認。perRun は実行ごとに最初の1回、once は聞かない |
| `web.search.provider` | `searxng`/`tavily` | `searxng` | Web | 検索の頼み先 |
| `web.search.url` | URL | `http://localhost:8888` | Web | SearXNG の場所 |
| `web.search.apiKeyRef` | 文字列 | `null` | Web | Tavily の鍵の参照（`env:TAVILY_API_KEY` など） |
| `web.search.count` | 1〜10 | `5` | Web | 検索の既定の件数 |
| `web.fetch.maxBytes` | 数値 | `524288` | Web | 取りに行く量の上限 |
| `web.fetch.maxChars` | 数値 | `10000` | Web | モデルへ1回に渡す文字数（続きは start） |
| `web.fetch.timeoutMs` / `maxRedirects` / `userAgent` | | `20000` / `3` / `Akari/0.1 (+local tool)` | Web | |
| `web.fetch.privateHosts` | 文字列の配列 | `[]` | Web | 内部のアドレスに解決されても取ってよいホスト名（2026-11-21、`allowPrivateHosts: true` から変更） |
| `web.fetch.deniedHosts` | 文字列の配列 | `[]` | Web | 取らないホスト（その下の名前も） |
| `mcpServers[]` | 配列 | `[]` | 全体 | 外部MCPサーバ（`13-mcp.md`） |
| `mcpServers[].trust` | `ask`/`readOnly`/`full` | `ask` | MCP | 自動実行の範囲。`readOnly` はサーバの自己申告を信じる選択 |
| `mcpServers[].auth` | `{"type":"none"}` / `{"type":"bearer","token":"env:NAME"}` | `none` | MCP | HTTP の認証。`oauth` は後から足す（`13-mcp.md`） |
| `mcpServers[].consent` | `{fingerprint, at}` / `null` | `null` | MCP | 起動の同意。`akari mcp add` / `trust` が書く。手で書かない |
| `server.port` | 1024〜65535 | `7801` | ハーネスAPI | `akari serve` の待ち受けポート |
| `server.allowOrigins` | 文字列配列 | `[]` | ハーネスAPI | 空ならブラウザからの要求を全拒否 |
| `server.allowFullPermission` | 真偽 | `false` | ハーネスAPI | 真にしたときだけ、HTTP から `permissionMode: "full"` で頼める（`12-harness-api.md`「権限」）。コマンドを閉じ込められない環境では、真でも断る |
| `agent.sandbox.mode` | `auto`/`required`/`off` | `auto` | 実行 | コマンドの閉じ込め（`05-agent.md`「コマンドの閉じ込め」） |
| `agent.sandbox.allowWrite` | 文字列配列 | `[]` | 実行 | 閉じ込めの中で書き込みを許す場所（既定のキャッシュに加えて）。`~` で始めてよい |
| `agent.sandbox.allowWorkspaceSecrets` | 真偽 | `false` | 実行 | 作業フォルダの中の秘密のファイル（`.env` など）を、ファイルの道具とコマンドから読めるようにする |
| `agent.sandbox.network` | 真偽 | `true` | 実行 | 閉じ込めの中からネットワークを使えるか |
| `agent.approvalTimeoutMs` | 整数 または null | `null` | 実行 | null は無期限。外部ツールが落ちた実行を放置したくないなら有限に |
| `context.mode` | `auto`/`off` | `auto` | 全体 | 文脈が溢れたときに圧縮するか（`16-context.md`） |
| `context.compactAtRatio` | 0.3〜0.95 | `0.7` | 文脈 | 文脈長の何割で圧縮するか |
| `context.compactAtTokens` | 1000以上 | `12000` | 文脈 | 文脈長が不明なときの絶対値 |
| `context.keepRecentTurns` | 1〜20 | `3` | 文脈 | 生のまま残す直近ターン数 |
| `context.digestModel` | 文字列 または null | `null` | 文脈 | 圧縮に使うモデル。null なら実行と同じ |
| `context.digestReasoningTokens` | 整数（0〜131072） | `8192` | 文脈 | 圧縮の応答に、要約の本文とは別に取る思考の枠（`16-context.md`） |
| `capabilities.byModel[m].contextTokens` | 整数 または null | `null` | モデル | そのモデルの文脈長。分からないものを分かったふりにしない |
| `logging.retainDays` | 1〜365 | 14 | ログ | 起動時に古いファイルを削除 |
| `concurrency.maxParallelRuns` | 1〜16 | 4 | 全体 | 超えた実行は待機列に入る |

## 検証と失敗時の扱い

- 起動時に config を検証する。**不正な値を黙って既定へ差し替えない。**
- 直せない不正（`baseUrl` が URL でない等）があれば、起動時に設定画面を出し、
  どの項目がなぜ不正かを指し示す。アプリは起動する（設定できないと直せないため）。
- 設定画面は、変えるたびに保存し、**保存の直前に毎回ファイルを読み直す**（CLI が同時に書いた内容を、画面の古い写しで消さない）。
  直せない不正があって既定の設定で動いているときは、設定画面からも書き込まない（既定の値で上書きしないため）。理由と不正な項目を画面に出す。
- `schemaVersion` が未知の未来値なら、**書き込みを禁止**して読み取り専用で起動し、
  「新しいバージョンのAkariで作られた設定です」と表示する。古いデータを壊さないため。
- config.json が壊れて JSON として読めない場合、`config.broken-<timestamp>.json` へ退避し、
  既定の設定で起動して、退避先を表示する。消さない。

## credentials.json

```jsonc
{
  "schemaVersion": 1,
  "keys": { "ep_openai": "sk-..." }
}
```

- ファイルのパーミッションは作成時に `0600`（POSIX）。
  **Windows では現状アクセス権を絞れていない**（ACL を設定する実装を持っていない）。
  その場合は起動のたびに「絞れていない」と警告する。できたふりをしない。
  ACL 対応は未実装項目として残す。
- 値は **平文で保存される**。これは OS のファイル権限に依存した保護であり、暗号化ではない。
  ローカルLLM用の名目上の鍵を主用途とするため、この水準を採用する。
  外部の有料APIの鍵を入れる場合は、この前提を理解した上で入れること。**この制限は設定画面にも書く。**
- 代替として `apiKeyRef` に `env:OPENAI_API_KEY` の形を許す。この場合ファイルへは保存されず、
  起動時の環境変数から読む。外部APIを使うならこちらを推奨する。
- `credentials.json` の値は、ログ・診断書き出し・エラー表示のいずれにも出さない。
  出力前に既知の鍵文字列を `***` へ置換する層を通す。

## 優先順位

同じ項目が複数箇所で指定されたとき、下ほど強い。

1. `config.json` の全体設定
2. プロジェクトの設定（`06-work-and-code.md`）
3. 会話の設定
4. CLIの引数 / 環境変数（`AKARI_ENDPOINT`, `AKARI_MODEL`, `AKARI_PERMISSION_MODE`）
5. 実行ごとの明示指定

「未指定」と「明示的に既定値と同じ値を指定」は区別して保存する。
上位の変更が下位へ伝わるかどうかが変わるため。
