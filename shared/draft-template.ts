import type { DraftRenderContext } from './draft-render.js';
import { renderDraft, DraftPlaceholderError } from './draft-render.js';
import type { PlanRow } from './database.js';
import type { FactField } from './facts.js';

export type TemplateIssue = 'empty' | 'too_long' | 'literal_value' | 'date_in_model_prose' | 'placeholder_unavailable';
export function prosePlaceholders(context: DraftRenderContext): string[] {
  return context.facts.filter(f => ['document', 'user'].includes(f.status) && f.value_norm &&
    !['absent', 'date', 'duration'].includes(String(f.value_norm['kind'])))
    .map(f => `{{fact:${f.field}}}`);
}
/** Codes contain no document text, fact values, or rejected template content. */
export function templateIssue(template: string, context: DraftRenderContext): TemplateIssue | null {
  if (!template.trim()) return 'empty';
  if (template.length > 20000) return 'too_long';
  if (/\d/.test(template.replace(/{{[^{}]+}}/g, ''))) return 'literal_value';
  const allowed = new Set([...prosePlaceholders(context), '{{you:name}}', '{{you:contact}}', '{{you:address}}']);
  for (const match of template.matchAll(/{{[^{}]+}}/g)) {
    if (/{{(?:date:|today|fact:(?:order_date|cancellation_or_return_date|refund_promise_date|refund_due_date|complaint_sent_date))/.test(match[0])) return 'date_in_model_prose';
    if (!allowed.has(match[0])) return 'placeholder_unavailable';
  }
  try { renderDraft(template, context); }
  catch (error) { if (error instanceof DraftPlaceholderError) return 'placeholder_unavailable'; throw error; }
  return null;
}

/** Code owns the chronology sentences, not just their inserted values. */
export function caseChronology(context: DraftRenderContext, includeOrderDetails = false): string {
  const has = (field: string) => context.facts.some(f => f.field === field && ['document', 'user'].includes(f.status) &&
    f.value_norm && f.value_norm['kind'] !== 'absent');
  const lines: string[] = [];
  if (has('order_id')) lines.push('Order: {{fact:order_id}}.');
  if (includeOrderDetails && has('item_description')) lines.push('Item: {{fact:item_description}}.');
  if (includeOrderDetails && has('amount_paid')) lines.push('Amount paid: {{fact:amount_paid}}.');
  if (has('order_date')) lines.push('Order placed on {{fact:order_date}}.');
  if (has('cancellation_or_return_date')) lines.push('Cancellation or return recorded on {{fact:cancellation_or_return_date}}.');
  if (has('refund_amount')) lines.push('Refund amount: {{fact:refund_amount}}.');
  if (has('refund_promise_date') && context.facts.find(f => f.field === 'refund_promise_date')?.value_norm?.['kind'] === 'date')
    lines.push('The refund promise was made on {{fact:refund_promise_date}}.');
  if (has('refund_due_date') && context.facts.find(f => f.field === 'refund_due_date')?.value_norm?.['kind'] === 'date')
    lines.push('Refund due by {{fact:refund_due_date}}.');
  else if (context.dates['refund_due']) {
    const due = context.facts.find(f => f.field === 'refund_due_date' && ['document', 'user'].includes(f.status));
    if (due?.value_norm?.['kind'] === 'duration') {
      lines.push('Promised refund period: {{fact:refund_due_date}}. Calculated refund date: {{date:refund_due}}.');
      if (due.value_norm['unit'] === 'working_days') lines.push('This calculation skips weekends; public holidays are not handled.');
    } else if (due?.status === 'user' && due.value_norm?.['kind'] === 'absent' && has('cancellation_or_return_date'))
      lines.push("Working refund date: {{date:refund_due}}. This is Nivaran's working assumption, not a legal deadline.");
  }
  if (has('complaint_sent_date')) lines.push('Complaint sent on {{fact:complaint_sent_date}}.');
  const receipt = context.facts.find(f => f.field === 'refund_received' && ['document', 'user'].includes(f.status));
  if (receipt?.value_norm?.['kind'] === 'boolean') lines.push('Refund received: {{fact:refund_received}}.');
  return lines.join('\n');
}
export function assembleComplaint(prose: string, context: DraftRenderContext, includeOrderDetails = false): string {
  return `Case details\n${caseChronology(context, includeOrderDetails)}\n\n${prose}`;
}
const requiredComplaintFacts = [
  { field: 'merchant_name', kind: 'text', label: 'merchant name' },
  { field: 'order_id', kind: 'id', label: 'order ID' },
  { field: 'refund_amount', kind: 'amount', label: 'refund amount' },
  { field: 'refund_received', kind: 'boolean', label: 'whether the refund is still missing' },
] as const satisfies readonly { field: FactField; kind: string; label: string }[];

export function basicComplaintMissingFields(facts: DraftRenderContext['facts']): FactField[] {
  return requiredComplaintFacts.filter(({ field, kind }) => !facts.some((fact) =>
    fact.field === field &&
    (fact.status === 'document' || fact.status === 'user') &&
    fact.value_norm?.['kind'] === kind &&
    (field !== 'refund_received' || fact.value_norm['value'] === false),
  )).map(({ field }) => field);
}

export function basicComplaintFactsToCheck(context: DraftRenderContext): string[] {
  const missing = basicComplaintMissingFields(context.facts);
  return requiredComplaintFacts.filter(({ field }) => missing.includes(field)).map(({ label }) => label);
}

/** Use the approved facts for both the basic complaint and the optional helpline wording. */
export function basicComplaint(plan: PlanRow, context: DraftRenderContext): string {
  if (basicComplaintFactsToCheck(context).length) throw new DraftPlaceholderError();
  const request = 'Please help resolve the pending refund, or provide its bank tracing reference if it has already been processed.';
  const prose = plan.ladder_step === 2
    ? `Problem\nI am requesting assistance with an owed online-order refund from {{fact:merchant_name}}.\n\nRequested remedy\n${request}\n\nEvidence\nThe attached evidence index identifies my order and refund correspondence.`
    : `To the grievance officer of {{fact:merchant_name}}\n\nI am requesting resolution of my pending online-order refund.\n\n${request}\n\nThe attached evidence index identifies my order and refund correspondence.`;
  return `{{today}}\n\n${plan.ladder_step === 2 ? 'For submission to the National Consumer Helpline\n\n' : ''}${assembleComplaint(prose, context, plan.ladder_step === 2)}\n\n{{you:name}}\n{{you:contact}}\n{{you:address}}`;
}
