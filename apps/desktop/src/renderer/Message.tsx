import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { AttachmentView, DisplayMessage, RunState } from '../shared/api';
import { akari } from './api';
import { Markdown } from './Markdown';
import { formatBytes, formatSeconds, useNow } from './format';
import { LampIcon } from './icons';

/** メッセージへの操作。どれも、その会話が生成中でないときだけ押せる。 */
export type MessageActions = {
  /** 生成中・送信中など、いまは操作を受け付けない。 */
  busy: boolean;
  onEdit: (messageId: string, text: string) => Promise<boolean>;
  onRegenerate: (messageId: string) => void;
  onContinue: (messageId: string) => void;
  onSelectBranch: (messageId: string) => void;
};

/** 1件のメッセージ。利用者の発言は吹き出し、応答は全幅の本文。 */
export function MessageItem({
  message,
  actions,
  conversationId,
}: {
  message: DisplayMessage;
  actions: MessageActions;
  conversationId: string | null;
}) {
  if (message.role === 'user') {
    return <UserMessage message={message} actions={actions} conversationId={conversationId} />;
  }
  return (
    <article className="msg msg-assistant" aria-label="応答">
      {message.reasoning ? <Reasoning text={message.reasoning} /> : null}
      {message.text !== '' ? <Markdown text={message.text} /> : null}
      <EndMark message={message} actions={actions} />
      {message.error ? <ErrorBox error={message.error} /> : null}
      <div className="msg-meta">
        <BranchSwitcher message={message} actions={actions} />
        <span>{metaLine(message)}</span>
        {message.text !== '' ? <CopyButton text={message.text} /> : null}
        {message.canRegenerate ? (
          <button
            type="button"
            className="btn-ghost btn-small"
            disabled={actions.busy}
            onClick={() => actions.onRegenerate(message.id)}
          >
            再生成
          </button>
        ) : null}
      </div>
    </article>
  );
}

function UserMessage({
  message,
  actions,
  conversationId,
}: {
  message: DisplayMessage;
  actions: MessageActions;
  conversationId: string | null;
}) {
  const [editing, setEditing] = useState(false);
  const attachments = message.attachments ?? [];
  if (editing) {
    return (
      <EditBox
        initial={message.text}
        busy={actions.busy}
        // 添付は引き継ぐので、本文を空にしても送り直せる
        allowEmpty={attachments.length > 0}
        onCancel={() => setEditing(false)}
        onSubmit={async (text) => {
          if (await actions.onEdit(message.id, text)) setEditing(false);
        }}
      />
    );
  }
  return (
    <article className="msg msg-user" aria-label="あなたの発言">
      {attachments.length > 0 && conversationId !== null ? (
        <ul className="msg-attachments" aria-label="添付">
          {attachments.map((a) => (
            <Attachment key={a.dataRef} attachment={a} conversationId={conversationId} />
          ))}
        </ul>
      ) : null}
      {message.text !== '' ? <div className="bubble">{message.text}</div> : null}
      <div className="msg-user-tools">
        <BranchSwitcher message={message} actions={actions} />
        {message.canEdit ? (
          <button
            type="button"
            className="btn-ghost btn-small user-edit"
            disabled={actions.busy}
            onClick={() => setEditing(true)}
          >
            編集
          </button>
        ) : null}
      </div>
    </article>
  );
}

/** 送った添付。画像はメインから読んで見本を出す（読めなければ名前だけ）。 */
function Attachment({
  attachment,
  conversationId,
}: {
  attachment: AttachmentView;
  conversationId: string;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (attachment.kind !== 'image') return;
    let made: string | null = null;
    let live = true;
    void akari.readAttachment({ conversationId, dataRef: attachment.dataRef }).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setFailed(true);
        return;
      }
      made = URL.createObjectURL(
        new Blob([r.value.data as Uint8Array<ArrayBuffer>], { type: r.value.mimeType }),
      );
      setUrl(made);
    });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [attachment.kind, attachment.dataRef, conversationId]);

  if (attachment.kind === 'image' && url) {
    return (
      <li className="msg-attachment msg-attachment-image">
        <img src={url} alt={attachment.name} title={attachment.name} />
      </li>
    );
  }
  return (
    <li className="attachment-chip">
      <span className="attachment-icon" aria-hidden="true">
        {attachment.kind === 'image' ? '🖼' : '📄'}
      </span>
      <span className="attachment-name">{attachment.name}</span>
      <span className="attachment-size">
        {formatBytes(attachment.bytes)}
        {attachment.truncated ? '・長いため先頭だけ送りました' : ''}
        {failed ? '・画像を読めませんでした' : ''}
      </span>
    </li>
  );
}

/** 生成中の、今回送った発言（保存済みの表示とは別に出す）。 */
export function UserBubble({ text }: { text: string }) {
  return (
    <article className="msg msg-user" aria-label="あなたの発言">
      <div className="bubble">{text}</div>
    </article>
  );
}

/** 発言をその場で書き直す。Enter で送り直す・Shift+Enter で改行・Esc でやめる。 */
function EditBox(props: {
  initial: string;
  busy: boolean;
  allowEmpty?: boolean;
  onCancel: () => void;
  onSubmit: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState(props.initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const empty = text.trim() === '' && !props.allowEmpty;
  const submit = () => {
    if (props.busy || empty) return;
    void props.onSubmit(text);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      props.onCancel();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form
      className="msg editbox"
      aria-label="発言の編集"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <textarea
        ref={ref}
        rows={1}
        value={text}
        aria-label="書き直す発言"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
      />
      <div className="editbox-actions">
        <span className="editbox-note">元の発言と、その後の会話は残ります</span>
        <button type="button" className="btn btn-secondary" onClick={props.onCancel}>
          キャンセル
        </button>
        <button type="submit" className="btn btn-primary" disabled={props.busy || empty}>
          送信
        </button>
      </div>
    </form>
  );
}

/** 同じ位置に版が複数あるときの「‹ 2 / 3 ›」。 */
function BranchSwitcher({
  message,
  actions,
}: {
  message: DisplayMessage;
  actions: MessageActions;
}) {
  const b = message.branch;
  if (!b) return null;
  return (
    <div className="branch" role="group" aria-label="版の切り替え">
      <button
        type="button"
        className="btn-ghost btn-icon btn-small"
        aria-label="前の版"
        disabled={actions.busy || !b.prevId}
        onClick={() => b.prevId && actions.onSelectBranch(b.prevId)}
      >
        ‹
      </button>
      <span className="branch-count">
        {b.index} / {b.count}
      </span>
      <button
        type="button"
        className="btn-ghost btn-icon btn-small"
        aria-label="次の版"
        disabled={actions.busy || !b.nextId}
        onClick={() => b.nextId && actions.onSelectBranch(b.nextId)}
      >
        ›
      </button>
    </div>
  );
}

/** 生成中の応答。最初の文字が届くまでは、待っている秒数を出す。 */
export function LiveMessage({ run }: { run: RunState }) {
  const waiting = run.phase !== 'streaming';
  const now = useNow(waiting);
  const seconds = formatSeconds(Math.max(0, now - run.startedAt));
  return (
    <article className="msg msg-assistant msg-live" aria-label="生成中の応答" aria-busy="true">
      {run.reasoning ? <Reasoning text={run.reasoning} live /> : null}
      {run.text !== '' ? <Markdown text={run.text} /> : null}
      {waiting ? (
        <div className="waiting">
          <LampIcon className="lamp-pulse" />
          <span>
            {run.phase === 'queued'
              ? `ほかの生成が終わるのを待っています… ${seconds}`
              : `応答を待っています… ${seconds}`}
          </span>
        </div>
      ) : null}
    </article>
  );
}

export function Reasoning({ text, live = false }: { text: string; live?: boolean }) {
  return (
    <details className="reasoning">
      <summary>
        {live ? '考えています' : '思考'}（{text.length.toLocaleString()}文字）
      </summary>
      <pre className="reasoning-text">{text}</pre>
    </details>
  );
}

function EndMark({ message, actions }: { message: DisplayMessage; actions: MessageActions }) {
  const label = message.interrupted
    ? 'アプリが途中で終了したため、ここで止まっています。'
    : message.finishReason === 'aborted'
      ? '途中で停止しました。'
      : message.finishReason === 'length'
        ? '長さの上限に達したため、ここで止まりました。'
        : null;
  if (label === null) return null;
  return (
    <div className="endmark-row">
      <p className="endmark">{label}</p>
      {message.canContinue ? (
        <button
          type="button"
          className="btn btn-secondary btn-small"
          disabled={actions.busy}
          onClick={() => actions.onContinue(message.id)}
        >
          続ける
        </button>
      ) : null}
    </div>
  );
}

function ErrorBox({ error }: { error: NonNullable<DisplayMessage['error']> }) {
  return (
    <div className="errorbox" role="alert">
      <p className="errorbox-title">
        <span aria-hidden="true">⚠</span> 応答に失敗しました
      </p>
      <p>{error.message}</p>
      <details>
        <summary>詳細</summary>
        <pre className="errorbox-detail">
          {[
            `種類: ${error.kind}`,
            error.status !== undefined ? `HTTP: ${error.status}` : '',
            error.detail ? `サーバの返答:\n${error.detail}` : '',
          ]
            .filter((l) => l !== '')
            .join('\n')}
        </pre>
      </details>
    </div>
  );
}

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn-ghost btn-small"
      onClick={() => {
        void akari.copyText(text).then((r) => {
          if (!r.ok) return;
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? 'コピーしました' : 'コピー'}
    </button>
  );
}

function metaLine(m: DisplayMessage): string {
  const parts: string[] = [];
  if (m.model) parts.push(m.model);
  if (m.durationMs !== undefined) parts.push(formatSeconds(m.durationMs));
  if (m.outputTokens !== undefined) parts.push(`${m.outputTokens.toLocaleString()}トークン`);
  return parts.join(' · ');
}
