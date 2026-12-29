-- A stale form cannot turn browser location back on or restore a removed
-- home city, even if access was revoked and granted again in the meantime.
ALTER TABLE public.profiles ADD COLUMN location_revision integer NOT NULL DEFAULT 0;
ALTER TABLE public.browser_turn_jobs
  DROP CONSTRAINT browser_turn_jobs_cached_access_check,
  ADD CONSTRAINT browser_turn_jobs_cached_access_check CHECK (
    cached_access <@ ARRAY['memory','project','image_read','weather','location','google','saved_home']
  );

-- Older in-flight forecasts do not distinguish a typed city from a saved
-- one. Require the home revision while these old requests are still open.
UPDATE public.browser_turn_jobs SET cached_access=array_append(cached_access,'saved_home')
  WHERE cached_access && ARRAY['weather','location'];

CREATE FUNCTION public.sammy_change_location() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  stopped boolean := OLD.use_current_location AND NOT NEW.use_current_location;
  removed boolean := OLD.weather_default_city IS NOT NULL
    AND OLD.weather_default_city IS DISTINCT FROM NEW.weather_default_city;
BEGIN
  NEW.location_revision := OLD.location_revision + 1;
  IF stopped THEN
    UPDATE public.turns SET location_ticket=NULL,location_state=NULL,location_until=NULL,
      weather_lat=NULL,weather_lon=NULL,weather_place=NULL
    WHERE profile_id=OLD.id AND status='running' AND
      (location_state IS NOT NULL OR location_ticket IS NOT NULL OR weather_lat IS NOT NULL);
  END IF;
  IF stopped OR removed THEN
    UPDATE public.turns t SET status='cancelled',reply_preview=NULL
      FROM public.browser_turn_jobs j WHERE j.profile_id=OLD.id AND t.profile_id=j.profile_id
      AND t.id=j.turn_id AND t.status IN ('pending','running')
      AND ((stopped AND 'location'=ANY(j.cached_access)) OR (removed AND 'saved_home'=ANY(j.cached_access)));
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sammy_change_location() FROM PUBLIC;

-- apply_profile_access runs before this trigger, including cascaded settings.
CREATE TRIGGER change_location BEFORE UPDATE ON public.profiles FOR EACH ROW
  WHEN ((OLD.allow_weather, OLD.allow_location, OLD.weather_units, OLD.weather_default_city, OLD.use_current_location)
    IS DISTINCT FROM
    (NEW.allow_weather, NEW.allow_location, NEW.weather_units, NEW.weather_default_city, NEW.use_current_location))
  EXECUTE FUNCTION public.sammy_change_location();
