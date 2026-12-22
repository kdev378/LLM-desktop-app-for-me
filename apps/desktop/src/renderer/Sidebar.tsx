import type { AppInfo, ConversationSummary } from '../shared/api';
import { formatUpdated, isMac } from './format';

export type Lamp = 'unknown' | 'ok' | 'down';

const LAMP_LABEL: Record<Lamp, string> = {
  unknown: '未確認',
  ok: '応答あり',
  down: '到達できません',
};

type Props = {
  conversations: ConversationSummary[];
  listError: string | null;
  selectedId: string | null;
  info: AppInfo | null;
  lamp: Lamp;
  onNew: () => void;
  onSelect: (id: string) => void;
};

/** 左のサイドバー（docs/spec/08-ui.md「画面構成」）。P7a では会話の一覧と接続先だけ。 */
export function Sidebar({
  conversations,
  listError,
  selectedId,
  info,
  lamp,
  onNew,
  onSelect,
}: Props) {
  const mod = isMac ? '⌘' : 'Ctrl+';
  return (
    <nav className="sidebar" aria-label="会話">
      <div className="sidebar-top">
        <button type="button" className="btn btn-primary btn-block" onClick={onNew}>
          新しい会話
          <kbd className="kbd">{mod}N</kbd>
        </button>
      </div>
      <h2 className="sidebar-heading">チャット</h2>
      {listError ? <p className="sidebar-error">{listError}</p> : null}
      {conversations.length === 0 && !listError ? (
        <p className="sidebar-empty">まだ何もありません。</p>
      ) : (
        <ul className="convlist">
          {conversations.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className="convitem"
                aria-current={c.id === selectedId ? 'page' : undefined}
                onClick={() => onSelect(c.id)}
                title={c.title || '（無題）'}
              >
                <span className="convitem-title">{c.title || '（無題）'}</span>
                <span className="convitem-meta">
                  {c.running ? <span className="convitem-running">生成中</span> : null}
                  {formatUpdated(c.updatedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="sidebar-bottom">
        <EndpointStatus info={info} lamp={lamp} />
      </div>
    </nav>
  );
}

function EndpointStatus({ info, lamp }: { info: AppInfo | null; lamp: Lamp }) {
  if (!info) return null;
  if (!info.endpoint) {
    return (
      <div className="endpoint">
        <span className="lamp lamp-down" aria-hidden="true" />
        <span>接続先: 未登録</span>
      </div>
    );
  }
  const state = LAMP_LABEL[lamp];
  return (
    <div className="endpoint" title={`接続先の状態: ${state}`}>
      <span className={`lamp lamp-${lamp}`} aria-hidden="true" />
      <span className="endpoint-text">
        <span className="endpoint-name">
          {info.endpoint.name}
          {info.endpoint.external ? <span className="badge-external">外部</span> : null}
          <span className="visually-hidden">（{state}）</span>
        </span>
        {info.endpoint.model ? <span className="endpoint-model">{info.endpoint.model}</span> : null}
      </span>
    </div>
  );
}
