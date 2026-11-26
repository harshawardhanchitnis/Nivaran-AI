import { TestBed } from '@angular/core/testing';
import type { DraftRow } from '@shared/database';
import type { DraftRenderContext } from '@shared/draft-render';
import { DraftEditor } from './draft-editor';
const draft: DraftRow = {
  id: 'draft',
  case_id: 'case',
  user_id: 'owner',
  plan_id: 'plan',
  kind: 'grievance_officer',
  version: 1,
  template_md: 'Please refund {{fact:refund_amount}}.\n\n{{you:name}}\n{{you:contact}}',
  rendered_md: 'Please refund ₹9,999 [your statement].\n\n{{you:name}}\n{{you:contact}}',
  lint: { userStatements: [], generatedOn: '2026-10-02' },
  edited_by_user: false,
  created_at: '2026-10-02',
};
const context: DraftRenderContext = {
  facts: [
    {
      field: 'refund_amount',
      status: 'user',
      value_text: '9999',
      value_norm: { kind: 'amount', decimal: '9999.00' },
      evidence_item_id: null,
    },
  ],
  documents: [],
  evidence: [],
  dates: {},
  today: '2026-10-02',
};
describe('draft editor using the existing letter component', () => {
  async function setup() {
    TestBed.configureTestingModule({ imports: [DraftEditor] });
    const fixture = TestBed.createComponent(DraftEditor);
    fixture.componentRef.setInput('draft', draft);
    fixture.componentRef.setInput('context', context);
    await fixture.whenStable();
    return { fixture, page: fixture.nativeElement as HTMLElement };
  }
  it('flags a typed made-up ID and offers keep/remove, while keeping private fields out of the save event', async () => {
    const { fixture, page } = await setup();
    const editor = page.querySelector<HTMLTextAreaElement>('#complaint-text')!;
    editor.value = draft.rendered_md + '\nTX99887766';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    expect(page.querySelector('app-complaint-draft article .flag')?.textContent).toBe('TX99887766');
    const name = page.querySelector<HTMLInputElement>('#private-name')!;
    name.value = 'PRIVATE NAME';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    expect(page.querySelector('app-complaint-draft')?.textContent).toContain('PRIVATE NAME');
    let saved: unknown;
    fixture.componentInstance.saveRequested.subscribe((value) => (saved = value));
    Array.from(page.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Keep as Your statement'))!
      .click();
    await fixture.whenStable();
    expect(page.querySelector('app-complaint-draft article .flag')).toBeNull();
    Array.from(page.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Save edits'))!
      .click();
    await fixture.whenStable();
    expect(saved).toMatchObject({
      text: expect.stringContaining('{{you:name}}'),
      userStatements: ['TX99887766'],
    });
    expect(JSON.stringify(saved)).not.toContain('PRIVATE NAME');
  });
  it('removes only the flagged token without blocking other edits', async () => {
    const { fixture, page } = await setup();
    const editor = page.querySelector<HTMLTextAreaElement>('#complaint-text')!;
    editor.value = 'Refund ₹8,999. Keep this prose.';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    Array.from(page.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.trim() === 'Remove')!
      .click();
    await fixture.whenStable();
    expect(editor.value).toBe('Refund . Keep this prose.');
  });
  it('identifies code recovery, unsaved edits and a refreshed saved version', async () => {
    const { fixture, page } = await setup();
    fixture.componentRef.setInput('draft', { ...draft, lint: { ...draft.lint, generationKind:'code_basic' } });
    await fixture.whenStable();
    expect(page.textContent).toContain('without a model call');
    expect(page.textContent).toContain('Showing saved version 1');
    const editor = page.querySelector<HTMLTextAreaElement>('#complaint-text')!;
    editor.value += '\nPlease reply.'; editor.dispatchEvent(new Event('input', { bubbles:true }));
    await fixture.whenStable();
    expect(page.textContent).toContain('unsaved edits');
    fixture.componentRef.setInput('draft', { ...draft, id:'saved-edit',version:2, rendered_md:editor.value });
    await fixture.whenStable();
    expect(page.textContent).toContain('Showing saved version 2');
  });


  it('blocks suggestions on unsaved text and restores focus after discard', async () => {
    const { fixture, page } = await setup();
    fixture.componentRef.setInput('rewriteAvailable', true);
    await fixture.whenStable();
    const editor = page.querySelector<HTMLTextAreaElement>('#complaint-text')!;
    const button = (label: string) => [...page.querySelectorAll<HTMLButtonElement>('button')]
      .find(element => element.textContent?.trim() === label)!;
    let requests = 0;
    fixture.componentInstance.rewriteRequested.subscribe(() => requests++);
    editor.value += '\nMy unsaved change.';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    expect(button('Suggest AI wording').disabled).toBe(true);
    button('Suggest AI wording').click();
    expect(requests).toBe(0);
    button('Revert unsaved edits').click();
    await fixture.whenStable();
    expect(editor.value).toBe(draft.rendered_md);
    button('Suggest AI wording').click();
    expect(requests).toBe(1);
    fixture.componentRef.setInput('rewrite', { draftId: draft.id, modelId: 'fixture', text: 'Suggested wording.' });
    await fixture.whenStable();
    let closed = false;
    fixture.componentInstance.rewriteClosed.subscribe(() => { closed = true; });
    const focus = vi.spyOn(editor, 'focus');
    button('Discard suggestion').click();
    expect(closed).toBe(true);
    expect(focus).toHaveBeenCalledOnce();
    expect(editor.value).toBe(draft.rendered_md);
  });

  it('renders the official destination and copies just the selected helpline section', async () => {
    const { fixture, page } = await setup();
    const text = 'Case details\nOrder: Example.\n\nProblem\nMy refund is missing.\n\nRequested remedy\nPlease help return the refund.\n\nEvidence\nSee attached.';
    fixture.componentRef.setInput('draft', { ...draft, id:'nch', kind:'helpline', rendered_md:text });
    await fixture.whenStable();
    expect(page.querySelector<HTMLAnchorElement>('a[href="https://consumerhelpline.gov.in/public/"]')).toBeTruthy();
    expect(page.querySelector<HTMLAnchorElement>('a[href="tel:1915"]')).toBeTruthy();
    let copied: unknown;
    fixture.componentInstance.sectionCopyRequested.subscribe((value) => { copied = value; });
    [...page.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.trim() === 'Copy requested remedy')!.click();
    expect(copied).toEqual({ label:'requested remedy', text:'Please help return the refund.' });
  });

  it('keeps evidence chips and no flags after saving rewritten values containing digits', async () => {
    const { fixture, page } = await setup();
    const rewriteContext: DraftRenderContext = {
      ...context,
      documents: [{ id:'doc', label:'E02' }],
      evidence: [{ id:'reading', source:'document', document_id:'doc' }],
      facts: [
        { field:'item_description', status:'document', evidence_item_id:'reading',
          value_text:'WH-1000XM5 500 ml accessory', value_norm:{kind:'text',value:'wh-1000xm5 500 ml accessory'} },
        { field:'amount_paid', status:'document', evidence_item_id:'reading',
          value_text:'INR 12000', value_norm:{kind:'amount',decimal:'12000.00'} },
      ],
    };
    fixture.componentRef.setInput('context', rewriteContext);
    fixture.componentRef.setInput('draft', { ...draft, id:'version-two', version:2,
      kind:'helpline', template_md:'Item: {{fact:item_description}}. Paid: {{fact:amount_paid}}.',
      rendered_md:'I bought WH-1000XM5 500 ml accessory [E02] and paid ₹12,000 [E02].', edited_by_user:true });
    await fixture.whenStable();
    expect([...page.querySelectorAll('article .value')].map(value => value.textContent))
      .toEqual(['WH-1000XM5 500 ml accessory','₹12,000']);
    expect(page.querySelectorAll('article app-evidence-tag')).toHaveLength(2);
    expect(page.querySelector('article .flag')).toBeNull();
  });
});
