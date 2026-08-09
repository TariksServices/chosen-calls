-- Checkmate AI Receptionist — fix: relative retry delays were silently
-- immediate
--
-- 20260808200000's release_notification_for_retry computed
--
--   next_attempt_at = coalesce(greatest(p_retry_at, now()),
--                              now() + make_interval(secs => p_delay_seconds))
--
-- PostgreSQL's GREATEST ignores NULL arguments (it is not the SQL
-- standard's null-propagating behavior): with p_retry_at null — the
-- normal exponential-backoff path and the integer Retry-After path —
-- greatest(NULL, now()) returns now(), so COALESCE never reached the
-- delayed alternative. Every "delayed" release was immediately claimable
-- again, and a few rapid worker runs during one outage could exhaust the
-- whole attempt budget — precisely the failure 20260808200000 existed to
-- prevent. An explicit CASE on p_retry_at's nullness restores the
-- intended two paths. Nothing else changes.
--
-- New migration replacing a previously-created function, not an edit —
-- established append-only policy (20260805174000).

create or replace function public.release_notification_for_retry(
  p_notification_id uuid,
  p_claimant uuid,
  p_delay_seconds integer,
  p_retry_at timestamptz default null,
  p_count_attempt boolean default true
) returns boolean
language plpgsql
as $$
declare
  v_released boolean;
begin
  if p_retry_at is null and (p_delay_seconds is null or p_delay_seconds < 0) then
    raise exception 'release_notification_for_retry: p_delay_seconds must be a non-negative integer when p_retry_at is null';
  end if;
  update public.notifications
    set attempts = attempts + (case when coalesce(p_count_attempt, true) then 1 else 0 end),
        last_attempt_at = now(),
        next_attempt_at = case
          when p_retry_at is not null then greatest(p_retry_at, now())
          else now() + make_interval(secs => p_delay_seconds)
        end,
        claimed_at = null,
        claimed_by = null
    where notification_id = p_notification_id
      and claimed_by = p_claimant
      and delivery_status = 'pending'
    returning true into v_released;
  return coalesce(v_released, false);
end;
$$;

revoke all on function public.release_notification_for_retry(uuid, uuid, integer, timestamptz, boolean) from public;
grant execute on function public.release_notification_for_retry(uuid, uuid, integer, timestamptz, boolean) to service_role;
