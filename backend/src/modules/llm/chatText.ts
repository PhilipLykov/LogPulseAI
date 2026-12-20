/** Do not accept a partial JSON object, unfinished answer or refusal as a successful
 *  assessment. Some compatible gateways omit finish_reason on completed messages. */
export function completeChatText(data: unknown): string {
  const choice = (data as {
    choices?: Array<{ finish_reason?: string | null; message?: { content?: unknown; refusal?: unknown } }>;
  } | null)?.choices?.[0];
  if (!choice || (choice.finish_reason !== undefined && choice.finish_reason !== 'stop') ||
      choice.message?.refusal || typeof choice.message?.content !== 'string' || !choice.message.content.trim()) {
    throw new Error('The model did not return a complete text response.');
  }
  return choice.message.content;
}
