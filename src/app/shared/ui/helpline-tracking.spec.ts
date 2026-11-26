import { TestBed } from '@angular/core/testing';
import type { PlanRow } from '@shared/database';
import { HelplineTracking } from './helpline-tracking';

const today = '2026-12-20';
const plan = { id: 'plan', ladder_step: 2, sent_on: null } as PlanRow;

async function setup(current = plan) {
  const fixture = TestBed.createComponent(HelplineTracking);
  fixture.componentRef.setInput('plan', current);
  fixture.componentRef.setInput('today', today);
  await fixture.whenStable();
  const page = fixture.nativeElement as HTMLElement;
  const click = (label: string) => [...page.querySelectorAll('button')]
    .find(button => button.textContent?.trim() === label)!.click();
  const fill = (selector: string, value: string) => {
    const control = page.querySelector<HTMLInputElement>(selector)!;
    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    return control;
  };
  return { fixture, page, click, fill };
}

describe('National Consumer Helpline filing tracker', () => {
  it('shows an inline hint and prevents filing with a future date', async () => {
    const { fixture, page, click, fill } = await setup();
    const filed = vi.fn();
    fixture.componentInstance.filed.subscribe(filed);
    const date = fill('#helpline-filed-on', '2026-12-21');
    await fixture.whenStable();
    expect(page.querySelector('#helpline-date-error')?.textContent).toContain('Use a filing date on or before today.');
    expect(date.getAttribute('aria-describedby')).toBe('helpline-date-error');
    expect(page.querySelector('button')?.disabled).toBe(true);
    click('Mark filed with NCH');
    expect(filed).not.toHaveBeenCalled();
  });

  it('emits the selected filing date and trimmed optional docket', async () => {
    const { fixture, click, fill } = await setup();
    const filed = vi.fn();
    fixture.componentInstance.filed.subscribe(filed);
    fill('#helpline-filed-on', '2026-12-19');
    fill('#helpline-docket', '  NCH-EXAMPLE  ');
    await fixture.whenStable();
    click('Mark filed with NCH');
    expect(filed).toHaveBeenCalledExactlyOnceWith({ filedOn: '2026-12-19', docket: 'NCH-EXAMPLE' });
  });

  it('shows the follow-up date and emits calendar and outcome actions', async () => {
    const { fixture, page, click } = await setup({ ...plan, sent_on: today, helpline_docket: 'REF-ONE' });
    const calendar = vi.fn();
    const outcome = vi.fn();
    fixture.componentInstance.calendarRequested.subscribe(calendar);
    fixture.componentInstance.outcome.subscribe(outcome);
    expect(page.textContent).toContain('Check for an update by 2027-01-19.');
    expect(page.textContent).toContain('Docket REF-ONE');
    click('Add NCH follow-up to calendar');
    click('Resolved');
    click('Still unresolved');
    expect(calendar).toHaveBeenCalledOnce();
    expect(outcome.mock.calls).toEqual([['resolved'], ['unresolved']]);
  });
});
