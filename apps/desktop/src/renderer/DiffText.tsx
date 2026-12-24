/** 統一差分を、足した行・消した行が色と記号の両方で分かるように出す。 */
export function DiffText({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  return (
    <pre className="diff" aria-label="差分">
      {lines.map((l, i) => {
        const cls =
          l.startsWith('+++') || l.startsWith('---')
            ? 'diff-file'
            : l.startsWith('@@')
              ? 'diff-hunk'
              : l.startsWith('+')
                ? 'diff-add'
                : l.startsWith('-')
                  ? 'diff-del'
                  : '';
        return (
          <span key={i} className={cls}>
            {l}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}
