-- A household schedule follows the clock on the wall. Mapping a local
-- time back to a timestamp once loses the first of two repeated hours
-- and shifts a skipped hour forward. Always choose the first real change.
CREATE FUNCTION public.sammy_during_quiet(at_time time, starts time, ends time)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN starts IS NULL OR ends IS NULL THEN false
    WHEN starts < ends THEN at_time >= starts AND at_time < ends
    ELSE at_time >= starts OR at_time < ends
  END
$$;
REVOKE ALL ON FUNCTION public.sammy_during_quiet(time,time,time) FROM PUBLIC;

CREATE FUNCTION public.sammy_next_quiet_change(instant timestamptz, zone text, starts time, ends time)
RETURNS timestamptz LANGUAGE plpgsql STABLE STRICT SET search_path = pg_catalog AS $$
DECLARE
  local_now timestamp := instant AT TIME ZONE zone;
  active boolean := public.sammy_during_quiet(local_now::time, starts, ends);
  boundary time := CASE WHEN active THEN ends ELSE starts END;
  wall timestamp := local_now::date + boundary;
  candidate timestamptz;
BEGIN
  IF wall <= local_now THEN wall := wall + interval '1 day'; END IF;
  -- The ordinary case is constant time. Advance from an unambiguous
  -- instant, so an edge before a clock change uses its first occurrence.
  candidate := instant + (wall - local_now);
  IF candidate AT TIME ZONE zone = wall THEN RETURN candidate; END IF;

  -- A clock jump lies before the expected edge. Check real instants,
  -- including the jump itself. A short window can be skipped entirely
  -- and the first change may then be on the following day. The editor
  -- uses whole minutes. Preserve any seconds in older schedules too.
  SELECT min(edge) INTO candidate
  FROM generate_series(date_trunc('minute', instant, 'UTC'), instant + interval '60 hours',
                       interval '1 minute') AS minute
  CROSS JOIN (SELECT DISTINCT delta FROM (VALUES (interval '0 seconds'),
    (extract(second FROM starts) * interval '1 second'),
    (extract(second FROM ends) * interval '1 second')) AS offsets(delta)) AS steps
  CROSS JOIN LATERAL (SELECT minute + steps.delta AS edge) AS times
  WHERE edge > instant AND
    public.sammy_during_quiet((edge AT TIME ZONE zone)::time, starts, ends) <> active;
  RETURN candidate;
END $$;
REVOKE ALL ON FUNCTION public.sammy_next_quiet_change(timestamptz,text,time,time) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.sammy_quiet_now(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT coalesce((
    SELECT public.sammy_during_quiet((statement_timestamp() AT TIME ZONE h.time_zone)::time,
                                     p.quiet_start, p.quiet_end)
    FROM public.profiles p JOIN public.households h ON h.id=p.household_id
    WHERE p.id=target AND p.id=public.sammy_profile()
      AND (public.sammy_owner() IS NULL OR EXISTS (
        SELECT FROM public.memberships m WHERE m.user_id=public.sammy_owner()
          AND m.household_id=p.household_id AND (m.role='owner' OR m.profile_id=p.id)
      ))
  ), false)
$$;

CREATE OR REPLACE FUNCTION public.sammy_quiet_window()
RETURNS TABLE(quiet boolean, changes_at timestamptz, resumes text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH schedule AS MATERIALIZED (
    SELECT public.sammy_during_quiet((statement_timestamp() AT TIME ZONE h.time_zone)::time,
                                     p.quiet_start, p.quiet_end) AS active,
           public.sammy_next_quiet_change(statement_timestamp(), h.time_zone, p.quiet_start, p.quiet_end) AS edge,
           h.time_zone, p.quiet_end
    FROM public.profiles p JOIN public.households h ON h.id=p.household_id
    WHERE p.id=public.sammy_profile()
      AND (public.sammy_owner() IS NULL OR EXISTS (
        SELECT FROM public.memberships m WHERE m.user_id=public.sammy_owner()
          AND m.household_id=p.household_id AND (m.role='owner' OR m.profile_id=p.id)
      ))
  )
  SELECT active, edge,
    to_char(CASE WHEN active THEN (edge AT TIME ZONE time_zone)::time ELSE quiet_end END, 'FMHH12:MI AM')
  FROM schedule
$$;
