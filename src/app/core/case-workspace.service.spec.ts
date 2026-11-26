import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { EVIDENCE_BUCKET } from '@shared/limits';
import { ApiService } from './api.service';
import { SupabaseService } from './supabase.service';
import { CaseWorkspaceService } from './case-workspace.service';

describe('CaseWorkspaceService', () => {
  const from = vi.fn();
  const signed = vi.fn();
  const bucket = vi.fn();
  const post = vi.fn();
  const rpc = vi.fn();
  const rows: Record<string, unknown[]> = {};
  let service: CaseWorkspaceService;
  beforeEach(() => {
    vi.resetAllMocks();
    Object.assign(rows, {
      cases: [{ id: 'case' }],
      documents: [],
      evidence_items: [],
      case_facts: [],
      agent_runs: [{ id: 'latest', turn: 7 }],
      agent_events: [{ run_id: 'older' }, { run_id: 'latest' }],
      plans: [],
      guidance: [],
      drafts: [],
    });
    from.mockImplementation((table: string) => {
      const query = {
        select: vi.fn(),
        eq: vi.fn(),
        order: vi.fn(),
        limit: vi.fn(),
        maybeSingle: async () => ({ data: rows[table]?.[0] ?? null, error: null }),
        returns: async () => ({ data: rows[table], error: null }),
      };
      for (const method of [query.select, query.eq, query.order, query.limit])
        method.mockReturnValue(query);
      return query;
    });
    signed.mockResolvedValue({ data: { signedUrl: 'signed' }, error: null });
    bucket.mockReturnValue({ createSignedUrl: signed });
    TestBed.configureTestingModule({
      providers: [
        {
          provide: SupabaseService,
          useValue: {
            ensureSignedIn: async () => {},
            client: { from, rpc, storage: { from: bucket } },
          },
        },
        { provide: ApiService, useValue: { post } },
      ],
    });
    service = TestBed.inject(CaseWorkspaceService);
  });
  it('loads caller-scoped saved rows and only events from the latest run', async () => {
    const data = await service.load('case');
    expect(data.run?.turn).toBe(7);
    expect(data.events).toEqual([{ run_id: 'latest' }]);
    for (const [index, result] of from.mock.results.entries()) {
      if (from.mock.calls[index]?.[0] === 'guidance') continue;
      const query = result.value as { eq: ReturnType<typeof vi.fn> };
      expect(query.eq).toHaveBeenCalledWith(
        result === from.mock.results[0] ? 'id' : 'case_id',
        'case',
      );
    }
    expect(post).not.toHaveBeenCalled();
  });
  it('reviews a plan through one caller-scoped transaction without a model call', async () => {
    rpc.mockResolvedValue({ data: { plan: { id: 'plan' } }, error: null });
    await service.reviewPlan('plan', 'approve');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('review_plan', {
      p_plan_id: 'plan',
      p_action: 'approve',
    });
    expect(post).not.toHaveBeenCalled();
  });
  it('restores only the latest draft of the current approved plan without generating', async () => {
    rows['plans'] = [
      { id: 'plan', run_id: 'latest', approved_at: '2026-10-02', rejected_at: null },
    ];
    rows['drafts'] = [
      { id: 'other', plan_id: 'old', version: 9 },
      { id: 'edited', plan_id: 'plan', version: 2 },
      { id: 'original', plan_id: 'plan', version: 1 },
    ];
    expect((await service.load('case')).draft?.id).toBe('edited');
    expect(post).not.toHaveBeenCalled();
    rows['plans'] = [{ id: 'plan', run_id: 'latest', approved_at: null }];
    expect((await service.load('case')).draft).toBeNull();
  });
  it.each(['plan_ready', 'resolved'])('retains the filed NCH record separately from the current %s run', async status => {
    rows['cases'] = [{ id: 'case', status }];
    const filed = { id: 'nch', run_id: 'earlier', ladder_step: 2, approved_at: '2026-10-02',
      sent_on: '2026-10-03', helpline_docket: 'NCH-EXAMPLE' };
    rows['plans'] = [
      ...(status === 'plan_ready' ? [{ id: 'step-three', run_id: 'latest', ladder_step: 3 }] : []),
      { ...filed, id: 'unfiled', sent_on: null }, filed,
    ];
    const latest = { id: 'latest-nch-draft', plan_id: 'nch', version: 2 };
    rows['drafts'] = [{ id: 'unrelated', plan_id: 'other', version: 5 }, latest,
      { id: 'original-nch-draft', plan_id: 'nch', version: 1 }];
    const data = await service.load('case');
    expect(data.filedHelpline).toEqual({ plan: filed, draft: latest });
    expect(data.draft).toBeNull();
    expect(data.plan?.id ?? null).toBe(status === 'plan_ready' ? 'step-three' : null);
  });

  it('routes generation and versioned edits through ApiService', async () => {
    post.mockResolvedValue({ draft: { id: 'draft' } });
    await service.prepareDraft('plan');
    await service.saveDraftEdit({
      draftId: 'draft',
      text: 'Hello {{you:name}}',
      userStatements: ['TX99887766'],
    });
    expect(post.mock.calls).toEqual([
      ['agent/draft', { planId: 'plan' }],
      [
        'agent/draft-edit',
        { draftId: 'draft', text: 'Hello {{you:name}}', userStatements: ['TX99887766'] },
      ],
    ]);
  });
  it('does not try to start or load children of an unavailable case', async () => {
    rows['cases'] = [];
    await expect(service.load('gone')).rejects.toThrow('not available in this browser');
    expect(from).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });
  it('records a sent date without starting or advancing investigation', async () => {
    const result = { plan: { id: 'plan', sent_on: '2026-10-01' }, fact: { status: 'user' } };
    post.mockResolvedValue(result);
    expect(await service.markSent('plan', '2026-10-01')).toEqual(result);
    expect(post).toHaveBeenCalledExactlyOnceWith('agent/sent', {
      planId: 'plan', sentOn: '2026-10-01',
    });
    expect(rpc).not.toHaveBeenCalled();
  });
  it('saves an outcome through ApiService without directly changing facts or making an advance call',async()=>{
    const input={planId:'plan',requestId:'request',outcome:'refused' as const,replyDocumentId:'reply'};
    post.mockResolvedValue({run:{id:'continued'}});
    expect(await service.recordOutcome(input)).toEqual({run:{id:'continued'}});
    expect(post).toHaveBeenCalledExactlyOnceWith('agent/outcome',input);
    expect(rpc).not.toHaveBeenCalled();expect(from).not.toHaveBeenCalled();
  });
  it('requests a short-lived private URL without making a model call', async () => {
    const document = { storage_path: 'owner/case/source.png' } as Parameters<
      CaseWorkspaceService['sourceUrl']
    >[0];
    expect(await service.sourceUrl(document)).toBe('signed');
    expect(bucket).toHaveBeenCalledWith(EVIDENCE_BUCKET);
    expect(signed).toHaveBeenCalledWith(document.storage_path, 600);
    expect(post).not.toHaveBeenCalled();
  });
});
