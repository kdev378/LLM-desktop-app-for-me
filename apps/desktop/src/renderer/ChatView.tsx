import { useLayoutEffect, useRef } from 'react';
import type {
  AttachmentInput,
  ContextMeter,
  ConversationView,
  ProjectContextView,
  RunState,
  UiError,
} from '../shared/api';
import { Composer } from './Composer';
import { LiveMessage, MessageItem, UserBubble, type MessageActions } from './Message';
import { ProjectContextLine } from './ProjectView';

type Props = {
  conversationId: string | null;
  view: ConversationView | null;
  loadError: UiError | null;
  run: RunState | null;
  notices: string[];
  sendError: UiError | null;
  endpointProblem: UiError | null;
  sending: boolean;
  onSend: (text: string, attachments: AttachmentInput[]) => Promise<boolean>;
  onStop: () => void;
  onOpenEndpointSettings: () => void;
  actions: MessageActions;
  /** 新しい会話をプロジェクトの中で始めるとき、そのプロジェクトの指示と資料。 */
  newProject: ProjectContextView | null;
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
  const project = conversationId === null ? props.newProject : (view?.project ?? null);
  const messages = view?.messages ?? [];

  return (
    <main className="chat" aria-label={title}>
      <header className="chat-header">
        <h1 className="chat-title">{title}</h1>
        {project ? (
          <span className="chat-project">プロジェクト「{project.projectName}」</span>
        ) : null}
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
            <MessageItem
              key={m.id}
              message={m}
              actions={props.actions}
              conversationId={conversationId}
            />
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
          {project ? <ProjectContextLine context={project} /> : null}
          {view?.meter && !run ? <Meter meter={view.meter} /> : null}
          <Composer
            key={conversationId ?? 'new'}
            conversationId={conversationId}
            running={run !== null}
            sending={props.sending}
            readOnly={view?.readOnly ?? false}
            onSend={props.onSend}
            onStop={props.onStop}
            onOpenEndpointSettings={props.onOpenEndpointSettings}
          />
        </div>
      </div>
    </main>
  );
}

/** 警告を出す割合。デスクトップの会話は自動で圧縮しないので、早めに知らせる。 */
const WARN_RATIO = 0.8;

/**
 * 文脈の量（04-chat.md「トークン数の表示」）。概算は頭に ~ を付け、実測と同じ見た目にしない。
 * 文脈長が分からなければ警告しない（分からないことを警告に見せない）。
 */
function Meter({ meter }: { meter: ContextMeter }) {
  const n = (v: number) => v.toLocaleString('ja-JP');
  const basis = meter.estimated
    ? '文字数からの概算です（サーバが数を返さなかった分を、2.2 文字で 1 トークンとして数えています）。'
    : '直前の応答でサーバが数えた量です（送った分と書いた分。考えた分も含むため、多めに出ます）。';
  const ratio = meter.contextTokens ? meter.tokens / meter.contextTokens : null;
  return (
    <div className="meter-wrap">
      <p className="meter" title={basis}>
        この会話: {meter.estimated ? '~' : ''}
        {n(meter.tokens)}
        {meter.contextTokens ? ` / ${n(meter.contextTokens)}` : ''} トークン
        <span className="visually-hidden">（{basis}）</span>
      </p>
      {ratio !== null && ratio >= WARN_RATIO ? (
        <p className="meter-warn" role="status">
          {ratio >= 1
            ? 'モデルが一度に読める量（文脈長）を超えています。送ると失敗するか、古い部分が読まれません。'
            : `モデルが一度に読める量（文脈長）の ${Math.round(ratio * 100)}% まで来ました。`}
          新しい会話を始めると確実です。
        </p>
      ) : null}
    </div>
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
