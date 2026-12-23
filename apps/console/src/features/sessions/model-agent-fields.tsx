'use client';

import { useId, useState } from 'react';
import { errorText } from '../api';
import type { Catalog } from '../proposed-api';
import { usePreviewResource } from '../use-preview-resource';

export function useCatalog(enabled: boolean) {
  return usePreviewResource<Catalog>(enabled ? 'catalog' : undefined);
}

export type CatalogResource = ReturnType<typeof useCatalog>;

type Selection = { model: string; agent: string };

export function ModelAgentFields({
  catalog,
  selection,
  defaults,
  disabled,
  update,
}: {
  catalog: CatalogResource;
  selection: Selection;
  defaults?: Catalog['defaults'];
  disabled?: boolean;
  update: (change: Partial<Selection>) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const models = catalog.value?.models ?? [];
  const agents = catalog.value?.agents ?? [];
  const defaultModel = defaults?.model ?? catalog.value?.defaults.model;
  const defaultAgent = defaults?.agent ?? catalog.value?.defaults.agent;
  const modelLabel = models.find((item) => item.id === defaultModel)?.label ?? defaultModel;
  const defaultAgentOption = agents.find((item) => item.id === defaultAgent);
  const selectedAgent = agents.find((item) => item.id === selection.agent) ?? defaultAgentOption;
  const terms = query.trim().toLowerCase();
  const matches = models.filter((item) => `${item.label} ${item.id}`.toLowerCase().includes(terms));
  const providers = Map.groupBy(
    models.filter((item) => item.id === selection.model || matches.includes(item)),
    (item) => item.providerId,
  );
  const missingModel = selection.model && !models.some((item) => item.id === selection.model);
  const missingAgent = selection.agent && !agents.some((item) => item.id === selection.agent);

  return (
    <fieldset className="catalog-fields" disabled={disabled}>
      <legend className="sr-only">モデルとエージェント</legend>
      {catalog.loading && (
        <p className="small" role="status">
          候補を読み込み中…
        </p>
      )}
      {catalog.error !== undefined && (
        <div className="notice danger" role="alert">
          {errorText(catalog.error)}{' '}
          <button className="button" type="button" onClick={catalog.retry}>
            候補を再取得
          </button>
        </div>
      )}
      <div className="field">
        <label htmlFor={`${id}-search`}>モデルを絞り込む</label>
        <input
          id={`${id}-search`}
          type="search"
          value={query}
          disabled={!models.length}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
          }}
          placeholder="名前・プロバイダー"
        />
        {terms && !matches.length && (
          <p className="small" role="status">
            一致するモデルがありません。
          </p>
        )}
      </div>
      <div className="catalog-selects">
        <div className="field">
          <label htmlFor={`${id}-model`}>モデル</label>
          <select
            id={`${id}-model`}
            name="model"
            value={selection.model}
            onChange={(event) => update({ model: event.currentTarget.value })}
          >
            <option value="">既定{modelLabel ? `（${modelLabel}）` : ''}</option>
            {missingModel && (
              <option value={selection.model}>{selection.model}（現在の指定）</option>
            )}
            {[...providers].map(([provider, options]) => (
              <optgroup key={provider} label={provider}>
                {options.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-agent`}>エージェント</label>
          <select
            id={`${id}-agent`}
            name="agent"
            value={selection.agent}
            onChange={(event) => update({ agent: event.currentTarget.value })}
          >
            <option value="">
              既定{defaultAgent ? `（${defaultAgentOption?.label ?? defaultAgent}）` : ''}
            </option>
            {missingAgent && (
              <option value={selection.agent}>{selection.agent}（現在の指定）</option>
            )}
            {agents.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
          {selectedAgent?.description && <p className="small">{selectedAgent.description}</p>}
        </div>
      </div>
      {catalog.value && (missingModel || missingAgent) && (
        <p className="small" role="status">
          現在の指定が候補にありません。別の候補か既定値を選べます。
        </p>
      )}
    </fieldset>
  );
}
