// A longer history than a test could make with commands: what a merchant did is written again and again, as if it had done
// it before. Only for tests of what a command reads (bounded-reads.test.ts, tests/load): the balances do not follow.

import { randomBytes } from 'node:crypto';
import type pg from 'pg';

/** A stretch of the history of a database: the first and the last transaction in it. */
export type Span = readonly [first: string, last: string];

/** A moment in the history of a database, as the beginning or the end of a stretch. */
export async function moment(db: pg.Pool): Promise<string> {
  return (await db.query<{ x: string }>('SELECT pg_current_xact_id()::text AS x')).rows[0]!.x;
}

/** The totals of the payouts of every book (0051) once more from the payouts, after a write that no trigger has seen. */
export const ADD_UP_PAYOUTS = `
  DELETE FROM vr.payout_total;
  INSERT INTO vr.payout_total (tenant_id, book_id, seconds, starts_at, amount, payouts)
  SELECT o.tenant_id, o.book_id, s.seconds, date_bin(make_interval(secs => s.seconds), o.created_at, 'epoch'), sum(o.amount), count(*)
    FROM vr.payment_order o, (VALUES (60), (3600)) AS s (seconds)
   WHERE o.direction = 'PAYOUT' AND o.state <> 'CANCELLED'
     AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id)
   GROUP BY 1, 2, 3, 4`;

/** The fees of every book and day (0061) once more from the journals that took them or gave them back. */
export const FEE_DAYS = `
  SELECT j.tenant_id, j.book_id, (j.recorded_at AT TIME ZONE 'UTC')::date AS day, coalesce(o.direction, 'COLLECTION') AS fee_of,
         sum(CASE WHEN j.journal_kind LIKE 'R%' THEN -e.amount ELSE e.amount END) AS amount
    FROM vr.journal j JOIN vr.entry e USING (journal_id) LEFT JOIN vr.payment_order o ON o.order_id = j.order_id
   WHERE j.journal_kind IN ('J04', 'J08', 'J18', 'R04', 'R08', 'R18') AND e.side = 'C' GROUP BY 1, 2, 3, 4`;
export const ADD_UP_FEES = `DELETE FROM vr.fee_day; INSERT INTO vr.fee_day (tenant_id, book_id, day, fee_of, amount) ${FEE_DAYS}`;

/** The payments of every book and day (0064) once more from the payments themselves, and from every debit that ever executed one. */
export const ORDER_DAYS = `
  SELECT o.tenant_id, o.book_id, o.day, o.direction, c.counted_as, count(*) AS orders,
         sum(CASE c.counted_as WHEN 'RETURNED' THEN o.returned_amount ELSE o.amount END) AS amount
    FROM (SELECT x.*, (x.created_at AT TIME ZONE 'UTC')::date AS day FROM vr.payment_order x) o,
         LATERAL (VALUES ('ACCEPTED', true), ('CANCELLED', o.state = 'CANCELLED'), ('NOT_EXECUTED', o.state = 'NOT_EXECUTED'),
                         ('EXECUTED', o.state = 'EXECUTED'), ('RETURNED', o.returned_amount > 0),
                         ('SENT', o.state IN ('DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN', 'EXECUTED', 'NOT_EXECUTED'))) AS c (counted_as, does)
   WHERE c.does GROUP BY 1, 2, 3, 4, 5`;
export const EXECUTION_DAYS = `
  SELECT o.book_id, (o.created_at AT TIME ZONE 'UTC')::date AS day, o.direction, max(m.db_seq) AS last_seq, max(r.received_at) AS heard_until
    FROM vr.payment_order o JOIN vr.execution_instruction i USING (order_id) JOIN vr.external_movement m USING (instruction_id)
    JOIN vr.observation r ON r.observation_id = m.first_observation_id
   WHERE 'EXECUTION' IN (SELECT m.classification UNION ALL SELECT k.corrected_class FROM vr.debit_correction k
                          WHERE k.perimeter_id = m.perimeter_id AND k.movement_ref = m.movement_ref)
   GROUP BY 1, 2, 3`;
export const ADD_UP_ORDERS = `
  DELETE FROM vr.order_day;
  INSERT INTO vr.order_day (tenant_id, book_id, day, direction, counted_as, orders, amount, last_seq, heard_until)
  SELECT o.*, x.last_seq, x.heard_until FROM (${ORDER_DAYS}) o
    LEFT JOIN (${EXECUTION_DAYS}) x ON (x.book_id, x.day, x.direction, 'EXECUTED') = (o.book_id, o.day, o.direction, o.counted_as)`;

/** The requests to players of every account and day (0073) once more from the requests, and from every credit that came for one; `matched`: also
 *  from those that people took for one and took away again (0075), of which only the last counts. */
export const intentDays = (matched: boolean): string => `
  SELECT i.tenant_id, i.perimeter_id, i.day, c.counted_as, count(*) AS requests, sum(i.amount) AS amount,
         NULL::bigint AS last_seq, NULL::timestamptz AS heard_until
    FROM (SELECT x.*, (x.created_at AT TIME ZONE 'UTC')::date AS day FROM vr.collection_intent x) i,
         LATERAL (VALUES ('ACCEPTED', true), ('CANCELLED', i.state = 'CANCELLED'), ('NOT_ASKED', i.state = 'NOT_ASKED'), ('PAID', i.state = 'PAID'),
                         ('NOT_PAID', i.state = 'NOT_PAID'),
                         ('ASKED', i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN', 'PAID', 'NOT_PAID', 'CLOSED'))) AS c (counted_as, does)
   WHERE c.does GROUP BY 1, 2, 3, 4
   UNION ALL
  SELECT i.tenant_id, i.perimeter_id, (i.created_at AT TIME ZONE 'UTC')::date, 'RECEIVED',
         count(*) FILTER (WHERE a.answers), coalesce(sum(c.amount) FILTER (WHERE a.answers), 0), max(m.db_seq), max(r.received_at)
    FROM vr.collection_intent i
    JOIN (SELECT intent_id, collection_id, true AS answers FROM vr.collection
          ${matched ? 'UNION ALL SELECT from_intent_id, collection_id, false FROM vr.collection_match' : ''}) a USING (intent_id)
    JOIN vr.collection c USING (collection_id) JOIN vr.external_movement m USING (movement_ref)
    JOIN vr.observation r ON r.observation_id = m.first_observation_id
   WHERE c.perimeter_id = i.perimeter_id AND m.perimeter_id = i.perimeter_id GROUP BY 1, 2, 3`;
/** In a database of the newest version. */
export const ADD_UP_REQUESTS = `DELETE FROM vr.intent_day; INSERT INTO vr.intent_day
  (tenant_id, perimeter_id, day, counted_as, requests, amount, last_seq, heard_until) ${intentDays(true)}`;

/** How far the statements of every account are complete (0053), from the statements and their last comparisons alone. */
export const COMPLETE_STATEMENTS = `
  SELECT y.perimeter_id, y.tenant_id, max(y.period_from) AS last_from, max(y.period_to) AS until
    FROM (SELECT z.*, bool_and(z.compared AND z.follows) OVER (PARTITION BY z.perimeter_id ORDER BY z.period_from) AS so_far
            FROM (SELECT s.perimeter_id, s.tenant_id, s.period_from, s.period_to, coalesce(k.state IN ('MATCHED', 'BREAKS'), false) AS compared,
                         coalesce(lag(s.period_to) OVER (PARTITION BY s.perimeter_id ORDER BY s.period_from) = s.period_from, true) AS follows
                    FROM (SELECT DISTINCT ON (x.perimeter_id, x.period_from) x.* FROM vr.statement x
                           ORDER BY x.perimeter_id, x.period_from, x.version DESC) s
                    LEFT JOIN (SELECT DISTINCT ON (c.statement_id) c.statement_id, c.state FROM vr.statement_comparison c
                                ORDER BY c.statement_id, c.run_no DESC) k USING (statement_id)) z) y
   WHERE y.so_far GROUP BY y.perimeter_id, y.tenant_id`;

/** The same, written down once more. */
export const FOLLOW_STATEMENTS = `
  DELETE FROM vr.statement_progress;
  INSERT INTO vr.statement_progress (perimeter_id, tenant_id, last_from, until) ${COMPLETE_STATEMENTS}`;

/** The balances once more from the entries, for the same reason. */
export const ADD_UP_BALANCES = `
  UPDATE vr.account_balance b
     SET debit_total = x.d, credit_total = x.c, balance = CASE a.normal_side WHEN 'D' THEN x.d - x.c ELSE x.c - x.d END
    FROM (SELECT account_id, coalesce(sum(amount) FILTER (WHERE side = 'D'), 0) AS d, coalesce(sum(amount) FILTER (WHERE side = 'C'), 0) AS c
            FROM vr.entry GROUP BY account_id) x JOIN vr.account a USING (account_id)
   WHERE b.account_id = x.account_id AND (b.debit_total, b.credit_total) <> (x.d, x.c)`;

/** What counts up over the tables of a book, all from one sequence (0052, 0066). */
const IN_ORDER = /^(db_seq|failed_seq|seen_until|open_from)$/;
const NUMBERED = [['external_movement', 'db_seq'], ['discharge', 'db_seq'], ['statement', 'db_seq'], ['execution_instruction', 'failed_seq']];
const NAMES = /(_ref|_key|_id|^name|^login_name|^reference)$/;
const PEOPLE = /^(destination|beneficiary)_digest$/;
const FIXED = /^(account_ref|asset_id|contract_ref|ownership_evidence_ref|claim_evidence_ref|bank_destination_ref|payer_ref)$/;

/**
 * Writes every row of these stretches `copies` times again, each time `hours` earlier than the time before, under
 * identifiers of its own. What a row refers to is the copy, if there is one, and otherwise the same as before.
 * `keep`: tables whose rows are not copied, so the copies refer to the rows that are there. `sameNames`: what the processor
 * names has the same names in the copies, as in another account of it. `otherPeople`: each copy has paid to accounts of its own,
 * and not to the same ones again. Returns its own stretch.
 */
export async function repeat(db: pg.Pool, spans: Span[], copies: number,
                             o: { hours?: number; keep?: string[]; sameNames?: boolean; otherPeople?: boolean } = {}): Promise<Span> {
  const c = await db.connect();
  const keep = new Set(o.keep ?? []);
  const salt = randomBytes(3).toString('hex');
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    // Without what is only added up or followed from other tables: that is done again below, for every book.
    const columns = (await c.query<{ t: string; col: string; type: string; own: boolean; identity: boolean }>(`
      SELECT c.relname AS t, a.attname AS col, format_type(a.atttypid, NULL) AS type, a.attidentity <> '' AS identity,
             EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND a.attnum = ANY (i.indkey::int2[])) AS own
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE n.nspname = 'vr' AND c.relkind = 'r' AND c.relname NOT IN ('payout_total', 'statement_progress', 'fee_day', 'order_day', 'intent_day')
         AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
       ORDER BY c.relname, a.attnum`)).rows;
    const tables = Map.groupBy(columns, (x) => x.t);
    const written = `(${spans.map(([first, last]) => `x.xmin::text::bigint BETWEEN ${first} AND ${last}`).join(' OR ')})`;
    // The identifiers that a copy keeps: those that a row from before names, and those of the tables to keep.
    await c.query('CREATE TEMP TABLE kept (id uuid PRIMARY KEY) ON COMMIT DROP');
    for (const [t, cs] of tables) {
      for (const { col, type } of cs) {
        if (type !== 'uuid') continue;
        await c.query(`INSERT INTO kept SELECT DISTINCT x."${col}" FROM vr."${t}" x
                        WHERE x."${col}" IS NOT NULL ${keep.has(t) ? '' : `AND NOT (${written})`} ON CONFLICT DO NOTHING`);
      }
    }
    await c.query('ANALYZE kept');
    const id = (v: string) => `CASE WHEN EXISTS (SELECT 1 FROM kept WHERE id = (${v})::uuid) THEN ${v} ELSE md5(${v} || '${salt}' || k)::uuid::text END`;
    // What came after what stays as it was within a copy, and each copy comes before all that there are.
    const { w: before } = (await c.query<{ w: string | null }>(
      `SELECT (max(x.n) FILTER (WHERE ${written}) - min(x.n) + 1)::text AS w
         FROM (${NUMBERED.map(([t, col]) => `SELECT xmin, ${col} AS n FROM vr.${t}`).join(' UNION ALL ')}) x`)).rows[0]!;
    const UUID = `[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
    for (const [t, cs] of tables) {
      if (keep.has(t)) continue;
      // Numbers that the database gives out go down below all that there are, each copy by the width of them.
      const numbered = cs.find((x) => x.identity)?.col;
      const width = numbered && (await c.query<{ w: string | null }>(
        `SELECT (max(x."${numbered}") FILTER (WHERE ${written}) - min(x."${numbered}") + 1)::text AS w FROM vr."${t}" x`)).rows[0]!.w;
      const values = cs.map(({ col, type, own, identity }) => {
        const x = `x."${col}"`;
        if (type === 'uuid') return `(${id(`${x}::text`)})::uuid`;
        if ((type === 'text' || type === 'name') && NAMES.test(col) && !FIXED.test(col)
            && !(o.sameNames && /(movement|related)_ref$/.test(col))) {
          return `(CASE WHEN ${x} ~ '^${UUID}$' THEN ${id(`${x}::text`)}
                        WHEN ${x} ~ ':${UUID}$' THEN regexp_replace(${x}, '${UUID}$', '') || ${id(`right(${x}, 36)`)}
                        ELSE ${x} || '-${salt}' || k END)::${type}`;
        }
        if (o.otherPeople && PEOPLE.test(col)) return `encode(sha256(convert_to(${x} || '-${salt}' || k, 'UTF8')), 'hex')`;
        if (type === 'timestamp with time zone') return `${x} - k * interval '${o.hours ?? 0} hours'`;
        if (identity) return `${x} - k * ${width ?? 0}::bigint`;
        if (IN_ORDER.test(col)) return `${x} - k * ${before ?? 0}::bigint`;
        if (col === 'run_no') return `${x} + k * 100000`;
        if (own && t === 'statement_line' && keep.has('statement') && col === 'line_no') return `${x} + k * 100000`;
        return x;
      });
      await c.query(`INSERT INTO vr."${t}" (${cs.map((x) => `"${x.col}"`).join(', ')}) OVERRIDING SYSTEM VALUE
                     SELECT ${values.join(', ')} FROM vr."${t}" x, generate_series(1, ${copies}) k WHERE ${written}
                     ON CONFLICT DO NOTHING`);
    }
    await c.query(ADD_UP_PAYOUTS);
    await c.query(ADD_UP_FEES);
    await c.query(ADD_UP_ORDERS);
    await c.query(ADD_UP_REQUESTS);
    await c.query(FOLLOW_STATEMENTS);
    const own = (await c.query<{ x: string }>('SELECT pg_current_xact_id()::text AS x')).rows[0]!.x;
    await c.query('COMMIT');
    return [own, own];
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
