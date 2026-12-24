'use client';

import { useState } from 'react';
import type { Turn } from '@cloud-opencode/contracts/public-api';
import { errorText, sessionPath } from '../api';
import type { TurnDiff } from '../proposed-api';
import { usePreviewResource } from '../use-preview-resource';

const statuses = {
  added: '追加',
  modified: '変更',
  deleted: '削除',
  renamed: '名前変更',
};

function patchLines(patch: string) {
  let inHunk = false;
  const lines = patch.split('\n');
  return lines.map((line, index) => {
    if (line.startsWith('diff --git ')) inHunk = false;
    if (line.startsWith('@@ ')) inHunk = true;
    const className = inHunk
      ? line.startsWith('+')
        ? 'change-added'
        : line.startsWith('-')
          ? 'change-removed'
          : undefined
      : undefined;
    return (
      <span key={index} className={className}>
        {line}
        {index < lines.length - 1 ? '\n' : ''}
      </span>
    );
  });
}

export function TurnChanges({ sessionId, turn }: { sessionId: string; turn?: Turn }) {
  const [selectedPath, setSelectedPath] = useState<string>();
  const path = turn && `${sessionPath(sessionId)}/turns/${encodeURIComponent(turn.id)}/diff`;
  const diff = usePreviewResource<TurnDiff>(path, turn?.status);
  const result = diff.value;
  const file = result?.files.find((item) => item.path === selectedPath) ?? result?.files[0];

  return (
    <section className="turn-changes" aria-label="Turn の変更差分">
      {!turn && <p className="small">差分を表示できる Turn がありません。</p>}
      {turn && <p className="small changes-turn">{turn.inputText}</p>}
      {diff.loading && (
        <p className="small" role="status">
          差分を読み込み中…
        </p>
      )}
      {diff.error !== undefined && (
        <div className="notice danger" role="alert">
          {errorText(diff.error)}{' '}
          <button type="button" className="button" onClick={diff.retry}>
            差分を再取得
          </button>
        </div>
      )}
      {result?.status === 'pending' && (
        <p className="small" role="status">
          差分の保存を待っています。
        </p>
      )}
      {result?.status === 'unavailable' && (
        <p className="small" role="status">
          この Turn の保存済み差分を取得できません。
        </p>
      )}
      {result && result.status !== 'ready' && (
        <button type="button" className="button" onClick={diff.retry}>
          差分を再取得
        </button>
      )}
      {result?.status === 'ready' && (
        <>
          {!file && !result.truncated && <p className="small">変更されたファイルはありません。</p>}
          {result.truncated && <p className="small">変更ファイルの一部を表示しています。</p>}
          {file && (
            <>
              <ul className="records changes-files" aria-label="変更ファイル">
                {result.files.map((item) => (
                  <li key={item.path}>
                    <button
                      type="button"
                      className="button changes-file"
                      aria-pressed={item.path === file.path}
                      onClick={() => setSelectedPath(item.path)}
                    >
                      <span className="mono">{item.path}</span>
                      <span className="record-meta">
                        {statuses[item.status]} · +{item.additions} / −{item.deletions}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {file.previousPath && (
                <p className="small mono">
                  {file.previousPath} → {file.path}
                </p>
              )}
              {file.kind === 'binary' && <p className="small">バイナリファイルです。</p>}
              {file.kind === 'truncated' && <p className="small">差分の一部を表示しています。</p>}
              {file.patch && (
                <pre className="change-patch" tabIndex={0} aria-label={`${file.path} の差分`}>
                  <code>{patchLines(file.patch)}</code>
                </pre>
              )}
              {!file.patch && file.kind === 'text' && (
                <p className="small">表示できるテキスト差分がありません。</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
