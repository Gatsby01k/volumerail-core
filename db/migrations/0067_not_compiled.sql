-- 0067: a command is not compiled before it runs.
--
-- Source: the operational controls, "internal command API p95 acknowledgement <=500 ms at the declared synthetic load".
--
-- A PostgreSQL that was built with LLVM, as the official images are, compiles a statement if it expects a high cost of it (jit, which is
-- on unless somebody turns it off). That pays for a report over millions of rows. A command looks a few rows up by their keys, and the
-- cost that its plan expects is a guess: the plan is one for all values (0054), and in a new database, or after a dump was restored,
-- nobody has counted the rows yet.
--
-- Since 0066 a plan expected a cost of a million, twice what it takes for the slowest way of compiling, of a question that reads a few
-- rows: what the statements say of the money that was set aside for one payment. The queue of work asks it for each payment without a
-- result, and the server compiled it anew each time. A test with two hundred such payments, which had taken 15 seconds on GitHub's
-- servers, was not over after two minutes. Some statements of other commands were compiled before 0066 already.
--
-- No answer was wrong, and a server without the compiler showed nothing of this. So a command, and what is checked at COMMIT, is never
-- compiled, whatever the server does with everything else. A plan is made and used as before.

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'vr_api'::regnamespace
           UNION
           SELECT t.tgfoid::regprocedure FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            WHERE c.relnamespace = 'vr'::regnamespace AND t.tgdeferrable AND NOT t.tgisinternal LOOP
    EXECUTE format('ALTER FUNCTION %s SET jit = off', f);
  END LOOP;
END $$;
