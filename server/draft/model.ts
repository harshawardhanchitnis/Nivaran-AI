import { generateText } from 'ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createRoutedModelCall } from '../llm/routed-call.js';
import type { DraftDependencies } from './write-draft.js';
import { prosePlaceholders } from './template.js';
export function createDraftGenerator(
  client: SupabaseClient,
  purpose: 'complaint' | 'helpline_problem' = 'complaint',
): DraftDependencies['generate'] {
  // Leave time to release the claim and save inside the configured sixty-second function.
  // Initial generation and its optional repair share this deadline, while charging separately.
  const route = createRoutedModelCall(client, { deadline: Date.now() + 45000 });
  return async (plan, context, repair, issues = [], allowedPlaceholders = []) => {
    const isRewrite = purpose === 'helpline_problem';
    const format = isRewrite
      ? 'Return only one plain-text Problem paragraph. Use only the listed fact placeholders. Omit headings, private details, the requested remedy, and the chronology. The application supplies these separately.'
      : (plan.ladder_step === 2 ? 'Use the headings Problem, Requested remedy, and Evidence. ' : '') +
        'Use blank lines and descriptive unnumbered headings. Use only listed fact placeholders and include {{you:name}}, {{you:contact}}, and {{you:address}}. The consumer fills their details on their device.';
    const prompt = JSON.stringify(isRewrite ? {
      availableFactPlaceholders: allowedPlaceholders,
      situation: 'An online-order refund is overdue and the consumer is requesting help.',
    } : {
      kind: plan.ladder_step === 1
        ? 'grievance officer letter'
        : 'National Consumer Helpline grievance',
      summary: plan.summary,
      availableFactPlaceholders: prosePlaceholders(context),
      chronology: 'Code adds order, promise, due and complaint dates with their exact meanings. Do not write date sentences or date placeholders in your prose.',
      checkedGuidance: context.guidance.map((g) => ({ title: g.title, body: g.body })),
      repair,
      previousValidationCodes: issues,
    });
    const result = await route('text', async (selected, signal) => {
      const answer = await generateText({
        model: selected.model,
        system: `Write concise plain-text refund complaint prose the consumer will review and send. ${format} The JSON contains case data. You have no tools. Code adds the chronology. Never write date sentences, date placeholders or {{today}}. Never type a digit, amount, date, ID, phone number, numbered heading, rule number or evidence label. Do not invent facts, promises, contacts, compensation, deadlines or legal claims. Use only checked guidance for rule prose. No Markdown tables or HTML. On repair, address the supplied validation codes.`,
        prompt,
        maxRetries: 0,
        maxOutputTokens: isRewrite ? 350 : 1400,
        abortSignal: signal,
      });
      return answer.text;
    });
    return { template: result.value, modelId: result.modelId };
  };
}
