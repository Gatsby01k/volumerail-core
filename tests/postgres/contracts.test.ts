// Contracts: the database's reference data equals the reviewed contract files, error codes are
// documented, and transitions outside the state machines are refused.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { MIGRATIONS_DIR } from '../../db/migrate.ts';
import { admin, dispatch, merchantWorld, payout, prefund, readJson, rejectsWith } from './harness.ts';

interface Chart { accounts: Record<string, { book_class: string; role: string; normal_side: string; floor: string; enabled: boolean }> }
interface Journals { kinds: Record<string, { book_class: string; lines: [string, string][] }> }
interface Machines { machines: Record<string, { transitions: [string, string][] }> }
interface Errors { codes: Record<string, string> }
interface Events { events: Record<string, { resource: string; schema_version: number }> }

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
