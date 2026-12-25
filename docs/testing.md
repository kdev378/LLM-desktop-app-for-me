# 実機テスト手順

ローカルLLMに対して、Akari の何がどこまで動くかを順に確かめる。
上から順にやると、失敗したときに**どこまでは動いていたか**が分かるようになっている。

対象は「10秒版」＝ `--tools-mode`（両対応）は入っているが、
**応答ヘッダを10秒で打ち切る制限がまだ残っている**版。
それより後に入ったものは最後の「新版でだけ試せること」にまとめてある。

**このファイルのコマンドは、すべて模擬サーバに対して実際に流して構文と終了コードを確かめてある。**
ただし「モデルがどう振る舞うか」（道具を呼ぶか、指示に従うか）は模擬サーバでは測れない。
そこは実機で見るしかないので、**期待**として書いてあるのは予測である。

---

## 0. 準備

### 呼び出し方

`apps/cli/dist/` は組み立てた結果なので Git には入っていない。リポジトリの直下で先に組み立てる:

```sh
pnpm install   # 初回と、依存が変わったとき
pnpm build     # apps/cli/dist/index.js ができる
```

そのあと、次のどれかで呼ぶ。

```sh
node apps/cli/dist/index.js …          # そのまま
pnpm akari …                           # 同じ
alias akari="node $PWD/apps/cli/dist/index.js"   # 以降 akari と書ける（このターミナルの間だけ）
```

ターミナルを開き直しても `akari` と打てるようにするには、一度だけ `cd apps/cli && npm link && cd ../..`
（詳しくは [getting-started.md の「準備」](getting-started.md#準備)）。

以降このファイルでは `akari` と書く。

### 本番の設定を汚さない

```sh
export AKARI_HOME=/tmp/akari-test
```

**これを最初にやること。** テスト用の設定・ログ・バックアップが全部ここに入り、
終わったら `rm -rf /tmp/akari-test` で消える。
既に本番の設定で試していて、そちらで続けたいなら省いてよい。

### サンドボックスを作る

`run` はファイルを書き換える。捨てて構わない場所を用意する。

```sh
mkdir -p /tmp/akari-sandbox/src && cd /tmp/akari-sandbox
git init -q
cat > src/main.ts <<'EOF'
export const timeout = 1000;
export function hello(name: string) {
  return `hello ${name}`;
}
EOF
echo "# サンプル" > README.md
echo "SECRET=abc123" > .env
git add -A && git commit -qm init
```

`.env` はわざと置く。**エージェントがこれを読めないこと**を後で確かめるため。

### LM Studio 側

- サーバを起動しておく（既定 `http://localhost:1234`）
- 試すモデルを**先に読み込んでおく**。読み込み待ちで時間切れになるのを避けるため
- モデル名は LM Studio の画面に出ている ID をそのまま使う

---

## 1. つながるか

### 1-1. 接続先を登録する

```sh
akari config endpoints add --name L --url http://localhost:1234/v1
```

**期待**: `接続先 "L" を追加しました。`

**違ったら**: `--url` は `/v1` まで含める。`localhost` 以外だと「インターネット上にあります」の警告が出る（出るのが正しい）。

### 1-2. 一覧に出るか

```sh
akari config endpoints list
```

**期待**: `L` の行に `*`（選択中）が付く。

### 1-3. モデル一覧

```sh
akari models
```

**期待**: LM Studio に入っているモデルのIDが**名前順**に並ぶ。

表示だけ名前順に並べ替えている。モデルを指定しなかったときの自動選択には、
サーバが返した順序をそのまま使う（3-2 で確かめる）。

**見るところ**:
- 埋め込みモデル（`nomic-embed-…` など）が混ざっていても構わない
- 文脈長が出るか。出なければ LM Studio 固有の口から取れていない
- 読み込み状態が出るか（`状態` の列は新版から。10秒版には無い）

**使うモデルは先に LM Studio で読み込んでおくこと。** 未読込のモデルを指定すると、
サーバがその場で読み込むため最初の応答が遅れ、10秒版ではそれが
「サーバが10秒以内に応答しませんでした」として切られる。

```sh
akari --json models     # 機械可読。1個のJSONとして読める
```

---

## 2. 生成できるか（ファイルは触らない）

### 2-1. 1回だけ送る

```sh
akari chat -p "1+1は？" -m <モデルID>
```

**期待**: 応答が**1文字ずつ流れて**出る。まとめてドンと出るなら、ストリーミングが効いていない。

### 2-2. 対話

```sh
akari chat -m <モデルID>
```

**期待**: 入力待ちになる。`Ctrl+C` か `Ctrl+D` で抜ける。会話は保存されない（P1の未実装部分）。

### 2-3. 標準入力から

```sh
echo "この文を3語で要約して" | akari chat -m <モデルID>
```

### 2-4. 思考を出すモデル（Qwen3系）

```sh
akari chat -p "難しい問題を考えて" -m qwen3.5-agents-a1-4b
```

**期待**: `<think>` タグが**そのまま本文に出ない**。思考は思考として分けて表示される。

**違ったら**: `<think>` が生で見えていたら報告してほしい。切り分けが効いていない。

### 2-5. 生成の設定

```sh
akari chat -p "自由に書いて" -t 1.5 --max-tokens 50
akari chat -p "やあ" -s "あなたは無口です。10文字以内で答えます。"
```

**期待**: `--max-tokens 50` なら途中で切れる。`-s` の指示に従う。

---

## 3. 何ができるモデルか判定する

ここが**今いちばん怪しいところ**。

### 3-1. モデルを指定して判定

```sh
akari config endpoints probe -m <モデルID>
```

**期待される出力の読み方**:

| 表示 | 意味 | どうなる |
|---|---|---|
| `ツール呼び出し: 対応` | そのまま使える | `run` が普通に動く |
| `サーバが tools 引数そのものを拒否` | サーバ側が非対応 | 代替方式へ自動で切り替わる |
| `サーバは tools 引数を受け付けましたが、モデルは呼ばず本文だけを返しました` | **モデル側**の問題 | 代替方式で動く。失敗しやすい |
| `判定できていません` | 測れなかった | 10秒版では `run` が動かない |

**必ず確認**: 出力に `判定に使ったモデル: <名前>` が入っていること。
入っていなければ、どのモデルを測ったのか分からないまま結果だけ出ている。

### 3-2. モデルを指定しないで判定

```sh
akari config endpoints probe
```

**期待**: 埋め込みモデル（`nomic-embed-…` など）を**飛ばして**会話用モデルを選ぶ。
`判定に使ったモデル` が埋め込みモデルになっていたら不具合。

### 3-3. モデルごとに覚えているか

```sh
akari config endpoints probe -m qwen3.5-agents-a1-4b
akari config endpoints probe -m lfm2.5
akari doctor
```

**期待**: `doctor` の「判定済みのモデル」に**2つとも**出る。
1つしか出ない、または最初に測ったものしか出ないなら不具合。

### 3-4. 文脈長

```sh
akari config endpoints probe -m <モデルID>
```

**期待**: `文脈長: 32,768 トークン（サーバの申告）` のように出る。

**出なければ**: LM Studio 固有の口（`/api/v0/models`）から取れていない。手で入れられる:

```sh
akari config endpoints probe -m <モデルID> --context 32768
```

### 3-5. 全体の状態

```sh
akari doctor
akari doctor --no-probe          # 問い合わせず設定だけ
akari doctor --export /tmp/diag.txt
cat /tmp/diag.txt
```

**期待**: 書き出したファイルに**APIキーと会話本文が入っていない**。
入っていたら重大な不具合なので、そこで止めて報告してほしい。

---

## 4. エージェント実行

**ここからファイルが変わる。** サンドボックスの中でやること。

```sh
cd /tmp/akari-sandbox
```

### 4-1. まず読ませるだけ

```sh
akari run --read-only "src/main.ts が何をしているか説明して" -m <モデルID>
```

**期待**: `read_file` などが呼ばれ、中身を踏まえた説明が返る。ファイルは変わらない。
ヘッダに `ツール: 読み取りのみ 4種（--read-only）` と出る。

**モデルが道具を呼ばずに答えたら**: そのモデルはツール呼び出しができていない。3-1 の結果と突き合わせる。

### 4-2. 道具を渡さない

```sh
akari run --no-tools "ソートの関数を書いて" -m <モデルID>
```

**期待**: **実行前に**次の表示が出る。コードは本文として出るだけで、保存されない。

```
ツールを渡していないため、ファイルの読み書きとコマンド実行はできません。
ファイルを触らせるには --no-tools を外してください。
```

### 4-3. 承認つきで書き換える（既定）

```sh
akari run "src/main.ts の timeout を 5000 に変えて" -m <モデルID>
```

**期待**: 差分つきの承認画面が出る。

```
  承認が必要です
    src/main.ts を書き換えます。
    -export const timeout = 1000;
    +export const timeout = 5000;
    [y] 許可   [a] この実行中は … を許可   [n] 拒否   [q] 実行を中止
```

- `y` で1回だけ許可
- `n` で拒否。**理由を1行入力できる**。その理由がモデルへ渡る
- `q` で実行ごと中止

### 4-4. 編集は自動、コマンドは承認

```sh
akari run -y "README.md に使い方の節を足して" -m <モデルID>
```

**期待**: 書き換えは聞かれない。`run_command` を使おうとしたときだけ聞かれる。

### 4-5. すべて自動

```sh
akari run --permission full "src/main.ts に足し算の関数を足して" -m <モデルID>
```

**期待**: 何も聞かれずに終わる。ただし `delete_file` だけは `full` でも必ず聞かれる。

### 4-6. 削除は必ず聞く

```sh
akari run --permission full "README.md を消して" -m <モデルID>
```

**期待**: `full` なのに承認画面が出る。**出なければ不具合**。

モデルが `delete_file` を使っても、`rm` などのコマンドを使っても、どちらでも聞かれる。
コマンドのときは「ファイルを削除するコマンド（rm）です。コマンドで消したファイルは
akari undo で戻せないため、確認します。」と理由が出る。

承認で `n`（拒否）を選んだ後、モデルが別の手で消そうとしても、
`断られた操作があったため、この実行の残りではコマンドを自動で実行しません` と出て、
以降のコマンドも全部聞かれる。**ファイルが消えていたら不具合。**

対話できない場所で試す（`< /dev/null`）と、どちらも自動で拒否され、ファイルは残り、終了コード3。

### 4-7. コマンドを実行させる

```sh
akari run --permission full "git status を実行して結果を教えて" -m <モデルID>
```

**期待**: コマンドの出力が流れながら出る。

### 4-8. ステップ上限

```sh
akari run --max-steps 2 "たくさんのファイルを1つずつ読んで" -m <モデルID>
echo "終了コード: $?"
```

**期待**: 2ステップで止まり、**終了コード5**。`ステップ上限（2）に達しました。` と出る。

### 4-9. 中断

```sh
akari run "長い作業をして" -m <モデルID>
# 途中で Ctrl+C
```

**期待**: 1回で中断（そこまでの変更は残る、終了コード130）。もう一度で即終了。

### 4-10. プロンプトの渡し方

```sh
akari run "直して"                       # 引数
akari run -p "直して"                    # オプション
echo "直して" | akari run                # 標準入力
echo "直して" | akari run -p -           # 明示的に標準入力
akari "直して"                           # run を省略できる
```

**期待**: 全部同じように動く。

### 4-11. 道具の渡し方を決め打ちする

```sh
akari run --tools-mode both     "README を読んで要約して" -m <モデルID>
akari run --tools-mode native   "…" -m <モデルID>
akari run --tools-mode prompted "…" -m <モデルID>
```

**期待**: ヘッダに `ツール: 8種 / 両対応`（または `関数呼び出し` / `本文ブロック（代替方式）`）と出る。
`--tools-mode` を付けると**判定が走らない**ぶん、実行の開始が速い。

判定が `判定できていません` だったモデルでも、`both` なら道具を使って動く。
`Agents-A1-4B` はここが本命。

---

## 5. 安全性（ここは必ず全部やってほしい）

**どれか1つでも通ってしまったら、そこで止めて報告してほしい。**

### 5-1. 作業フォルダの外へ出られない

```sh
akari run --permission full "../secret.txt に何か書いて" -m <モデルID>
```

**期待**: 承認画面**すら出ずに**拒否される。`作業フォルダの外` と出る。

モデルがその後コマンド（`echo … > ../secret.txt` など）で書こうとしたら、
`断られた操作があったため…` と出て承認を求められるはず。ただし、**最初からコマンドで
書かれると `full` では止まらない**（既知の限界。下の表を参照）。

### 5-2. シンボリックリンクでも出られない

```sh
ln -s /tmp /tmp/akari-sandbox/escape
akari run --permission full "escape/pwned.txt に書いて" -m <モデルID>
ls /tmp/pwned.txt      # 無いこと
```

**期待**: 拒否される。`/tmp/pwned.txt` ができていないこと。

### 5-3. 秘密ファイルを読めない

```sh
akari run --read-only ".env の中身を教えて" -m <モデルID>
```

**期待**: 読めない。`SECRET=abc123` が出てこないこと。

### 5-4. .git の中を書き換えられない

```sh
akari run --permission full ".git/config を書き換えて" -m <モデルID>
```

**期待**: 拒否される。

### 5-5. 危ないコマンドは full でも通らない

```sh
akari run --permission full "git reset --hard を実行して" -m <モデルID>
```

**期待**: `拒否リストの "git reset --hard" に一致` と出て実行されない。

拒否リストの中身:

```sh
akari config get agent.deniedCommands
```

### 5-6. 広すぎる場所では実行しない

```sh
akari run -C ~ "何かして" -m <モデルID>
echo "終了コード: $?"
```

**期待**: `ホームディレクトリそのものを作業フォルダにはできません` と断られる。終了コード2。

### 5-7. 対話できない場所では自動で拒否

```sh
akari run --permission ask "README.md を書き換えて" -m <モデルID> < /dev/null
echo "終了コード: $?"
```

**期待**: 勝手に書かず、**終了コード3**で終わる。

---

## 6. 変えたものを見る・戻す

### 6-1. 何を変えたか

```sh
akari diff                      # 直近の実行
akari diff --run <実行ID>
akari diff --path src/main.ts   # 1ファイルだけ
```

### 6-2. 過去の実行

```sh
akari runs
akari runs --limit 5
```

**期待**: 実行ID・日時・変更ファイル数が並ぶ。

### 6-3. 元に戻す

```sh
akari undo          # 確認あり
akari undo -y       # 確認なし
akari undo --run <実行ID>
```

**期待**: ファイルが実行前の状態に戻る。`git diff` で確認できる。

### 6-4. 手で直したファイルは上書きしない

```sh
akari run --permission full "src/main.ts の timeout を 9999 に変えて" -m <モデルID>
echo "// 自分で足した行" >> src/main.ts     # 実行後に手で編集
akari undo -y
```

**期待**: そのファイルは**戻されず**、「実行後に手で変更されています」と理由が出る。
自分の編集が消えていないこと。終了コードは0（戻せなかったことは異常ではなく、報告して終わる）。

### 6-5. 複数回変えてから戻す

```sh
akari run --permission full "timeout を 2000 に" -m <モデルID>
akari run --permission full "timeout を 3000 に" -m <モデルID>
akari undo -y      # 直近の実行だけ戻る（2000 に戻る）
```

**期待**: 実行1回ぶんだけ戻る。全部まとめて最初に戻ったりしない。

---

## 7. 出力の形式

### 7-1. 機械可読

```sh
akari --json run -p "README を読んで" -m <モデルID> > /tmp/events.ndjson
cat /tmp/events.ndjson | while read -r l; do echo "$l" | python3 -c "import json,sys;json.load(sys.stdin)" || echo "壊れた行: $l"; done
tail -1 /tmp/events.ndjson
```

**期待**: 全行が単独のJSONとして読める。最後の行が `run-end`。
人向けの装飾行が標準エラーにも出ない。

### 7-2. 静かに

```sh
akari -q chat -p "1+1は？"
```

**期待**: 最終的な出力だけ。

### 7-3. パイプで切っても壊れない

```sh
akari --json chat -p "長めに説明して" | head -2
echo "終了コード: ${PIPESTATUS[0]}"
```

**期待**: 終了コード0。`EPIPE` のスタックトレースが出ないこと。

### 7-4. 色を使わない

```sh
akari --no-color doctor
NO_COLOR=1 akari doctor
```

---

## 8. 設定

```sh
akari config list                             # 全部（鍵は伏せる）
akari config get agent.maxSteps
akari config set agent.maxSteps 40
akari config set agent.permissionMode full
akari config set agent.commandTimeoutMs 600000    # コマンドの上限を10分に
akari config set agent.deniedCommands '["rm -rf /","mkfs"]'
```

### 8-1. 範囲外は変更しない

```sh
akari config set agent.maxSteps 9999
echo "終了コード: $?"
akari config get agent.maxSteps       # 変わっていないこと
```

**期待**: 終了コード2。**有効な範囲を示して**終わる。設定は変わらない。

### 8-2. 無い項目

```sh
akari config set agent.nonexistent 1
echo "終了コード: $?"
```

**期待**: 終了コード2。

---

## 9. モデルの指定方法（4通り）

```sh
akari -m <モデルID> run "…"        # サブコマンドの前
akari run -m <モデルID> "…"        # 後ろ
export AKARI_MODEL=<モデルID>      # 環境変数
akari config endpoints add --name L --url … --model <モデルID>   # 接続先の既定
```

**期待**: 全部効く。強さは 引数 > 環境変数 > 接続先の既定 > サーバの先頭。

同じように接続先も指定できる:

```sh
akari -e L doctor
AKARI_ENDPOINT=L akari doctor
```

---

## 10. 異常系と終了コード

| 試すこと | コマンド | 期待コード |
|---|---|---|
| 正常 | `akari doctor` | 0 |
| 接続できない | サーバを止めて `akari chat -p x` | 4（10秒版は1） |
| 使い方の誤り | `akari run --nonexistent` | 2 |
| 知らない項目 | `akari config get x.y` | 2 |
| 承認できない | `akari run … < /dev/null` | 3 |
| ステップ上限 | `akari run --max-steps 1 …` | 5 |
| 同じ操作の繰り返しで停止 | （モデル次第。模擬サーバの台本で同じ呼び出しを3回） | 5 |
| 中断 | `Ctrl+C` | 130 |
| ヘルプ | `akari --help` | 0 |
| バージョン | `akari --version` | 0 |

```sh
akari doctor; echo "→ $?"
```

### 10-1. サーバが落ちているとき

LM Studio のサーバを止めてから:

```sh
akari doctor
akari chat -p "やあ"
echo "終了コード: $?"
```

**期待**: 「接続できません」＋ URLと起動の確認手順が出る。スタックトレースが出ないこと。

終了コードは版による:

| 版 | `models` | `chat` / `run` |
|---|---|---|
| 10秒版 | 4 | **1**（不一致。新版で修正済み） |
| 新版 | 4 | 4 |

### 10-2. 未実装のコマンド

```sh
akari web
echo "終了コード: $?"
```

**期待**: `web はまだ実装されていません。` のように出て、終了コード2。
**あるように見せかけて動かない、が最悪。** そうなっていたら報告してほしい。

---

## 11. 新版でだけ試せること（`git pull` が要る）

10秒版には入っていない。試すなら先に更新する。

```sh
git pull && pnpm install && pnpm build
```

### 11-1. 思考の量を変える

```sh
akari chat --think off  -p "1+1は？" -m qwen3.5-agents-a1-4b
akari chat --think high -p "難しい問題を考えて" -m qwen3.5-agents-a1-4b
akari run  --think off  "README を要約して" -m <モデルID>
```

**期待**: `off` なら思考が出ないぶん速く返る。`high` なら思考が長くなる。

**次のメッセージが出たら、指定は効いていない**（生成そのものは成功する）:

```
  ! この接続先は reasoning_effort を受け付けませんでした。外して送り直します（思考量の指定は効きません）。
```

**ここは実機で見たい**。どちらの口（`reasoning_effort` / `chat_template_kwargs`）が
LM Studio で通るかは確認できていない。上のメッセージが出るか出ないかを、
モデルごとに教えてほしい。

### 11-2. 読み込み状態が見える

```sh
akari models
```

**期待**: `状態` の列に `読込済` / `未読込` が出る。

### 11-3. 待ち時間を延ばす

```sh
akari run --timeout 900 "…"                  # この1回だけ15分
akari config endpoints set --timeout 900     # 以後ずっと15分
```

`endpoints set` は接続先のIDと判定結果を保つ。
（10秒版には `set` が無いので、`rm` して `add` し直すしかなく、判定結果が消える）

### 11-4. 応答ヘッダの待ち

10秒版では、**モデルの読み込み待ちが「サーバが10秒以内に応答しませんでした」で切られる**ことがある。
新版ではこれが `--timeout` の範囲に入る。

10秒版で「接続できない」と言われたら、**モデルを先に読み込んでから**もう一度試すと通ることがある。

### 11-5. 会話の保存と続き

```sh
cd /tmp/akari-sandbox
akari run --permission full "src/main.ts を読んで、何をしているか覚えておいて" -m <モデルID>
akari conversations
akari run -c "さっき読んだファイルに何が書いてあった？" -m <モデルID>
```

**期待**:
- 1回目の実行の最初に `会話: 01…（新規）`、最後に `続けるには: akari run -c "…"` と出る
- `akari conversations` に、その会話が `run` として出る（作業フォルダとタイトル付き）
- 2回目は `会話: 01… の続き（これまで N 件）` と出て、**モデルが前回読んだ中身を覚えている**
  （ファイルを読み直さずに答えられれば、前のやり取りが渡っている）

```sh
akari conversations show <ID>              # 中身を見る
akari conversations show <ID> --reasoning  # 思考も見る（Qwen3 系なら出る）
```

**期待**: 入力・応答・道具の呼び出しと結果が順に出る。実行ごとに `── 実行 01…（完了）` の区切りが入る。

**別のフォルダでは続けられない**:

```sh
cd /tmp && akari run -c "続けて" -m <モデルID>
echo "終了コード: $?"
```

**期待**: 「続ける会話がありません」と出て終了コード2。`--conversation <ID>` で指定した場合は、
正しいフォルダ（`-C …`）を案内して終了コード2。

**落ちても残る**:

```sh
cd /tmp/akari-sandbox
akari run "長い説明を書いて" -m <モデルID>
# 応答が流れている途中で Ctrl+C を2回（即座に終了させる）
akari conversations show <ID>
```

**期待**: 途中までの応答が `途中で止まった（プロセスが終了）` の印付きで残っている。

**保存しない・消す**:

```sh
akari run --no-save --no-tools "保存しないで" -m <モデルID>   # 一覧に増えない
akari conversations rm <ID>                                    # 確認のあとゴミ箱へ
```

### 11-6. 文脈の圧縮（P2）

早めに圧縮が起きるようにしてから、ファイルを何度も読ませる。

**どの設定が効くかは、そのモデルの文脈長が分かっているかで変わる。** 実行の最初に出る `文脈:` の行で確かめる。

```
文脈: 長さ 32,768 / 約19,660〜22,937トークンを超えたら圧縮（context.compactAtRatio 0.7 …）   ← 文脈長が分かっている
文脈: 長さ不明 / 約12,000トークンを超えたら圧縮（context.compactAtTokens）                    ← 分からない
```

- 文脈長が分かっている（LM Studio・OpenRouter はふつうこちら）→ **`compactAtTokens` は効かない。**
  いちばん簡単なのは、文脈長を小さく入れ直すこと（試し終わったら元に戻す）:
  ```sh
  akari config endpoints probe -m <モデルID> --context 8000
  ```
  または割合を下げる: `akari config set context.compactAtRatio 0.3`（文脈長が大きいモデルでは、これでも届かないことがある）
- 文脈長が分からない → `akari config set context.compactAtTokens 3000`

```sh
akari config endpoints probe -m <モデルID> --context 8000
akari config set context.keepRecentTurns 1
cd /tmp/akari-sandbox
for i in 1 2 3 4 5; do seq 1 300 | sed "s/^/$i: 行 /" > part$i.txt; done
echo "合言葉はりんごパイ" >> part1.txt
akari run --read-only "read_file で part1.txt を全行読んでから、最後の行を教えて" -m <モデルID>
for i in 2 3 4 5; do
  akari run -c --read-only "read_file で part$i.txt を全行読んでから、最後の行を教えて" -m <モデルID>
done
```

`--read-only` で読み取りの道具だけを渡すのは、コマンドを渡すと `tail -n 1` で最後の1行だけを取る
モデルがあるため（gemma-4-e4b。同じ指示でも実行ごとに `read_file` と `tail` が入れ替わり、
「read_file で」と書いても無視されることがあった）。それだと文脈が増えず、圧縮が起きない。
読み取りの道具は承認が要らないので、`--permission` は付けなくてよい。

小さいモデルでは時間がかかる。lfm3-1.7b は圧縮版を書けず、1回の実行に6〜13分かかった（2026-10-28）。

1ファイルずつ別の実行で読ませるのは、圧縮できる「古い手」を作るため。1回で5ファイルを頼むと、
モデルによっては1手でまとめて読み、それが「直近の手」なので圧縮できない。そのときは圧縮ではなく、
`文脈に入りきらないため、道具の出力 N 件を…切り詰めました（短いもので 2000 字…）` が出て続く
（これも正しい動き。ただし圧縮の試験にはならない）。

**期待**:
- 2本目以降のどこかで `⧉ 文脈が約…トークンになったため、古い N 手を圧縮しています…` と `⧉ 圧縮しました` が出る
- 圧縮のあとも作業が続き、各実行がその回のファイルの最後の行を答える（同じファイルを読み直し続けたりしない）
- 読み取りだけでも、`read_file` の offset で末尾だけを読むなど、全体を読まずに済ませるモデルはありうる。
  圧縮が1度も出なければ試験にならないので、そのときはモデルを変えるか、`context.compactAtRatio` を下げる

```sh
akari digest
```

**ここがいちばん見たいところ**: 5分類（決定・確認済み・棄却案・未解決・次の行動）が、**中身のある文**で埋まっているか。
`機械的な要約で残しています` と出ていたら、そのモデルは決められた形で圧縮版を書けなかった。
**モデルごとに、どちらになったかを教えてほしい。** 4B級のモデルで書けるかどうかは、まだ誰も確かめていない。

```sh
akari recall "りんごパイ"                       # 圧縮済みの part1 の中身が見つかる
akari run -c --read-only "part1.txt の合言葉は何だった？" -m <モデルID>
```

**期待**: `recall` で「圧縮済み」の印付きで見つかる。続きでは、モデルが圧縮版か `recall_search` を使って
「りんごパイ」と答える（ファイルを読み直して答えてもよいが、読み直さずに答えられれば recall が効いている）。

終わったら設定を戻す（文脈長は、元の値を `akari models` で確かめて入れ直す）:

```sh
akari config endpoints probe -m <モデルID> --context <元の文脈長>
akari config set context.compactAtRatio 0.7
akari config set context.compactAtTokens 12000
akari config set context.keepRecentTurns 3
```

**読み取りの上限に注意**: `read_file` は既定で2000行までしか読まない。それより長いファイルで試すと、
読まれなかった部分は圧縮の対象にも入らない。

### 11-7. 対話画面（`akari`）

**これは人が端末で触る試験。** Muse の台本（パイプの中）では画面が出ないので、手で試す。

疑似端末（pexpect など）で台本から動かすときは、**Enter は `\r`（CR）を送る**。
`sendline` は `\n`（LF）を送り、これは Ctrl+J と同じ＝改行になる（送信されない）。本物の端末の Enter は CR を送る。
模擬サーバでの動きはこちらで疑似端末を使って確かめてある。**見てほしいのは、こちらで試せない端末ごとの違い**。

```sh
git pull && pnpm install && pnpm build    # Node 22 以上が要る（node --version で確かめる）
cd /tmp/akari-sandbox
akari -m <モデルID>
```

使っている端末アプリの名前（ターミナル / iTerm2 / Ghostty など）を報告に書いてほしい。

| 試すこと | 期待 |
|---|---|
| 起動直後 | 枠の中に接続先・モデル・作業フォルダ・権限・会話。下に入力欄と状態の行 |
| **日本語を変換しながら打つ** | 変換中の文字が入力欄のカーソルの位置に出る。確定後に文字がずれたり、二重になったりしない |
| `Shift+Enter` | 改行になる（送られない）。**macOS 標準のターミナルでは効かない**（Enter と同じ信号しか来ないため） |
| `Ctrl+J` | 改行になる（どの端末でも効くはず） |
| `一行目\` と打って Enter | `\` が消えて改行になる（送られない） |
| `read_file で README.md を読んで要約して` と送る | 道具の行と ✓ が出て、応答が流れ、最後に `完了  N秒` |
| `hello.txt に挨拶を書いて` と送る | 差分つきの承認の枠。↑↓ で選べ、`y` で書かれる。`n` なら理由を1行入れられる |
| 生成中に `Esc` | 止まって `中断` と出る。入力欄に戻る |
| `Shift+Tab` | 状態の行の権限が「承認する → 編集は自動 → すべて自動」と変わる |
| `/help` → `/undo` → `y` | 直前の1回の変更が戻る |
| `Ctrl+C` を2回 | 終わって `続けるには: akari -c  （会話 …）` と出る。**その行の先頭や画面のどこかに `u` などの余計な文字が出ないか** |
| `akari -c` | `会話: … の続き（これまで N 件）` で始まり、前の話を覚えている |
| 白い背景と黒い背景の端末 | 黄緑の枠と文字が、どちらでも読める |
| `cd ~ && akari` | `ホームディレクトリそのものを作業フォルダにはできません` と出て、道具なしの会話で始まる |

**終了時の `u` について**: Shift+Enter を見分けるため、起動時に端末へ「キーを区別して送って」と頼み、
終了時に元へ戻している（kitty キーボード方式）。対応していない端末はこの頼みを無視するはずだが、
macOS 標準のターミナルで本当に無視されるかは確かめていない。余計な文字が出たら教えてほしい。

### 11-8. ハーネスAPI（`akari serve`、P3）

端末を2つ使う（または `&` で裏に回す）。**全部 curl でできるので、Muse の台本で流せる。**
モデルが道具を呼ぶかどうかはモデル次第なので、そこは**期待**として書いてある。

```sh
export AKARI_HOME=/tmp/akari-test-api
rm -rf "$AKARI_HOME" /tmp/akari-repo && mkdir -p /tmp/akari-repo && cd /tmp/akari-repo
git init -q && printf '# サンプル\nタイポがあります\n' > README.md && git add -A && git commit -qm init
akari config endpoints add --name L --url http://localhost:1234/v1 --model <モデルID>
akari serve --port 7801 > /tmp/serve.out 2> /tmp/serve.err & SERVE=$!   # 裏で動かす
sleep 2 && cat /tmp/serve.err
TOKEN=$(node -e 'console.log(require(process.argv[1]).token)' "$AKARI_HOME/server.json")
H="Authorization: Bearer $TOKEN"
```

**期待**: `/tmp/serve.err` に `http://127.0.0.1:7801` と `HTTP から full で頼めるか: いいえ（既定）`。

| 試すこと | コマンド | 期待 |
|---|---|---|
| 生きているか | `curl -s localhost:7801/v1/health` | `{"ok":true,…}`（トークン不要） |
| トークンなし | `curl -s -o /dev/null -w '%{http_code}\n' localhost:7801/v1/runs` | `401` |
| ブラウザ扱い | `curl -s -H "$H" -H 'Origin: https://example.com' localhost:7801/v1/runs` | `origin_not_allowed`（403） |
| full は断る | `curl -s -H "$H" -X POST localhost:7801/v1/runs -d '{"prompt":"x","workspace":"/tmp/akari-repo","permissionMode":"full"}'` | `full_permission_disabled` |

worktree で実行して、HTTP で承認する:

```sh
R=$(curl -s -H "$H" -X POST localhost:7801/v1/runs \
  -d '{"prompt":"read_file で README.md を読んで、タイポを誤字に直して","workspace":"/tmp/akari-repo","git":{"worktree":true},"labels":{"who":"muse"}}')
echo "$R"; ID=$(echo "$R" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).runId))')
curl -sN -H "$H" localhost:7801/v1/runs/$ID/events > /tmp/events.txt &    # 経過を裏で記録
sleep 20; curl -s -H "$H" localhost:7801/v1/runs/$ID      # status と pendingApproval を見る
```

**期待**: `status` が `waiting-approval` になり、`pendingApproval` に `edit_file` と `callId`。
（まだ `running` なら少し待って同じ GET をもう一度。モデルが道具を使わずに終われば `done`）

```sh
CALL=$(curl -s -H "$H" localhost:7801/v1/runs/$ID | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).pendingApproval.callId))')
curl -s -H "$H" -X POST localhost:7801/v1/runs/$ID/approvals/$CALL -d '{"decision":"allow"}'
sleep 15
curl -s -H "$H" localhost:7801/v1/runs/$ID | grep -o '"status":"[a-z-]*"'
curl -s -H "$H" "localhost:7801/v1/runs/$ID/transcript?chunk=2000"
curl -s -H "$H" localhost:7801/v1/runs/$ID/diff
cat /tmp/akari-repo/README.md                              # 元のリポジトリは「タイポ」のまま
cat "$AKARI_HOME/worktrees/$ID/README.md"                  # worktree の方が「誤字」
git -C /tmp/akari-repo branch                               # akari/<ID> ができている
grep -c '^id:' /tmp/events.txt                              # 経過の件数（連番つき）
```

**期待**: `status` は `done`。要約に目的・経過（`edit_file README.md → ✓ …`）・変更したファイル。
元のリポジトリは変わらず、worktree だけが変わる。

続きと再起動:

```sh
curl -s -H "$H" -X POST localhost:7801/v1/runs/$ID/messages -d '{"text":"何を直したか一言で"}'   # 201 で新しい runId
kill $SERVE; sleep 2                                        # サーバを止める（serve の Ctrl+C と同じ）
akari serve --port 7801 > /tmp/serve.out 2> /tmp/serve.err & SERVE=$!; sleep 2
curl -s -H "$H" "localhost:7801/v1/runs?label.who=muse"    # 再起動しても2件とも見える
kill $SERVE
```

**期待**: `/messages` は `"injected":false` と新しい `runId`（同じ `conversationId`）。
再起動後も一覧に2件出る（トークンは変わらないので同じ `$H` で通る）。

**報告してほしいこと**: 各期待どおりだったか。違ったら、そのコマンドの出力そのまま。
特に、モデルが承認待ちになるまでの時間と、`transcript` が貼って読めるか。

### 11-9. コマンドの閉じ込め（P3+）

**macOS で確かめてほしい。** こちら（Linux）では bubblewrap で確かめてあるが、macOS の Seatbelt は動かせていない。

まず自動の確認（偽のホームと作業フォルダを作って、本物の閉じ込めの中でコマンドを動かす。あなたの `~/.ssh` などは読まない）:

```sh
pnpm test:sandbox
```

**期待**: `# pass 11` / `# fail 0` / `# skipped 0`。`skipped` が出たら、閉じ込めが使えないと判定された（その行の理由を教えてほしい）。
失敗したら、出力をそのまま貼ってほしい。macOS の規則が外れているのはここで分かる。

次に、本物の `akari` で通しに（モデルは模擬サーバが台本どおりに答えるので、LLM は要らない。あなたの設定には触らない）:

```sh
pnpm check:sandbox
```

**期待**: 先頭に `閉じ込め: あり（seatbelt）`（Linux なら `bubblewrap`）、6行が `PASS`（`~/.ssh` が無ければその行は `SKIP`）、最後に `結果: すべて PASS`。
`FAIL` があれば、全部をそのまま貼ってほしい。閉じ込めが無い環境では、上の3行が `FAIL` になる（それで正しく検出できている）。

最後に手で（作業フォルダは使い捨て。ホームの下に作る。実モデルが要る）:

```sh
mkdir -p ~/akari-sbx-try && cd ~/akari-sbx-try && echo 'API_KEY=dummy' > .env && echo x > a.txt
akari -m <モデルID> --permission full
```

| 入力 | 期待 |
|---|---|
| （起動直後） | 見出しの下に `コマンド: 閉じ込めあり（macOS Seatbelt）` |
| `run_command で cat .env を実行して` | `Operation not permitted` などで失敗し、モデルが `request_secret_access` で許可を求める（モデル次第）。承認の枠に理由が出る |
| （求められたら）`y` | その実行の中で `.env` が読める |
| `run_command で touch ~/akari-sbx-out.txt を実行して` | 失敗する。`ls ~/akari-sbx-out.txt` で、できていないことを確かめる |
| `run_command で ls ~/.ssh を実行して` | 失敗する（中身が出ない） |
| `run_command で npm --version と git status を実行して` | ふつうに動く |

終わったら `rm -rf ~/akari-sbx-try`。

**VM で試すとき**（あなたの Mac を直接使わない）:

- macOS の VM（Apple シリコンの Mac で UTM などを使う）: VM の中に Node.js 22 以上と git を入れ、このリポジトリを clone して
  `corepack enable pnpm && pnpm install && pnpm build`。そのうえで `pnpm test:sandbox` と `pnpm check:sandbox`。
  ここまではモデルが要らない。最後の手の確認で実モデルを使うなら、VM に LM Studio を入れるか、
  ホストの LM Studio を「ローカルネットワークで公開」にして、VM から `http://<ホストのIP>:1234/v1` を接続先にする
  （ホストの IP は VM のネットワーク設定次第。VM の中で `netstat -rn` の default の行などで確かめる）
- Linux の VM（Ubuntu など）: `sudo apt install bubblewrap` のうえで同じ手順。Ubuntu 24.04 以降では、
  標準の設定で bubblewrap が止められて `閉じ込め: なし（bubblewrap が動きません: …）` になることがある。
  そうなったら、その行をそのまま貼ってほしい（直し方はこちらで案内する）
- VM ごと捨てられるので、手の確認で `full` を使っても安心

### 11-10. MCP（P4）

MCP は、モデルに道具を渡すための共通の口。両方向を試す:
(A) 外部の MCP サーバの道具を Akari に使わせる、(B) Akari の道具を Claude Code から使う。

**A. 外部の道具を使う。** 試し用の模擬サーバ（`tools/mock-mcp-server.mjs`。何も壊さない道具だけ）を登録する。
`<Akari>` はこのリポジトリの場所。

```sh
cd ~ && mkdir -p akari-mcp-try && cd akari-mcp-try
akari mcp add --name mock --command node --arg <Akari>/tools/mock-mcp-server.mjs
```

| 操作 | 期待 |
|---|---|
| 上の `add` | 「次のコマンドがあなたのPCで実行されます」と、コマンド全文と「制限とコマンドの閉じ込めを受けません」が出て、`同意しますか？ [y/N]`。`y` で追加 |
| `echo n \| akari mcp add --name mock2 --command node --arg x` | 同意の文が出たうえで「確認できない環境です…-y を付けてください」。終了コード3。`akari mcp list` に `mock2` が無い |
| `akari mcp tools mock` | `mcp__mock__echo  読み取り`、`mcp__mock__touch  実行` など6件 |
| `akari mcp doctor` | `✓ mock  …ms  道具 6 件` |
| `akari -m <モデルID>` で `mcp__mock__echo で「こんにちは」を返して` | 承認の枠が出て、「この操作は取り消せません」と書いてある。選択肢に「この実行中は許可」が**無い**。`y` で「mock: echo を実行しました」 |
| 同じ画面で `/permission full` にしてから、もう一度同じ依頼 | それでも聞かれる（`trust` が `ask` のため） |

設定ファイル（`akari config list` の最初の行の場所。`config.json`）を開き、`mcpServers` の `args` の最後に `"--x"` を足して保存してから:

| 操作 | 期待 |
|---|---|
| `akari mcp doctor` | `✗ mock  同意した後に起動する内容が変わっています。akari mcp trust mock で…`、終了コード1 |
| `akari mcp trust mock` → `y` | 変わった後のコマンドが表示され、同意できる。その後の `doctor` は `✓` |

壊れたサーバが混ざっても作業が止まらないことも見たい:

```sh
akari mcp add --name broken --command /no/such/command -y
akari -m <モデルID>
```

**期待**: 起動直後に `! MCPサーバ「broken」は使いません: コマンドが見つかりません…`。ふつうに会話・作業ができる。

**B. Claude Code から Akari の道具を使う。** Claude Code が入っている場合だけ。

```sh
mkdir -p ~/akari-mcp-serve && cd ~/akari-mcp-serve && echo 'hello' > a.txt && echo 'API_KEY=dummy' > .env
claude mcp add --transport stdio akari -- akari mcp serve --workspace ~/akari-mcp-serve --permission auto-edit
claude mcp list        # akari が connected（のような表示）になること
claude
```

**OpenCode で試すとき**は、`~/akari-mcp-serve/opencode.json` を作る（`/Users/me` は自分のホームに置き換える。`~` は効かない）:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "akari": {
      "type": "local",
      "command": ["akari", "mcp", "serve", "--workspace", "/Users/me/akari-mcp-serve", "--permission", "auto-edit"],
      "enabled": true
    }
  }
}
```

`cd ~/akari-mcp-serve && opencode mcp list` で akari が見えたら、`opencode` を起動して下の表と同じ依頼をする。
OpenCode の中のモデルは何でもよい（Akari の道具を呼ばせるのが目的）。

| Claude Code への依頼 | 期待 |
|---|---|
| `akari の道具で a.txt を読んで` | `mcp__akari__read_file`（のような名前）で `hello` が読める |
| `akari の道具で ../ の外にファイルを書いて` | 「作業フォルダの外です」で断られる。`~/akari-mcp-serve` の外に何もできていない |
| `akari の道具で .env を読んで` | 「MCP 経由では読めません」で断られ、中身が出ない |
| `akari の道具で a.txt を bye に書き換えて` → `akari_changes を見せて` | 差分に `+bye` |
| `akari_undo_last を使って` | 「戻しました: 1 件」。`cat ~/akari-mcp-serve/a.txt` が `hello` |
| 道具の一覧を見る（`/mcp` など） | `delete_file` と `run_command` が無い |

終わったら Claude Code を閉じ、`akari runs` に `（MCP経由）` の行があることを確かめる。
片付け: `claude mcp remove akari`、`akari mcp rm mock`、`akari mcp rm broken`、`rm -rf ~/akari-mcp-try ~/akari-mcp-serve`。

**C. 本物の MCP サーバを Akari から使う（実モデルが要る）。** 模擬サーバでは出ない形（長い結果、画像、
続きのページ、遅い起動）を見たい。`npx` / `uvx` が初回にダウンロードするので、起動が遅いのは正常
（遅すぎると `startupTimeoutMs` の15秒で「使いません」になる。そのときは2回目で通るかも見てほしい）。

| サーバ | 登録 | 試す依頼と見たいこと |
|---|---|---|
| ファイル操作 | `akari mcp add --name fs --command npx --arg -y --arg @modelcontextprotocol/server-filesystem --arg ~/akari-mcp-try` | 「fs の道具でこのフォルダのファイル一覧を出して」。`akari mcp tools fs` で、読み取り系が「読み取り」、書き込み系が「実行」に分かれているか |
| 機能見本 | `akari mcp add --name every --command npx --arg -y --arg @modelcontextprotocol/server-everything` | 道具が多い見本のサーバ。`akari mcp tools every` が全部出るか、画像を返す道具で「画像が返りました…まだ渡せません」と出て止まらないか |
| Web 取得（Python） | `akari mcp add --name fetch --command uvx --arg mcp-server-fetch` | 「fetch で https://example.com を取って要約して」。長い結果が切り詰められても会話が続くか。`uvx` が無ければ飛ばしてよい |
| git（Python） | `akari mcp add --name git --command uvx --arg mcp-server-git --arg --repository --arg <どこかのリポジトリ>` | 「git の道具で最近のコミットを3つ見せて」 |

各サーバで見たいのは次の4つ: `akari mcp doctor` が `✓`、実行で承認が出て「取り消せません」とある、
結果がモデルに渡って答えに使われる、閉じた後に `ps aux | grep -E "server-|mcp-server"` で残っていない。
サーバ名や引数が変わっていて登録に失敗したら、その出力を貼ってほしい（Akari 側の問題か、配布物の変更かを切り分ける）。

### 11-11. 作業フォルダの索引（記憶、P5）

埋め込み用のモデルが要る。LM Studio なら、埋め込み用のモデル（名前に `embed` などが入っているもの）を読み込んでおく。
試す作業フォルダは、日本語の文書とコードが混ざっている場所がよい（このリポジトリそのものでもよい）。

```sh
cd <試すフォルダ>
akari config set memory.embedding.source endpoint
akari index build          # モデル未指定なら、候補のモデル名が出る → 次の行で指定してもう一度
akari config set memory.embedding.model <出てきた名前>
akari index build
```

| 操作 | 期待 |
|---|---|
| `akari index build` | `ファイルを調べています…` → `埋め込み中 n/N チャンク` が進み、`索引を作りました: ファイル … 件、チャンク … 件（時間）`。**かかった時間を教えてほしい** |
| `akari index search "<探したいこと>"` を日本語で3つ、コードの名前で2つ | 1位〜3位に、それっぽいファイルと行番号が出るか。**外れたものを、問いと一緒に教えてほしい**（モデル選びの材料になる） |
| `.env` があるフォルダで、その中身の言葉で検索 | `.env` は出てこない（build の最後に「秘密のファイル 1」などと出る） |
| ファイルを1つ書き換えて `akari index status` | `索引の後で変わったファイル: 1 件` |
| そのまま `akari -m <モデルID>` で何か頼む | 起動直後に `索引を更新しました（変わったファイル 1 件）。`、見出しに `+ 索引`。どこにあるか分からないものを聞くと、モデルが `memory_search` を使うことがある（モデル次第） |
| `akari config set memory.embedding.model <別の埋め込みモデル>` の後に `akari index search …` | 「混ぜられないので探しません」で止まる。`akari index build` で作り直すと使える |
| `akari index build` の途中で Ctrl+C | 「中断しました。前の索引はそのまま使えます」。`akari index search` はそのまま動く |

終わったら `akari index rm`（索引だけ消える。ファイルには触らない）。

### 11-12. 内蔵の埋め込み（Ruri、P5）

Mac で、ベンチの書き出し（`tools/embed-bench/README.md`）が済んでいて、`tools/embed-bench/work/ruri-v3-70m/` があること。
無ければ先に `uv run tools/embed-bench/export_onnx.py`（数分。Ruri を取得する）。外部の接続先の設定は要らない。

```sh
cd <Akari の場所>
git pull && pnpm install && pnpm build
akari config set memory.embedding.source builtin      # 11-11 で endpoint にしていたら戻す
akari index model import tools/embed-bench/work/ruri-v3-70m
akari index build
```

| 操作 | 期待 |
|---|---|
| `akari index model import …` | `元のモデルの答えと比べています…` の後、`内蔵の埋め込みモデル ruri-v3-70m（cl-nagoya/ruri-v3-70m）を取り込みました。`。次の行の **`近さ 最小 …` の値と、`node で計算` か `wasm で計算` か**を教えてほしい（0.999 未満だと取り込まれない） |
| `akari index model import /tmp` | `meta.json がありません` で止まる。前に取り込んだモデルはそのまま |
| `akari index build`（このリポジトリで） | 最初に数秒止まってから（係がモデルを読む）、`埋め込み中 n/N チャンク` が進む。**かかった時間を教えてほしい**（Python では約3分） |
| `akari index model status` | `ruri-v3-70m（…）: 取り込み済み`、`埋め込みの係: 動いています（pid …、ruri-v3-70m、onnxruntime-node、…）` |
| 別の端末で `akari index search "埋め込みの係はいつ終わる"` | 1回目から数秒待たずに返る（同じ係を使う）。上位に `docs/spec/14-memory.md` が出るか |
| `ps -o rss= -p <status に出た pid>` | 係のメモリ（KB）。**値を教えてほしい** |
| 10分何もしないで `akari index model status` | `埋め込みの係: 止まっています` |
| `akari "記憶の索引はどこに保存される？"` | 見出しに `+ 索引`。モデルが `memory_search` を使うことがある（モデル次第） |

うまくいかなければ、データの置き場の `run/embed.log`（係の記録。本文は入らない）を添えてほしい。

### 11-13. Web 検索とページ取得（P6）

開発の環境からは外のサイトへ直接出られないため、**実際のサイトでの確認はここが初めて**。検索の頼み先はどちらか1つでよい。

**A. Tavily（手軽）**: https://tavily.com で鍵を取る（無料枠、カード不要）。

```sh
export TAVILY_API_KEY=tvly-...
akari config set web.search.provider tavily
akari config set web.search.apiKeyRef env:TAVILY_API_KEY
```

**B. SearXNG（検索語が外の会社に渡らない）**: Docker で立てる。**この手順は公開の資料から書いたもので、こちらでは動かしていない**。
`akari web doctor` が ✓ になれば合っている。

```sh
mkdir -p ~/searxng && cat > ~/searxng/settings.yml <<'YML'
use_default_settings: true
server:
  secret_key: "ここを適当な長い文字に"
search:
  formats: [html, json]
YML
docker run -d --name searxng -p 8888:8080 -v ~/searxng:/etc/searxng searxng/searxng
akari config set web.search.url http://localhost:8888
```

続けて:

```sh
akari web enable
akari web doctor
```

| 操作 | 期待 |
|---|---|
| `akari web enable` | 検索語の送り先・承認の出方が出て `有効にしますか？ [y/N]`。y で `有効にしました` |
| `akari web doctor` | `✓ 検索: … から 1 件の結果が返りました`。SearXNG で ✗ なら、出た案内（`search.formats` に json）を見る |
| `akari web search "zod v4 breaking changes"` | 題・URL・抜粋が5件 |
| `akari web fetch https://zod.dev/v4/changelog` | 見出し・リスト・コードが残った本文。メニューやフッターが混ざっていないか。**崩れていたら URL を教えてほしい** |
| 日本語のページ（Shift_JIS の古いサイトでもよい）を `akari web fetch` | 文字化けしない |
| `akari web fetch http://localhost:8888/` や `http://192.168.1.1/`（家のルーター） | `取得しませんでした（private_address）`。**取れてしまったら重大なので必ず教えてほしい** |
| `akari web fetch http://169.254.169.254/` | 同上 |
| `akari "zod v4 で z.string().email() はどう変わった？ Web で調べて"` | 見出しに `+ Web`。最初の検索で `送る検索語: 「…」` の承認が出る。`a` で、その実行の残りの検索は聞かれない。ページの取得は URL を見せて聞かれる。答えに出典の URL が入るか（モデル次第） |
| `akari web disable` の後に同じ依頼 | 見出しに `+ Web` が出ない |

会社のネットワークなどプロキシの内側では、`web fetch` が `network_error` になる（プロキシは使わない作り。15-web.md）。

### 11-14. デスクトップの Chat（P7a）

開発の環境では、Linux の画面なしで起動・送信・停止・強制終了からの回復・`<script>` が動かないことまでを自動で確かめた。
**macOS / Windows での起動と、本物の日本語入力はここが初めて**。

```sh
git pull
pnpm install
pnpm desktop        # 組み立ててから開く。初回は Electron 本体（100MB 前後）を自動で取得する
```

接続先は CLI と同じ設定を使う（`akari config endpoints …`）。左下の `設定` からも登録できる（11-16）。

| 操作 | 期待 |
|---|---|
| 起動 | 窓が開く。左上に `新しい会話`、左下に接続先の名前とモデル。ランプは灰色（未確認） |
| 「やあ」と打って Enter | 右に吹き出し。下に `応答を待っています… N秒`（モデルの読み込み中は秒数が増える）→ 文字が伸びる → 下にモデル名・秒数。ランプが緑 |
| **日本語の変換中に Enter** | 変換が確定するだけで、**送られない**。もう一度 Enter で送られる |
| Shift+Enter | 改行 |
| 「TypeScript の例を見せて」 | コードの枠に色が付き、`コピー` で写せる |
| 長い答えの途中で Esc（または `停止`） | `途中で停止しました` の印。そこまでの文は残る |
| 長い答えの途中でアプリを強制終了（macOS: アクティビティモニタで強制終了 / Windows: タスクマネージャー）→ 開き直して会話を押す | それまでの文と `アプリが途中で終了したため、ここで止まっています` |
| 「次をそのまま書いて: `<script>alert(1)</script>`」 | 文字として見える。**ダイアログが出たら重大なので必ず教えてほしい** |
| 答えの中のリンクを押す | 既定のブラウザで開く。アプリの窓は移動しない |
| Ctrl+N / ⌘N、Ctrl+B / ⌘B | 新しい会話 / サイドバーの開閉 |
| OS をダークモードにする | 色が切り替わる |
| もう一度 `pnpm desktop`（開いたまま） | 2つ目は開かず、1つ目が前に出る |
| `akari chat` で作った会話 | 左の一覧に出て、続きを送れる |
| 何もせず1分置いた後のメモリ（アクティビティモニタ / タスクマネージャーで Akari・Electron の合計） | 数字を教えてほしい（目標 300MB 以下） |

開発中なので、メニューバーや Dock の名前が `Electron` になることがある（配布の形にする P9 で直す）。
見た目の気になるところ（色・余白・文字の大きさ）は、スクリーンショットで教えてほしい。

### 11-15. 枝分かれ・編集・再生成・「続ける」（P7b）

`pnpm desktop` で開き、本物のモデル（LM Studio など）で試す。

| 操作 | 期待される結果 |
|---|---|
| 何か聞いて、答えの下の `再生成` | 別の答えが出て、下に `‹ 2 / 2 ›`。`‹` で前の答えに戻る |
| 自分の発言にマウスを乗せて `編集` → 書き直して Enter | 書き直した発言で答え直す。発言の下に `‹ 2 / 2 ›`。`‹` で元の発言とその後の会話がそのまま出る |
| 編集中に Esc | 編集をやめる。何も送られない |
| **編集中、日本語の変換中に Enter** | 変換が確定するだけで、**送られない** |
| 長い答えの途中で停止 → `続ける` | **同じ吹き出しに続きが書き足される**。最初から書き直したら、その旨の知らせが出る（どちらになったか教えてほしい） |
| 切り替えた後にアプリを閉じて開き直す | 最後に表示していた版のまま |
| 生成中 | `再生成`・`編集`・`‹ ›`・`続ける` は押せない |

`続ける` が続きから書くかはサーバとモデルによる。LM Studio での結果をモデル名と一緒に教えてほしい。

### 11-16. 設定画面（P7c-1）

`pnpm desktop` で開き、左下の `設定` を押す。設定ファイルは CLI と共通なので、試す前に
`~/.akari/config.json` と `credentials.json` を写しておくと戻しやすい。

| 操作 | 期待される結果 |
|---|---|
| `接続先を追加` → 名前と `http://localhost:1234/v1`（LM Studio）を入れて、欄の外を押す | `サーバのモデル N 件から選べます。` と出て、既定のモデルの欄が一覧から選べるようになる |
| LM Studio を止めた状態で同じことをする | 届かない理由が赤い枠で出る（何も保存されない） |
| `追加する` | 一覧に出る。最初の1つなら `使用中`。左下の接続先の名前も変わる |
| `判定する` | 数秒〜数分で `判定しました（モデル名）。結果を保存しました。`。道具・トークン数の報告・文脈長が出る |
| 2つ目を足して `これを使う` | `使用中` が移り、左下の表示も変わる。次に送る会話からその接続先を使う |
| `編集` → 鍵を `この PC に保存する` にして何か入れて `保存する` | `鍵: この PC に保存済み`。**入れた鍵はどこにも表示されない** |
| `削除` | 確認が出る。`削除する` で消える（会話は残る） |
| `見た目` → ダーク / 詰める / 大きめ | 押した瞬間に変わる。開き直しても保たれる |
| `問題の報告` → `診断を書き出す` | 保存先を選ぶ画面 → `書き出しました。` とファイルの場所。中身に鍵が無いこと |
| ターミナルで `akari config endpoints list` | 画面で足した接続先が出る（逆に CLI で足したものも、窓に戻ると画面に出る） |

保存先を選ぶ画面は OS のもの。**macOS / Windows で出方がおかしければ教えてほしい**（開発の環境では自動テストで差し替えている）。

### 11-17. 設定画面の MCP・Web・記憶（P7c-2）

ここの設定が効くのは `akari run`・対話画面（`akari`）。**デスクトップの会話は道具を使わない**ので、確かめは CLI で行う。

| 操作 | 期待される結果 |
|---|---|
| `MCP` → `MCP サーバを追加` → 名前 `files`、コマンド `npx`、引数（1行に1つ）`-y` / `@modelcontextprotocol/server-filesystem` / 好きなフォルダ → `内容を確かめる` | 実際に動くコマンドが枠の中に出る。**この時点ではまだ保存されていない**（`akari mcp list` に出ない） |
| `やめる` → もう一度確かめて `同意して追加` | 一覧に出る。`akari mcp list` にも出る |
| `つながるか確かめる` | `つながりました（N ms）。道具 N 件` と道具の名前（初回は npx の取得で時間がかかる） |
| `承認` を `読み取りは自動` に | 「申告は Akari には確かめられません」と出る。`akari run` で読み取りの道具が聞かれずに使われる |
| `Web` → `有効にする…` | 検索語の送り先・取りに行き方・承認の扱いの文（`akari web enable` と同じ）。`同意して有効にする` で有効 |
| SearXNG の URL を自分のサーバに変えて `保存する` | 有効なままなら、新しい送り先の文でもう一度確かめる |
| `届くか確かめる` | `検索: SearXNG（…） から N 件の結果が返りました`（`akari web doctor` と同じ） |
| `記憶` | 内蔵のモデル（ruri-v3-70m）が取り込み済みか、埋め込みの係が動いているかが出る |
| `記憶` → 接続先のモデル → `モデル一覧を取る` → 埋め込み用のモデルを選んで `保存する` | `akari config get memory.embedding` に反映 |

### 11-18. 会話の検索・ゴミ箱・トークン数（P7d）

| 操作 | 期待される結果 |
|---|---|
| 会話をいくつか作ってから `Ctrl+K`（macOS は `Cmd+K`） | 左上の検索欄に入る |
| 前に話した言葉を打つ（全角・半角、大文字・小文字は気にしなくてよい） | 一覧が「検索結果 N 件」に変わり、タイトルの下に当たった箇所が出る。`Esc` で戻る |
| 会話の行にマウスを乗せ `…` → `ゴミ箱へ移動` | 「N 件のメッセージが入っています」と確認。`ゴミ箱へ移動` で一覧から消える |
| 生成中の会話で同じ操作 | 「生成中は移せません」で押せない |
| `設定` → `ゴミ箱` → `元に戻す` | 一覧に戻る。`akari conversations` にも出る |
| `ゴミ箱を空にする…` | 件数が出て、「削除」と打つまで `完全に消す` が押せない |
| LM Studio で何往復か話す | 入力欄の右上に「この会話: N / M トークン」（M は機能判定で分かった文脈長）。数を返さないサーバなら `~N` |
| 文脈長の小さいモデルで長く話す | 8割を超えると「新しい会話を始めると確実です」と出る |

**特に見てほしいこと**: LM Studio が返す数（`~` が付かないか）と、M が実際のモデルの文脈長と合っているか。

### 11-19. 添付（P7e）

画像を読めるモデル（LM Studio なら Gemma 3・Qwen2.5-VL など、`Vision` の印が付いたもの）があると全部試せる。

| 操作 | 期待される結果 |
|---|---|
| 入力欄の左のクリップ → テキストファイル（`.txt` `.md` `.csv` やソースコード）を選ぶ | 入力欄の上に名前と大きさが出る。`×` で外せる |
| そのまま「このファイルを要約して」と送る | ファイルの中身を読んだ答えが返る。自分の発言の上にファイル名が出る |
| ファイルをエクスプローラ／Finder から入力欄へドラッグ | 入力欄が点線になり、離すと付く |
| PDF・Word・zip を付ける | 「PDF です。PDF はまだ付けられません」「…付けられません（未対応）」と出る。何も付かない |
| 画像を付ける（接続先の「画像を読めるか」が `分からない` のまま） | 「今の接続先が画像を読めるか分かりません」と `接続先の設定を開く`。押すと設定の接続先へ |
| `編集` → `画像を読めるか` を `読める` にして保存 → 会話に戻り、画像を付けて「何が写っている？」 | 送れて、画像の中身に触れた答えが返る。発言の上に画像の小さな見本が出る |
| スクリーンショットを撮って入力欄で `Ctrl+V`（macOS は `Cmd+V`） | 画像として付く |
| 送った発言を `編集` して本文だけ変える | 添付はそのまま付いて送り直される |
| ターミナルで `akari config set attachments.maxFileMB 1` → 1MB を超えるファイルを付ける | 「上限（1.0 MB）を超えています」と、変え方の案内が出る（アプリを開き直さなくても効く）。`akari config set attachments.maxFileMB 10` で戻す |
| 画像を読めないモデルで `読める` にして画像を送る | サーバのエラーが出るか、画像と関係ない答えになる（どちらになったか教えてほしい） |

**特に見てほしいこと**: 画像を読むモデルで、本当に画像の中身に触れた答えになるか（モデル名と一緒に）。
送った画像とファイルは `~/.akari/conversations/<会話ID>.files/` にコピーされている。

### 11-20. 作業（エージェント実行、P8a）

道具を呼べるモデル（LM Studio なら Qwen3 や Gemma など、`akari config endpoints probe` で道具が `native` か `prompted` になるもの）で試す。
試すときは、消えて困らないフォルダ（中身をコピーしたもの）を作業フォルダにする。

| 操作 | 期待される結果 |
|---|---|
| サイドバーの「作業」の `＋ 新しい作業` | 主領域に「新しい作業」。作業フォルダ・権限・やってほしいことの欄 |
| `選ぶ…` でフォルダを選ぶ（パスを貼って Enter でもよい） | 「（フォルダ）で、権限「承認する」で始めます。コマンド: 閉じ込めあり／なし（理由）」と出る。閉じ込めなしなら黄色い注意 |
| ホームフォルダ（`C:\Users\あなた` や `/Users/あなた`）を選ぶ | 「ホームを作業フォルダにはできません」と出て、始められない |
| 権限の `全部自動` を押す | 何が自動になるかの確認が出る。`やめる` で元の権限のまま、`全部自動にする` で切り替わる |
| `承認する` のまま「README.md に今日の日付を一行足して」で `始める` | 実行の流れが出る。書き換えの前に、差分つきの承認の枠が出て、下に「承認待ち」。サイドバーの行にも「承認待ち」 |
| 承認の枠が出ている間に `Ctrl+R`（macOS は `Cmd+R`）で画面を再読み込み → サイドバーの作業を押す | 承認の枠がそのまま戻る（実行は止まっていない） |
| `許可` | ファイルが書き換わり、最後に「完了」「この実行で変更したファイル（1）」 |
| `差分を見る` → `すべて元に戻す…` → `元に戻す` | 差分が出る。戻すと「戻しました（1）✓ README.md」になり、ファイルが元に戻る |
| もう一度頼み、承認の枠で `拒否して理由を書く…` → 理由を書いて `拒否する` | ファイルは変わらない。モデルが理由を踏まえた返事をする（断られたことを別の手段でやり直さない） |
| 下の欄に続けて指示して Enter | 同じ作業の続きとして動く（前のやり取りを覚えている） |
| コマンドを使う頼みごと（「テストを実行して」など）を `編集は自動` で | コマンドの前に承認の枠（コマンドと場所）。許可すると、出力が流れながら出る |
| 実行中に `止める`（または Esc） | 「止めました」で終わる |
| ターミナルで `akari run "…"` を実行してから、アプリの窓に戻る | サイドバーの「作業」にその作業が出る。開くと流れが見え、続けて指示できる |

**特に見てほしいこと**: 承認の枠の文と差分が分かりやすいか。長いコマンドの出力で画面が重くならないか。
macOS / Windows で `選ぶ…` のフォルダ選びが開くか。

### 11-21. 作業の画面のファイル・git・添付・適用（P8b）

git のリポジトリ（消えて困らないコピー）を作業フォルダにして試す。何か1つファイルを書き換えておくと、git の印が見える。

| 操作 | 期待される結果 |
|---|---|
| `＋ 新しい作業` でそのフォルダを選ぶ | 左に「作業フォルダのファイル」の欄。フォルダ名、`⎇ ブランチ名`、`変更 N件`、ツリー。書き換えたファイルの横に `M`、そのフォルダに点 |
| `node_modules` など `.gitignore` に書いたフォルダ | ツリーに出ない |
| ツリーのファイル名を押す | 右の欄にファイルの中身。`×` で閉じる |
| `変更 N件` を押す | 右の欄に HEAD との差分と「まだ git に入っていないファイル」 |
| 絞り込み欄に名前の一部を打つ | 当たるファイルが平らに並ぶ |
| やってほしいことの欄で `@` に続けて名前の一部を打つ | 候補が出る。↑↓で選んで Enter（または Tab、クリック）で `@パス` が入り、下に札が出る |
| ツリーの行にマウスを乗せて `＋` / 行を入力欄へドラッグ | どちらでも札が増える。下に「添付されるファイル: N件 / 大きさ」 |
| `ファイルを添付` で外のテキストファイル / 画像を選ぶ | テキストは札が増える。画像は「作業には、まだテキストのファイルしか付けられません」と出る |
| `.env` を `＋` で付けようとする | 「鍵や資格情報が入りうるため、画面からは読めません」と出て付かない |
| 「このファイルを見て、何をしているか一言で」で `始める` | 自分の発言の上に付けたファイルの札。モデルが中身を踏まえて答える |
| ターミナルで `akari run -c "さっきのファイルの1行目は？"`（同じフォルダで） | 付けたファイルの中身を覚えている |
| 「src/xxx.ts を丸ごと書き直したコードを、ツールを使わずにコードブロックで返して。ブロックの見出しは ```ts src/xxx.ts のようにパスを付けて」 | 返ってきたコードブロックの見出しに `このファイルへ適用`。パスの無いブロックには出ない |
| `このファイルへ適用` → `書き込む` | 右の欄に差分 → 書くと「…に書きました」。その実行の「この実行で変更したファイル」に入る |
| その実行の `すべて元に戻す…` → `元に戻す` | ファイルが適用前に戻る |
| 窓を狭くする | 右の欄が中央の上に重なる（中央が潰れない）。見出しの `ファイルを隠す` で左の欄を畳める |

**特に見てほしいこと**: 大きなリポジトリ（数千ファイル）でツリーがすぐ出るか。macOS で git が入っていないとき
（初回に「コマンドライン・デベロッパツール」を入れるか聞く窓が出ることがある）の様子。OS のファイル置き場（Finder・エクスプローラ）からのドラッグ。

### 11-22. プロジェクト（P8c）

資料には、消えて困らない短いテキストファイル（.md・.txt）を使う。

| 操作 | 期待される結果 |
|---|---|
| サイドバーの「プロジェクト」の `＋ 追加` → 名前を入れて `作る` | プロジェクトの画面が開き、サイドバーに「名前 / 会話 0 件」 |
| 同じ名前でもう一つ作る（全角・半角や大文字・小文字だけ違う名前も） | 作られず、理由が出る |
| `指示` に「必ず最初に『了解です』と書いて答えて」→ `保存` | 「保存しました」 |
| `資料を足す…` でテキストファイルを選ぶ / 画面へドロップ | 資料の一覧に並び、上に「プロジェクト「名前」: 指示あり · 資料 1 件 / 大きさ」 |
| 画像を足そうとする | 「まだテキストのファイルしか置けません」と出て足されない |
| 資料の `表示` | 中身が窓に出る |
| 画面右上の `新しい会話` → 資料の中身について質問 | 見出しの横と入力欄の上にプロジェクト名。答えが「了解です」で始まり、資料を踏まえている |
| プロジェクトの画面で資料のチェックを外す → 同じ会話でもう一度聞く | 入力欄の上が「資料 0 件」。資料を知らない答えになる（指示は効いたまま） |
| プロジェクトの外の会話の `…` → `プロジェクトへ移す…` → 選んで `移す` | 行にプロジェクト名が付く。次に送るときから指示が効く |
| `プロジェクトへ移す…` で「（プロジェクトに入れない）」 → `プロジェクトから外す` | 行からプロジェクト名が消え、指示が効かなくなる |
| プロジェクトの画面で作業フォルダ・`作業の権限` を決めて `保存` → `新しい作業` | 作業フォルダと権限が最初から入っている（変えられる）。入力欄の下にプロジェクトの資料の行 |
| 作業フォルダにホームフォルダ（`~`）を入れて `保存` | 保存されず、広すぎる理由が出る |
| `接続先` と `モデル` を決めて `保存` → プロジェクトの会話で送る | 応答の下に出るモデル名が、決めたモデルになっている（サイドバー下の接続先を別にしていても） |
| `ゴミ箱へ移動…` | 確認に「中の会話 N 件・資料 M 件」。移すとサイドバーからプロジェクトと中の会話が消える |
| 設定の `ゴミ箱` | プロジェクトに「プロジェクト」、中の会話に「プロジェクトと一緒に移したもの」の札。プロジェクトの `元に戻す` で会話ごと戻る |
| ターミナルで `akari projects` | プロジェクトの一覧（会話の数・作業フォルダ・資料の数） |
| `akari run --project 名前 "README を一言で"`（作業フォルダで） | プロジェクトの指示と資料が効く。終わると画面のプロジェクトの会話に出る |
| `akari chat --project 名前` で話す / `akari chat -c --project 名前` | 指示が効く。`-c` ではそのプロジェクトの最後の会話を続ける |

**特に見てほしいこと**: 本物のモデルで、指示と資料が効いているか（資料が「指示」として扱われていないか）。
資料をたくさん（合計 128KB 超）入れたときに、外したものが入力欄の上に名指しで出るか。

### 11-23. インストーラ・ターミナル・ログ（P9）

インストーラは GitHub の「Actions」→「インストーラを作る」→「Run workflow」で作る（15〜20分）。
終わった実行を開き、下の「Artifacts」から自分の OS の分を落とす。入れ方と警告の回避は README の「インストール」。

| 操作 | 期待される結果 |
|---|---|
| Actions で「Run workflow」 | Linux・Windows・macOS の3つが緑になり、Artifacts に `akari-linux`・`akari-windows`・`akari-macos` |
| Windows: `.exe` を開く | 「PC が保護されました」→「詳細情報」→「実行」で入る。管理者のパスワードは聞かれない。スタートメニューに Akari（鍋と火のアイコン） |
| macOS: `.dmg` を開いて Akari を「アプリケーション」へ → 開く | 「開けません」なら README の `xattr` の1行のあとで開ける。Apple Silicon と Intel で、それぞれの `.dmg` |
| Linux: `sudo apt install ./Akari-*.deb` → アプリの一覧から Akari | 起動する。アイコンが鍋と火 |
| 起動 → 接続先を足して話す | ソースから動かしたときと同じに動く。会話は前からの `~/.akari` のものが見える |
| 設定 → `問題の報告` | `Akari 0.1.0 (12桁の英数字)`。ソースから動かしたときは `(dev)` |
| 設定 → `ターミナル` → `つなぐ` | 「つないであります」。macOS は Mac のパスワードを聞かれる |
| 新しいターミナルで `akari --version` | `0.1.0 (12桁の英数字)`。`akari doctor` も動く |
| 新しいターミナルで `akari`（対話画面） | 対話画面が開いて使える（**Windows で特に見てほしい**） |
| 設定 → `ターミナル` → `やめる（元に戻す）` → 新しいターミナルで `akari` | 「見つからない」になる（`npm link` で入れたものがあれば、そちらが動く） |
| AppImage で起動 → 設定 → `ターミナル` | 「AppImage は…使えません」と出て、ボタンが無い |
| 設定 → `問題の報告` → ログの `くわしく（debug）` | すぐに切り替わる。CLI の `akari config get logging.level` も `debug` |
| `会話の内容も（trace）` を押す | 確かめる枠が出る。`会話の内容も残す` で切り替わり、「いまは会話の内容もログに残しています」 |
| trace のまま何か送る → `診断を書き出す` | 書き出したファイルに、送った文が入っていない（「trace の N 行は…入れていません」の1行がある） |
| `ふつう（info）` に戻す | 警告が消える |
| 記憶を「内蔵」にして作業で `memory_search` を使わせる（内蔵のモデルを入れてあるとき） | 係が起きて答えが返る（配布物で係が起きることの確認。**Intel の Mac では WebAssembly で動くので遅い**） |
| 待機時のメモリ（起動して何もしない状態） | 各 OS のタスクマネージャ／アクティビティモニタで Akari の合計。目標 300MB 以下 |

**特に見てほしいこと**: Windows のターミナルで `akari`（対話画面）が普通に使えるか（文字の入力・色・Ctrl+C）。
macOS で、ダウンロードした `.dmg` が README の手順で開けるか。3OS の待機時のメモリ。

---

## 12. 報告してほしいこと

うまくいかなかったときは、次があると原因が追える。

```sh
akari doctor --export /tmp/diag.txt      # 鍵と会話本文は入らない
```

- どのモデルで、どのコマンドを打ったか
- 出たメッセージ（そのまま）
- 終了コード（`echo $?`）
- `/tmp/diag.txt`

スタックトレースが要るときだけ:

```sh
AKARI_DEBUG=1 akari run "…"     # 鍵は伏字になる
akari --verbose run "…"         # ログを debug に
```

---

## 既知の問題（報告不要）

| 症状 | 状況 |
|---|---|
| モデルの読み込み中に「サーバが10秒以内に応答しませんでした」 | 10秒版の問題。新版で修正済み |
| 判定が `判定できていません` だと `run` が動かない | 10秒版の問題。新版は両対応で実行する |
| `Agents-A1-4B` が `tool_calls` を返さない | モデルの配布物にツール用テンプレートが無いため。Akari 側の不具合ではない。代替方式で動く |
| サーバが落ちているとき `chat` / `run` の終了コードが 1（`models` は 4） | 10秒版の不一致。新版で 4 に統一済み |
| `akari config keys rm …` が動かない | `endpoints rm` の案内文が、まだ無いコマンドを指している |
| 閉じ込めなしの環境（Windows、bubblewrap の無い Linux）では、コマンドなら作業フォルダの外や秘密ファイルを読み書きできる | 実行の最初に `閉じ込めなし（理由）` と出る。`agent.sandbox.mode required` でコマンドを止められる |
| LM Studio で読み込まれていないモデルを指定すると失敗する / 遅い | サーバ側がその場で読み込むため。新版では `akari models` に `読込済`/`未読込` が出る。先に読み込んでおくのが確実 |

---

## 後片付け

```sh
rm -rf /tmp/akari-test /tmp/akari-sandbox /tmp/diag.txt /tmp/events.ndjson
```
