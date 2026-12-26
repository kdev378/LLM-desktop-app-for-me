# Akari（灯り）

**LLMにコードを書かせるためのハーネス。** Claude Code や Codex がやっていることの手元版。

OpenAI互換APIを話す相手なら、Ollama でも llama.cpp server でも LM Studio でも vLLM でも繋がる。

## 3つの使い口

| 使い口 | 誰が使うか | 中身 |
|---|---|---|
| **デスクトップアプリ** | 人 | Chat / Work（プロジェクト+エージェント実行） / Code（差分とファイルツリー） |
| **CLI** | 人 | `akari "テストを通して"` |
| **ハーネスAPI** | 他のプログラム | ローカルHTTP+SSE と MCP。複数エージェントを束ねる外部ツールから |

3つとも同じ中核（`@akari/core`）を通る。「同じはず」ではなく「同じコードを通る」。

## 道具

| 機能 | 内容 |
|---|---|
| ファイル操作・コマンド実行 | 作業フォルダの外は触れない。承認制。実行単位で取り消せる |
| **記憶（ベクトル索引）** | 文脈長の小さいローカルLLM向けに、関係する部分だけを渡す |
| **MCP** | 外部のMCPサーバを使う側にも、Akari自身がMCPサーバになる側にも |
| **Web検索・取得** | ライブラリの現物仕様を見に行く。既定は無効 |
| **git worktree による隔離** | 複数エージェントが同じリポジトリを踏まないように |

## 外部のマルチエージェントツールとの関係

Akari は **1エージェント分の手足**。
エージェント同士の会話、司会、成果物の merge 判断は Akari の仕事ではない（非目標）。

```
[チャット上の会話・指示]           ← 外部ツールの担当
        ├─ エージェントA ──→ Akari ──→ ローカルLLM / API
        ├─ エージェントB ──→ Akari ──→ ローカルLLM / API
        └─ 統合役(権限あり) ─→ git merge   ← 外部ツールの担当
```

## インストール

インストーラは GitHub の **Actions** で作っています（Releases にはまだ出していません）。

1. このリポジトリの「Actions」→「インストーラを作る」→ いちばん新しい成功した実行を開く
   （無ければ「Run workflow」で作る。15〜20分ほど）
2. 下の「Artifacts」から、自分の OS の分を落とす（zip に入っています）

| OS | ファイル | 入れ方 |
|---|---|---|
| Windows | `Akari-<版>-win-x64.exe` | 開いて案内どおりに。管理者権限は要りません（自分のユーザーにだけ入る） |
| macOS（Apple Silicon） | `Akari-<版>-mac-arm64.dmg` | 開いて Akari を「アプリケーション」へ |
| macOS（Intel） | `Akari-<版>-mac-x64.dmg` | 同上 |
| Linux（Debian / Ubuntu など） | `Akari-<版>-linux-amd64.deb` | `sudo apt install ./Akari-<版>-linux-amd64.deb` |
| Linux（ほか） | `Akari-<版>-linux-x86_64.AppImage` | `chmod +x` してから開く（CLI は使えません。CLI も使うなら .deb） |

### 「開けない」と言われたら（署名していないため）

Akari はまだ署名をしていません（証明書が有料のため）。初回だけ、OS が止めます。

- **Windows**: 「Windows によって PC が保護されました」と出たら、**「詳細情報」→「実行」**。
- **macOS**: 「開けません」「壊れている」と出たら、ターミナルで次を一度だけ実行してから開き直します。

  ```sh
  xattr -dr com.apple.quarantine /Applications/Akari.app
  ```

  （ダウンロードしたものに付く「隔離」の印を外すだけです。アプリの中身は変わりません）
- **Linux（AppImage）**: 開けないときは、ファイルに実行の許可を付けます（`chmod +x Akari-*.AppImage`）。

**落としたものが改ざんされていないか確かめる**: 署名の代わりに、配布物と一緒に `SHA256SUMS-<OS>.txt` を置いています
（GitHub の Actions の実行画面の「Summary」にも同じ値が出ます）。落としたファイルの値を出して、同じなら作ったときのままです。

- Windows（PowerShell）: `Get-FileHash .\Akari-*.exe -Algorithm SHA256`
- macOS: `shasum -a 256 Akari-*.dmg`
- Linux: 同じフォルダで `sha256sum -c SHA256SUMS-linux.txt`（「OK」と出れば同じ）

### 最初の起動

1. 起動すると「接続先がありません」と出ます。**「設定」→「接続先」**で、使っている LLM サーバの URL を足します
   （Ollama なら `http://localhost:11434/v1`、LM Studio なら `http://localhost:1234/v1`）。
2. 左上の「＋ 新しい会話」で話しかけます。ファイルを触らせたいときは「作業」、差分を見るのは「コード」。

**API キーの保存について**: 接続先の鍵は設定フォルダの `credentials.json` に**暗号化せずに**保存します。
macOS / Linux ではファイルの権限を本人だけに絞りますが、**Windows ではまだ絞れていません**（同じ PC の他のアカウントから読める可能性があります）。
外部のサービスの鍵は、環境変数から読ませる指定（設定画面の「環境変数から読む」、CLI の `--key-env`）のほうが安全です。

### ターミナルからも使う（CLI）

CLI もアプリに入っています。**「設定」→「ターミナル」→「つなぐ」**を押すと、新しいターミナルで `akari` と打てます
（macOS は Mac のパスワードを聞かれます）。同じ画面の「やめる」で元に戻ります。設定・会話はアプリと共通です。

```sh
akari --version        # 0.1.0 (コミット) と出れば使えます
akari                  # 対話画面
akari run "READMEのtypoを直して"
```

コマンドの一覧は [docs/commands.md](docs/commands.md)。

### アンインストール

先に「設定」→「ターミナル」→「やめる」を押してから（押し忘れると、`akari` のリンクや PATH の項目が残ります）、
OS のふつうの方法で消します（Windows は「アプリ」の一覧、macOS は「アプリケーション」からゴミ箱へ、.deb は `sudo apt remove akari`）。
会話と設定は消えません（`~/.akari`。Windows は `%USERPROFILE%\.akari`）。要らなければ手で消します。

## ソースから動かす

```sh
pnpm install && pnpm build
pnpm desktop                                            # デスクトップアプリ
node apps/cli/dist/index.js config endpoints add --name "ローカル" --url http://localhost:11434/v1
node apps/cli/dist/index.js run "READMEのtypoを直して"   # 承認を挟んでファイルを編集
pnpm dist                                               # この OS のインストーラを dist-app/out に作る
```

→ [動かし方](docs/getting-started.md) / [コマンド一覧](docs/commands.md) / [実機テスト手順](docs/testing.md) / [仕様](docs/spec/README.md)

実装の順序と、各段階で何が確かめられるようになるかは
[`docs/spec/11-roadmap.md`](docs/spec/11-roadmap.md) にある。

## リポジトリの中身

```
docs/spec/          製品の仕様（16文書）
docs/getting-started.md  動かし方
docs/commands.md         コマンドと引数の一覧
docs/testing.md          実機テストの手順
packages/core/      中核（設定・API接続・道具・保存・診断）
packages/embed/     内蔵の埋め込み（記憶の索引用）
apps/cli/           CLI
apps/server/        ハーネスAPI
apps/desktop/       デスクトップアプリ（Electron）
tools/              配布物づくり（dist.mjs）・模擬LLMサーバ（開発用）
.github/workflows/  インストーラを作る手順（手動で動かす）
PROJECT-CONTEXT.md  このプロジェクト固有の事実
AGENTS.md           AIエージェント向けの開発ルールの入口
context/            開発ルールの実体
.claude/skills/     手順の型
```

## ライセンス

Apache License 2.0。全文は [LICENSE](LICENSE)、表示事項は [NOTICE](NOTICE)。

デスクトップアプリに同梱している書体 Noto Sans JP は、Apache License ではなく
SIL Open Font License 1.1 のまま配っています。その全文も [LICENSE](LICENSE) の末尾に入れてあります。
インストーラには、同梱した部品のライセンス表示（`THIRD-PARTY-NOTICES.txt`）も入っています。
