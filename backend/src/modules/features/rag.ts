import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { logger } from '../../config/logger.js';
import { localTimestamp } from '../../config/index.js';
import { resolveAiConfig, resolveCustomPrompts, resolveTaskModels } from '../llm/aiConfig.js';
import { DEFAULT_RAG_SYSTEM_PROMPT } from '../llm/adapter.js';
import { estimateCost, parseTokenUsage } from '../llm/pricing.js';
import { classifyLlmHttpError, shouldPausePipeline } from '../llm/llmErrors.js';
import { recordLlmFailure, recordLlmSuccess } from '../llm/llmCircuit.js';
import { completeChatText } from '../llm/chatText.js';
import { buildChatCompletionBody, shouldRetryWithoutReasoningEffort, effectiveReasoningEffort } from '../llm/reasoning.js';

import { buildRagContext, type RagScope } from './ragContext.js';

export interface RagResult {
  answer: string;
  context_used: number;
}

/** Retrieve bounded evidence before asking the configured per-task model. */
export async function askQuestion(
  db: Knex,
  question: string,
  options?: RagScope,
): Promise<RagResult> {
  const { userContent, count } = await buildRagContext(db, question, options);
  if (!count) {
    return {
      answer: /[а-яё]/i.test(question)
        ? 'В выборке нет готовых сводок или наблюдений для ответа. Проверьте систему и расширьте период. Состояние системы неизвестно.'
        : 'No published evidence was found in this sample. Check the system and widen the time range. System health is unknown.',
      context_used: 0,
    };
  }

  // Resolve config from DB first, then env vars (supports runtime changes via UI)
  const aiCfg = await resolveAiConfig(db);
  const apiKey = aiCfg.apiKey;
  const model = aiCfg.model;
  const baseUrl = aiCfg.baseUrl.replace(/\/+$/, '');

  if (!apiKey) throw new Error('OPENAI_API_KEY not configured. Set it in Settings → AI Model or via environment variable.');

  // Resolve custom RAG prompt (if configured by user), fall back to default
  const customPrompts = await resolveCustomPrompts(db);
  const systemPrompt = customPrompts.ragSystemPrompt ?? DEFAULT_RAG_SYSTEM_PROMPT;

  // Resolve per-task model override for RAG
  const taskModels = await resolveTaskModels(db);
  const effectiveModel = (taskModels.rag_model && taskModels.rag_model.trim()) ? taskModels.rag_model.trim() : model;

  const requestStartedAtMs = Date.now();
  const chatBody = buildChatCompletionBody({
    model: effectiveModel,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    reasoningEffort: effectiveReasoningEffort(aiCfg.reasoningEffort, taskModels.rag_reasoning_effort),
    temperature: 0.3,
    maxTokens: 1000,
  });
  let data;
  for (;;) {
    // Keep the deadline active while reading the body as well as the headers.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(chatBody),
        signal: controller.signal,
      });
      text = await response.text();
    } catch {
      if (controller.signal.aborted) throw new Error('AI service did not respond in time. Please try again.');
      throw new Error('Failed to reach the AI service. Please check network and base URL configuration.');
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) {
      try { data = JSON.parse(text); }
      catch { throw new Error('Failed to process your question. Please try again later.'); }
      break;
    }
    if (shouldRetryWithoutReasoningEffort(response.status, text, chatBody)) {
      delete chatBody.reasoning_effort;
      continue;
    }
    const classified = classifyLlmHttpError(response.status, text);
    logger.error(`[${localTimestamp()}] RAG LLM error ${response.status} (${classified.kind})`);
    if (shouldPausePipeline(classified.kind)) {
      await recordLlmFailure(db, classified, requestStartedAtMs);
    }
    throw new Error(classified.userMessage);
  }

  // Even incomplete completions may have billable usage.
  try {
    const usageData = parseTokenUsage(data?.usage);
    const cost = estimateCost(usageData.tokenInput, usageData.tokenOutput, effectiveModel, usageData.tokenCached, true);
    await db('llm_usage').insert({
      id: uuidv4(),
      system_id: options?.systemId ?? null,
      run_type: 'rag',
      model: effectiveModel,
      token_input: usageData.tokenInput,
      token_output: usageData.tokenOutput,
      request_count: 1,
      cost_estimate: cost,
    });
  } catch (trackErr: any) {
    logger.error(`[${localTimestamp()}] RAG usage tracking failed: ${trackErr.message}`);
    // Don't fail the request if tracking fails
  }

  const answer = completeChatText(data);
  try {
    await recordLlmSuccess(db, requestStartedAtMs);
  } catch { /* health update must not fail the answer */ }

  logger.debug(`[${localTimestamp()}] RAG query answered (evidence=${count}, model=${effectiveModel})`);
  return { answer, context_used: count };
}
