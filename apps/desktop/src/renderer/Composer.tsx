import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import type { AttachmentInput, UiError } from '../shared/api';
import { akari, drafts } from './api';
import { formatBytes } from './format';
import { Banner } from './ChatView';

type Pending = {
  key: string;
  name: string;
  kind: 'image' | 'text';
  bytes: number;
  truncated: boolean;
  data: Uint8Array;
  /** 画像の見本（この画面で作った blob: の URL）。 */
  preview: string | null;
};

type Problem = UiError & { openSettings?: boolean };

type Props = {
  conversationId: string | null;
  /** この会話で生成中なら、送信の代わりに停止を出す。 */
  running: boolean;
  /** 送信の受付を待っている間。二重に送らないように止める。 */
  sending: boolean;
  readOnly: boolean;
  onSend: (text: string, attachments: AttachmentInput[]) => Promise<boolean>;
  onStop: () => void;
  /** 接続先の設定を開く（画像を読めるかを選ぶため）。 */
  onOpenEndpointSettings: () => void;
};

/**
 * 入力欄。Enter で送信、Shift+Enter で改行（docs/spec/08-ui.md「キーボード」）。
 * 日本語の変換中の Enter は変換の確定であり、送信しない。
 * 下書きは会話ごとに残す（アプリを閉じても戻る）。送れなかったときは消さない。
 * 添付は、ボタン・ドラッグ＆ドロップ・画像の貼り付けで付ける（04-chat.md「添付」）。下書きには残さない。
 */
export function Composer({
  conversationId,
  running,
  sending,
  readOnly,
  onSend,
  onStop,
  onOpenEndpointSettings,
}: Props) {
  const [text, setText] = useState(() => drafts.load(conversationId));
  const [attachments, setAttachments] = useState<Pending[]>([]);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [dragging, setDragging] = useState(false);
  const [adding, setAdding] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const attachmentsRef = useRef<Pending[]>([]);
  attachmentsRef.current = attachments;

  useEffect(() => {
    ref.current?.focus();
  }, [conversationId]);

  // 見本の URL は使い終わったら返す
  useEffect(
    () => () => {
      for (const a of attachmentsRef.current) if (a.preview) URL.revokeObjectURL(a.preview);
    },
    [],
  );

  // 生成が終わったら（停止を押した後も）入力欄へ戻る。ほかの場所を操作中なら奪わない
  const wasRunning = useRef(running);
  useEffect(() => {
    const active = document.activeElement;
    if (wasRunning.current && !running && (active === null || active === document.body)) {
      ref.current?.focus();
    }
    wasRunning.current = running;
  }, [running]);

  // 内容に合わせて高さを伸ばす（上限は CSS の max-height）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const update = (value: string) => {
    setText(value);
    drafts.save(conversationId, value);
  };

  const addFiles = async (files: File[]) => {
    if (readOnly || files.length === 0) return;
    setAdding(true);
    const found: Problem[] = [];
    const added: Pending[] = [];
    for (const file of files) {
      let data: Uint8Array;
      try {
        data = new Uint8Array(await file.arrayBuffer());
      } catch {
        found.push({ message: `「${file.name}」を読めませんでした。` });
        continue;
      }
      const name = file.name || 'image.png';
      const r = await akari.checkAttachment({ name, data });
      if (!r.ok) {
        found.push(r.error);
        continue;
      }
      const info = r.value;
      // 数の上限は設定で変わるので、メインの答えで確かめる（送るときにもメインで確かめる）
      if (attachmentsRef.current.length + added.length >= info.perMessage) {
        found.push({
          message: `添付は1つの発言に ${info.perMessage} 個までです。「${info.name}」は付けていません。`,
          hint: '上限は設定の attachments.perMessage で変えられます。',
        });
        continue;
      }
      if (info.kind === 'image' && info.vision !== 'yes') {
        found.push(
          info.vision === 'no'
            ? {
                message: `「${info.name}」を付けられません。今の接続先は画像を読めない設定です。`,
                hint: '読めるモデルなら、接続先の設定で「画像を読めるか」を「読める」に変えてください。',
                openSettings: true,
              }
            : {
                message: `「${info.name}」を付けられません。今の接続先が画像を読めるか分かりません。`,
                hint: '接続先の設定で「画像を読めるか」を選ぶと付けられます。',
                openSettings: true,
              },
        );
        continue;
      }
      added.push({
        key: `${Date.now()}-${Math.random()}`,
        name: info.name,
        kind: info.kind,
        bytes: info.bytes,
        truncated: info.truncated,
        data,
        preview:
          info.kind === 'image'
            ? URL.createObjectURL(
                new Blob([data as Uint8Array<ArrayBuffer>], { type: file.type || 'image/png' }),
              )
            : null,
      });
    }
    setAttachments((a) => [...a, ...added]);
    setProblems(found);
    setAdding(false);
    ref.current?.focus();
  };

  const remove = (key: string) => {
    setAttachments((list) => {
      const gone = list.find((a) => a.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return list.filter((a) => a.key !== key);
    });
  };

  const canSend =
    !running && !sending && !readOnly && !adding && (text.trim() !== '' || attachments.length > 0);

  const submit = async () => {
    if (!canSend) return;
    const ok = await onSend(
      text,
      attachments.map((a) => ({ name: a.name, data: a.data })),
    );
    if (ok) {
      update('');
      for (const a of attachments) if (a.preview) URL.revokeObjectURL(a.preview);
      setAttachments([]);
      setProblems([]);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // 変換の確定の Enter（isComposing / keyCode 229）では送らない
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    void submit();
  };

  // 貼り付けにファイル（画像）が入っていれば添付にする。文字だけなら普通に貼る
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (files.length === 0) return;
    e.preventDefault();
    void addFiles(files);
  };

  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files');

  return (
    <form
      className={`composer ${dragging ? 'composer-drop' : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onDragOver={(e) => {
        if (readOnly || !hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (readOnly || !hasFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        void addFiles([...e.dataTransfer.files]);
      }}
    >
      {problems.length > 0 ? (
        <div className="composer-problems">
          {problems.map((p, i) => (
            <div key={i}>
              <Banner kind="error" error={p} />
              {p.openSettings ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={onOpenEndpointSettings}
                >
                  接続先の設定を開く
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {attachments.length > 0 ? (
        <ul className="composer-attachments" aria-label="添付するファイル">
          {attachments.map((a) => (
            <li key={a.key} className="attachment-chip">
              {a.preview ? (
                <img src={a.preview} alt="" className="attachment-thumb" />
              ) : (
                <span className="attachment-icon" aria-hidden="true">
                  📄
                </span>
              )}
              <span className="attachment-name">{a.name}</span>
              <span className="attachment-size">
                {formatBytes(a.bytes)}
                {a.truncated ? '・長いため先頭だけ送ります' : ''}
              </span>
              <button
                type="button"
                className="btn-ghost btn-icon attachment-remove"
                aria-label={`「${a.name}」を外す`}
                onClick={() => remove(a.key)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="composer-row">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.currentTarget.files ?? [])];
            e.currentTarget.value = '';
            void addFiles(files);
          }}
        />
        <button
          type="button"
          className="btn-ghost btn-icon composer-attach"
          aria-label="ファイルを添付"
          title="ファイルを添付（テキスト・画像。ドラッグ＆ドロップや画像の貼り付けでも付けられます）"
          disabled={readOnly || adding}
          onClick={() => fileInput.current?.click()}
        >
          <PaperclipIcon />
        </button>
        <label htmlFor="composer-input" className="visually-hidden">
          メッセージ
        </label>
        <textarea
          id="composer-input"
          ref={ref}
          rows={1}
          value={text}
          disabled={readOnly}
          placeholder={
            readOnly
              ? 'この会話は読むだけです'
              : 'メッセージを入力（Enter で送信、Shift+Enter で改行）'
          }
          onChange={(e) => update(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
        />
        {running ? (
          <button type="button" className="btn btn-stop" onClick={onStop}>
            停止
          </button>
        ) : (
          <button type="submit" className="btn btn-primary" disabled={!canSend}>
            {sending ? '送信中…' : '送信'}
          </button>
        )}
      </div>
      {dragging ? <p className="composer-drop-hint">ここに離すと添付します</p> : null}
    </form>
  );
}

function PaperclipIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M21 11.5l-8.6 8.6a5.5 5.5 0 01-7.8-7.8l8.6-8.6a3.7 3.7 0 015.2 5.2l-8.6 8.6a1.8 1.8 0 01-2.6-2.6l7.9-7.9"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
