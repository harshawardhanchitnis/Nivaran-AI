import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseFactRow, DraftRow, PlanRow } from '../shared/database.js';
import { FACT_FIELDS } from '../shared/facts.js';
import { basicComplaint, basicComplaintMissingFields } from '../shared/draft-template.js';
import { draftLintSpans, renderDraft, DraftPlaceholderError } from '../shared/draft-render.js';
import { lintDraft } from '../shared/draft-lint.js';
import { nextStep } from '../server/ladder/engine.js';
import { ModelsUnavailableError } from '../server/llm/router.js';
import { rewriteHelplineDraft } from '../server/draft/rewrite.js';
import { HttpError } from '../server/http.js';
import type { DraftSnapshot } from '../server/draft/write-draft.js';
import { evalCaseSchema, type EvalCase, type EvaluationObservation } from './types.js';
import { retainedDraftFlags } from './metrics.js';

const here = import.meta.dirname;
const historyDir = join(here, 'results', 'final-stage-one');
const history = new Map<string, EvaluationObservation>();
for (const name of readdirSync(historyDir).filter(name => name.endsWith('-1.json'))) {
  const observation = JSON.parse(readFileSync(join(historyDir, name), 'utf8')) as EvaluationObservation;
  history.set(observation.caseId, observation);
}

function expectedSnapshot(spec: EvalCase): DraftSnapshot & { facts: CaseFactRow[] } {
  // Use the corpus oracle as a controlled input fixture, not as an extraction score.
  // Mark values as synthetic statements rather than inventing a document citation.
  const facts = FACT_FIELDS.map((field): CaseFactRow => {
    const expected = spec.expected.facts[field];
    const value = expected?.value;
    const text = typeof value?.['value'] === 'string' ? value['value'] : null;
    return {
      id: field, case_id: spec.id, user_id: 'fixture', field,
      status: expected?.status === 'document' && value ? 'user' : expected?.status === 'conflict' ? 'conflict' : 'missing',
      value_text: text, value_norm: value ?? null, evidence_item_id: null,
      confirmed_by_user: false, created_at: spec.today, updated_at: spec.today,
    };
  });
  return { facts, documents: [], evidence: [], guidance: [], today: spec.today, dates: {} };
}

async function compare(context: DraftSnapshot, step: number, canDraft: boolean) {
  if (!canDraft || ![1, 2].includes(step)) return { basic: 'not applicable', rewrite: '—', saved: false, eligible: false, flags: 0, recovered: 0, invalidRejected: 0, rewriteCases: 0 };
  const missing = basicComplaintMissingFields(context.facts);
  if (missing.length) return { basic: 'confirm ' + missing.join(', '), rewrite: '—', saved: false, eligible: true, flags: 0, recovered: 0, invalidRejected: 0, rewriteCases: 0 };
  const plan = { id: 'plan', ladder_step: step, approved_at: context.today, rejected_at: null } as PlanRow;
  let template: string;
  let rendered: ReturnType<typeof renderDraft>;
  try {
    template = basicComplaint(plan, context);
    rendered = renderDraft(template, context);
  } catch (error) {
    if (!(error instanceof DraftPlaceholderError)) throw error;
    return { basic: 'source labels unavailable', rewrite: '—', saved: false, eligible: true, flags: 0, recovered: 0, invalidRejected: 0, rewriteCases: 0 };
  }
  const flags = lintDraft(rendered.text, { ...context, ignore: rendered.spans }).length;
  const result = { basic: 'saved (' + flags + ' flags)', rewrite: '—', saved: true, eligible: true, flags, recovered: 0, invalidRejected: 0, rewriteCases: 0 };
  if (step !== 2) return result;

  const draft: DraftRow = { id: 'draft', case_id: 'fixture', user_id: 'fixture', plan_id: plan.id,
    kind: 'helpline', version: 1, template_md: template, rendered_md: rendered.text,
    lint: { generationKind: 'code_basic', generatedOn: context.today }, edited_by_user: false,
    created_at: context.today };

  const store: Parameters<typeof rewriteHelplineDraft>[0] = {
    getPlan: async () => plan, existing: async () => draft, claim: async () => null,
    claimRewrite: async () => plan, release: async () => undefined, context: async () => context,
    save: async () => { throw new Error('A rewrite must never save the underlying draft.'); },
  };
  const valid = await rewriteHelplineDraft(store, { today: () => context.today,
    generate: async () => ({ template: 'I would appreciate help with the outstanding refund from {{fact:merchant_name}}.', modelId: 'fixture' }),
  }, plan.id);
  const unsupported = 'Please request a refund of INR 654321.';
  try {
    await rewriteHelplineDraft(store, { today: () => context.today,
      generate: async () => ({ template: unsupported, modelId: 'fixture-invalid' }),
    }, plan.id);
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== 'draft_rewrite_invalid') throw error;
    result.invalidRejected = 1;
  }
  try {
    await rewriteHelplineDraft(store, { today: () => context.today,
      generate: async () => { throw new ModelsUnavailableError(1000); },
    }, plan.id);
  } catch (error) {
    if (!(error instanceof ModelsUnavailableError)) throw error;
    result.recovered = (await store.existing(plan.id))?.rendered_md === rendered.text ? 1 : 0;
  }
  const rewriteFlags = lintDraft(valid.text, { ...context, ignore: draftLintSpans(template, valid.text, context) }).length;
  result.rewrite = 'suggestion (' + rewriteFlags + ' flags), outage retained basic, seeded unsupported amount blocked';
  result.rewriteCases = 1;
  return result;
}

const corpus = [];
const matched = [];
console.log('Offline template comparison. Zero provider calls. Historical files are read-only.');
console.log('Corpus replay uses expected normalized facts, before scripted corrections. Scope is taken from the corpus for out-of-scope cases.');
console.log('Historical columns use recorded outcomes; a missing record is not a failure.');
for (const id of readdirSync(join(here, 'cases'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
  const spec = evalCaseSchema.parse(JSON.parse(readFileSync(join(here, 'cases', id, 'case.json'), 'utf8')));
  const context = expectedSnapshot(spec);
  const reference = spec.expected.outcome === 'bank_delay' &&
    spec.documents.some(doc => doc.lines.some(line => /refund (?:has been|was|is) processed/i.test(line)));
  const decision = nextStep(context.facts, spec.today, { refundProcessed: reference });
  context.dates = decision.dates;
  const code = await compare(context, decision.step ?? -1, spec.expected.outcome !== 'out_of_scope' &&
    (decision.canDraft || spec.expected.draftKind !== null));
  corpus.push(code);
  const old = history.get(id);
  const oldDraft = old?.saved?.draft ?? null;
  const historical = old ? oldDraft ? 'saved (' + (retainedDraftFlags(oldDraft) ?? 'unrecorded') + ' flags)'
    : old.status + ' / ' + (old.stopReason ?? 'no draft') : 'no recorded run';
  console.log(id + ' | ' + code.basic + ' | ' + historical + ' | ' + code.rewrite);

  if (old?.saved?.plan && [1, 2].includes(old.saved.plan.ladder_step) && old.status === 'finished' &&
    (oldDraft || old.stopReason === 'draft_template_invalid')) {
    const saved = old.saved;
    const plan = saved.plan!;
    const sameFacts = await compare({ facts: saved.facts, documents: saved.documents,
      evidence: saved.evidence, dates: plan.dates, guidance: [], today: spec.today }, plan.ladder_step, true);
    matched.push({ id, basic: sameFacts.basic, saved: sameFacts.saved, model: !!oldDraft });
  }
}
const eligible = corpus.filter(row => row.eligible);
console.log('Corpus basic completion: ' + eligible.filter(row => row.saved).length + '/' + eligible.length +
  ' eligible. Missing/conflicting fact stops: ' + eligible.filter(row => row.basic.startsWith('confirm')).length +
  '. Unsupported-value flags in saved basic output: ' + eligible.reduce((sum, row) => sum + row.flags, 0) + '.');
const rewrites = corpus.reduce((sum, row) => sum + row.rewriteCases, 0);
console.log('Injected provider-failure recovery: ' + corpus.reduce((sum, row) => sum + row.recovered, 0) +
  '/' + rewrites + '. Seeded unsupported-value rejections: ' + corpus.reduce((sum, row) => sum + row.invalidRejected, 0) +
  '/' + rewrites + '.');
console.log('Paired on identical retained facts: basic ' + matched.filter(row => row.saved).length + '/' + matched.length +
  ', historical model ' + matched.filter(row => row.model).length + '/' + matched.length + '.');
for (const row of matched) console.log('  ' + row.id + ' | ' + row.basic + ' | ' + (row.model ? 'historical draft saved' : 'historical draft rejected'));
console.log('Flags cover unsupported values in these fixtures, not unsupported free-form claims. Simulated rewrites do not measure provider quality.');
