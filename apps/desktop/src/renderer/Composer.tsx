import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { drafts } from './api';

type Props = {
  conversationId: string | null;
  /** この会話で生成中なら、送信の代わりに停止を出す。 */
  running: boolean;
  /** 送信の受付を待っている間。二重に送らないように止める。 */
  sending: boolean;
  readOnly: boolean;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
};

/**
 * 入力欄。Enter で送信、Shift+Enter で改行（docs/spec/08-ui.md「キーボード」）。
 * 日本語の変換中の Enter は変換の確定であり、送信しない。
 * 下書きは会話ごとに残す（アプリを閉じても戻る）。送れなかったときは消さない。
 */
export function Composer({ conversationId, running, sending, readOnly, onSend, onStop }: Props) {
  const [text, setText] = useState(() => drafts.load(conversationId));
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);

  useEffect(() => {
    ref.current?.focus();
  }, [conversationId]);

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

  const submit = async () => {
    if (running || sending || readOnly || text.trim() === '') return;
    const ok = await onSend(text);
    if (ok) update('');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // 変換の確定の Enter（isComposing / keyCode 229）では送らない
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    void submit();
  };

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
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
        <button
          type="submit"
          className="btn btn-primary"
          disabled={sending || readOnly || text.trim() === ''}
        >
          {sending ? '送信中…' : '送信'}
        </button>
      )}
    </form>
  );
}
