import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunRow, CaseFactRow } from '../../shared/database.js';
import { HttpError } from '../../server/http.js';
import { nextStep as calculateStep } from '../../server/ladder/engine.js';
import { buildFactSheet } from '../../server/facts/build-fact-sheet.js';
import { actionableFields } from '../../server/agent/actions.js';
import { advanceInvestigation, type AgentSnapshot, type InvestigationChanges, type InvestigationDependencies, type InvestigationStore } from '../../server/agent/loop.js';

describe('one model-chosen investigation step', () => {
  let run: AgentRunRow; let snapshot: AgentSnapshot;
  const claim = vi.fn(); const release = vi.fn(); const finishStep = vi.fn();
  const choose = vi.fn(); const charge = vi.fn(); const check = vi.fn(); const reread = vi.fn(); const nextStep = vi.fn();
  let store: InvestigationStore; let deps: InvestigationDependencies;
  beforeEach(() => {
    vi.resetAllMocks();
    run = { id: '11111111-1111-4111-8111-111111111111', case_id: '22222222-2222-4222-8222-222222222222',
      user_id: 'owner', status: 'running', phase: 'investigating', turn: 0, agent_steps: 0, max_agent_steps: 10,
      agent_state: { quotes_checked: true }, reader_state: {}, processing_token: null, processing_started_at: null,
      model: null, error: null, started_at: '', ended_at: null };
    snapshot = { documents: [], evidence: [], facts: [], questions: [] };
    claim.mockImplementation(async () => ({ ...run, processing_token: 'claimed' })); release.mockResolvedValue(undefined);
    finishStep.mockImplementation(async (_run: AgentRunRow, changes: InvestigationChanges) => {
      run = { ...run, turn: run.turn + 1, agent_steps: run.agent_steps + (changes.count_step ? 1 : 0),
        status: changes.status ?? 'running', agent_state: changes.state ?? run.agent_state, processing_token: null };
      if (changes.question) snapshot.questions.push({ ...changes.question, run_id: run.id, case_id: run.case_id, user_id: run.user_id, answer: null, answered_at: null, created_at: '' });
      return { run, events: [], ...(changes.question ? { question: snapshot.questions.at(-1) } : {}) };
    });
    choose.mockResolvedValue({ name: 'get_next_step', input: {} });
    charge.mockResolvedValue(undefined); check.mockResolvedValue({ evidence: [], facts: [] });
    nextStep.mockResolvedValue({ outcome: 'ladder', step: 1, reasons: [], dates: { refund_due: '2026-09-24' } });
    store = { getRun: async () => run, claim, release, snapshot: async () => snapshot, finishStep,
      searchGuidance: async () => [{ id: 'checked-rule', title: 'Checked rule', body: 'Test', source_name: 'Test', source_url: 'https://example.org', checked_on: '2026-10-02', applies_to_steps: [1] }] };
    deps = { choose, charge, check, reread, nextStep };
  });

  it('runs get_next_step, then proposes a plan on the next request', async () => {
    await advanceInvestigation(store, deps, run.id, 0);
    expect(choose).toHaveBeenCalledTimes(1); expect(charge).toHaveBeenCalledTimes(1); expect(nextStep).toHaveBeenCalledTimes(1);
    choose.mockResolvedValue({ name: 'propose_plan', input: { summary: 'Ask for the refund.', guidance_ids: ['checked-rule'] } });
    await advanceInvestigation(store, deps, run.id, 1);
    expect(run.status).toBe('plan_ready'); expect(run.agent_steps).toBe(2);
    expect(finishStep.mock.calls[1]?.[1]).toMatchObject({ plan: { ladder_step: 1, dates: { refund_due: '2026-09-24' } } });
    expect(charge.mock.invocationCallOrder[0]).toBeLessThan(choose.mock.invocationCallOrder[0]!);
  });
  it('loads code-required guidance within the single ladder tool, saving a separate model choice', async () => {
    nextStep.mockResolvedValue({ outcome: 'ladder', step: 1, reasons: [{ guidanceIds: ['checked-rule'] }], dates: { today: '2026-10-06' } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(run.agent_state.checked_guidance?.map(g => g.id)).toEqual(['checked-rule']);
    expect(choose).toHaveBeenCalledTimes(1); expect(charge).toHaveBeenCalledTimes(1);
    expect(run.agent_steps).toBe(1);
  });
  it('forces the real source alternatives after one repeated get_next_step',async()=>{
    snapshot.facts=[{field:'refund_amount',status:'conflict',value_norm:null}] as CaseFactRow[];
    snapshot.evidence=[{field:'refund_amount',value_text:'INR 9,999.00',quote_verified:true},{field:'refund_amount',value_text:'INR 8,999.00',quote_verified:true}] as AgentSnapshot['evidence'];
    await advanceInvestigation(store,deps,run.id,0);
    await advanceInvestigation(store,deps,run.id,1);
    expect(choose).toHaveBeenCalledTimes(2);expect(nextStep).toHaveBeenCalledTimes(1);
    expect(run.agent_steps).toBe(1);expect(run.status).toBe('waiting_for_user');
    expect(snapshot.questions[0]).toMatchObject({field:'refund_amount',kind:'conflict',options:[{value:'INR 9,999.00'},{value:'INR 8,999.00'}]});
    expect(finishStep.mock.calls[1]?.[1]).toMatchObject({count_step:false,events:expect.arrayContaining([expect.objectContaining({type:'decision',payload:expect.objectContaining({action:'repeat_guard'})})])});
  });
  it('stops a repeated unchanged action clearly when there is no open conflict',async()=>{
    await advanceInvestigation(store,deps,run.id,0);await advanceInvestigation(store,deps,run.id,1);
    expect(run.status).toBe('failed');expect(run.agent_steps).toBe(1);expect(nextStep).toHaveBeenCalledTimes(1);
    expect(finishStep.mock.calls[1]?.[1]).toMatchObject({error:expect.stringContaining('same step')});
  });
  it('recognises rephrased rereads of the same document as the same unsuccessful action',async()=>{
    snapshot.facts=[{field:'refund_amount',status:'conflict',value_norm:null}] as CaseFactRow[];
    snapshot.evidence=[{field:'refund_amount',value_text:'9999',quote_verified:true},{field:'refund_amount',value_text:'8999',quote_verified:true}] as AgentSnapshot['evidence'];
    snapshot.documents=[{id:'33333333-3333-4333-8333-333333333333',label:'E02'}] as AgentSnapshot['documents'];
    choose.mockResolvedValueOnce({name:'reread_document',input:{document_id:snapshot.documents[0]!.id,question:'What is the refund amount stated in E02?'}})
      .mockResolvedValueOnce({name:'reread_document',input:{document_id:snapshot.documents[0]!.id,question:'What is the exact refund amount stated in the refund message?'}});
    reread.mockResolvedValue({docType:'refund_message',readable:true,facts:[]});
    await advanceInvestigation(store,deps,run.id,0);await advanceInvestigation(store,deps,run.id,1);
    await advanceInvestigation(store,deps,run.id,2);await advanceInvestigation(store,deps,run.id,3);
    expect(choose).toHaveBeenCalledTimes(2);expect(reread).toHaveBeenCalledTimes(1);expect(run.agent_steps).toBe(1);expect(run.status).toBe('waiting_for_user');
  });
  it('pauses a written-refusal outcome when the reply conflicts with the refund amount', async () => {
    run.agent_state.outcome_update = { plan_id: 'plan', request_id:'request', outcome: 'refused',
      recorded_on: '2026-10-02', reply_document_id: 'reply' };
    snapshot.documents = [{ id:'reply', read_status:'read' }] as AgentSnapshot['documents'];
    const shown = [
      ['refund_due_date','2026-09-24'],['merchant_name','Fictional Market'],['order_id','MK-001'],
      ['refund_received','No'],['complaint_sent_date','2026-09-25'],['complaint_refused','Yes'],
      ['refund_amount','9999'],['refund_amount','7999'],
    ];
    snapshot.evidence = shown.map(([field,value],index) => ({
      id: String(index), field, value_text: value, source:'document', quote: value, quote_verified:true,
      document_id: index === 7 ? 'reply' : 'merchant-message',
    })) as AgentSnapshot['evidence'];
    snapshot.facts = buildFactSheet(snapshot.evidence) as CaseFactRow[];
    const decision = calculateStep(snapshot.facts, '2026-10-02');
    expect(decision.step).toBe(2);
    run.agent_state.next_step = { ...decision };
    expect(actionableFields(snapshot,run)).toEqual(['refund_amount']);
    nextStep.mockResolvedValue(decision);
    await advanceInvestigation(store,deps,run.id,0);
    expect(finishStep.mock.calls[0]?.[1]).toMatchObject({
      status:'waiting_for_user', question:{kind:'conflict',field:'refund_amount'},
    });
    expect(finishStep.mock.calls[0]?.[1]).not.toHaveProperty('plan');
    expect(charge).not.toHaveBeenCalled();
  });

  it('requires usable refund facts before proposing an actionable plan', () => {
    run.agent_state.next_step = { outcome:'ladder',step:2,canDraft:true };
    snapshot.facts = [
      { field:'merchant_name',status:'user',value_norm:{kind:'text',value:'seller'} },
      { field:'order_id',status:'user',value_norm:{kind:'absent',value:false} },
      { field:'refund_amount',status:'user',value_norm:{kind:'amount',decimal:'50.00'} },
      { field:'refund_received',status:'user',value_norm:{kind:'boolean',value:true} },
    ].map((fact, index) => ({
      id: String(index), case_id: run.case_id, user_id: run.user_id, value_text: null,
      evidence_item_id: null, confirmed_by_user: false, created_at: '', updated_at: '',
      ...fact, status: 'user' as const,
    }));
    expect(actionableFields(snapshot,run)).toEqual(['order_id','refund_received']);
  });

  it('recomputes a recorded refund outcome without charging or choosing a model tool',async()=>{
    run.agent_state.outcome_update={plan_id:'plan',request_id:'request',outcome:'refunded',recorded_on:'2026-10-02'};
    nextStep.mockResolvedValue({outcome:'resolved',reasons:[{text:'You recorded that the refund arrived.'}],dates:{today:'2026-10-02'}});
    await advanceInvestigation(store,deps,run.id,0);
    expect(run.status).toBe('completed');
    expect(charge).not.toHaveBeenCalled();expect(choose).not.toHaveBeenCalled();
    expect(finishStep.mock.calls[0]?.[1]).toMatchObject({events:[{type:'decision',payload:{action:'outcome_recomputed'}}]});
  });
  it('retains code assumption notes and requires the decision’s applicable guidance', async () => {
    run.agent_state.next_step = { outcome: 'ladder', step: 1, reasons: [{ text: 'Overdue.', guidanceIds: ['checked-rule'] }], dates: { refund_due: '2026-09-24' }, notes: ["Nivaran's working assumption, not a rule."] };
    choose.mockResolvedValue({ name: 'propose_plan', input: { summary: 'Ask for the refund.', guidance_ids: ['checked-rule'] } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(finishStep.mock.calls[0]?.[1]).toMatchObject({ plan: { reasons: [expect.objectContaining({text:'Overdue.'}), {code:'calculation_note',text:"Nivaran's working assumption, not a rule."}] } });
  });
  it.each(['missing', 'wrong_step'])('refuses a plan with %s guidance', async mode => {
    run.agent_state.next_step = { outcome: 'ladder', step: 0, reasons: [{ text: 'Wait.', guidanceIds: ['required-rule'] }], dates: {}, notes: [] };
    choose.mockResolvedValue({ name: 'propose_plan', input: { summary: 'Wait.', guidance_ids: [mode==='missing' ? 'nonexistent' : 'checked-rule'] } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(run.status).toBe('running'); expect(finishStep.mock.calls[0]?.[1]).not.toHaveProperty('plan');
  });
  it.each(['resolved', 'bank_delay'])('ends the %s branch without proposing a complaint', async outcome => {
    nextStep.mockResolvedValue({ outcome, reasons: [], dates: {}, notes: [] });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(finishStep.mock.calls[0]?.[1]).toMatchObject({ status: 'completed', phase: 'done' });
    expect(finishStep.mock.calls[0]?.[1]).not.toHaveProperty('plan');
  });
  it('pauses for a conflict, resumes its actual answer without another model call', async () => {
    snapshot.facts = [{ field: 'refund_amount', status: 'conflict' }] as CaseFactRow[];
    choose.mockResolvedValue({ name: 'ask_user', input: { field: 'refund_amount', question: 'Which is right?', options: ['9999', '8999'] } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(run.status).toBe('waiting_for_user');
    const question = snapshot.questions[0]!; question.answer = { optionId: 'option-2' }; question.answered_at = '2026-10-02';
    await advanceInvestigation(store, deps, run.id, 1);
    expect(choose).toHaveBeenCalledTimes(1);
    expect(finishStep.mock.calls[1]?.[1]).toMatchObject({ status: 'running', statement: { field: 'refund_amount', value_text: '8999' },
      facts: [expect.objectContaining({ status: 'user', confirmed_by_user: true })] });
  });
  it('queues a reread and reads it on a separate request before asking about a gap', async () => {
    snapshot.documents = [{ id: '33333333-3333-4333-8333-333333333333', mime_type: 'application/pdf', label: 'E01' }] as AgentSnapshot['documents'];
    choose.mockResolvedValue({ name: 'reread_document', input: { document_id: snapshot.documents[0]!.id, question: 'Is an order ID stated?' } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(reread).not.toHaveBeenCalled();
    reread.mockResolvedValue({ docType: 'invoice', readable: true, facts: [] });
    await advanceInvestigation(store, deps, run.id, 1);
    expect(choose).toHaveBeenCalledTimes(1); expect(reread).toHaveBeenCalledTimes(1);
    expect(run.agent_state.quotes_checked).toBe(false);
    run.agent_state.quotes_checked = true;
    choose.mockResolvedValue({ name: 'ask_user', input: { field: 'order_id', question: 'What is the order ID?', options: [] } });
    await advanceInvestigation(store, deps, run.id, 2); expect(run.status).toBe('waiting_for_user');
  });
  it('ends an out-of-scope case without a plan', async () => {
    choose.mockResolvedValue({ name: 'mark_out_of_scope', input: { reason: 'This is a bank transfer dispute.' } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(run.status).toBe('out_of_scope'); expect(finishStep.mock.calls[0]?.[1]).not.toHaveProperty('plan');
  });
  it('stops at the step ceiling without spending another call', async () => {
    run.agent_steps = 10; await advanceInvestigation(store, deps, run.id, 0);
    expect(choose).not.toHaveBeenCalled(); expect(charge).not.toHaveBeenCalled(); expect(run.status).toBe('failed');
  });
  it('records invalid input as an error and counts the chosen step', async () => {
    choose.mockResolvedValue({ name: 'ask_user', input: { field: 'unsupported', question: 'Which?', options: [] } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(run.agent_steps).toBe(1); expect(finishStep.mock.calls[0]?.[1]).toMatchObject({ events: [expect.objectContaining({ type: 'tool_call' }), expect.objectContaining({ type: 'error' })] });
  });
  it('confirms quotes before any tool-using call, using its own request', async () => {
    run.agent_state.quotes_checked = false;
    await advanceInvestigation(store, deps, run.id, 0);
    expect(check).toHaveBeenCalledTimes(1); expect(choose).not.toHaveBeenCalled(); expect(charge).not.toHaveBeenCalled();
    expect(run.agent_state.quotes_checked).toBe(true);
  });
  it('refuses a charge without bumping the turn', async () => {
    charge.mockRejectedValue(new HttpError(429, 'quota_exhausted', 'Daily limit reached.'));
    await expect(advanceInvestigation(store, deps, run.id, 0)).rejects.toMatchObject({ code: 'quota_exhausted' });
    expect(choose).not.toHaveBeenCalled(); expect(finishStep).not.toHaveBeenCalled(); expect(release).toHaveBeenCalled();
  });
  it('preserves the run when the routed chooser refuses logical charging', async () => {
    delete deps.charge;
    choose.mockRejectedValue(new HttpError(429, 'quota_exhausted', 'Daily limit reached.'));
    await expect(advanceInvestigation(store, deps, run.id, 0)).rejects.toMatchObject({ code: 'quota_exhausted' });
    expect(finishStep).not.toHaveBeenCalled(); expect(release).toHaveBeenCalledTimes(1);
    expect(run.turn).toBe(0); expect(run.agent_steps).toBe(0);
  });
  it('waits for the latest question instead of reusing an older answer', async () => {
    snapshot.questions = [
      { id: 'old', field: 'order_id', answer: 'MM-01', answered_at: '2026-10-02' },
      { id: 'new', field: 'refund_amount', answer: null, answered_at: null },
    ] as AgentSnapshot['questions'];
    run.status = 'waiting_for_user';
    await advanceInvestigation(store, deps, run.id, 0);
    expect(claim).not.toHaveBeenCalled(); expect(choose).not.toHaveBeenCalled();
  });
  it('persists the checked guidance search for the next request', async () => {
    choose.mockResolvedValue({ name: 'search_guidance', input: { query: 'refund' } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(run.agent_state.checked_guidance?.[0]?.id).toBe('checked-rule');
  });
  it('keeps its claim until the atomic commit has completed', async () => {
    finishStep.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(release).not.toHaveBeenCalled();
      return { run: { ...run, turn: 1 }, events: [] };
    });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(release).not.toHaveBeenCalled();
  });
  it('does not treat a failed save as a provider error or attempt a second save', async () => {
    run.agent_state.quotes_checked = false;
    finishStep.mockRejectedValueOnce(new Error('Database unavailable'));
    await expect(advanceInvestigation(store, deps, run.id, 0)).rejects.toThrow('Database unavailable');
    expect(finishStep).toHaveBeenCalledTimes(1); expect(release).toHaveBeenCalledTimes(1);
  });
  it('cannot invent a user statement or propose a plan without a code decision', async () => {
    choose.mockResolvedValue({ name: 'record_user_statement', input: { field: 'refund_amount', value: '9999' } });
    await advanceInvestigation(store, deps, run.id, 0);
    expect(finishStep.mock.calls[0]?.[1]).not.toHaveProperty('statement');
    choose.mockResolvedValue({ name: 'propose_plan', input: { summary: 'Send it.', guidance_ids: ['checked-rule'] } });
    await advanceInvestigation(store, deps, run.id, 1); expect(run.status).toBe('running');
    expect(finishStep.mock.calls[1]?.[1]).not.toHaveProperty('plan');
  });
});
