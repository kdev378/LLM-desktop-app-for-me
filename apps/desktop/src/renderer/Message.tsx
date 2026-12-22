import { useState } from 'react';
import type { DisplayMessage, RunState } from '../shared/api';
import { akari } from './api';
import { Markdown } from './Markdown';
import { formatSeconds, useNow } from './format';
import { LampIcon } from './icons';

/** 1件のメッセージ。利用者の発言は吹き出し、応答は全幅の本文。 */
export function MessageItem({ message }: { message: DisplayMessage }) {
  if (message.role === 'user') return <UserBubble text={message.text} />;
  return (
    <article className="msg msg-assistant" aria-label="応答">
      {message.reasoning ? <Reasoning text={message.reasoning} /> : null}
      {message.text !== '' ? <Markdown text={message.text} /> : null}
      <EndMark message={message} />
      {message.error ? <ErrorBox error={message.error} /> : null}
      <div className="msg-meta">
        <span>{metaLine(message)}</span>
        {message.text !== '' ? <CopyButton text={message.text} /> : null}
      </div>
    </article>
  );
}

export function UserBubble({ text }: { text: string }) {
  return (
    <article className="msg msg-user" aria-label="あなたの発言">
      <div className="bubble">{text}</div>
    </article>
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

function Reasoning({ text, live = false }: { text: string; live?: boolean }) {
  return (
    <details className="reasoning">
      <summary>
        {live ? '考えています' : '思考'}（{text.length.toLocaleString()}文字）
      </summary>
      <pre className="reasoning-text">{text}</pre>
    </details>
  );
}

function EndMark({ message }: { message: DisplayMessage }) {
  if (message.interrupted) {
    return <p className="endmark">アプリが途中で終了したため、ここで止まっています。</p>;
  }
  if (message.finishReason === 'aborted') return <p className="endmark">途中で停止しました。</p>;
  if (message.finishReason === 'length') {
    return <p className="endmark">長さの上限に達したため、ここで止まりました。</p>;
  }
  return null;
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
