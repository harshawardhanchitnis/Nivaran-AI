import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDraftResponse, ApiErrorBody } from '../../shared/api.js';
import type { DraftRow, PlanRow } from '../../shared/database.js';
import type { RewriteStore } from '../../server/draft/rewrite.js';
import type { DraftSnapshot, DraftStore } from '../../server/draft/write-draft.js';
import { context } from '../fixtures/draft.js';

const fake = vi.hoisted(() => ({ store: vi.fn(), generate: vi.fn(), generator: vi.fn() }));
vi.mock('../../server/auth.js', () => ({ requireUser: async () => ({ supabase: {} }) }));
vi.mock('../../server/draft/store.js', () => ({ createDraftStore: fake.store }));
vi.mock('../../server/draft/model.js', () => ({ createDraftGenerator: fake.generator }));
vi.mock(import('../../server/ladder/dates.js'), async (original) => ({
  ...await original(),
  indiaToday: () => '2026-10-08',
}));

import { POST } from '../../api/agent/draft.js';
import { HttpError } from '../../server/http.js';
import { nextStep } from '../../server/ladder/engine.js';
import { draftLintSpans } from '../../shared/draft-render.js';
import { lintDraft } from '../../shared/draft-lint.js';
import { ModelsUnavailableError } from '../../server/llm/router.js';

const planId = '44444444-4444-4444-8444-444444444444';
function postDraft(mode?: 'model' | 'rewrite') {
  return POST(new Request('http://localhost/api/agent/draft', {
    method: 'POST',
    body: JSON.stringify({ planId, mode }),
  }));
}

describe('consumer helpline drafting through the API', () => {
  const save = vi.fn<DraftStore['save']>();
  const release = vi.fn<DraftStore['release']>();
  let plan: PlanRow;
  let snapshot: DraftSnapshot;
  let draft: DraftRow | null;
  let store: RewriteStore;

  beforeEach(() => {
    vi.resetAllMocks();
    fake.generator.mockReturnValue(fake.generate);
    draft = null;
    snapshot = {
      ...context,
      today: '2026-10-08',
      guidance: [],
      facts: [
        ...context.facts,
        { field: 'merchant_name', status: 'user', value_text: 'Fictional Kite Shop', value_norm: { kind: 'text', value: 'fictional kite shop' }, evidence_item_id: null },
        { field: 'refund_received', status: 'user', value_text: 'No', value_norm: { kind: 'boolean', value: false }, evidence_item_id: null },
        { field: 'complaint_acknowledged', status: 'user', value_text: 'No reply', value_norm: { kind: 'boolean', value: false }, evidence_item_id: null },
        { field: 'refund_due_date', status: 'user', value_text: '2026-09-28', value_norm: { kind: 'date', value: '2026-09-28' }, evidence_item_id: null },
      ],
    };
    const decision = nextStep(snapshot.facts.map((fact) => ({ ...fact, confirmed_by_user: false })), snapshot.today);
    plan = {
      id: planId, case_id: 'case', user_id: 'owner', run_id: 'run', ladder_step: decision.step!,
      summary: 'I wrote to the shop last week because my refund was overdue. I still have no reply.',
      reasons: decision.reasons, dates: decision.dates, guidance_ids: ['checked-guidance'],
      approved_at: '2026-10-08', rejected_at: null, sent_on: null, outcome: null,
      created_at: '2026-10-08', draft_claim_token: null, draft_claimed_at: null,
    };
    save.mockImplementation(async (_, result) => {
      draft = {
        id: 'saved-draft', user_id: plan.user_id, case_id: plan.case_id, plan_id: planId,
        kind: plan.ladder_step === 2 ? 'helpline' : 'grievance_officer',
        version: 1, template_md: result.template_md, rendered_md: result.rendered_md,
        lint: result.lint, edited_by_user: false, created_at: snapshot.today,
      };
      return draft;
    });
    store = {
      getPlan: async () => plan,
      existing: async () => draft,
      claim: async () => ({ ...plan, draft_claim_token: 'claim' }),
      claimRewrite: async () => ({ ...plan, draft_claim_token: 'rewrite-claim' }),
      release,
      context: async () => snapshot,
      save,
    };
    fake.store.mockReturnValue(store);
  });

  it('saves the overdue no-reply complaint while the same model-only request cannot draft', async () => {
    expect(plan.ladder_step).toBe(2);
    fake.generate.mockRejectedValue(new ModelsUnavailableError(1000));

    const earlierPath = await postDraft('model');
    expect(await earlierPath.json()).toEqual({ retryAfterMs: 1000 });
    expect(save).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(fake.generate).toHaveBeenCalledOnce();
    fake.generate.mockClear();

    const response = await postDraft();
    expect(response.status).toBe(200);
    const body = await response.json() as AgentDraftResponse;
    expect(body.draft).toMatchObject({ kind: 'helpline', lint: { generationKind: 'code_basic', flags: [] } });
    expect(body.draft?.rendered_md).toContain('Complaint sent on 1 Oct 2026 [your statement]');
    expect(body.draft?.rendered_md).toContain('₹9,999 [E02]');
    expect(body.draft?.rendered_md).toMatch(/Problem[\s\S]+Requested remedy[\s\S]+Evidence/);
    expect(fake.generate).not.toHaveBeenCalled();
    expect(await (await postDraft()).json()).toEqual(body);
    expect(save).toHaveBeenCalledOnce();
  });

  it.each(['unavailable', 'invalid', 'valid'] as const)(
    'keeps the underlying complaint unchanged when optional wording is %s',
    async (scenario) => {
      expect((await postDraft()).status).toBe(200);
      const original = draft!;
      if (scenario === 'unavailable') fake.generate.mockRejectedValue(new ModelsUnavailableError(1234));
      else fake.generate.mockResolvedValue({
        template: scenario === 'valid' ? 'I am asking for help with the refund from {{fact:merchant_name}}.' : 'I was promised a refund on 14 October.',
        modelId: 'test-model',
      });

      const response = await postDraft('rewrite');
      const body = await response.json() as AgentDraftResponse & Partial<ApiErrorBody>;
      if (scenario === 'unavailable') expect(body).toEqual({ retryAfterMs: 1234 });
      if (scenario === 'invalid') {
        expect(response.status).toBe(502);
        expect(body.error?.code).toBe('draft_rewrite_invalid');
      }
      if (scenario === 'valid') {
        expect(response.status).toBe(200);
        expect(body.rewrite?.draftId).toBe(original.id);
        expect(body.rewrite?.text).toBe(original.rendered_md!.replace(
          'I am requesting assistance with an owed online-order refund from',
          'I am asking for help with the refund from',
        ));
      }
      expect(fake.generate).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledOnce();
      expect(draft).toBe(original);
      expect(await (await postDraft()).json()).toEqual({ draft: original });
    },
  );

  it('names a conflicting amount and preserves the approved plan without generating', async () => {
    snapshot.facts = snapshot.facts.map((fact) => fact.field === 'refund_amount' ? { ...fact, status: 'conflict' } : fact);
    const response = await postDraft();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'basic_facts_unavailable', message: expect.stringContaining('refund amount') },
    });
    expect(fake.generate).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(plan.approved_at).toBe('2026-10-08');
  });

  it('does not draft while waiting or when a processed refund goes to bank tracing', async () => {
    const facts = snapshot.facts.map((fact) => ({ ...fact, confirmed_by_user: false }));
    const waiting = nextStep(facts, '2026-09-25');
    expect(waiting).toMatchObject({ step: 0, canDraft: false });
    plan.ladder_step = 0;
    expect((await postDraft()).status).toBe(409);
    const traced = nextStep([...facts, { field: 'refund_reference', status: 'document',
      value_norm: { kind: 'id', value: 'TRACE-FIXTURE' }, confirmed_by_user: false }], snapshot.today, { refundProcessed: true });
    expect(traced).toMatchObject({ outcome: 'bank_delay', canDraft: false });
    expect(traced.step).toBeUndefined();
    expect(fake.generate).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('requires approval and an unchanged saved basic draft before requesting AI wording', async () => {
    plan.approved_at = null;
    expect((await postDraft()).status).toBe(409);
    expect((await postDraft('rewrite')).status).toBe(409);
    plan.approved_at = '2026-10-08';
    expect((await postDraft('rewrite')).status).toBe(409);
    expect((await postDraft()).status).toBe(200);
    snapshot.facts = snapshot.facts.map((fact) => fact.field === 'refund_amount' ? {
      ...fact, value_norm: { kind: 'amount', decimal: '500.00' },
    } : fact);
    expect((await postDraft('rewrite')).status).toBe(409);
    expect(fake.generate).not.toHaveBeenCalled();
  });


  it('keeps item and paid-amount source spans in a next-day rewrite saved as edited text', async () => {
    snapshot.facts = [...snapshot.facts,
      { field: 'item_description', status: 'document', value_text: 'WH-1000XM5 500 ml accessory', value_norm: { kind: 'text', value: 'wh-1000xm5 500 ml accessory' }, evidence_item_id: 'reading' },
      { field: 'amount_paid', status: 'document', value_text: 'INR 12000', value_norm: { kind: 'amount', decimal: '12000.00' }, evidence_item_id: 'reading' },
    ];
    expect((await postDraft()).status).toBe(200);
    const original = draft!;
    const originalContext = { ...snapshot };
    snapshot = { ...snapshot, today: '2026-10-09' };
    fake.generate.mockResolvedValue({ template: 'Problem: I bought {{fact:item_description}} and paid {{fact:amount_paid}}.', modelId: 'fixture-model' });
    const response = await postDraft('rewrite');
    const body = await response.json() as AgentDraftResponse;
    expect(body.rewrite).toMatchObject({ modelId: 'fixture-model', text: expect.stringContaining('8 Oct 2026') });
    expect(fake.generator).toHaveBeenLastCalledWith({}, 'helpline_problem');
    const text = body.rewrite!.text;
    const spans = draftLintSpans(original.template_md, text, originalContext);
    expect(spans.map(span => text.slice(span.start, span.end))).toContain('WH-1000XM5 500 ml accessory [E02]');
    expect(spans.map(span => text.slice(span.start, span.end))).toContain('₹12,000 [E02]');
    expect(lintDraft(text, { ...originalContext, ignore: spans })).toEqual([]);
  });

  it.each(['One line.\nSecond line.', '{{you:name}}', '<b>Help</b>', 'x'.repeat(20001), '{{fact:refund_reference}}'])(
    'rejects invalid formatting or a placeholder outside the saved template without a repair call',
    async template => {
      await postDraft();
      fake.generate.mockResolvedValue({ template, modelId: 'fake' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect((await postDraft('rewrite')).status).toBe(502);
        expect(warn).toHaveBeenCalledWith('[draft rewrite] suggestion rejected',
          { modelId: 'fake', issue: expect.any(String) });
        expect(fake.generate).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledOnce();
        expect(save).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('rewrites the original legacy template but rejects usable facts absent from that template', async () => {
    snapshot.facts = [...snapshot.facts, { field: 'refund_reference', status: 'user',
      value_text: 'TRACE-FIXTURE', value_norm: { kind: 'id', value: 'TRACE-FIXTURE' }, evidence_item_id: null }];
    await postDraft();
    const row = draft!;
    const nextHeading = 'For filing with the consumer helpline';
    row.template_md = row.template_md.replace('For submission to the National Consumer Helpline', nextHeading);
    row.rendered_md = row.rendered_md!.replace('For submission to the National Consumer Helpline', nextHeading);
    fake.generate.mockResolvedValueOnce({ template: 'Help with {{fact:refund_reference}}.', modelId: 'fixture' })
      .mockResolvedValueOnce({ template: 'I am seeking help with {{fact:merchant_name}}.', modelId: 'fixture' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await postDraft('rewrite')).status).toBe(502);
      expect(warn).toHaveBeenCalledWith('[draft rewrite] suggestion rejected',
        { modelId:'fixture', issue:'placeholder_not_in_saved_draft' });
      const rewritten = await (await postDraft('rewrite')).json() as AgentDraftResponse;
      expect(rewritten.rewrite?.text).toContain(nextHeading);
    } finally {
      warn.mockRestore();
    }
  });

  it('preserves the basic draft for exhausted quota and refuses parallel or stale requests before charging', async () => {
    await postDraft();
    const original = draft!;
    let locked = false;
    store.claimRewrite = async () => {
      if (locked) return null;
      locked = true;
      return plan;
    };
    release.mockImplementation(async () => { locked = false; });
    let exhaust = () => {};
    fake.generate.mockImplementation(() => new Promise((_, reject) => {
      exhaust = () => reject(new HttpError(429, 'quota_exhausted', 'Daily limit reached.'));
    }));
    const first = postDraft('rewrite');
    await vi.waitFor(() => expect(fake.generate).toHaveBeenCalledOnce());
    expect((await postDraft('rewrite')).status).toBe(409);
    exhaust();
    expect((await first).status).toBe(429);
    expect(draft).toBe(original);
    const unchanged = { ...original };
    for (const ineligible of [
      { ...unchanged, edited_by_user: true },
      { ...unchanged, lint: { generationKind: 'model' } },
    ]) {
      draft = ineligible;
      expect((await postDraft('rewrite')).status).toBe(409);
    }
    draft = unchanged;
    plan.ladder_step = 1;
    expect((await postDraft('rewrite')).status).toBe(409);
    expect(fake.generate).toHaveBeenCalledOnce();
  });
});
