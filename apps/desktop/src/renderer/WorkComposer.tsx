import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import type { UiError, WorkAttachmentInput } from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { matchFiles, mentionAt } from './code-files';
import { formatBytes, isMac } from './format';
import { PaperclipIcon } from './icons';

/**
 * 作業の入力欄（docs/spec/11-roadmap.md「P8b」）。ファイルを付ける4つの方法をここにまとめる:
 * `@` で絞り込む・クリップのボタン・ドラッグ＆ドロップ・左のツリー（useWorkAttachments の addPath）。
 * 付けたものは送るときにメインが中身を読む（作業フォルダのものはパスで渡す）。
 */

/** 左のツリーから引いてきたときに載せる種類。中身はパス（作業フォルダからの相対）。 */
export const TREE_DRAG_TYPE = 'application/x-akari-path';

export type WorkAttachment =
  | {
      key: string;
      kind: 'workspace';
      path: string;
      name: string;
      bytes: number;
      truncated: boolean;
    }
  | {
      key: string;
      kind: 'data';
      name: string;
      data: Uint8Array;
      bytes: number;
      truncated: boolean;
    };

export type WorkAttachments = ReturnType<typeof useWorkAttachments>;

let keySeq = 0;
const nextKey = () => `a${++keySeq}`;

/** 付けたファイルの状態。作業フォルダが変わったら、そのフォルダのファイルは外す。 */
export function useWorkAttachments(workspace: string | null) {
  const [items, setItems] = useState<WorkAttachment[]>([]);
  const [problems, setProblems] = useState<UiError[]>([]);
  const [adding, setAdding] = useState(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // 作業フォルダが変わったら、前のフォルダのファイルは外す（外から付けたものは残す）
  useEffect(() => {
    setItems((list) => list.filter((a) => a.kind === 'data'));
  }, [workspace]);

  const addPath = useCallback(
    async (path: string) => {
      if (!workspace) return;
      if (itemsRef.current.some((a) => a.kind === 'workspace' && a.path === path)) return;
      setAdding((n) => n + 1);
      const r = await akari.checkWorkFile({ workspace, path });
      setAdding((n) => n - 1);
      if (!r.ok) {
        setProblems([r.error]);
        return;
      }
      setProblems([]);
      setItems((list) =>
        list.some((a) => a.kind === 'workspace' && a.path === path)
          ? list
          : [
              ...list,
              {
                key: nextKey(),
                kind: 'workspace',
                path,
                name: r.value.name,
                bytes: r.value.bytes,
                truncated: r.value.truncated,
              },
            ],
      );
    },
    [workspace],
  );

  const addFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    setAdding((n) => n + 1);
    const found: UiError[] = [];
    const added: WorkAttachment[] = [];
    for (const file of files) {
      let data: Uint8Array;
      try {
        data = new Uint8Array(await file.arrayBuffer());
      } catch {
        found.push({ message: `「${file.name}」を読めませんでした。` });
        continue;
      }
      const name = file.name || '名前のないファイル';
      const r = await akari.checkAttachment({ name, data });
      if (!r.ok) {
        found.push(r.error);
        continue;
      }
      if (r.value.kind === 'image') {
        found.push({
          message: `「${r.value.name}」は画像です。作業には、まだテキストのファイルしか付けられません。`,
        });
        continue;
      }
      added.push({
        key: nextKey(),
        kind: 'data',
        name: r.value.name,
        data,
        bytes: r.value.bytes,
        truncated: r.value.truncated,
      });
    }
    setAdding((n) => n - 1);
    setItems((list) => [...list, ...added]);
    setProblems(found);
  }, []);

  const remove = useCallback((key: string) => {
    setItems((list) => list.filter((a) => a.key !== key));
  }, []);

  const clear = useCallback(() => {
    setItems([]);
    setProblems([]);
  }, []);

  const inputs = useCallback(
    (): WorkAttachmentInput[] =>
      itemsRef.current.map((a) =>
        a.kind === 'workspace'
          ? { kind: 'workspace', path: a.path }
          : { kind: 'data', name: a.name, data: a.data },
      ),
    [],
  );

  return { items, problems, adding: adding > 0, addPath, addFiles, remove, clear, inputs };
}

export function WorkComposer(props: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  /** true なら Enter で送る（続けて指示する欄）。false なら Ctrl/⌘+Enter（新しい作業）。 */
  submitOnEnter: boolean;
  disabled?: boolean;
  placeholder: string;
  rows: number;
  /** `@` の候補。作業フォルダが決まっていなければ空。 */
  files: string[];
  attach: WorkAttachments;
  /** 作業フォルダが決まっていれば true（ツリーからのドラッグと `@` を受け付ける）。 */
  canUseWorkspace: boolean;
}) {
  const { attach } = props;
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [active, setActive] = useState(0);
  const [dragging, setDragging] = useState(false);
  const caretAfter = useRef<number | null>(null);
  const listId = `${props.id}-mentions`;

  const candidates = useMemo(
    () => (mention && props.canUseWorkspace ? matchFiles(props.files, mention.query, 8) : []),
    [mention, props.files, props.canUseWorkspace],
  );
  const open = candidates.length > 0;

  useLayoutEffect(() => {
    if (caretAfter.current === null || !ref.current) return;
    ref.current.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  });

  const track = (el: HTMLTextAreaElement) => {
    const m = mentionAt(el.value, el.selectionStart ?? el.value.length);
    setMention(m);
    setActive(0);
  };

  const pick = (path: string) => {
    if (!mention) return;
    const el = ref.current;
    const caret = el?.selectionStart ?? props.value.length;
    const inserted = `@${path} `;
    const next = props.value.slice(0, mention.start) + inserted + props.value.slice(caret);
    caretAfter.current = mention.start + inserted.length;
    props.onChange(next);
    setMention(null);
    void attach.addPath(path);
    el?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = e.nativeEvent.isComposing || e.keyCode === 229;
    if (open && !composing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setActive((i) => (i + step + candidates.length) % candidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(candidates[active] ?? candidates[0]!);
        return;
      }
      if (e.key === 'Escape') {
        // 止める（Esc）より先に、候補を閉じる
        e.preventDefault();
        e.stopPropagation();
        setMention(null);
        return;
      }
    }
    if (e.key !== 'Enter' || composing) return;
    const wantsSubmit = props.submitOnEnter ? !e.shiftKey : isMac ? e.metaKey : e.ctrlKey;
    if (wantsSubmit) {
      e.preventDefault();
      props.onSubmit();
    }
  };

  const accepts = (e: DragEvent) => {
    const types = [...e.dataTransfer.types];
    return types.includes('Files') || (props.canUseWorkspace && types.includes(TREE_DRAG_TYPE));
  };

  const total = attach.items.reduce((n, a) => n + a.bytes, 0);
  const anyTruncated = attach.items.some((a) => a.truncated);

  return (
    <div
      className={`work-composer ${dragging ? 'work-composer-drop' : ''}`}
      onDragOver={(e) => {
        if (props.disabled || !accepts(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (props.disabled || !accepts(e)) return;
        e.preventDefault();
        setDragging(false);
        const path = e.dataTransfer.getData(TREE_DRAG_TYPE);
        if (path) void attach.addPath(path);
        else void attach.addFiles([...e.dataTransfer.files]);
      }}
    >
      {attach.problems.map((p, i) => (
        <Banner key={i} kind="error" error={p} />
      ))}
      <div className="work-composer-input">
        <textarea
          id={props.id}
          ref={ref}
          rows={props.rows}
          value={props.value}
          disabled={props.disabled}
          placeholder={props.placeholder}
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
          onChange={(e) => {
            props.onChange(e.target.value);
            track(e.target);
          }}
          onClick={(e) => track(e.currentTarget)}
          onKeyUp={(e) => {
            if (
              e.key === 'ArrowLeft' ||
              e.key === 'ArrowRight' ||
              e.key === 'Home' ||
              e.key === 'End'
            )
              track(e.currentTarget);
          }}
          onBlur={() => setMention(null)}
          onKeyDown={onKeyDown}
        />
        {open ? (
          <ul id={listId} className="mention-list" role="listbox" aria-label="付けるファイルの候補">
            {candidates.map((c, i) => (
              <li
                key={c}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? 'is-active' : ''}
                // 押した瞬間に欄から焦点が外れて候補が閉じないよう、mousedown で選ぶ
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(c);
                }}
              >
                <span className="mono">{c}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="work-composer-tools">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.currentTarget.files ?? [])];
            e.currentTarget.value = '';
            void attach.addFiles(files);
          }}
        />
        <button
          type="button"
          className="btn-ghost btn-small work-attach"
          disabled={props.disabled || attach.adding}
          onClick={() => fileInput.current?.click()}
          title="テキストのファイルを付けます。ドラッグ＆ドロップでも付けられます"
        >
          <PaperclipIcon />
          ファイルを添付
        </button>
        {props.canUseWorkspace ? (
          <span className="settings-hint">
            <kbd className="kbd">@</kbd> で作業フォルダのファイルを選べます
          </span>
        ) : null}
        {attach.adding ? <span className="settings-hint">確かめています…</span> : null}
      </div>
      {attach.items.length > 0 ? (
        <>
          <ul className="composer-attachments" aria-label="添付するファイル">
            {attach.items.map((a) => (
              <li key={a.key} className="attachment-chip">
                <span className="attachment-icon" aria-hidden="true">
                  📄
                </span>
                <span className="attachment-name mono" title={a.name}>
                  {a.name}
                </span>
                <span className="attachment-size">{formatBytes(a.bytes)}</span>
                <button
                  type="button"
                  className="btn-ghost btn-icon attachment-remove"
                  aria-label={`「${a.name}」を外す`}
                  onClick={() => attach.remove(a.key)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
          <p className="settings-hint work-attach-summary" aria-live="polite">
            添付されるファイル: {attach.items.length}件 / {formatBytes(total)}
            {anyTruncated ? '（長いものは先頭だけ送ります）' : ''}
          </p>
        </>
      ) : null}
      {dragging ? <p className="composer-drop-hint">ここに離すと添付します</p> : null}
    </div>
  );
}
