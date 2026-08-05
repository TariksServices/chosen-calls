-- Checkmate AI Receptionist — fix calls_called_phone_check's trigger scope
--
-- calls_called_phone_check (20260805140000) validates NEW.called_phone
-- against business_phone_number_history using NEW.start_time for the
-- period-containment check — but the trigger itself only fires `before
-- insert or update of called_phone on calls`. An UPDATE that changes
-- ONLY start_time (leaving called_phone untouched) never fires the
-- trigger at all, so a call can be moved outside its previously-valid
-- assignment period with no re-validation — the check depends on
-- start_time without ever watching it.
--
-- Fixed by adding start_time to the trigger's column list. Postgres has
-- no `ALTER TRIGGER ... ADD COLUMN`; changing which columns a column-
-- scoped trigger fires on requires dropping and recreating it — the
-- function itself (reject_called_phone_mismatch) is unchanged, only the
-- trigger definition is.
--
-- This is a NEW migration altering a previously-created trigger, not an
-- edit to 20260805140000's file — established policy from this point
-- forward: once a migration file could plausibly have been applied
-- anywhere, further changes to what it created are separate migrations,
-- never in-place edits. (Nothing in this project has ever actually been
-- applied to a live environment yet, but the project is approaching a
-- real first deploy, and this is the right point to start the discipline
-- rather than after it would have mattered.)

drop trigger calls_called_phone_check on calls;

create trigger calls_called_phone_check
  before insert or update of called_phone, start_time on calls
  for each row
  execute function public.reject_called_phone_mismatch();
