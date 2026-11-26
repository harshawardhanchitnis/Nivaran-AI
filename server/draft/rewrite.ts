import type { DraftRewrite } from '../../shared/api.js';
import type { DraftRow, PlanRow } from '../../shared/database.js';
import { prosePlaceholders, templateIssue } from './template.js';
import { DraftPlaceholderError, renderDraft } from './render.js';
import type { DraftDependencies, DraftStore } from './write-draft.js';
import { HttpError } from '../http.js';
import { normaliseDate } from '../../shared/normalise.js';

export interface RewriteStore extends DraftStore {
  claimRewrite(plan: PlanRow, draft: DraftRow): Promise<PlanRow | null>;
}

export async function rewriteHelplineDraft(
  store: RewriteStore,
  deps: DraftDependencies,
  planId: string,
): Promise<DraftRewrite> {
  const plan = await store.getPlan(planId);
  if (!plan.approved_at || plan.rejected_at)
    throw new HttpError(409, 'plan_not_approved', 'Approve the plan before requesting wording.');
  const draft = plan.ladder_step === 2 ? await store.existing(planId) : null;
  if (!draft || draft.edited_by_user || draft.lint['generationKind'] !== 'code_basic')
    throw new HttpError(409, 'rewrite_not_available', 'Open an unedited basic helpline complaint to request wording.');

  const generatedOn = draft.lint['generatedOn'];
  const current = await store.context(plan, deps.today());
  const context = {
    ...current,
    today: typeof generatedOn === 'string' && normaliseDate(generatedOn) === generatedOn ? generatedOn : current.today,
  };
  const parts = /^(.*?\n\nProblem\n)[\s\S]*?(\n\nRequested remedy\n[\s\S]*)$/s.exec(draft.template_md);
  try {
    if (!parts || renderDraft(draft.template_md, context).text !== draft.rendered_md)
      throw new DraftPlaceholderError();
  } catch (error) {
    if (!(error instanceof DraftPlaceholderError)) throw error;
    throw new HttpError(409, 'draft_changed', 'The saved complaint no longer matches the available facts. Review the saved version.');
  }

  const allowed = [...new Set(prosePlaceholders(context).filter(token => draft.template_md.includes(token)))];
  const claimed = await store.claimRewrite(plan, draft);
  if (!claimed)
    throw new HttpError(409, 'rewrite_in_progress', 'Another suggestion is in progress or the draft has changed.');
  try {
    const { template, modelId } = await deps.generate(plan, context, false, [], allowed);
    const problem = template.trim().replace(/^Problem:[ \t]*/i, '');
    const issue = templateIssue(problem, context) ??
      (/[\r\n\u2028\u2029]|[<>]|^#/.test(problem) ? 'not_plain_paragraph' : null) ??
      ([...problem.matchAll(/{{[^{}]+}}/g)].some(([token]) => !allowed.includes(token)) ? 'placeholder_not_in_saved_draft' : null);
    if (!issue) {
      const rendered = renderDraft(parts[1]! + problem + parts[2]!, context);
      if (rendered.text.length <= 20000) return { draftId: draft.id, text: rendered.text, modelId };
    }
    console.warn('[draft rewrite] suggestion rejected', { modelId, issue: issue ?? 'too_long' });
    throw new HttpError(502, 'draft_rewrite_invalid',
      'The suggestion must be one paragraph using only supported complaint values.');
  } finally {
    await store.release(claimed);
  }
}
