// The checker scope (0023): approving a payout under review needs the checker scope, apart from the payout
// scope that makes payouts. Only a person's login holds it. A person may hold both, as compatible roles,
// and still never checks their own payout.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, apiKey, assertBookIntegrity, createLogin, dispatch, merchantWorld, payout, person, prefund, provisioner,
  rejectsWith, row, scalar, sha, uid,
} from './harness.ts';

const scopesOf = (k: Kernel) => scalar<string[]>('SELECT scopes FROM vr.login_binding WHERE login_name = $1', [k.login]);
/** The record of the login's scopes, oldest first. */
const recordOf = async (k: Kernel) => (await admin.query<{ change: string; scopes: string[] }>(
  'SELECT change, scopes FROM vr.login_scope_change WHERE login_name = $1 ORDER BY change_id', [k.login])).rows;
const register = async (k: Kernel) => (await k.call<{ beneficiary_version_id: string }>(
  'register_beneficiary', ['MTN_MOMO_GH', sha(`dest-${uid()}`)])).beneficiary_version_id;
const digestOf = (instructionId: string) =>
  scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [instructionId]);
/** The login approves the payout's exact instruction digest. */
const approve = async (k: Kernel, instructionId: string) =>
  k.call<{ approved_digest: string; replayed: boolean }>('approve_payout', [instructionId, await digestOf(instructionId)]);
const checkerOf = (instructionId: string) => row<{ checker_login: string | null }>(
  'SELECT checker_login::text FROM vr.payout_review WHERE instruction_id = $1', [instructionId]);

describe('payout checker scope', () => {
  test('merchant payout maker and checker are separate rights: a maker\'s key pays out but approves nothing, a '
     + 'checker\'s key approves but neither registers, pays out nor cancels, and a person holding both never checks '
     + 'their own payout', async () => {
    // Under the book's default policy every payout waits for a checker.
    const w = await merchantWorld({ payoutReview: 'default' });
    await prefund(w, '10000');
    const makerA = await apiKey(w.tenant, ['payout', 'read'], await person('maker-a'));
    const makerB = await apiKey(w.tenant, ['payout', 'read'], await person('maker-b'));
    const checker = await apiKey(w.tenant, ['checker', 'read'], await person('checker'));
    const both = await apiKey(w.tenant, ['read', 'payout', 'checker'], await person('maker-checker'));
    assert.deepEqual(await scopesOf(both), ['checker', 'payout', 'read']);

    // The checker's key neither registers a beneficiary nor pays out.
    const ben = await register(makerA);
    await rejectsWith(register(checker), 'VR403', /scopes do not include payout/);
    await rejectsWith(payout(w, { amount: '100', beneficiary: ben, kernel: checker }), 'VR403',
      /scopes do not include payout/);

    // A maker pays out, and the payout waits for a checker. Another maker cannot approve it, nor can its own
    // maker, and the checker cannot cancel it.
    const p = await payout(w, { amount: '100', beneficiary: ben, kernel: makerA });
    assert.notEqual(p.review, null);
    await rejectsWith(approve(makerB, p.instruction_id), 'VR403', /scopes do not include checker/);
    await rejectsWith(approve(makerA, p.instruction_id), 'VR403', /scopes do not include checker/);
    await rejectsWith(checker.call('cancel_order', [p.order_id]), 'VR403', /scopes do not include payout/);
    assert.deepEqual(await checkerOf(p.instruction_id), { checker_login: null });

    // The checker approves it, and it goes out.
    assert.equal((await approve(checker, p.instruction_id)).replayed, false);
    assert.deepEqual(await checkerOf(p.instruction_id), { checker_login: checker.login });
    await dispatch(w, p.instruction_id);

    // A person holding both rights approves another maker's payout, never their own.
    const own = await payout(w, { amount: '100', beneficiary: ben, kernel: both });
    const theirs = await payout(w, { amount: '100', beneficiary: ben, kernel: makerB });
    await rejectsWith(approve(both, own.instruction_id), 'VR428', /maker and checker must be different people/);
    await approve(both, theirs.instruction_id);
    await approve(checker, own.instruction_id);
    for (const q of [own, theirs]) await dispatch(w, q.instruction_id);
    await assertBookIntegrity(w.book);
  });

  test('only a person\'s login holds the checker scope: binding refuses it to a service login, the table refuses it '
     + 'even to the superuser, a service login never approves, and a narrowing removes the right at once', async () => {
    const w = await merchantWorld({ payoutReview: 'default' });
    await prefund(w, '10000');
    const prov = await provisioner();

    // Binding refuses the checker scope to a login without a person, and binds nothing.
    const service = await createLogin('api');
    await rejectsWith(prov.call('prov_bind_login', [service.name, w.tenant, 'api', null, ['checker', 'read']]), 'VR422',
      /only a person's login holds the checker scope/);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.login_binding WHERE login_name = $1', [service.name]), 0);

    // The table refuses it whoever writes the binding: here the superuser, binding directly or widening.
    await rejectsWith(admin.query(
      `INSERT INTO vr.login_binding (login_name, tenant_id, purpose, person_id, scopes) VALUES ($1, $2, 'api', NULL, '{checker}')`,
      [service.name, w.tenant]), '23514', /login_binding_checker_person/);
    await rejectsWith(admin.query('UPDATE vr.login_binding SET scopes = $2 WHERE login_name = $1',
      [w.api.login, ['checker', 'collection', 'payout', 'read']]), 'VR412', /only be narrowed/);

    // The merchant's service login pays out, and cannot approve that payout or any other.
    const ben = await register(w.api);
    const p = await payout(w, { amount: '100', beneficiary: ben });
    const q = await payout(w, { amount: '100', beneficiary: ben });
    await rejectsWith(approve(w.api, p.instruction_id), 'VR403', /scopes do not include checker/);

    // A person's checker key approves one; narrowed to read, its next approval is refused at once.
    const checker = await apiKey(w.tenant, ['checker', 'read'], await person('checker'));
    await approve(checker, p.instruction_id);
    await prov.call('prov_narrow_login_scopes', [checker.login, ['read']]);
    await rejectsWith(approve(checker, q.instruction_id), 'VR403', /scopes do not include checker/);
    assert.deepEqual(await checkerOf(q.instruction_id), { checker_login: null });
    assert.deepEqual(await recordOf(checker), [
      { change: 'bound', scopes: ['checker', 'read'] },
      { change: 'narrowed', scopes: ['read'] },
    ]);
  });
});
