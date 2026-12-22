import type { ReactNode } from 'react';
import type { SettingsView, UiError } from '../shared/api';

/** 設定画面の欄で共通に使う小さな部品。 */

export type SectionProps = {
  settings: SettingsView;
  onChanged: (view: SettingsView) => void;
};

export type Call<T> = () => Promise<{ ok: true; value: T } | { ok: false; error: UiError }>;

/** 道具の設定の欄の頭に出す注意（docs/spec/11-roadmap.md「P7c の設計」）。 */
export function ToolsNote() {
  return (
    <p className="settings-note">
      いまのデスクトップの会話（Chat）は道具を使いません。ここの設定が効くのは{' '}
      <span className="mono">akari run</span>・対話画面（<span className="mono">akari</span>
      ）・今後の Work / Code の画面です。
    </p>
  );
}

/** 同意を求める枠。文はメインが作ったものをそのまま見せる。押すまで何も保存しない。 */
export function ConsentBox(props: {
  title: string;
  lines: string[];
  agreeLabel: string;
  busy: boolean;
  onAgree: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="consent" role="group" aria-label={props.title}>
      <p className="consent-title">{props.title}</p>
      <div className="consent-text">
        {props.lines.map((l, i) =>
          // 字下げした行は、実際に動くコマンドや送り先（そのまま読めるよう等幅で）
          l.startsWith('  ') ? (
            <p key={i} className="consent-code">
              {l.trim()}
            </p>
          ) : (
            <p key={i}>{l}</p>
          ),
        )}
      </div>
      {props.children}
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={props.busy}
          onClick={props.onAgree}
        >
          {props.agreeLabel}
        </button>
        <button type="button" className="btn btn-secondary btn-small" onClick={props.onCancel}>
          やめる
        </button>
      </div>
    </div>
  );
}

export function Segmented<T extends string | number>(props: {
  legend: string;
  name: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  disabled: boolean;
  onChange: (value: T) => void;
  hint?: string;
}) {
  return (
    <fieldset className="field">
      <legend>{props.legend}</legend>
      <div className="segmented">
        {props.options.map((o) => (
          <label key={String(o.value)} className={o.value === props.value ? 'is-on' : ''}>
            <input
              type="radio"
              name={props.name}
              checked={o.value === props.value}
              disabled={props.disabled}
              onChange={() => props.onChange(o.value)}
            />
            {o.label}
          </label>
        ))}
      </div>
      {props.hint ? <p className="settings-hint">{props.hint}</p> : null}
    </fieldset>
  );
}
