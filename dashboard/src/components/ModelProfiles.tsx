import { useState } from 'react';
import type { AiConfigResponse, ModelPricing, ModelProfile, TaskModelConfig } from '../api';

interface PickerProps {
  saved: AiConfigResponse;
  tasks: TaskModelConfig;
  canManage: boolean;
  busy: boolean;
  applying: boolean;
  onApply: (profile: ModelProfile) => void;
}

export function ModelProfilePicker({ saved, tasks, canManage, busy, applying, onApply }: PickerProps) {
  const [chosenId, setChosenId] = useState('');
  const profiles = saved.model_profiles ?? [];
  const profile = profiles.find(p => p.id === chosenId)
    ?? profiles.find(p => p.id === saved.recommended_profile)
    ?? profiles[0];
  if (!profile) return null;

  const assignments = [
    ['Default', saved.model, profile.model],
    ['Event scoring', tasks.scoring_model || saved.model, profile.scoring_model || profile.model],
    ['Meta-analysis', tasks.meta_model || saved.model, profile.meta_model || profile.model],
    ['Ask AI', tasks.rag_model || saved.model, profile.rag_model || profile.model],
  ];

  return (
    <section className="model-picker" aria-label="Model profiles">
      <div className="form-group">
        <label htmlFor="model-profile">Preview a model profile</label>
        <select
          id="model-profile"
          value={profile.id}
          onChange={e => setChosenId(e.target.value)}
          disabled={busy}
        >
          {profiles.map(p => (
            <option key={p.id} value={p.id}>
              {p.label}{p.id === saved.recommended_profile ? ' (recommended)' : ''}
            </option>
          ))}
        </select>
      </div>
      <div className="table-responsive">
        <table className="model-table" aria-label="Saved and proposed models">
          <thead><tr><th>Task</th><th>Saved model</th><th>Profile model</th></tr></thead>
          <tbody>
            {assignments.map(([label, current, next]) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                <td><code>{current}</code></td>
                <td><code>{next}</code></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="ai-config-desc">
        Applying a profile replaces the default and per-task models and resets reasoning to <strong>Auto</strong>.
        The server checks the saved provider’s model catalog over HTTPS using your saved API key.
        Both the provider and the key stay unchanged.
      </p>
      {!saved.api_key_set && <p className="form-hint">Configure a provider key before applying a profile.</p>}
      {canManage ? (
        <button type="button" className="btn btn-sm" disabled={busy || !saved.api_key_set} onClick={() => onApply(profile)}>
          {applying ? 'Applying profile…' : 'Apply profile'}
        </button>
      ) : <p className="form-hint">You need permission to manage AI configuration to apply a profile.</p>}
    </section>
  );
}

// Keep free-form model entry and these suggestions on older servers without a rate catalog.
const MODEL_IDS = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra'];
const GPT6 = /^gpt-6(?:[.-]|$)/;
const rateFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 });

function formatRate(value?: number) {
  return value != null && Number.isFinite(value) ? rateFormat.format(value) : '—';
}

function PriceTable({ entries, title }: { entries: [string, ModelPricing][]; title: string }) {
  return (
    <div className="table-responsive">
      <table className="model-table model-rates" aria-label={title}>
        <thead>
          <tr><th>Model</th><th>Context</th><th>Input</th><th>Cached input</th><th>Output</th></tr>
        </thead>
        {entries.map(([id, price]) => (
          <tbody key={id}>
              <tr>
                <th scope={price.long ? 'rowgroup' : 'row'} rowSpan={price.long ? 2 : 1}><code>{id}</code></th>
                <td>{price.long ? 'Short' : 'Standard'}</td>
                <td>{formatRate(price.input)}</td>
                <td>{formatRate(price.cachedInput)}</td>
                <td>{formatRate(price.output)}</td>
              </tr>
              {price.long && (
                <tr>
                  <td>Long</td>
                  <td>{formatRate(price.long.input)}</td>
                  <td>{formatRate(price.long.cachedInput)}</td>
                  <td>{formatRate(price.long.output)}</td>
                </tr>
              )}
          </tbody>
        ))}
      </table>
    </div>
  );
}

export function ModelSuggestions({ pricing }: { pricing?: AiConfigResponse['model_pricing'] }) {
  const catalog = Object.entries(pricing ?? {});
  const suggestions = [...new Set([...MODEL_IDS, ...Object.keys(pricing ?? {})])];
  const current = catalog.filter(([id]) => GPT6.test(id))
    .sort(([a], [b]) => suggestions.indexOf(a) - suggestions.indexOf(b));
  const other = catalog.filter(([id]) => !GPT6.test(id));
  return (
    <>
      <datalist id="ai-model-suggestions">
        {suggestions.map(id => <option key={id} value={id} />)}
      </datalist>
      <details className="model-reference">
        <summary>Model rates and reasoning support</summary>
        <p className="form-hint">
          <a href="https://developers.openai.com/api/docs/pricing" target="_blank" rel="noreferrer">OpenAI Standard rates</a>
          {' '}in USD per million tokens. Other providers may charge different rates.
        </p>
        {catalog.length ? (
          <>
            <p className="form-hint">
              Short context covers up to 272,000 input tokens per request. Long context applies above 272,000
              when listed. A dash means the catalog has no separate cached input rate.
            </p>
            {current.length > 0 && <PriceTable entries={current} title="GPT-6 reference rates" />}
            {other.length > 0 && (
              <details>
                <summary>Other models in the catalog ({other.length})</summary>
                <PriceTable entries={other} title="Other model reference rates" />
              </details>
            )}
          </>
        ) : <p className="form-hint">This server did not provide a pricing catalog.</p>}
        <p className="form-hint">
          GPT-6 Luna and GPT-6.1 Terra do not support Minimal reasoning. GPT-6.2 Sol and GPT-6.3 Astra do not support Minimal or None.
        </p>
      </details>
    </>
  );
}

export function ReasoningHint({ model, effort }: { model: string; effort: string }) {
  const name = model.trim().toLowerCase().split('/').at(-1)?.replace(/-(latest|\d{4}-\d{2}-\d{2})$/, '');
  if (!name || !GPT6.test(name)) return null;
  const unsupported = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'].includes(name)
    ? ['minimal', 'none'] : ['minimal'];
  return (
    <span className={unsupported.includes(effort) ? 'reasoning-warning' : 'form-hint'}>
      On OpenAI, {name} does not support {unsupported.join(' or ')}.
      {unsupported.includes(effort) && ' The server omits this setting and uses the provider default.'}
    </span>
  );
}
