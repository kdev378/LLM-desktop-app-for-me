# 04 — Chat 機能

## 目的

保存される、枝分かれできる、途中で止められる会話。日常の入口になる画面。

## メッセージの型

```ts
type Message = {
  id: string;                 // ULID。時刻順に並ぶ
  parentId: string | null;    // 枝構造。null は会話の先頭
  role: "user" | "assistant" | "tool";   // system は保存しない（毎回作り直す）
  content: ContentPart[];
  reasoning?: string;         // 思考出力を返すモデル用。本文と混ぜない。保存する。モデルへ送り返すのは、接続先が求めたときだけ（02-provider.md「履歴の思考」）
  toolCalls?: ToolCallRecord[]; // role:"assistant" のとき
  // role:"tool" のとき
  toolCallId?: string;
  toolName?: string;
  ok?: boolean;
  origin?: "native" | "prompted";  // どの方式で呼ばれたか。送るときはこの形で再現する
  meta: {
    createdAt: string;        // ISO8601
    runId?: string;           // どの実行で作られたか（akari runs の ID）
    step?: number;
    model?: string;
    endpointId?: string;
    usage?: { prompt: number; completion: number; total: number };  // 不明なら省略。推定値を入れない
    finishReason?: FinishReason;
    error?: ProviderError;    // 失敗した応答も消さずに残す
    durationMs?: number;
    source?: "akari";         // Akari がモデルへ伝えた文（形式の誤りの指摘など）。利用者の発言ではない
    synthetic?: "aborted" | "dropped";  // 実行されなかった呼び出しに Akari が付けた結果
    interrupted?: "process-exit";       // プロセスが落ちて途中で止まった応答
  };
};

type ToolCallRecord = {
  id: string;
  name: string;
  argumentsRaw: string;       // モデルが出したそのまま
  origin: "native" | "prompted";
};

type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; dataRef: string; name: string; bytes: number }
  | { type: "file"; name: string; mimeType: string; dataRef: string; bytes: number;
      textExcerpt: string; truncated: boolean };
// dataRef と送り方の規則は 07-data.md「添付」（2026-12-23 に name・bytes・truncated を足して決めた）
```

## 枝（分岐）

会話は列ではなく**木**として保存し、「今表示している道筋」を別に持つ。

保存は見出し（`<id>.json`）とメッセージ（`<id>.messages.jsonl`、1行1件の追記のみ）に分ける。
理由と書き込みの規則は `07-data.md`。

```ts
// <id>.json
type ConversationHeader = {
  schemaVersion: 1;
  id: string;
  kind: "chat" | "agent";     // akari chat か、akari run（エージェント実行）か
  title: string;              // 自動生成 or 手動
  titleSource: "auto" | "manual";
  workspace: string | null;   // エージェント実行の作業フォルダ（実体パス）。chat は null
  projectId: string | null;
  activeLeafId: string | null;         // 現在の末端。ここから親を辿ったものが表示される
  messageCount: number;                // 一覧の表示用。正本はメッセージのファイル
  settings: ConversationSettings;      // endpoint/model/params/systemPrompt の上書き
  runs: RunSummary[];                  // この会話で行った実行
  compactions: Compaction[];           // 文脈の圧縮の記録（16-context.md）
  createdAt: string; updatedAt: string;
};

type RunSummary = {
  runId: string;
  startedAt: string;
  endedAt?: string;
  /** 終わり方。成功した実行だけを数えたい用途（将来のスキル化など）のために残す。 */
  reason?: "done" | "aborted" | "max-steps" | "error" | "denied" | "loop" | "context-full" | "truncated" | "interrupted";
  model: string;
  endpointId: string;
};
// <id>.messages.jsonl … Message を1行1件
```

知らない項目は、見出しでもメッセージでも消さずに残す。

- 利用者が過去の発言を**編集**すると、同じ `parentId` を持つ新しいメッセージを作り、
  `activeLeafId` をそちらへ移す。**古い枝は消さない。**
- 応答の**再生成**も同様に、同じ `parentId` の兄弟として追加する。
- 分岐がある位置には `< 2 / 3 >` の切替を出す。切り替えると `activeLeafId` がその枝の末端へ移る。
  末端は、選んだ版から各段で**いちばん新しく作られた子**を辿った先（P7b、2026-12-22）。
- 編集できるのは利用者の発言だけ。モデルの応答を手で書き換える操作は作らない（P7b）。
- 生成中の会話では、編集・再生成・切り替え・「続ける」を押せない（1つの会話で走る生成は1つ）。
- 「削除」は木からの削除であり、子孫ごと消える。実行前に「N件のメッセージが消えます」と示す。

理由: ローカルLLMは同じ入力でも結果が揺れる。良かった応答を消さずに試し直せることが要る。

## 送信の流れ

1. 入力欄の内容と添付から `user` メッセージを作り、即座に画面へ出す（保存もこの時点で行う）。
2. `activeLeafId` から根へ辿り、逆順にして API 用の `messages` を作る。
   先頭にシステムプロンプト（会話 > プロジェクト > 全体 の優先順位で1つに解決したもの）を置く。
   組み立ての規則:
   - 思考出力（`reasoning`）は送らない
   - `origin: "prompted"` の道具の結果は、利用者メッセージ（`[akari-tool-result]`）として送る。
     `native` は `role: "tool"` として送る。今の接続先の方式に関係なく、呼ばれたときの形で再現する
   - 失敗した応答（`meta.error` があるもの）は送らない
   - 結果の無い道具の呼び出しがあれば、「実行されませんでした」という結果を補う
     （無いまま送ると、OpenAI互換APIは 400 を返す）
3. `assistant` の空メッセージを作り、`text-delta` を追記していく。
4. `finish` で確定。`error` なら `meta.error` を入れて確定させ、**消さない**。
5. 会話ファイルを保存する。

保存の頻度: ストリーム中は 500ms ごと、または 4KB ごとにまとめて保存する。
`finish` / `error` / `abort` では必ず即座に保存する。アプリが落ちても、
その時点までの応答が残るようにする。

## 停止

- 生成中は送信ボタンが「停止」に変わる。
- 停止すると `AbortController` でストリームを切り、`finishReason: "aborted"` で確定する。
- 停止した応答は「途中で停止しました」の印を付けて残す。続きを求める操作（「続ける」）は
  同じ枝に新しいアシスタントメッセージを足すのではなく、**同じメッセージへの継続要求**として
  `messages` の末尾にそのまま渡し、追記する。
- 「続ける」を出すのは、止まり方が「停止」「アプリの終了」「長さの上限（`length`）」で、
  本文があり、今の枝の末端にある応答（2026-12-22 オーナー了承）。失敗した応答には出さない（再生成を使う）。
- 書き足した版は、同じ ID の行として `messages.jsonl` へ追記する（`meta.revisedAt` 付き。`07-data.md`）。
  元の行は消さない。途中経過のファイルにも書き足した後の全文と `revises`（元の ID）を入れ、
  途中で落ちても同じ吹き出しに残す。
- 続きに対応していないサーバは、続きではなく最初から書き直すことがある。続きの出だし12文字
  （空白を除く）が元の本文の出だしと同じなら、そのことを画面で知らせる（止めはしない）。
  LM Studio が続きに対応しているかは未確認（`testing.md` 11-15）。

## 添付

| 種別 | 扱い |
|---|---|
| テキスト系（`.txt` `.md` `.json` `.csv` ソースコード等） | `file` パートとして持ち、送るときにファイル名付きで本文に埋め込む。上限は既定 256KB（設定 `attachments.textLimitKB`）、超過分は末尾を省略して明記 |
| 画像（`.png` `.jpg` `.webp` `.gif`） | `vision: yes`（設定の「画像を読める」）の接続先でのみ添付可。「読めない」なら付けられないと出し、「分からない」ならその設定へ案内する |
| PDF | v1 では非対応。ドロップ時に「未対応」と表示する（黙って無視しない） |
| その他バイナリ | 非対応。同上 |

添付の実体は `conversations/<id>.files/` へコピーする。元ファイルを後で消しても会話が壊れないようにする。

送るときの形（2026-12-25、オーナー承認）:
- 中身の後に「（「名前」は添付した時点の中身です。その後に変わっていることがあります）」と添える。
  作業で作業フォルダのファイルを付け、モデルが書き換えた後も、古い中身を今の中身と取り違えないようにするため
- 送る先のモデルの文脈長が分かっていれば、**1つの発言の添付は合わせて文脈の約25%まで**。付けた順に充て、
  はみ出すものは先頭だけ（「文脈に収まるよう、先頭の … だけ送っています」）、残りが無ければ中身を送らず
  「[添付: 名前（文脈に収まらないため、中身は送っていません）]」と書く。保存した添付は変えない（大きいモデルに替えれば全部送る）

細部（2026-12-23、P7e）:
- テキスト系かどうかは拡張子ではなく中身で決める（NUL を含まず UTF-8 として読める）。画像は先頭のバイトで形式を確かめる
  （拡張子が `.png` でも中身が違えば受け付けない）。PDF は先頭の `%PDF` で見分けて「未対応」と出す
- 上限: 既定で1つの発言に10個、1つのファイルは 10MB まで（テキスト系も同じ。送るのは先頭 256KB）。
  設定ファイルの `attachments`（`03-config.md`）で変えられる。画面には出さない（2026-12-23 オーナー判断）
- 付け方: 入力欄の添付ボタン、入力欄へのドラッグ＆ドロップ、画像の貼り付け。付けた添付は送る前に外せる
- 画像を読めない接続先へ切り替えた後に、画像の入った会話を続けたら、画像は送らず本文に
  「[画像: 名前（この接続先は「画像を読める」の設定でないため送っていません）]」と書く。黙って落とさない
- 文脈の量の概算に画像は数えない（形式ごとに数え方が違い、当てにならないため）。サーバが数を返せばそれが出る

## トークン数の表示

- サーバが `usage` を返す場合はその値を出す。
- 返さない場合は「概算」と明記した上で、文字数からの粗い推定を出す。
  **推定値を実測値と同じ見た目で出さない**（数値の横に `~` を付け、ツールチップで根拠を書く）。
- 文脈長を超えそうなときの警告は、モデルの文脈長が分かる場合のみ出す。
  分からないなら出さない（分からないことを警告に見せない）。
- 文脈が閾値を超えたときの扱いは `16-context.md`。古いターンを構造化して圧縮し、
  生の記録は残す。**黙って古いメッセージを落とすことはしない。**

## 検索

- 会話一覧の上部に検索欄。タイトルと本文を対象に、単純な部分一致（大文字小文字無視）。
- 実装は全会話ファイルの走査。1000会話までは十分速い想定。
  遅くなったら `07-data.md` の索引導入へ進む。**先に索引を作らない。**

## タイトル

- 最初の応答が終わった時点で、先頭の user メッセージの冒頭40文字を仮タイトルにする。
- 設定で「モデルにタイトルを付けさせる」を有効にできる（既定オフ）。
  有効時は別の短い呼び出しを1回だけ行う。失敗しても会話には影響させない。
- いつでも手動で変更できる。手動で変更したタイトルは自動更新しない。

## 画面上の状態

`generic/frontend.md` に従い、次を必ず区別できるようにする。

| 状態 | 見せ方 |
|---|---|
| 未送信の下書き | 入力欄に残る。アプリ再起動でも会話ごとに復元する |
| 送信済み・応答待ち（最初のトークン前） | 応答枠に脈打つ表示。何秒待っているかを表示（ローカルLLMはロードに時間がかかるため） |
| 生成中 | テキストが伸びる。停止ボタン有効 |
| 完了 | コピー・再生成・編集の操作が出る |
| 失敗 | 赤系の枠に、原因1行と対処。詳細は展開。**自動で消えない** |
| 停止 | 中立色の印。「続ける」操作 |
