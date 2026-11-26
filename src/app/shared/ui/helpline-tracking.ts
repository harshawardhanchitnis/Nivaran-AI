import { ChangeDetectionStrategy, Component, computed, effect, input, output } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import type { PlanRow } from '@shared/database';
import { helplineFollowUpDate } from '@shared/calendar';
import { normaliseDate } from '@shared/normalise';

@Component({
  selector: 'app-helpline-tracking',
  imports: [ReactiveFormsModule, MatButtonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="tracking surface" aria-labelledby="helpline-tracking-title">
      <h3 id="helpline-tracking-title">Track your National Consumer Helpline filing</h3>
      <label for="helpline-filed-on">Date you filed</label>
      <input id="helpline-filed-on" type="date" [formControl]="date" [max]="today()"
        [attr.aria-invalid]="futureFiling() ? 'true' : null"
        [attr.aria-describedby]="futureFiling() ? 'helpline-date-error' : null">
      @if (futureFiling()) {
        <p id="helpline-date-error">Use a filing date on or before today.</p>
      }
      <label for="helpline-docket">Docket number (optional)</label>
      <input id="helpline-docket" [formControl]="docket" maxlength="100" autocomplete="off">
      <button mat-stroked-button type="button" [disabled]="busy() || date.invalid || docket.invalid || futureFiling()" (click)="record()">
        Mark filed with NCH
      </button>
      @if (target(); as followUp) {
        <p>Filed on {{ plan().sent_on }}{{ plan().helpline_docket ? ' · Docket ' + plan().helpline_docket : '' }} (Your statement).</p>
        <p>Check for an update by {{ followUp }}. NCH says a grievance may take up to 30 days to reach a conclusion. A remedy is not guaranteed.</p>
        <div class="actions">
          <button mat-stroked-button type="button" (click)="calendarRequested.emit()">Add NCH follow-up to calendar</button>
          <button mat-stroked-button type="button" [disabled]="busy()" (click)="outcome.emit('resolved')">Resolved</button>
          <button mat-stroked-button type="button" [disabled]="busy()" (click)="outcome.emit('unresolved')">Still unresolved</button>
        </div>
      }
    </section>
  `,
  styles: `
    .tracking { padding: 1rem; margin-block: 1rem; display: grid; gap: .6rem; overflow-wrap: anywhere; }
    .tracking input { min-inline-size: 0; inline-size: 100%; padding: .5rem; font: inherit; border: 1px solid var(--line-strong); color: var(--ink); background: var(--surface); border-radius: var(--radius-sm); }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
  `,
})
export class HelplineTracking {
  readonly plan = input.required<PlanRow>();
  readonly today = input.required<string>();
  readonly busy = input(false);
  readonly filed = output<{ filedOn: string; docket: string }>();
  readonly outcome = output<'resolved' | 'unresolved'>();
  readonly calendarRequested = output<void>();
  protected readonly date = new FormControl('', { nonNullable: true, validators: [Validators.required] });
  private readonly dateValue = toSignal(this.date.valueChanges, { initialValue: '' });
  protected readonly futureFiling = computed(() => this.dateValue() > this.today());
  protected readonly docket = new FormControl('', { nonNullable: true, validators: [Validators.maxLength(100)] });
  protected readonly target = computed(() => helplineFollowUpDate(this.plan().sent_on));

  constructor() {
    effect(() => {
      this.date.setValue(this.plan().sent_on ?? this.today());
      this.docket.setValue(this.plan().helpline_docket ?? '');
    });
  }

  protected record(): void {
    const filedOn = this.date.value;
    if (!this.busy() && this.docket.valid && normaliseDate(filedOn) === filedOn && filedOn <= this.today())
      this.filed.emit({ filedOn, docket: this.docket.value.trim() });
  }
}
