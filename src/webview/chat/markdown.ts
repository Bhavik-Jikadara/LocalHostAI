import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import { Marked } from 'marked';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlight(code: string, lang: string | undefined): string {
  const language = lang && hljs.getLanguage(lang) ? lang : undefined;
  if (!language) {
    return escapeHtml(code);
  }
  try {
    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(code);
  }
}

/** Off while rendering the unfinished end of a streaming reply: it is re-rendered every frame. */
let highlightCode = true;

function codeBlockHtml(code: string, lang: string | undefined, options: { actions: boolean }): string {
  const label = lang || 'text';
  const actions = options.actions
    ? `<span class="code-actions">
        <button class="icon-btn" data-code-action="copy" title="Copy"><i class="codicon codicon-copy"></i></button>
        <button class="icon-btn" data-code-action="insert" title="Insert at cursor"><i class="codicon codicon-insert"></i></button>
        <button class="icon-btn" data-code-action="apply" title="Apply to selection (review diff)"><i class="codicon codicon-diff"></i></button>
        <button class="icon-btn" data-code-action="newFile" title="Open in new file"><i class="codicon codicon-new-file"></i></button>
      </span>`
    : '';
  return (
    `<div class="code-block" data-lang="${escapeHtml(lang ?? '')}">` +
    `<div class="code-head"><span class="code-lang">${escapeHtml(label)}</span>${actions}</div>` +
    `<pre><code class="hljs">${highlightCode ? highlight(code, lang) : escapeHtml(code)}</code></pre></div>`
  );
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    code({ text, lang }: { text: string; lang?: string }): string {
      const language = (lang ?? '').trim().split(/\s+/)[0] || undefined;
      if (language === 'diff') {
        return diffHtml(text);
      }
      return codeBlockHtml(text, language, { actions: true });
    },
  },
});

const PURIFY_CONFIG = {
  ADD_ATTR: ['data-code-action', 'data-lang', 'target'],
  FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'iframe', 'object', 'embed'],
};

/**
 * Renders model Markdown to sanitized HTML. `<think>` reasoning blocks become collapsible sections.
 */
export function renderMarkdown(source: string, streaming: boolean, options: { highlight?: boolean } = {}): string {
  highlightCode = options.highlight ?? true;
  try {
    return renderMarkdownInner(source, streaming);
  } finally {
    highlightCode = true;
  }
}

function renderMarkdownInner(source: string, streaming: boolean): string {
  const segments: string[] = [];
  const pattern = /<think>([\s\S]*?)(<\/think>|$)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > last) {
      segments.push(marked.parse(source.slice(last, match.index), { async: false }) as string);
    }
    const open = !match[2] && streaming;
    const body = match[1].trim();
    if (body) {
      segments.push(
        `<details class="thinking"${open ? ' open' : ''}><summary>${open ? 'Thinking…' : 'Thought process'}</summary>` +
          `<div class="think-body">${escapeHtml(body)}</div></details>`
      );
    }
    last = match.index + match[0].length;
    if (match[0].length === 0) {
      break;
    }
  }
  if (last < source.length) {
    segments.push(marked.parse(source.slice(last), { async: false }) as string);
  }
  return DOMPurify.sanitize(segments.join(''), PURIFY_CONFIG) as string;
}

/** Colored unified diff (used for agent edit approvals and ```diff blocks). */
export function diffHtml(diff: string): string {
  const lines = diff.split('\n').map((line) => {
    const cls = line.startsWith('@@')
      ? 'd-hunk'
      : line.startsWith('+')
        ? 'd-add'
        : line.startsWith('-')
          ? 'd-del'
          : 'd-ctx';
    return `<span class="${cls}">${escapeHtml(line) || ' '}</span>`;
  });
  // Each line is a block-level span, so no newline separators are needed.
  return `<div class="code-block diff"><pre><code>${lines.join('')}</code></pre></div>`;
}

export function sanitize(html: string): string {
  return DOMPurify.sanitize(html, PURIFY_CONFIG) as string;
}
