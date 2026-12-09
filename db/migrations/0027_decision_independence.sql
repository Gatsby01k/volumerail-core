-- 0027 — Two people in the table of decisions. A decision on a proposal of the approval envelope, an approval or
-- a rejection, is refused by vr.approval_consumption itself when its checker is the person who made the proposal,
-- whichever command or writer records it.
--
-- Source: the roles, "cannot approve their own high-impact proposal" and "two logins belonging to the same person
-- do not constitute independent approval"; the adjustment workflow, "Cannot self-check"; the threat model's
-- privilege escalation / self-approval, mitigated by "Least privilege, scoped RBAC, grants review, separate
-- migration role, external checker" and tested by "role chaining and self-checker negative tests"; the P0
-- security criterion, "distinct maker/checker persons, not two logins of one person"; and what the foundation
-- selects PostgreSQL for, "Atomic financial/domain transaction and mature relational constraints".
--
-- Before this migration nine commands record a decision on a proposal of the envelope: the seven approvals,
-- reject_settlement_batch (0025) and reject_proposal (0026). Each compares the checker's person with the
-- proposal's maker and refuses VR428, but vr.approval_consumption, where every one of those decisions is recorded,
-- held no such rule. A command that lost its comparison, or a later command written without one, would have
-- recorded a decision by the maker. A payout's review (0016, 0025) and a change of payout limits (0018) already
-- held the rule in their own tables.
--
--   * approval_consumption_independent, a constraint trigger on vr.approval_consumption, refuses a row whose
--     checker is the proposal's maker, at the statement that inserts it, with the commands' own refusal (VR428).
--     It compares persons, so no login of the maker passes, and it reads the maker from the proposal, which never
--     changes (0005).
--   * It reads as the role that writes (SECURITY INVOKER, as the batch check of 0024): a command reads under its
--     caller's tenant, which is the proposal's, and a superuser's insert is checked as well. As a definer it would
--     read under the owner's forced row security, which shows only the session login's tenant.
--   * The commands keep their own comparison in its place among their checks, so every refusal is unchanged.
--   * Decisions recorded before this migration were compared by their commands; the rule checks each one
--     recorded from now on.
--
-- What already held, unchanged: makers and checkers of the envelope are persons, whichever of their logins they
-- use (0005); a proposal is decided once (0005, 0025); a consumption never changes (0005).
--
-- Not here: a table rule for the digest, the expiry or the purpose of a decision, which the commands check; how a
-- login is proven to belong to its person, which production still needs from human authentication.

-- ---------------------------------------------------------------------------------------------
-- The rule
-- ---------------------------------------------------------------------------------------------

-- A decision whose checker is the proposal's maker is refused. SECURITY INVOKER on purpose (see above).
CREATE FUNCTION vr.check_independent_decision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_maker uuid;
BEGIN
  -- STRICT: a decision on a proposal that its writer cannot read is refused as well.
  SELECT p.maker_person_id INTO STRICT v_maker FROM vr.approval_proposal p WHERE p.proposal_id = NEW.proposal_id;
  IF NEW.checker_person_id = v_maker THEN
    RAISE EXCEPTION USING ERRCODE = 'VR428', MESSAGE = 'maker and checker must be different people';
  END IF;
  RETURN NULL;
END $$;

-- After the row's own constraints and at the end of the inserting statement: the row as it is written.
CREATE CONSTRAINT TRIGGER approval_consumption_independent AFTER INSERT ON vr.approval_consumption
  NOT DEFERRABLE FOR EACH ROW EXECUTE FUNCTION vr.check_independent_decision();

-- ---------------------------------------------------------------------------------------------
-- Checks
-- ---------------------------------------------------------------------------------------------

DO $$
BEGIN
  -- In force: enabled, immediate, after each inserted row, calling the rule.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
     WHERE t.tgrelid = 'vr.approval_consumption'::regclass AND t.tgname = 'approval_consumption_independent'
       AND t.tgenabled = 'O' AND t.tgconstraint <> 0 AND NOT t.tgdeferrable
       AND t.tgfoid = 'vr.check_independent_decision()'::regprocedure
       AND t.tgtype & 1 = 1    -- for each row
       AND t.tgtype & 2 = 0    -- after
       AND t.tgtype & 4 = 4)   -- insert
  THEN
    RAISE EXCEPTION '0027: the two-person rule is not in force on vr.approval_consumption';
  END IF;
  IF (SELECT f.prosecdef FROM pg_proc f WHERE f.oid = 'vr.check_independent_decision()'::regprocedure) THEN
    RAISE EXCEPTION '0027: the two-person rule reads as the owner, not as the writer';
  END IF;
END $$;
