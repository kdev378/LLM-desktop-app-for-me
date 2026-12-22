import { useLayoutEffect, useRef } from 'react';
import type { ConversationView, RunState, UiError } from '../shared/api';
import { Composer } from './Composer';
import { LiveMessage, MessageItem, UserBubble, type MessageActions } from './Message';

type Props = {
  conversationId: string | null;
  view: ConversationView | null;
  loadError: UiError | null;
  run: RunState | null;
  notices: string[];
  sendError: UiError | null;
  endpointProblem: UiError | null;
  sending: boolean;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
  actions: MessageActions;
};

/** 会話の本文と入力欄。 */
export function ChatView(props: Props) {
  const { conversationId, view, run } = props;
  const scroller = useRef<HTMLDivElement>(null);
  // 末尾を見ているときだけ、伸びる応答に合わせて下へ送る（読み返している最中は動かさない）
  const stick = useRef(true);

  useLayoutEffect(() => {
    stick.current = true;
  }, [conversationId]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });

  const title = conversationId === null ? '新しい会話' : view?.title || '（無題）';
  const messages = view?.messages ?? [];

  return (
    <main className="chat" aria-label={title}>
      <header className="chat-header">
        <h1 className="chat-title">{title}</h1>
      </header>
      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="chat-column">
          {props.loadError ? <Banner kind="error" error={props.loadError} /> : null}
          {view?.problems.map((p) => (
            <Banner key={p} kind="warn" error={{ message: p }} />
          ))}
          {messages.map((m) => (
            <MessageItem key={m.id} message={m} actions={props.actions} />
          ))}
          {run ? (
            <>
              {run.userText !== '' ? <UserBubble text={run.userText} /> : null}
              <LiveMessage run={run} />
            </>
          ) : null}
          {conversationId === null && !run ? (
            <p className="chat-empty">何でも聞いてください。</p>
          ) : null}
        </div>
      </div>
      <div className="chat-bottom">
        <div className="chat-column">
          <div aria-live="polite" className="status-region">
            {props.notices.map((n, i) => (
              <Banner key={i} kind="warn" error={{ message: n }} />
            ))}
            {props.sendError ? <Banner kind="error" error={props.sendError} /> : null}
            {!props.sendError && props.endpointProblem ? (
              <Banner kind="error" error={props.endpointProblem} />
            ) : null}
          </div>
          <Composer
            key={conversationId ?? 'new'}
            conversationId={conversationId}
            running={run !== null}
            sending={props.sending}
            readOnly={view?.readOnly ?? false}
            onSend={props.onSend}
            onStop={props.onStop}
          />
        </div>
      </div>
    </main>
  );
}

export function Banner({ kind, error }: { kind: 'error' | 'warn'; error: UiError }) {
  return (
    <div className={`banner banner-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      <p>
        <span aria-hidden="true">{kind === 'error' ? '⚠ ' : 'ⓘ '}</span>
        {error.message}
      </p>
      {error.hint ? <p className="banner-hint">{error.hint}</p> : null}
      {error.detail ? (
        <details>
          <summary>詳細</summary>
          <pre>{error.detail}</pre>
        </details>
      ) : null}
    </div>
  );
}
