-- Caller-scoped helpline tracking, draft review and rewrite claims. Apply after 0013.
begin;
alter table public.plans
  add column helpline_docket text check (char_length(helpline_docket) between 1 and 100),
  add column helpline_outcome text check (helpline_outcome in ('resolved', 'unresolved')),
  add constraint helpline_tracking_step check (ladder_step = 2 or (helpline_docket is null and helpline_outcome is null));

create function public.claim_helpline_rewrite(p_plan_id uuid, p_draft_id uuid, p_token uuid)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare chosen public.plans; latest public.drafts;
begin
  if p_token is null then return null; end if;
  select * into chosen from public.plans
    where id = p_plan_id and ladder_step = 2 and approved_at is not null and rejected_at is null
      and sent_on is null for update;
  if not found or (chosen.draft_claim_token is not null and chosen.draft_claimed_at > now() - interval '2 minutes') then return null; end if;
  select * into latest from public.drafts where plan_id = chosen.id order by version desc limit 1;
  if not found or latest.id is distinct from p_draft_id or latest.edited_by_user
    or latest.lint->>'generationKind' is distinct from 'code_basic' then return null; end if;
  update public.plans set draft_claim_token = p_token, draft_claimed_at = now()
    where id = chosen.id returning * into chosen;
  return to_jsonb(chosen);
end;
$$;

create function public.reopen_draft_fact_review(p_plan_id uuid, p_field text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare chosen public.plans; current_case public.cases; original public.agent_runs; reopened public.agent_runs;
begin
  if p_field is null or p_field not in ('merchant_name','order_id','order_date','item_description','amount_paid',
    'cancellation_or_return_date','refund_amount','refund_promise_date','refund_due_date',
    'refund_reference','complaint_sent_date','complaint_acknowledged','complaint_refused','refund_received') then return null; end if;
  select * into chosen from public.plans
    where id = p_plan_id and ladder_step in (1,2) and approved_at is not null and rejected_at is null
      and sent_on is null for update;
  if not found or exists(select 1 from public.drafts where plan_id = chosen.id)
    or (chosen.draft_claim_token is not null and chosen.draft_claimed_at > now() - interval '2 minutes') then return null; end if;
  select * into current_case from public.cases where id = chosen.case_id for update;
  if not found or current_case.status <> 'approved' then return null; end if;
  select * into original from public.agent_runs where id = chosen.run_id and case_id = chosen.case_id;
  if not found or original.status <> 'completed' or exists(select 1 from public.agent_runs
    where case_id = chosen.case_id and (started_at > original.started_at or status in ('running','waiting_for_user','plan_ready'))) then return null; end if;

  insert into public.agent_runs(case_id,status,phase,agent_state)
    values(chosen.case_id,'waiting_for_user','investigating',
      jsonb_build_object('quotes_checked',true,'draft_fact_review',true) ||
      case when original.agent_state ? 'outcome_update'
        then jsonb_build_object('outcome_update', (original.agent_state->'outcome_update') - 'request_id')
        else '{}'::jsonb end)
    returning * into reopened;
  insert into public.questions(run_id,case_id,kind,field,prompt,options)
    values(reopened.id,chosen.case_id,'confirm',p_field,
      case when p_field = 'refund_received' then 'Has the refund arrived?'
        else 'What value should we use for ' || replace(p_field,'_',' ') || '?' end,
      case when p_field = 'refund_received' then '[{"id":"yes","label":"Yes","value":"Yes"},{"id":"no","label":"No","value":"No"}]'::jsonb
        else '[]'::jsonb end);
  update public.plans set approved_at = null, rejected_at = now(), draft_claim_token = null, draft_claimed_at = null
    where id = chosen.id;
  update public.cases set status = 'waiting_for_user', ladder_step = null where id = current_case.id;
  insert into public.agent_events(run_id,case_id,seq,type,payload)
    values(reopened.id,chosen.case_id,0,'question',jsonb_build_object(
      'action','draft_fact_review','priorPlanId',chosen.id,'priorApproval',chosen.approved_at,
      'message','Reopened the case to confirm a complaint fact. Your previous plan is retained.'));
  return to_jsonb(reopened);
end;
$$;

create function public.record_helpline_progress(p_plan_id uuid, p_action text, p_filed_on date, p_docket text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare chosen public.plans; current_case public.cases; latest_run public.agent_runs;
  reference text := nullif(btrim(p_docket),'');
  india_today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if p_action is null or p_action not in ('filed','resolved','unresolved') then return null; end if;
  if (p_action = 'filed' and p_filed_on is null)
    or (p_action <> 'filed' and (p_filed_on is not null or reference is not null)) then return null; end if;
  select * into chosen from public.plans where id = p_plan_id and ladder_step = 2
    and approved_at is not null and rejected_at is null for update;
  if not found or not exists(select 1 from public.drafts where plan_id = chosen.id) then return null; end if;
  if p_action = 'filed' and chosen.sent_on = p_filed_on and chosen.helpline_docket is not distinct from reference then
    return to_jsonb(chosen);
  end if;
  if chosen.helpline_outcome is not null then
    if chosen.helpline_outcome = p_action then return to_jsonb(chosen); end if;
    return null;
  end if;
  if chosen.draft_claim_token is not null and chosen.draft_claimed_at > now() - interval '2 minutes' then return null; end if;
  select * into current_case from public.cases where id = chosen.case_id for update;
  if not found or current_case.ladder_step is distinct from 2 or current_case.status not in ('approved','sent') then return null; end if;
  select * into latest_run from public.agent_runs where case_id = current_case.id order by started_at desc, id desc limit 1;
  if not found or latest_run.id is distinct from chosen.run_id or latest_run.status <> 'completed'
    or exists(select 1 from public.agent_runs where case_id = current_case.id
      and status in ('running','waiting_for_user','plan_ready')) then return null; end if;

  if p_action = 'filed' then
    if not isfinite(p_filed_on) or p_filed_on > india_today
      or char_length(reference) > 100 or reference ~ '[[:cntrl:]]' then return null; end if;
    update public.plans set sent_on = p_filed_on, helpline_docket = reference
      where id = chosen.id returning * into chosen;
    update public.cases set status = 'sent' where id = current_case.id;
    return to_jsonb(chosen);
  end if;

  if chosen.sent_on is null then return null; end if;
  if p_action = 'unresolved' and not exists(select 1 from public.guidance where id = 'nch-unresolved'
     and checked_on <= india_today and 3 = any(applies_to_steps)) then return null; end if;
  update public.plans set helpline_outcome = p_action where id = chosen.id returning * into chosen;
  if p_action = 'resolved' then
    insert into public.agent_runs(case_id,status,phase,ended_at,agent_state)
      values(chosen.case_id,'completed','done',now(),'{"next_step":{"outcome":"resolved"}}') returning * into latest_run;
    update public.cases set status = 'resolved', ladder_step = null where id = current_case.id;
  else
    insert into public.agent_runs(case_id,status,phase,agent_state)
      values(chosen.case_id,'plan_ready','investigating','{"next_step":{"outcome":"ladder","step":3,"canDraft":false}}') returning * into latest_run;
    insert into public.plans(case_id,run_id,ladder_step,summary,reasons,dates,guidance_ids)
      values(chosen.case_id,latest_run.id,3,'The National Consumer Helpline did not resolve your grievance.',
        '[{"text":"You recorded that the grievance remains unresolved.","guidanceIds":["nch-unresolved"]}]',
        jsonb_build_object('today',india_today),array['nch-unresolved']);
    update public.cases set status = 'plan_ready', ladder_step = 3 where id = current_case.id;
  end if;
  insert into public.agent_events(run_id,case_id,seq,type,payload)
    values(latest_run.id,chosen.case_id,0,'decision',jsonb_build_object('action','helpline_outcome','outcome',p_action,
      'message','Saved the outcome you reported for the National Consumer Helpline.'));
  return to_jsonb(chosen);
end;
$$;

-- A previous browser tab can still call the Step 1 outcome RPC after filing with NCH.
-- That RPC locks the case and updates the Step 1 plan in the same transaction.
create function public.reject_step_one_outcome_after_helpline()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if old.ladder_step = 1 and (
    exists(select 1 from public.plans where case_id = old.case_id and ladder_step = 2
      and approved_at is not null and rejected_at is null and sent_on is not null)
    or exists(select 1 from public.cases where id = old.case_id and ladder_step = 3)
  ) then
    raise exception using message = 'This case has already reached the National Consumer Helpline.',
      detail = 'helpline_already_filed';
  end if;
  return new;
end;
$$;
create trigger step_one_outcome_before_helpline_filing
  before update of outcome on public.plans
  for each row execute function public.reject_step_one_outcome_after_helpline();
revoke execute on function public.reject_step_one_outcome_after_helpline() from public,anon;

revoke execute on function public.claim_helpline_rewrite(uuid,uuid,uuid),
  public.reopen_draft_fact_review(uuid,text),public.record_helpline_progress(uuid,text,date,text) from public,anon;
grant execute on function public.claim_helpline_rewrite(uuid,uuid,uuid),
  public.reopen_draft_fact_review(uuid,text),public.record_helpline_progress(uuid,text,date,text) to authenticated;
commit;
