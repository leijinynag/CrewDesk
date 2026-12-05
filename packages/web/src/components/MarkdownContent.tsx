import type { ReactElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export interface MarkdownContentProps {
  content: string;
  /** 思考区等辅助内容使用紧凑字号与柔和色调。 */
  compact?: boolean;
}

/**
 * 统一的 Markdown 渲染组件（GFM 支持表格、任务列表、代码块、行内代码与引用）。
 *
 * 为什么所有 Agent 的正文回复与思考流都统一经本组件渲染：
 * - Codex / Pi / Claude / Agy 输出均为 Markdown 文本；
 * - 统一渲染既能消除 `**加粗**`、`` `code` `` 等原始符号噪音，
 *   又能让不同引擎在同一界面下保持一致的复古像素纸感阅读体验；
 * - 使用 react-markdown（不启用 raw HTML）天然防 XSS。
 */
export function MarkdownContent({ content, compact = false }: MarkdownContentProps): ReactElement {
  const baseText = compact ? 'text-xs leading-relaxed text-[var(--px-muted)]' : 'text-[13px] leading-[1.65] text-[var(--px-ink)]';

  return (
    <div className={`markdown-prose min-w-0 break-words ${baseText}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => (
            <h1 className="mb-2 mt-3 border-b-2 border-[var(--px-border)]/20 pb-1 text-base font-extrabold text-[var(--px-maroon)] first:mt-0">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="mb-1.5 mt-3 text-sm font-extrabold text-[var(--px-maroon)] first:mt-0">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="mb-1 mt-2.5 text-[13px] font-bold text-[var(--px-ink)] first:mt-0">
              {children}
            </h3>
          ),
          p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
          ul: ({ children }) => <ul className="mb-2 list-disc space-y-1 pl-5 last:mb-0">{children}</ul>,
          ol: ({ children }) => <ol className="mb-2 list-decimal space-y-1 pl-5 last:mb-0">{children}</ol>,
          li: ({ children }) => <li className="leading-relaxed">{children}</li>,
          strong: ({ children }) => <strong className="font-extrabold text-[var(--px-ink)]">{children}</strong>,
          em: ({ children }) => <em className="italic">{children}</em>,
          blockquote: ({ children }) => (
            <blockquote className="my-2 rounded-r border-l-4 border-[var(--px-maroon)] bg-[var(--px-bg)]/80 px-3 py-1.5 text-[var(--px-muted)]">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-3 border-t-2 border-[var(--px-border)]/20" />,
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="font-semibold text-[var(--px-maroon)] underline decoration-dotted underline-offset-2 hover:opacity-80"
            >
              {children}
            </a>
          ),
          pre: ({ children }) => (
            <pre className="my-2 overflow-x-auto rounded-md border-2 border-[var(--px-border)] bg-[#241C18] p-3 font-mono text-xs leading-relaxed text-[#F4EFE6]">
              {children}
            </pre>
          ),
          code: ({ className, children }) => {
            const isBlock = typeof className === 'string' && className.includes('language-');
            if (isBlock) {
              return <code className="font-mono text-xs">{children}</code>;
            }
            return (
              <code className="rounded border border-[var(--px-border)]/20 bg-[var(--px-surface-2)] px-1.5 py-0.5 font-mono text-xs font-semibold text-[var(--px-maroon)]">
                {children}
              </code>
            );
          },
          table: ({ children }) => (
            <div className="my-2 overflow-x-auto rounded-md border-2 border-[var(--px-border)]/50">
              <table className="w-full border-collapse text-left text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-[var(--px-surface-2)] font-bold">{children}</thead>,
          th: ({ children }) => (
            <th className="border-b-2 border-r border-[var(--px-border)]/30 px-2.5 py-1.5 last:border-r-0">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border-b border-r border-[var(--px-border)]/20 px-2.5 py-1.5 last:border-r-0">
              {children}
            </td>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
