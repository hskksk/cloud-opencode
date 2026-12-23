'use client';

import { useRef, useState } from 'react';
import type { ComponentPropsWithoutRef } from 'react';
import Markdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

function CodeBlock({ children }: ComponentPropsWithoutRef<'pre'>) {
  const code = useRef<HTMLPreElement>(null);
  const [feedback, setFeedback] = useState('');

  async function copy() {
    try {
      await navigator.clipboard.writeText(code.current?.textContent ?? '');
      setFeedback('コピーしました');
    } catch {
      setFeedback('コピーできませんでした');
    }
  }

  return (
    <div className="code-block">
      <div className="code-toolbar">
        <span className="small" role="status">
          {feedback}
        </span>
        <button type="button" className="button quiet" onClick={() => void copy()}>
          コードをコピー
        </button>
      </div>
      <pre ref={code}>{children}</pre>
    </div>
  );
}

const components: Components = {
  pre: CodeBlock,
  table: ({ children }) => (
    <div className="markdown-table">
      <table>{children}</table>
    </div>
  ),
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
};

export function ResponseMarkdown({ text }: { text: string }) {
  return (
    <div className="response-markdown">
      <Markdown skipHtml remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </Markdown>
    </div>
  );
}
