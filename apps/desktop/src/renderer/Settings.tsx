import { useEffect, useState } from 'react';
import type {
  Appearance,
  ExportResult,
  LogLevelSetting,
  SettingsView,
  UiError,
} from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { CliSettings } from './CliSettings';
import { EndpointSettings } from './EndpointSettings';
import { McpSettings } from './McpSettings';
import { MemorySettings } from './MemorySettings';
import { Segmented, type SectionProps } from './settings-parts';
import { TrashSettings } from './TrashSettings';
import { WebSettings } from './WebSettings';

/**
 * 設定画面（docs/spec/11-roadmap.md「P7c の設計」）。会話の画面と入れ替わる。
 * 上の見出しのボタンで欄を選ぶ。設定ファイルは CLI と共通。
 */

export type SettingsSection =
  'endpoints' | 'mcp' | 'web' | 'memory' | 'appearance' | 'terminal' | 'trash' | 'report';

const SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: 'endpoints', label: '接続先' },
  { id: 'mcp', label: 'MCP' },
  { id: 'web', label: 'Web' },
  { id: 'memory', label: '記憶' },
  { id: 'appearance', label: '見た目' },
  { id: 'terminal', label: 'ターミナル' },
  { id: 'trash', label: 'ゴミ箱' },
  { id: 'report', label: '問題の報告' },
];

type Props = {
  section: SettingsSection;
  version: string | null;
  onSection: (section: SettingsSection) => void;
  onClose: () => void;
  /** 設定が変わった（サイドバーの接続先や、見た目に反映するため）。 */
  onChanged: (view: SettingsView) => void;
  /** ゴミ箱から会話を戻した（サイドバーの一覧を読み直すため）。 */
  onConversationsChanged: () => void;
};

export function Settings({
  section,
  version,
  onSection,
  onClose,
  onChanged,
  onConversationsChanged,
}: Props) {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [loadError, setLoadError] = useState<UiError | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      void akari.settings().then((r) => {
        if (!alive) return;
        if (r.ok) {
          setSettings(r.value);
          setLoadError(null);
        } else setLoadError(r.error);
      });
    load();
    // 窓に戻ったら読み直す（CLI で変えた内容を出すため）
    window.addEventListener('focus', load);
    return () => {
      alive = false;
      window.removeEventListener('focus', load);
    };
  }, []);

  const changed = (view: SettingsView) => {
    setSettings(view);
    onChanged(view);
  };

  return (
    <main className="chat settings" aria-labelledby="settings-title">
      <header className="chat-header settings-header">
        <h1 id="settings-title" className="chat-title">
          設定
        </h1>
        <button type="button" className="btn btn-secondary btn-small" onClick={onClose}>
          会話に戻る
        </button>
      </header>
      <nav className="settings-nav" aria-label="設定の欄">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            className="settings-tab"
            aria-current={section === s.id ? 'true' : undefined}
            onClick={() => onSection(s.id)}
          >
            {s.label}
          </button>
        ))}
      </nav>
      <div className="chat-scroll">
        <div className="chat-column settings-column">
          {loadError ? <Banner kind="error" error={loadError} /> : null}
          {settings?.readOnly ? <Banner kind="warn" error={settings.readOnly} /> : null}
          {settings?.credentialsWarning ? (
            <Banner kind="warn" error={{ message: settings.credentialsWarning }} />
          ) : null}
          {settings ? (
            <>
              {section === 'endpoints' ? (
                <EndpointSettings settings={settings} onChanged={changed} />
              ) : null}
              {section === 'mcp' ? <McpSettings settings={settings} onChanged={changed} /> : null}
              {section === 'web' ? <WebSettings settings={settings} onChanged={changed} /> : null}
              {section === 'memory' ? (
                <MemorySettings settings={settings} onChanged={changed} />
              ) : null}
              {section === 'appearance' ? (
                <AppearanceSettings settings={settings} onChanged={changed} />
              ) : null}
              {section === 'terminal' ? <CliSettings /> : null}
              {section === 'trash' ? <TrashSettings onRestored={onConversationsChanged} /> : null}
              {section === 'report' ? (
                <ReportSettings version={version} settings={settings} onChanged={changed} />
              ) : null}
              <p className="settings-foot">
                設定ファイル（<span className="mono">{settings.configPath}</span>）は CLI
                と共通です。どちらで変えても両方に反映されます。
              </p>
            </>
          ) : null}
        </div>
      </div>
    </main>
  );
}

// ---- 見た目 ----

const FONT_SCALES: Array<{ value: number; label: string }> = [
  { value: 0.9, label: '小さめ' },
  { value: 1, label: '標準' },
  { value: 1.15, label: '大きめ' },
  { value: 1.3, label: '特大' },
];

function AppearanceSettings({
  settings,
  onChanged,
}: {
  settings: SettingsView;
  onChanged: (view: SettingsView) => void;
}) {
  const [error, setError] = useState<UiError | null>(null);
  const locked = settings.readOnly !== null;
  const ui = settings.ui;

  const set = async (patch: Partial<Appearance>) => {
    setError(null);
    const r = await akari.setAppearance(patch);
    if (r.ok) onChanged(r.value);
    else setError(r.error);
  };

  return (
    <section aria-labelledby="settings-appearance">
      <h2 id="settings-appearance" className="settings-h2">
        見た目
      </h2>
      <p className="settings-lead">選ぶとすぐ反映され、そのまま保存されます。</p>
      {error ? <Banner kind="error" error={error} /> : null}
      <Segmented
        legend="テーマ"
        name="theme"
        disabled={locked}
        value={ui.theme}
        options={[
          { value: 'light', label: 'ライト' },
          { value: 'dark', label: 'ダーク' },
          { value: 'system', label: 'OS に合わせる' },
        ]}
        onChange={(theme) => void set({ theme })}
      />
      <Segmented
        legend="詰め具合"
        name="density"
        disabled={locked}
        value={ui.density}
        options={[
          { value: 'comfortable', label: 'ゆったり' },
          { value: 'compact', label: '詰める' },
        ]}
        onChange={(density) => void set({ density })}
        hint="詰めると行の高さと余白が小さくなります。文字の大きさは変わりません。"
      />
      <Segmented
        legend="文字の大きさ"
        name="fontScale"
        disabled={locked}
        value={nearestScale(ui.fontScale)}
        options={FONT_SCALES.map((f) => ({ value: f.value, label: f.label }))}
        onChange={(fontScale) => void set({ fontScale })}
      />
    </section>
  );
}

function nearestScale(v: number): number {
  return FONT_SCALES.reduce((best, f) =>
    Math.abs(f.value - v) < Math.abs(best.value - v) ? f : best,
  ).value;
}

// ---- 問題の報告 ----

function ReportSettings({
  version,
  settings,
  onChanged,
}: { version: string | null } & SectionProps) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<UiError | null>(null);

  const exportNow = async () => {
    setBusy(true);
    setError(null);
    const r = await akari.exportDiagnostics();
    setBusy(false);
    if (!r.ok) setError(r.error);
    else if (r.value) setResult(r.value);
  };

  return (
    <section aria-labelledby="settings-report">
      <h2 id="settings-report" className="settings-h2">
        問題の報告
      </h2>
      {version ? <p className="settings-lead">Akari {version}</p> : null}
      <p>
        不具合を伝えるときに添える、診断のテキストファイルを書き出します（
        <span className="mono">akari doctor --export</span>{' '}
        と同じ中身）。接続先にも問い合わせるため、少し時間がかかることがあります。
      </p>
      <ul className="settings-list">
        <li>
          含まれるもの: バージョンと実行環境、接続先の URL
          と判定結果、設定の要約、保存データの件数、直近のログ
        </li>
        <li>含まれないもの: API キー、会話の本文、ファイルの中身（ホームのパスは ~ に置き換え）</li>
      </ul>
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void exportNow()}
        >
          {busy ? '書き出しています…' : '診断を書き出す'}
        </button>
      </div>
      <div aria-live="polite">
        {error ? <Banner kind="error" error={error} /> : null}
        {result ? (
          <div className="probe probe-ok">
            <p className="probe-title">書き出しました。</p>
            <p className="mono export-path">{result.path}</p>
            <p>このファイルに含まれるもの: {result.includes.join('、')}</p>
            <p>含まれないもの: {result.excludes.join('、')}</p>
            <p className="settings-hint">送る前に、中身を開いて確かめてください。</p>
          </div>
        ) : null}
      </div>
      <LogLevel settings={settings} onChanged={onChanged} />
    </section>
  );
}

const LOG_LEVELS: Array<{ value: LogLevelSetting; label: string }> = [
  { value: 'info', label: 'ふつう（info）' },
  { value: 'debug', label: 'くわしく（debug）' },
  { value: 'trace', label: '会話の内容も（trace）' },
];

/** ログの水準（09-security.md「ログ」）。trace は会話の内容が残るため、確かめてから切り替える。 */
function LogLevel({ settings, onChanged }: SectionProps) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const current = settings.logLevel;
  // 設定ファイルで error / warn にしてあれば、その値も選べるように出す
  const options = LOG_LEVELS.some((o) => o.value === current)
    ? LOG_LEVELS
    : [{ value: current, label: `設定ファイルの値（${current}）` }, ...LOG_LEVELS];
  const apply = async (level: LogLevelSetting) => {
    setBusy(true);
    setError(null);
    const r = await akari.setLogLevel(level);
    setBusy(false);
    setAsking(false);
    if (r.ok) onChanged(r.value);
    else setError(r.error);
  };
  return (
    <div className="log-level">
      <h3 className="settings-h3">ログ</h3>
      <Segmented
        legend="記録のくわしさ"
        name="log-level"
        value={current}
        options={options}
        disabled={busy || settings.readOnly !== null}
        onChange={(v) => {
          if (v === 'trace') setAsking(true);
          else void apply(v);
        }}
        hint="すぐに効きます（再起動は要りません）。CLI も同じ設定を使います。ログは14日で消えます。"
      />
      {asking ? (
        <div className="confirm" role="group" aria-label="会話の内容をログに残す確認">
          <p>
            <strong>会話の内容がログに残ります。</strong>
            送った文・返ってきた文・道具の結果が、そのままログのファイルに書かれます（鍵は伏せます）。
            問題を調べ終えたら「ふつう」に戻してください。
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-danger btn-small"
              disabled={busy}
              onClick={() => void apply('trace')}
            >
              会話の内容も残す
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setAsking(false)}
            >
              やめる
            </button>
          </div>
        </div>
      ) : null}
      {current === 'trace' ? (
        <Banner kind="warn" error={{ message: 'いまは会話の内容もログに残しています。' }} />
      ) : null}
      {error ? <Banner kind="error" error={error} /> : null}
    </div>
  );
}
