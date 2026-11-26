import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { CaseWorkspaceService, type WorkspaceRows } from '../../core/case-workspace.service';
import { CasesService } from '../../core/cases.service';
import { ApiError } from '../../core/api.service';
import { CaseWorkspace } from './case-workspace';
import type { DraftRow, GuidanceRow, PlanRow } from '@shared/database';

const saved = {
  case: { id: 'case', title: 'Saved refund case', merchant_name: 'Fictional seller' },
  documents: [
    {
      id: 'image',
      label: 'E02',
      file_name: 'support.png',
      mime_type: 'image/png',
      doc_type: 'support_chat',
    },
  ],
  evidence: [
    {
      id: 'reading',
      field: 'refund_amount',
      source: 'document',
      document_id: 'image',
      value_text: 'INR 9999',
      quote: 'Refund INR 9999',
      page: 1,
    },
  ],
  facts: [],
  events: [],
  questions: [],
  run: { id: 'run', status: 'plan_ready', phase: 'done', turn: 7 },
} as unknown as WorkspaceRows;
const rule: GuidanceRow = {
  id: 'rule',
  title: 'Scripted test rule',
  body: 'Scripted checked rule.',
  source_name: 'Scripted source',
  source_url: 'https://example.org/rule',
  checked_on: '2026-10-02',
  applies_to_steps: [0, 1, 3],
};
const proposal: PlanRow = {
  id: 'plan',
  case_id: 'case',
  user_id: 'owner',
  run_id: 'run',
  ladder_step: 1,
  summary: 'Ask for the overdue refund.',
  reasons: [{ text: 'The due date has passed.' }],
  dates: { refund_due: '2026-09-24' },
  guidance_ids: ['rule'],
  approved_at: null,
  rejected_at: null,
  sent_on: null,
  outcome: null,
  created_at: '2026-10-02T01:00:00Z',
  draft_claim_token: null,
  draft_claimed_at: null,
};

describe('real case screen', () => {
  const load = vi.fn();
  const sourceUrl = vi.fn();
  const start = vi.fn();
  const advance = vi.fn();
  const answer = vi.fn();
  const reviewPlan = vi.fn();
  const prepareDraft = vi.fn();
  const saveDraftEdit = vi.fn();
  const trackHelpline = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    load.mockResolvedValue(saved);
    sourceUrl.mockResolvedValue('https://example.test/support.png');
    prepareDraft.mockResolvedValue({ retryAfterMs: 1000 });
    TestBed.configureTestingModule({
      imports: [CaseWorkspace],
      providers: [
        provideRouter([]),
        {provide:CasesService,useValue:{addReplyDocument:vi.fn()}},
        {
          provide: CaseWorkspaceService,
          useValue: { load, sourceUrl, start, advance, answer, reviewPlan, prepareDraft, saveDraftEdit, trackHelpline },
        },
      ],
    });
  });
  async function setup() {
    const fixture = TestBed.createComponent(CaseWorkspace);
    fixture.componentRef.setInput('caseId', 'case');
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    return { fixture, page: fixture.nativeElement as HTMLElement };
  }
  it('restores the saved facts and opens their document and quote without a model request', async () => {
    const { fixture, page } = await setup();
    expect(page.textContent).toContain('Saved refund case');
    expect(page.textContent).toContain('Needs your check');
    page.querySelector<HTMLButtonElement>('[data-fact-field="refund_amount"]')!.click();
    await fixture.whenStable();
    expect(sourceUrl).toHaveBeenCalledWith(saved.documents[0]);
    expect(page.querySelector('blockquote')?.textContent).toContain('Refund INR 9999');
    expect(page.querySelector('app-source-panel img')?.getAttribute('src')).toBe(
      'https://example.test/support.png',
    );
    expect(start).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
  });
  it('offers a retry for a failed source without restarting reading', async () => {
    sourceUrl.mockRejectedValueOnce(new Error('Could not open this document.'));
    const { fixture, page } = await setup();
    page.querySelector<HTMLButtonElement>('[data-fact-field="refund_amount"]')!.click();
    await fixture.whenStable();
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('Could not open');
    const retry = Array.from(page.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry opening'),
    )!;
    retry.click();
    await fixture.whenStable();
    expect(sourceUrl).toHaveBeenCalledTimes(2);
    expect(advance).not.toHaveBeenCalled();
  });
  it('uses roving keyboard tabs and labels the visible panel', async () => {
    const { fixture, page } = await setup();
    const tab = page.querySelector<HTMLButtonElement>('#case-tab-facts')!;
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await fixture.whenStable();
    expect(page.querySelector('#case-tab-activity')?.getAttribute('aria-selected')).toBe('true');
    expect(page.querySelector('[role="tabpanel"]')?.getAttribute('aria-labelledby')).toBe(
      'case-tab-activity',
    );
    expect(page.querySelectorAll('[role="tab"][tabindex="0"]')).toHaveLength(1);
  });
  it('shows a plain unavailable-case message and My cases link', async () => {
    load.mockRejectedValue(new Error('This case is not available in this browser.'));
    const { page } = await setup();
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('not available');
    expect(page.querySelector('a')?.getAttribute('href')).toBe('/cases');
  });
  it('shows one stored conflict question and resumes after its answer without a reload', async () => {
    const waiting = {
      ...saved,
      run: { ...saved.run!, status: 'waiting_for_user' },
      questions: [
        {
          id: 'q',
          run_id: 'run',
          kind: 'conflict',
          field: 'refund_amount',
          prompt: 'Which refund amount?',
          options: [{ id: 'one', label: 'INR 9999', value: 'INR 9999' }],
          answer: null,
          answered_at: null,
        },
      ],
    } as WorkspaceRows;
    load
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue({
        ...saved,
        run: { ...saved.run!, status: 'running', phase: 'investigating', turn: 8 },
      });
    answer.mockResolvedValue({ run: { ...saved.run!, status: 'running' }, events: [] });
    advance.mockResolvedValue({
      run: { ...saved.run!, status: 'plan_ready', phase: 'done' },
      events: [],
    });
    const { fixture, page } = await setup();
    expect(page.querySelectorAll('app-question-card')).toHaveLength(1);
    expect(page.textContent).toContain(
      'Answer the question below to continue. Your progress is saved.',
    );
    page.querySelector<HTMLButtonElement>('app-question-card button')!.click();
    await fixture.whenStable();
    expect(answer).toHaveBeenCalledExactlyOnceWith('q', { optionId: 'one' });
    expect(advance).toHaveBeenCalledTimes(1);
    expect(page.querySelector('app-question-card')).toBeNull();
  });
  it.each([0, 1])(
    'opens the saved step %s plan with its checked source and no draft or model call',
    async (step) => {
      load.mockResolvedValue({
        ...saved,
        plan: { ...proposal, ladder_step: step },
        guidance: [rule],
      });
      const { page } = await setup();
      expect(page.querySelector('#case-tab-plan')?.getAttribute('aria-selected')).toBe('true');
      expect(page.querySelector('app-plan-panel')?.textContent).toContain('Scripted checked rule.');
      expect(page.querySelector('app-plan-panel')?.textContent).toContain('checked 2026-10-02');
      expect(page.querySelector('app-plan-panel a')?.getAttribute('href')).toBe(rule.source_url);
      expect(page.querySelector('app-complaint-draft')).toBeNull();
      expect(advance).not.toHaveBeenCalled();
      if (step === 0) expect(page.textContent).toContain('nothing to send yet');
    },
  );
  it.each(['approve', 'reject', 'change'] as const)(
    'persists %s and prepares a complaint only after approval',
    async (action) => {
      const pending = { ...saved, plan: proposal, guidance: [rule] };
      load
        .mockResolvedValueOnce(pending)
        .mockResolvedValue({
          ...pending,
          plan: {
            ...proposal,
            approved_at: action === 'approve' ? '2026-10-02' : null,
            rejected_at: action === 'approve' ? null : '2026-10-02',
          },
          run: { ...saved.run!, status: action === 'change' ? 'waiting_for_user' : 'completed' },
          questions:
            action === 'change'
              ? [
                  {
                    id: 'change-question',
                    kind: 'confirm',
                    field: null,
                    prompt: 'What would you like to change in this plan?',
                    options: [],
                    answer: null,
                    answered_at: null,
                  },
                ]
              : [],
        });
      reviewPlan.mockResolvedValue(undefined);
      const { page, fixture } = await setup();
      const label =
        action === 'approve'
          ? 'Approve this plan'
          : action === 'reject'
            ? 'Reject this'
            : 'Request a change';
      Array.from(page.querySelectorAll<HTMLButtonElement>('app-plan-panel button'))
        .find((button) => button.textContent?.includes(label))!
        .click();
      await fixture.whenStable();
      expect(reviewPlan).toHaveBeenCalledExactlyOnceWith('plan', action);
      expect(advance).not.toHaveBeenCalled();
      expect(prepareDraft).not.toHaveBeenCalled();
      if (action === 'approve') expect(page.textContent).toContain('You approved this plan.');
      if (action === 'change') {
        expect(page.textContent).toContain('Needs your answer');
        expect(page.textContent).toContain('Your requested change will be considered');
      }
    },
  );
  it('never drafts an approved wait plan', async () => {
    const pending = { ...saved, plan: { ...proposal, ladder_step: 0 }, guidance: [rule] };
    load
      .mockResolvedValueOnce(pending)
      .mockResolvedValue({ ...pending, plan: { ...pending.plan, approved_at: '2026-10-02' } });
    const { page, fixture } = await setup();
    Array.from(page.querySelectorAll<HTMLButtonElement>('app-plan-panel button'))
      .find((b) => b.textContent?.includes('Accept'))!
      .click();
    await fixture.whenStable();
    expect(prepareDraft).not.toHaveBeenCalled();
  });
  it('offers the wait date as a local calendar file without investigation or drafting', async () => {
    const waitingPlan = { ...proposal, ladder_step: 0, dates: { refund_due: '2026-10-10' } };
    load.mockResolvedValue({ ...saved, plan: waitingPlan, guidance: [rule] });
    const { page } = await setup();
    expect(Array.from(page.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.includes('Add refund date to calendar'))).toBeDefined();
    expect(start).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(prepareDraft).not.toHaveBeenCalled();
  });
  it('keeps step three information only without an approval button', async () => {
    load.mockResolvedValue({ ...saved, plan: { ...proposal, ladder_step: 3 }, guidance: [rule] });
    const { page } = await setup();
    expect(page.textContent).toContain('Information only.');
    expect(page.querySelectorAll('app-plan-panel button')).toHaveLength(0);
  });
  it('lets an approved user choose basic recovery before spending a drafting call', async () => {
    load.mockResolvedValue({ ...saved, plan:{...proposal,approved_at:'2026-10-02'},guidance:[rule] });
    const { fixture, page } = await setup();
    expect(prepareDraft).not.toHaveBeenCalled();
    page.querySelector<HTMLButtonElement>('#case-tab-complaint')!.click();
    await fixture.whenStable();
    Array.from(page.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('Use basic complaint'))!.click();
    await fixture.whenStable();
    expect(prepareDraft).toHaveBeenCalledExactlyOnceWith('plan','basic');
    expect(advance).not.toHaveBeenCalled();
  });
  it('keeps the step-two complaint available during an AI outage and saves suggestions only after review', async () => {
    const helpline = { ...proposal, ladder_step: 2, approved_at: '2026-10-02' } as const;
    const basic: DraftRow = {
      id: 'basic', user_id: 'owner', case_id: 'case', plan_id: 'plan', kind: 'helpline',
      version: 1, template_md: 'Please help with my refund.', rendered_md: 'Please help with my refund.',
      lint: { generationKind: 'code_basic', generatedOn: '2026-10-02' },
      edited_by_user: false, created_at: '2026-10-02',
    };
    const suggestion = { draftId: basic.id, modelId: 'fixture-model', text: 'I would appreciate assistance with this pending refund.' };
    load.mockResolvedValue({ ...saved, plan: helpline, guidance: [{ ...rule, applies_to_steps: [2] }] });
    prepareDraft.mockResolvedValueOnce({ draft: basic })
      .mockRejectedValueOnce(new ApiError(429, 'quota_exhausted', 'Daily limit reached.')).mockResolvedValueOnce({ rewrite: suggestion });
    saveDraftEdit.mockResolvedValue({ draft: { ...basic, id: 'edited', version: 2, rendered_md: suggestion.text, edited_by_user: true } });
    const { fixture, page } = await setup();
    const click = async (label: string) => {
      Array.from(page.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === label)!.click();
      await fixture.whenStable();
    };
    page.querySelector<HTMLButtonElement>('#case-tab-complaint')!.click();
    await fixture.whenStable();
    expect(page.textContent).not.toContain('Suggest AI wording');
    await click('Prepare basic complaint');
    expect(prepareDraft).toHaveBeenNthCalledWith(1, 'plan', undefined);
    const editor = page.querySelector<HTMLTextAreaElement>('#complaint-text')!;
    expect(editor.value).toBe(basic.rendered_md);

    await click('Suggest AI wording');
    expect(page.textContent).toContain('Daily limit reached. You can still use your basic complaint');
    expect(editor.value).toBe(basic.rendered_md);
    expect(page.textContent).toContain('Showing saved version 1');
    await click('Suggest AI wording');
    expect(prepareDraft).toHaveBeenNthCalledWith(3, 'plan', 'rewrite');
    expect(page.textContent).toContain(suggestion.text);
    expect(editor.value).toBe(basic.rendered_md);
    await click('Use in editor');
    expect(editor.value).toBe(suggestion.text);
    expect(page.textContent).toContain('You have unsaved edits');
    expect(saveDraftEdit).not.toHaveBeenCalled();
    await click('Save edits');
    expect(saveDraftEdit).toHaveBeenCalledExactlyOnceWith({ draftId: basic.id, text: suggestion.text, userStatements: [] });
    expect(page.textContent).toContain('Showing saved version 2');
  });

  it('reopens fact review from the stale approved plan and shows the missing amount question', async () => {
    const helpline = { ...proposal, ladder_step: 2, approved_at: '2026-10-02' } as const;
    load.mockResolvedValueOnce({ ...saved, plan: helpline, guidance: [{ ...rule, applies_to_steps: [2] }] })
      .mockResolvedValue({ ...saved, plan:null,
        run:{...saved.run,status:'waiting_for_user',phase:'investigating'},
        questions:[{id:'refund-question',kind:'confirm',field:'refund_amount',prompt:'What value should we use for refund amount?',options:[],answer:null,answered_at:null}] });
    prepareDraft.mockRejectedValueOnce(new ApiError(409, 'basic_facts_unavailable', 'Confirm refund amount.'))
      .mockResolvedValueOnce({ reviewStarted:true });
    const { fixture, page } = await setup();
    page.querySelector<HTMLButtonElement>('#case-tab-complaint')!.click();
    await fixture.whenStable();
    [...page.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim()==='Prepare basic complaint')!.click();
    await fixture.whenStable();
    [...page.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim()==='Review complaint facts')!.click();
    await fixture.whenStable();
    expect(prepareDraft).toHaveBeenLastCalledWith('plan','review_facts');
    expect(page.textContent).toContain('What value should we use for refund amount?');
  });

  it.each(['unresolved', 'resolved'] as const)(
    'keeps the filing and saved complaint read-only after an NCH %s outcome',
    async outcome => {
      const plan: PlanRow = { ...proposal, ladder_step: 2, approved_at:'2026-10-02',
        sent_on:'2026-10-04', helpline_docket:'NCH-EXAMPLE' };
      const draft = {
        id:'helpline-draft', case_id:'case', user_id:'owner', plan_id:plan.id, kind:'helpline',
        version:1, template_md:'Example complaint', rendered_md:'Example complaint [E01]\n{{you:name}}',
        lint:{}, edited_by_user:false, created_at:'2026-10-02',
      } satisfies DraftRow;
      const filedHelpline = { plan, draft };
      const sentComplaint = { ...proposal, id:'old-step-one', sent_on:'2026-10-01' };
      const initial = { ...saved, case:{ ...saved.case, status:'sent' }, plan, draft, filedHelpline,
        sentComplaint, guidance:[{ ...rule, applies_to_steps:[2] }] };
      load.mockResolvedValueOnce(initial).mockResolvedValue({
        ...initial, case:{ ...saved.case, status:outcome === 'resolved' ? 'resolved' : 'plan_ready' },
        filedHelpline:{ plan:{ ...plan, helpline_outcome:outcome }, draft },
        run:{ ...saved.run, status:outcome === 'resolved' ? 'completed' : 'plan_ready',
          agent_state:{ next_step:{ outcome:outcome === 'resolved' ? 'resolved' : 'ladder' } } },
        draft:null, plan:outcome === 'resolved' ? null : { ...proposal, id:'step-three', ladder_step:3 },
        guidance:[{ ...rule, applies_to_steps:[3] }],
      });
      trackHelpline.mockResolvedValue(undefined);
      const { fixture, page } = await setup();
      expect(page.textContent).toContain('Find the 30-day NCH follow-up date on the Complaint tab.');
      expect(page.textContent).not.toContain('The dates are based on your recorded sent date.');
      expect(page.querySelector('app-outcome-panel')).toBeNull();
      page.querySelector<HTMLButtonElement>('#case-tab-complaint')!.click();
      await fixture.whenStable();
      [...page.querySelectorAll('button')].find(button =>
        button.textContent?.trim() === (outcome === 'resolved' ? 'Resolved' : 'Still unresolved'))!.click();
      await fixture.whenStable();

      expect(trackHelpline).toHaveBeenCalledExactlyOnceWith(plan.id, { action:outcome });
      expect(page.textContent).toContain(outcome === 'resolved' ? 'You recorded that the grievance was resolved.' :
        'Review the Plan tab for information-only Consumer Commission (e-Jagriti) guidance.');
      expect(page.textContent).not.toContain('choose whether to accept, request a change, or reject it');
      expect(page.querySelector('app-outcome-panel')).toBeNull();
      expect(page.querySelector('app-helpline-tracking')).toBeNull();
      expect(page.querySelector('app-draft-editor')).toBeNull();
      const record = page.querySelector('.filed-helpline')!;
      expect(record.textContent).toContain('2026-10-04');
      expect(record.textContent).toContain('NCH-EXAMPLE');
      expect(record.querySelector('details')?.textContent).toContain('Example complaint [E01]');
      expect(record.querySelector('details')?.textContent).toContain('[your name]');
    },
  );

  it('accepts waiting dates for an already sent step-one complaint without preparing another letter',async()=>{
    const waiting={...saved,plan:{...proposal,sent_on:'2026-10-01'},guidance:[rule]};
    load.mockResolvedValueOnce(waiting).mockResolvedValue({...waiting,plan:{...waiting.plan,approved_at:'2026-10-02'}});
    const {fixture,page}=await setup();
    expect(page.textContent).toContain('already recorded as sent');
    Array.from(page.querySelectorAll<HTMLButtonElement>('app-plan-panel button')).find(b=>b.textContent?.includes('Accept this waiting plan'))!.click();
    await fixture.whenStable();expect(prepareDraft).not.toHaveBeenCalled();
  });
});
