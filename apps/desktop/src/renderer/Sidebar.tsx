import type { AppInfo, ConversationSummary } from '../shared/api';
import { formatUpdated, isMac } from './format';
import type { SettingsSection } from './Settings';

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
  settingsOpen: boolean;
  onSettings: (section: SettingsSection) => void;
};

/** 左のサイドバー（docs/spec/08-ui.md「画面構成」）。会話の一覧、接続先、設定への入口。 */
export function Sidebar({
  conversations,
  listError,
  selectedId,
  info,
  lamp,
  onNew,
  onSelect,
  settingsOpen,
  onSettings,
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
                aria-current={c.id === selectedId && !settingsOpen ? 'page' : undefined}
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
        <EndpointStatus info={info} lamp={lamp} onOpen={() => onSettings('endpoints')} />
        <button
          type="button"
          className="sidebar-settings"
          aria-current={settingsOpen ? 'page' : undefined}
          onClick={() => onSettings('endpoints')}
        >
          <GearIcon />
          設定
        </button>
      </div>
    </nav>
  );
}

/** 接続先の状態。押すと設定の「接続先」を開く（docs/spec/08-ui.md「押すと切替」）。 */
function EndpointStatus({
  info,
  lamp,
  onOpen,
}: {
  info: AppInfo | null;
  lamp: Lamp;
  onOpen: () => void;
}) {
  if (!info) return null;
  if (!info.endpoint) {
    return (
      <button type="button" className="endpoint" onClick={onOpen} title="接続先を登録する">
        <span className="lamp lamp-down" aria-hidden="true" />
        <span>接続先: 未登録</span>
      </button>
    );
  }
  const state = LAMP_LABEL[lamp];
  return (
    <button
      type="button"
      className="endpoint"
      onClick={onOpen}
      title={`接続先の状態: ${state}（押すと接続先の設定を開く）`}
    >
      <span className={`lamp lamp-${lamp}`} aria-hidden="true" />
      <span className="endpoint-text">
        <span className="endpoint-name">
          {info.endpoint.name}
          {info.endpoint.external ? <span className="badge-external">外部</span> : null}
          <span className="visually-hidden">（{state}）</span>
        </span>
        {info.endpoint.model ? <span className="endpoint-model">{info.endpoint.model}</span> : null}
      </span>
    </button>
  );
}

function GearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}
