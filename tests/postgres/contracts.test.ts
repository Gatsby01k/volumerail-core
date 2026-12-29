// Contracts: the database's reference data equals the reviewed contract files, error codes are
// documented, and transitions outside the state machines are refused.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { MIGRATIONS_DIR } from '../../db/migrate.ts';
import { LAST_SENDS } from '../../modules/execution/sender.ts';
import { COMMANDS, type Command } from '../../modules/finance/kernel.ts';
import {
  admin, beneficiary, dispatch, merchantWorld, payout, prefund, readJson, rejectsWith, reviewOf, row, scalar, sha, uid, uuid, type WorkContract,
} from './harness.ts';

interface Chart { accounts: Record<string, { book_class: string; role: string; normal_side: string; floor: string; enabled: boolean }> }
interface Journals { kinds: Record<string, { book_class: string; lines: [string, string][] }> }
interface Machines { machines: Record<string, { transitions: [string, string][] }> }
interface Errors { codes: Record<string, string> }
/** What somebody says with a command, and what the command answers. */
interface Said { command: Command; fields: Record<string, string>; answer: Record<string, string> }
interface Integration {
  answers: Record<string, string>; status: Record<string, string>; record: { fields: Record<string, string> };
  guarantees: Record<string, { asked_by: string[] }>; instruction: { fields: Record<string, string> };
  send: { commands: Command[]; fields: Record<string, string>; answer: string[] };
  evidence: { sources: object; authenticity: object; assertions: Record<string, { needs: string[]; refuses?: string[] }> };
  questions: { about: Record<string, { evidence: string[] }>; not_found: Said & { ends: { command: Command; lacks: string[] } } };
  sends_closed: Said; revocation: Said;
  statement: { fields: string[]; line_event_types: string[] }; dispatch_receipt: { fields: string[] };
  sends_left: { command: Command; most: number; fields: Record<string, string>; answer: Record<string, string> }; events: string;
}
interface Events { events: Record<string, { resource: string; schema_version: number }> }

/** For each name, the commands that reach a function which asks for it: through the functions that they call and the triggers that what they
 *  write to a table sets off. Provisioning records the answers and is left out. */
async function commandsAsking(names: string[]): Promise<Map<string, string[]>> {
  const functions = (await admin.query<{ name: string; body: string }>(
    `SELECT n.nspname || '.' || p.proname AS name, pg_get_functiondef(p.oid) AS body
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('vr', 'vr_api') AND p.prokind = 'f'`)).rows;
  const bodies = new Map<string, string>();
  for (const f of functions) bodies.set(f.name, (bodies.get(f.name) ?? '') + f.body.replace(/--.*$/gm, ''));
  const triggers = (await admin.query<{ on: string; runs: string; after: string[] }>(
    `SELECT 'vr.' || c.relname AS on, 'vr.' || p.proname AS runs,
            ARRAY(SELECT e.what FROM (VALUES (4, 'INSERT INTO'), (8, 'DELETE FROM'), (16, 'UPDATE')) AS e (bit, what) WHERE t.tgtype & e.bit > 0) AS after
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'vr' AND NOT t.tgisinternal`)).rows;
  const reached = (name: string, seen = new Set<string>()): Set<string> => {
    const body = bodies.get(name);
    if (body === undefined || seen.has(name)) return seen;
    seen.add(name);
    for (const [, f] of body.matchAll(/\b(vr(?:_api)?\.\w+)\s*\(/g)) reached(f!, seen);
    for (const [, what, table] of body.matchAll(/\b(INSERT INTO|UPDATE|DELETE FROM)\s+(vr\.\w+)/g)) {
      for (const t of triggers) if (t.on === table && t.after.includes(what!)) reached(t.runs, seen);
    }
    return seen;
  };
  const all = COMMANDS.filter((c) => !c.startsWith('prov_')).map((c) => ({ c, by: reached(`vr_api.${c}`) }));
  return new Map(names.map((name) => [name, all.filter(({ by }) =>
    [...by].some((f) => f !== 'vr.guarantee_names' && bodies.get(f)!.includes(`'${name}'`))).map(({ c }) => c).sort()]));
}

describe('contracts', () => {
  test('chart of accounts equals contracts/chart-of-accounts.json', async () => {
    const c = readJson<Chart>('contracts/chart-of-accounts.json');
    const rows = (await admin.query('SELECT chart_code, book_class, account_role, normal_side, floor_policy, enabled FROM vr.chart')).rows;
    const db = Object.fromEntries(rows.map((r) => [r.chart_code, {
      book_class: r.book_class, role: r.account_role, normal_side: r.normal_side, floor: r.floor_policy, enabled: r.enabled,
    }]));
    assert.deepEqual(db, c.accounts);
  });

  test('journal kinds and their lines equal contracts/journals.json', async () => {
    const c = readJson<Journals>('contracts/journals.json');
    const kinds = (await admin.query('SELECT journal_kind, book_class FROM vr.journal_kind')).rows;
    const lines = (await admin.query('SELECT journal_kind, side, chart_code FROM vr.journal_kind_line')).rows;
    const db = Object.fromEntries(kinds.map((k) => [k.journal_kind, {
      book_class: k.book_class,
      lines: lines.filter((l) => l.journal_kind === k.journal_kind).map((l) => [l.side, l.chart_code]).sort(),
    }]));
    const expected = Object.fromEntries(Object.entries(c.kinds).map(([k, v]) => [k, { ...v, lines: [...v.lines].sort() }]));
    assert.deepEqual(db, expected);
  });

  test('state transitions equal contracts/state-machines.json', async () => {
    const c = readJson<Machines>('contracts/state-machines.json');
    const rows = (await admin.query('SELECT machine, from_state, to_state FROM vr.state_transition')).rows;
    const db: Record<string, string[]> = {};
    for (const r of rows) (db[r.machine] ??= []).push(`${r.from_state}->${r.to_state}`);
    const expected = Object.fromEntries(Object.entries(c.machines).map(([m, v]) => [m, v.transitions.map(([a, b]) => `${a}->${b}`).sort()]));
    assert.deepEqual(Object.fromEntries(Object.entries(db).map(([m, t]) => [m, t.sort()])), expected);
  });

  test('event types equal contracts/events.json', async () => {
    const c = readJson<Events>('contracts/events.json');
    const rows = (await admin.query('SELECT event_type, aggregate_type, schema_version FROM vr.event_type')).rows;
    const db = Object.fromEntries(rows.map((r) => [r.event_type, { resource: r.aggregate_type, schema_version: r.schema_version }]));
    assert.deepEqual(db, c.events);
  });

  test('what payment_status may answer equals contracts/payment-status.json', async () => {
    const c = readJson<Record<string, Record<string, string>>>('contracts/payment-status.json');
    const values = (text: string) => [...text.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!);
    const states = async (table: string, constraint: string) => values((await admin.query<{ d: string }>(
      'SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2',
      [table, constraint])).rows[0]!.d);
    const body = (await admin.query<{ d: string }>(
      `SELECT pg_get_functiondef('vr.payment_view(uuid,uuid,timestamptz)'::regprocedure) AS d`)).rows[0]!.d;
    /** The results of the CASE, or the one value, that begins after `from`. */
    const said = (from: string) => {
      const at = body.indexOf(from);
      assert.ok(at >= 0, `payment_view no longer says ${from}`);
      const text = body.slice(at + from.length);
      return text.startsWith(' CASE')
        ? [...text.slice(0, text.search(/\bEND\b/)).matchAll(/(?:THEN|ELSE)\s+'([A-Z_]+)'/g)].map((m) => m[1]!)
        : values(text.slice(0, text.indexOf(',')));
    };
    const answers: Record<string, string[]> = {
      execution_status: [...said(`'execution_status',`), ...await states('vr.payment_order', 'payment_order_state_check')],
      fee_status: [...said(`'fee_status',`), ...await states('vr.reservation', 'reservation_fee_state_check')],
      reconciliation_status: said('v_reconciliation :='),
      settlement_status: said(`'settlement_status',`),
      finality_status: said(`'finality_status',`),
      next_action: said('v_action :='),
      next_action_by: said(`'next_action_by',`),
    };
    // The answer about the whole debt changes the step, and says nothing that the contract lacks.
    const debt = (await admin.query<{ d: string }>(
      `SELECT pg_get_functiondef('vr.payment_answer(uuid,uuid,timestamptz)'::regprocedure) AS d`)).rows[0]!.d;
    const steps = [...debt.matchAll(/(?:THEN|ELSE)\s+'([A-Z_]+)'/g)].map((m) => m[1]!);
    assert.deepEqual(new Set(steps), new Set(['NEW_PAYMENT', 'INVESTIGATE', 'NONE', 'CANCEL', 'MERCHANT', 'VOLUMERAIL']));
    for (const step of steps) assert.ok(step in c.next_action! || step in c.next_action_by!, step);
    const documented = Object.entries(c).filter(([name]) => name in answers).map(([name, v]) => [name, Object.keys(v).sort()]);
    const possible = Object.entries(answers).map(([name, v]) => [name, [...new Set(v)].sort()]);
    assert.deepEqual(Object.fromEntries(documented), Object.fromEntries(possible));
  });

  test('what collection_intent_status may answer equals contracts/collection-intent.json, and a list says the same of a request', async () => {
    const c = readJson<Record<'request' | 'answer' | 'status' | 'differs' | 'next_action' | 'next_action_by', Record<string, string>>>(
      'contracts/collection-intent.json');
    // What the list and the search say of it too (0073), and what only this answer says.
    const { body, rest } = await row<{ body: string; rest: string }>(`SELECT pg_get_functiondef('vr.intent_told(vr.collection_intent,timestamptz)'
      ::regprocedure) AS body, pg_get_functiondef('vr.intent_answer(uuid,uuid,timestamptz)'::regprocedure) AS rest`);
    /** The words of the CASE, or of the list, that begins after `from`. */
    const said = (from: string, to: string) => {
      const at = body.indexOf(from);
      assert.ok(at >= 0, `intent_told no longer says ${from}`);
      return [...body.slice(at, body.indexOf(to, at)).matchAll(/(?:THEN|ELSE)\s+'([A-Z_]+)'/g)].map((m) => m[1]!);
    };
    const { d } = await row<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint
      WHERE conrelid = 'vr.collection_intent'::regclass AND conname = 'collection_intent_state_check'`);
    const states = [...d.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!).filter((x) => !['DISPATCH_COMMITTED', 'ACKNOWLEDGED'].includes(x));
    const equal = (words: string[], documented: object) => assert.deepEqual([...new Set(words)].sort(), Object.keys(documented).sort());
    equal([...said('v_status :=', 'END;'), ...states], c.status);
    equal(said('array_remove(', 'NULL) AS differs'), c.differs);
    equal(said('v_next :=', 'END;'), c.next_action);
    equal(said(`'next_action_by',`, 'END)'), c.next_action_by);
    const fields = (text: string) => [...text.slice(text.lastIndexOf('jsonb_build_object(')).matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!);
    equal([...fields(body), ...fields(rest)], c.answer);
    const { request } = readJson<{ request: Record<string, string> }>('contracts/merchant-lists.json');
    assert.deepEqual(request, Object.fromEntries(Object.entries(c.answer).filter(([k]) => fields(body).includes(k))), 'the same words in both contracts');
    const { names } = await row<{ names: string[] }>(
      `SELECT proargnames AS names FROM pg_proc WHERE proname = 'accept_collection' AND pronamespace = 'vr_api'::regnamespace`);
    assert.deepEqual(names, Object.keys(c.request).filter((k) => !k.startsWith('$')).map((k) => `p_${k}`));
  });

  test('what find_payments may answer equals contracts/merchant-lists.json', async () => {
    const c = readJson<Record<'found' | 'found_by', object>>('contracts/merchant-lists.json');
    const { body } = await row<{ body: string }>(
      `SELECT pg_get_functiondef('vr.found_by_name(uuid,text,uuid,timestamptz)'::regprocedure) AS body`);
    const shown = [...body.slice(body.lastIndexOf('jsonb_build_object(')).matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!);
    assert.deepEqual(shown.sort(), Object.keys(c.found).sort());
    const words = [...body.matchAll(/, '([A-Z]+)'(?: AS found)?\s+(?:FROM|WHERE)/g)].map((m) => m[1]!);
    assert.deepEqual([...new Set(words)].sort(), Object.keys(c.found_by).sort());
  });

  test('what work_queue may show equals contracts/work-queue.json', async () => {
    const c = readJson<WorkContract>('contracts/work-queue.json');
    const steps = Object.entries(c.queues).flatMap(([queue, q]) => Object.entries(q.steps).map(([step, s]) => ({ queue, step, ...s })));
    assert.deepEqual(new Set(steps.map((s) => s.step)), new Set(Object.keys(c.next_action)), 'each step has a meaning');
    assert.deepEqual(new Set(steps.map((s) => s.owner)), new Set(Object.keys(c.owners)), 'each owner is somebody');
    // Whoever is told to take a step may call each of its commands. Only where a person has to look, or to ask somebody, is there none,
    // except that a person may end evidence, and the search for an answer about a request.
    for (const { queue, step, owner, commands } of steps) {
      const may = (await admin.query<{ name: string }>(
        `SELECT p.proname AS name FROM pg_proc p WHERE p.pronamespace = 'vr_api'::regnamespace AND p.proname = ANY ($1)
            AND has_function_privilege($2, p.oid, 'EXECUTE')`, [commands, owner === 'merchant' ? 'vr_rt_api' : `vr_rt_${owner}`])).rows.map((r) => r.name);
      assert.deepEqual(may.sort(), [...commands].sort(), `${owner} ${step}`);
      assert.equal(commands.length === 0, ['INVESTIGATE', 'QUERY_RESULT', 'REPAIR'].includes(step) && !['EVIDENCE', 'REQUEST'].includes(queue),
                   `${owner} ${step}`);
    }
    // Who tells of it once it waits too long (0065): the reconciliation, and the older checks tell what the new one leaves to them.
    const told = (await admin.query<{ x: boolean }>(
      `SELECT vr.announced_elsewhere(ROW(s.queue, '', NULL, NULL, 0, now(), '', s.step, now(), NULL, NULL, NULL)::vr.work_item) AS x
         FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS s (queue, step, n) ORDER BY s.n`,
      [steps.map((s) => s.queue), steps.map((s) => s.step)])).rows.map((r) => r.x);
    steps.forEach((s, n) => assert.equal(told[n], s.told_by !== 'announce_late_work', `${s.queue} ${s.step}`));
    for (const command of new Set(steps.map((s) => s.told_by))) {
      assert.equal(await scalar(`SELECT has_function_privilege('vr_rt_reconciliation', p.oid, 'EXECUTE') FROM pg_proc p
                                  WHERE p.pronamespace = 'vr_api'::regnamespace AND p.proname = $1`, [command]), true, command);
    }
    const bodies = (await admin.query<{ d: string }>(
      `SELECT pg_get_functiondef(oid) AS d FROM pg_proc WHERE pronamespace = 'vr'::regnamespace AND proname LIKE 'waiting\\_%'`))
      .rows.map((r) => r.d.replace(/--.*$/gm, '')).join('\n');
    // Every word in capitals is said, or it is a state, a kind or an action that these functions look for.
    const LOOKED_FOR = ['ACCEPTED', 'ACKNOWLEDGED', 'APPROVED', 'BEHIND', 'BOOK_UNFREEZE', 'BOOK_UNFROZEN', 'COLLECTION_MATCH', 'COMMITTED',
      'CONSUMED', 'CURRENT',
      'DEAD', 'DISPATCH_COMMITTED', 'EXECUTION', 'FROZEN', 'HELD', 'INCOMPLETE', 'MISSING_IDENTITY', 'OPEN', 'PARTIAL', 'PAUSED', 'PROCESSING',
      'PROVISIONAL', 'RECOVERY_MISSING_IDENTITY', 'RELEASED', 'REPORTED', 'RESERVED', 'SERVICING', 'TENANT_RESUME', 'UNKNOWN', 'VALIDATING',
      'VERIFIED'];
    const words = [...new Set([...bodies.matchAll(/'([A-Z][A-Z_]+)'/g)].map((m) => m[1]!))].filter((x) => !LOOKED_FOR.includes(x));
    assert.deepEqual(words.sort(), [...new Set([...Object.keys(c.queues), ...Object.keys(c.next_action)])].sort());
    const kinds = [...new Set([...bodies.matchAll(/(?:'[A-Z_]+'|w\.queue), '([a-z_]+)', /g)].map((m) => m[1]!))].filter((x) => !(x in c.owners));
    assert.deepEqual(kinds.sort(), [...new Set(Object.values(c.queues).flatMap((q) => q.subject_type))].sort());
    const json = (await admin.query<{ d: string }>(
      `SELECT pg_get_functiondef('vr.work_json(vr.work_item,timestamptz)'::regprocedure) AS d`)).rows[0]!.d;
    assert.deepEqual([...json.slice(json.indexOf('SELECT')).matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!).sort(), Object.keys(c.item).sort());
  });

  test('what merchant_position may answer equals contracts/merchant-position.json', async () => {
    const c = readJson<Record<string, Record<string, string>>>('contracts/merchant-position.json');
    const body = async (fn: string) => (await admin.query<{ d: string }>('SELECT pg_get_functiondef($1::regprocedure) AS d', [fn])).rows[0]!.d;
    const position = await body('vr.position_of_book(vr.tenant,vr.book,timestamptz)');
    const names = [...position.slice(position.indexOf('jsonb_build_object(')).matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!);
    assert.deepEqual(names.sort(), [...Object.keys(c.book!), ...Object.keys(c.confirmed!)].sort());
    // In the order in which the gate asks.
    const reasons = [...(await body('vr.closed_by(vr.tenant,vr.book,timestamptz)')).matchAll(/THEN '([A-Z_]+)' END/g)].map((m) => m[1]!);
    assert.deepEqual(reasons, Object.keys(c.closed_by!));
    // A statement that is not complete confirms nothing.
    const states = (await admin.query<{ d: string }>(
      `SELECT pg_get_expr(d.adbin, d.adrelid) AS d FROM pg_attrdef d JOIN pg_attribute a ON (a.attrelid, a.attnum) = (d.adrelid, d.adnum)
        WHERE d.adrelid = 'vr.statement_comparison'::regclass AND a.attname = 'state'`)).rows[0]!.d;
    assert.deepEqual([...states.matchAll(/'([A-Z]+)'/g)].map((m) => m[1]!).sort(), ['INCOMPLETE', ...Object.keys(c.comparison!)].sort());
  });

  test('what merchant_work may answer equals contracts/merchant-work.json, and it gives the merchant the steps of the queue', async () => {
    type Steps = Record<string, { owner?: string; commands: string[] }>;
    const c = readJson<Record<'book' | 'payment' | 'settlement', object> & { next_action: Steps }>('contracts/merchant-work.json');
    const body = (await admin.query<{ d: string }>(
      `SELECT pg_get_functiondef('vr.merchant_work_of_book(vr.tenant,vr.book,timestamptz,integer)'::regprocedure) AS d`)).rows[0]!.d;
    const names = [...body.slice(body.indexOf('jsonb_build_object(')).matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!);
    assert.deepEqual(names.sort(), [...Object.keys(c.book), ...Object.keys(c.payment), ...Object.keys(c.settlement), ...Object.keys(reviewOf())].sort());
    const { queues } = readJson<{ queues: Record<string, { steps: Steps }> }>('contracts/work-queue.json');
    const commands = (steps: [string, Steps[string]][]) => Object.fromEntries(steps.map(([name, s]) => [name, s.commands]));
    assert.deepEqual(commands(Object.entries(c.next_action)),
                     commands(Object.values(queues).flatMap((q) => Object.entries(q.steps)).filter(([, s]) => s.owner === 'merchant')));
  });

  test('what open_questions may answer equals contracts/open-questions.json, and each kind waits in a queue of operations', async () => {
    const c = readJson<Record<'answer' | 'question', object> & { about: Record<string, { queue: string }> }>('contracts/open-questions.json');
    const { list } = await row<{ list: string }>(`SELECT pg_get_functiondef(
      'vr.open_questions_of_book(vr.book,timestamptz,uuid,timestamptz,uuid,timestamptz,uuid,timestamptz,uuid,integer)'::regprocedure) AS list`);
    const names = [...list.slice(list.indexOf('jsonb_build_object(')).matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!);
    assert.deepEqual(['as_of', 'book_id', ...names].sort(), [...Object.keys(c.answer), ...Object.keys(c.question)].sort());
    assert.deepEqual([...list.matchAll(/\(SELECT \d(?: AS kind)?, '([A-Z]+)'/g)].map((m) => m[1]!), Object.keys(c.about));
    const { queues } = readJson<{ queues: Record<string, object> }>('contracts/work-queue.json');
    assert.deepEqual(Object.values(c.about).map(({ queue }) => queue).filter((queue) => !(queue in queues)), []);
  });

  test('what dispatch_work and collection_work may answer equals contracts/dispatch-work.json and contracts/collection-work.json, their steps '
     + 'take every command of the gateway, and among them are those that the queue leaves to the gateway', async () => {
    type Steps = Record<string, { owner?: string; commands: string[] }>;
    type Contract = Record<string, object> & { next_action: Steps };
    const lists = { 'dispatch_work': ['payment', readJson<Contract>('contracts/dispatch-work.json')],
                    'collection_work': ['request', readJson<Contract>('contracts/collection-work.json')] } as const;
    const { granted, ...text } = await row<{ granted: string[] } & Record<string, string>>(`
      SELECT ${Object.keys(lists).map((name) => `pg_get_functiondef(
               'vr.${name}_of_book(vr.tenant,vr.book,timestamptz,timestamptz,uuid[],timestamptz,uuid,integer)'::regprocedure) AS ${name}`).join(', ')},
             ARRAY(SELECT p.proname::text FROM pg_proc p
                    WHERE p.pronamespace = 'vr_api'::regnamespace AND has_function_privilege('vr_rt_gateway', p.oid, 'EXECUTE') ORDER BY 1) AS granted`);
    for (const [name, [item, c]] of Object.entries(lists)) {
      const list = text[name]!;
      const names = [...list.slice(list.indexOf('jsonb_build_object(')).matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!);
      assert.deepEqual(['as_of', ...names].sort(), [...Object.keys(c.answer!), ...Object.keys(c[item]!)].sort(), name);
      assert.deepEqual([...new Set([...list.matchAll(/\(SELECT '([A-Z_]+)'/g)].map((m) => m[1]!))].sort(), Object.keys(c.next_action).sort(), name);
    }
    const [payments, requests] = [lists.dispatch_work[1].next_action, lists.collection_work[1].next_action];
    // What has left is shown before any step.
    const { sends_left } = readJson<Integration>('contracts/integration.json');
    assert.deepEqual([...new Set([payments, requests].flatMap((x) => Object.values(x)).flatMap((s) => s.commands)), ...Object.keys(lists),
                      sends_left.command].sort(), granted);
    const { queues } = readJson<{ queues: Record<string, { steps: Steps }> }>('contracts/work-queue.json');
    const left = Object.values(queues).flatMap((q) => Object.values(q.steps)).filter((s) => s.owner === 'gateway').flatMap((s) => s.commands);
    assert.deepEqual(left.sort(), [payments.SEND!, payments.RELEASE_HOLD!, requests.EXPIRE!].flatMap((s) => s.commands).sort());
    // Whoever asks a player sends no money: of the reasons that close an account, the ones for money that goes out are left out.
    const reasons = [...(await row<{ d: string }>(
      `SELECT pg_get_functiondef('vr.closed_to_players(vr.tenant,vr.book,timestamptz)'::regprocedure) AS d`)).d.matchAll(/THEN '([A-Z_]+)' END/g)];
    const { closed_by } = readJson<{ closed_by: object }>('contracts/merchant-position.json');
    assert.deepEqual(reasons.map((m) => m[1]!), Object.keys(closed_by).filter((r) => r !== 'STATEMENTS'));
  });

  test('what an adapter has to know and to say equals contracts/integration.json', async () => {
    const c = readJson<Integration>('contracts/integration.json');
    const values = async (table: string, constraint: string) => [...(await admin.query<{ d: string }>(
      'SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2',
      [table, constraint])).rows[0]!.d.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!).sort();
    const parameters = async (command: string) => (await admin.query<{ names: string[] }>(
      'SELECT proargnames AS names FROM pg_proc WHERE oid = to_regproc($1)', [`vr_api.${command}`]))
      .rows[0]!.names.map((n) => n.replace(/^p_/, ''));
    const names = Object.keys(c.guarantees);
    assert.deepEqual((await admin.query<{ g: string[] }>('SELECT vr.guarantee_names() AS g')).rows[0]!.g, names);
    for (const answer of Object.keys(c.answers)) {
      assert.ok((await admin.query('SELECT vr.guarantee_answers($1) AS a', [{ [names[0]!]: answer }])).rows[0]!.a, answer);
    }
    for (const wrong of [{ [names[0]!]: 'MAYBE' }, { [names[0]!]: true }, { ALLOW_UNSAFE_RETRY: 'YES' }]) {
      assert.equal((await admin.query('SELECT vr.guarantee_answers($1) AS a', [wrong])).rows[0]!.a, null);
    }
    assert.deepEqual(await values('vr.integration_version', 'integration_version_status_check'), Object.keys(c.status).sort());
    assert.deepEqual(await parameters('prov_record_integration'), Object.keys(c.record.fields));
    const askers = await commandsAsking(names);
    for (const name of names) assert.deepEqual([...c.guarantees[name]!.asked_by].sort(), askers.get(name), name);

    assert.deepEqual(await values('vr.observation', 'observation_source_check'), Object.keys(c.evidence.sources).sort());
    assert.deepEqual(await values('vr.observation', 'observation_authenticity_check'), Object.keys(c.evidence.authenticity).sort());
    assert.deepEqual(await values('vr.observation', 'observation_assertion_check'), Object.keys(c.evidence.assertions).sort());
    assert.deepEqual(await values('vr.statement_line', 'statement_line_event_type_check'), [...c.statement.line_event_types].sort());
    assert.deepEqual(await parameters('record_statement'), c.statement.fields);
    for (const command of c.send.commands) assert.deepEqual(await parameters(command), Object.keys(c.send.fields), command);
    assert.deepEqual(await parameters('reconstruct_dispatch'), c.dispatch_receipt.fields);
    assert.deepEqual([c.sends_left.most, c.sends_left.fields.kind], [LAST_SENDS, (await values('vr.lost_send', 'lost_send_kind_check')).join(' or ')]);
    assert.equal(c.events, 'contracts/events.json');
    // What ends a payment that never arrived is said by the gateway, by provisioning and by whoever asks the processor.
    const text = async (name: string) => (await row<{ d: string }>('SELECT pg_get_functiondef(to_regproc($1)) AS d', [name])).d;
    for (const said of [c.sends_closed, c.revocation, c.questions.not_found]) {
      assert.deepEqual(await parameters(said.command), Object.keys(said.fields), said.command);
      const answers = [...(await text(`vr_api.${said.command}`)).matchAll(/RETURN jsonb_build_object\(([^;]*);/g)]
        .flatMap(([, x]) => [...x!.matchAll(/'([a-z_]+)', /g)].map((m) => m[1]!));
      assert.deepEqual([...new Set(answers)].sort(), Object.keys(said.answer).sort(), said.command);
    }
    const { ends } = c.questions.not_found;
    assert.deepEqual([...(await text('vr.not_received_lacks')).matchAll(/RETURN '([^']+)'/g)].map((m) => m[1]!), ends.lacks);
    assert.deepEqual(await parameters(ends.command), ['instruction_id']);

    // What no statement shows is lost with its message unless somebody asks for it. A settlement is said by the bank.
    const answered = Object.values(c.questions.about).flatMap((q) => q.evidence);
    assert.deepEqual(Object.keys(c.evidence.assertions).filter((a) => !c.statement.line_event_types.includes(a) && !answered.includes(a)),
      ['BANK_CREDIT']);

    // What the database takes of each kind of evidence: with everything that it needs, and with nothing of that missing.
    const w = await merchantWorld();
    const all: Record<string, unknown> = {
      amount: '10', movement_ref: 'movement-1', provider_execution_id: uuid(), related_movement_ref: 'movement-0', payer_ref: sha('payer'),
    };
    const report = (assertion: string, fields: string[]) => {
      const o = Object.fromEntries(Object.entries(all).map(([k, v]) => [`p_${k}`, fields.includes(k) ? v : null]));
      return w.evidence.call('record_observation', {
        p_source: 'CALLBACK', p_message_id: `m-${uid()}`, p_assertion: assertion, p_perimeter_id: w.perimeter, p_asset_id: w.asset,
        ...o, p_raw_hash: sha(uid()), p_authenticity: 'VERIFIED',
      });
    };
    for (const [assertion, { needs, refuses = [] }] of Object.entries(c.evidence.assertions)) {
      await report(assertion, assertion === 'FEE' ? [...needs, 'movement_ref'] : needs);
      for (const field of needs) {
        const rest = needs.filter((f) => f !== field);
        await rejectsWith(report(assertion, assertion === 'FEE' ? [...rest, 'movement_ref'] : rest), 'VR422');
      }
      for (const field of refuses) await rejectsWith(report(assertion, [...needs, field]), 'VR422');
    }

    // The payload that is sent: a payout that pays another one again has every field.
    await prefund(w, '100');
    const ben = await beneficiary(w);
    const pay = (again?: string) => w.api.call<{ instruction_id: string; order_id: string }>('accept_payout',
      [`idem-${uid()}`, `ref-${uid()}`, w.book, '10', '1', ben, 900, again ?? null]);
    const first = await pay();
    await w.api.call('cancel_order', [first.order_id]);
    const again = await pay(first.order_id);
    const key = `send-${uid()}`;
    for (const command of c.send.commands) {
      const sent = await w.gateway.call<{ payload: object }>(command, [again.instruction_id, key]);
      assert.deepEqual(Object.keys(sent).sort(), [...c.send.answer].sort(), command);
      assert.deepEqual(Object.keys(sent.payload).sort(), Object.keys(c.instruction.fields).sort(), command);
    }
    // What the sender shows of it afterwards. Something that the books never heard of stops the merchant.
    const { command, fields, answer } = c.sends_left;
    const left = { kind: 'PAYMENT', id: again.instruction_id, epoch: '1' };
    assert.deepEqual(Object.keys(left), Object.keys(fields));
    const shown = async (x: object) => Object.keys(await w.gateway.call<object>(command, [w.perimeter, JSON.stringify([x])])).sort();
    assert.deepEqual([await shown(left), await shown({ ...left, id: uuid() })],
      [['authority_epoch', 'known', 'show_earlier'], Object.keys(answer).sort()]);
  });

  test('every kernel error code is documented in contracts/errors.json', () => {
    const documented = Object.keys(readJson<Errors>('contracts/errors.json').codes).sort();
    const used = new Set<string>();
    for (const f of readdirSync(MIGRATIONS_DIR)) {
      for (const m of readFileSync(join(MIGRATIONS_DIR, f), 'utf8').matchAll(/'(VR\d{3})'/g)) used.add(m[1]!);
    }
    assert.deepEqual([...used].sort(), documented);
  });

  test('transitions outside the machines are refused on real rows', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100', feeCap: '1' });
    const q = await payout(w, { amount: '100', feeCap: '1' });
    await dispatch(w, q.instruction_id);
    for (const [sql, args] of [
      ['UPDATE vr.payment_order SET state = $2 WHERE order_id = $1', [p.order_id, 'NOT_EXECUTED']],
      ['UPDATE vr.payment_order SET state = $2 WHERE order_id = $1', [q.order_id, 'RESERVED']],
      ['UPDATE vr.execution_instruction SET state = $2 WHERE instruction_id = $1', [p.instruction_id, 'EXECUTED']],
      ['UPDATE vr.execution_instruction SET state = $2 WHERE instruction_id = $1', [q.instruction_id, 'PREPARED']],
      ['UPDATE vr.reservation SET fee_state = $2 WHERE order_id = $1', [q.order_id, 'HELD_AGAIN']],
      ['UPDATE vr.tenant SET execution_state = $2 WHERE tenant_id = $1', [w.tenant, 'DELETED']],
    ] as const) {
      // The guard trigger runs before CHECK constraints, so even unknown states are refused as transitions.
      await rejectsWith(admin.query(sql, [...args]), 'VR412');
    }
  });
});
