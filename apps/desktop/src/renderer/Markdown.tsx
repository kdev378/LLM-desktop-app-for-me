import { createContext, memo, useContext, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { akari } from './api';
import { codeBlockPath } from './code-files';

/**
 * モデルの出力の表示。docs/spec/09-security.md「Markdown のレンダリングは、HTMLを許可しない」
 *
 * - 文字列を HTML としてはめ込まない。Markdown を部品に変換して描く（innerHTML を使わない）
 * - 生の HTML（<script> や <img onerror> など）は要素にせず、書かれた文字のまま見せる
 * - リンクは http / https / mailto だけを、既定のブラウザで開く。javascript: などは文字として出す
 * - 画像は読み込まない（外への通信になるため）。リンクとして示す
 */

const SAFE_LINK = /^(https?:|mailto:)/i;

function Link({ href, children }: { href?: string; children?: ReactNode }) {
  if (!href || !SAFE_LINK.test(href)) return <span className="md-badlink">{children}</span>;
  return (
    <a
      href={href}
      title={href}
      onClick={(e) => {
        e.preventDefault();
        void akari.openExternal(href);
      }}
    >
      {children}
    </a>
  );
}

function Image({ src, alt }: { src?: string | Blob; alt?: string }) {
  const label = `画像${alt ? `: ${alt}` : ''}（読み込みません）`;
  if (typeof src === 'string' && SAFE_LINK.test(src)) return <Link href={src}>[{label}]</Link>;
  return <span className="md-badlink">[{label}]</span>;
}

type HastNode = { type: string; value?: string; children?: HastNode[] };

function textOfNode(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOfNode).join('');
}

function languageOf(node: HastNode | undefined): string | null {
  const code = node?.children?.[0] as { properties?: { className?: unknown } } | undefined;
  const classes = code?.properties?.className;
  if (!Array.isArray(classes)) return null;
  for (const c of classes) {
    if (typeof c === 'string' && c.startsWith('language-')) return c.slice('language-'.length);
  }
  return null;
}

/**
 * 「このファイルへ適用」（06-work-and-code.md「差分の適用」）。作業の画面だけが渡す。
 * 見出しにファイルのパスがあるコードブロックにだけボタンを出す。
 */
export type CodeApply = {
  onApply: (path: string, content: string) => void;
  /** 押せないときの理由（実行中など）。null なら押せる。 */
  disabledReason: string | null;
};
export const CodeApplyContext = createContext<CodeApply | null>(null);

function metaOf(node: HastNode | undefined): string | null {
  const code = node?.children?.[0] as { data?: { meta?: unknown } } | undefined;
  return typeof code?.data?.meta === 'string' ? code.data.meta : null;
}

function CodeBlock({ node, children }: { node?: unknown; children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const apply = useContext(CodeApplyContext);
  const hast = node as HastNode | undefined;
  const lang = languageOf(hast);
  const target = apply ? codeBlockPath(lang, metaOf(hast)) : null;
  const shownLang = lang && target && lang.includes(target) ? lang.replace(`:${target}`, '') : lang;
  return (
    <div className="codeblock">
      <div className="codeblock-bar">
        <span className="codeblock-lang">
          {target ? (
            <>
              {shownLang && shownLang !== target ? `${shownLang} ` : ''}
              <span className="mono">{target}</span>
            </>
          ) : (
            (lang ?? 'コード')
          )}
        </span>
        {apply && target ? (
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={apply.disabledReason !== null}
            title={apply.disabledReason ?? `${target} へ書く前に、差分を見せます`}
            onClick={() => apply.onApply(target, textOfNode(hast).replace(/\n$/, '') + '\n')}
          >
            このファイルへ適用
          </button>
        ) : null}
        <button
          type="button"
          className="btn-ghost btn-small"
          onClick={() => {
            void akari.copyText(textOfNode(hast).replace(/\n$/, '')).then((r) => {
              if (!r.ok) return;
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? 'コピーしました' : 'コピー'}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

type MdNode = { type: string; value?: string; children?: MdNode[] };
const FLOW_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);

/** Markdown 中の生の HTML を、ただの文字に置き換える（要素として解釈させない）。 */
function remarkHtmlAsText() {
  const walk = (node: MdNode) => {
    if (!node.children) return;
    node.children = node.children.map((child) => {
      if (child.type !== 'html') {
        walk(child);
        return child;
      }
      const text: MdNode = { type: 'text', value: child.value ?? '' };
      return FLOW_PARENTS.has(node.type) ? { type: 'paragraph', children: [text] } : text;
    });
  };
  return (tree: MdNode) => walk(tree);
}

const components: Components = {
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  img: ({ src, alt }) => <Image src={src} alt={alt} />,
  pre: ({ node, children }) => <CodeBlock node={node}>{children}</CodeBlock>,
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkHtmlAsText]}
        rehypePlugins={[[rehypeHighlight, { detect: false }]]}
        skipHtml
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
