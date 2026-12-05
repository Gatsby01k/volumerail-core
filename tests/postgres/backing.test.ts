// Count cash once (0014), after the foundation's ADR §2: a funding perimeter says what its
// processor account reference identifies, and only the merchant's direct enforceable claim at the
// processor is a perimeter in P0 (shared-pool and custody backing are disabled future profiles). One
// external account is counted by one perimeter, however its reference is written, and one book.
// A reservation is limited by the accessible backing (P100) as well as by the merchant's entitlement
// (M200): a debit nobody can attribute lowers the backing without erasing the claim.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, approveUnfreeze, assertBookIntegrity, executed, financeFor, merchantWorld, nonZero, payout, prefund,
  proposeUnfreeze, provisioner, rejectsWith, row, scalar, uid, uuid,
} from './harness.ts';

describe('count cash once', () => {
  test('a perimeter says what its account reference identifies, and only a direct enforceable claim is one', async () => {
    const prov = await provisioner();
    const s = uid();
    const merchant = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
    const processor = await prov.call<string>('prov_create_party', ['PROCESSOR', `Processor ${s}`, null]);
    await prov.call('prov_grant_party_role', [processor, 'FUND_HOLDER', 'FIAT:GHS', 'GH', `pa-${s}`, null, null]);
    const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchant]);
    const create = (ref: string, kind: string | null, evidence: string | null = `funds-answer-${s}`) =>
      prov.call<string>('prov_create_perimeter', [tenant, processor, ref, 'FIAT:GHS', kind, evidence]);

    for (const kind of [null, 'CLAIM', 'enforceable_claim']) {
      await rejectsWith(create(`wallet-${s}`, kind), 'VR422', /say what the account reference identifies/);
    }
    for (const kind of ['VIRTUAL_ALLOCATION', 'PHYSICAL_CASH']) {
      await rejectsWith(create(`wallet-${s}`, kind), 'VR422',
        new RegExp(`a ${kind} is not a funding perimeter in P0.*need their own accepted profile`));
    }
    for (const evidence of [null, 'no', 'x'.repeat(301)]) {
      await rejectsWith(create(`wallet-${s}`, 'ENFORCEABLE_CLAIM', evidence), 'VR422', /evidence for the claim/);
    }
    for (const ref of ['a-b', '-_-_-_', `wallet-${s}-ä`, `wallet\t${s}`, `wallet-${'x'.repeat(194)}`]) {
      await rejectsWith(create(ref, 'ENFORCEABLE_CLAIM'), 'VR422', /printable ASCII/);
    }

    const perimeter = await create(` Wallet-${s} `, 'ENFORCEABLE_CLAIM');
    assert.deepEqual(await row(
      'SELECT backing_kind, claim_evidence_ref, account_key FROM vr.funding_perimeter WHERE perimeter_id = $1', [perimeter]),
      { backing_kind: 'ENFORCEABLE_CLAIM', claim_evidence_ref: `funds-answer-${s}`, account_key: `WALLET${s.toUpperCase()}` });

    // The table keeps the disabled profiles out as well, even from a superuser writing the row.
    for (const kind of ['VIRTUAL_ALLOCATION', 'PHYSICAL_CASH']) {
      await rejectsWith(admin.query(
        `INSERT INTO vr.funding_perimeter (tenant_id, fund_holder_party_id, processor_account_ref, asset_id, backing_kind,
                                           claim_evidence_ref)
         VALUES ($1, $2, $3, 'FIAT:GHS', $4, 'a share of a pooled account')`, [tenant, processor, `pool-${uid()}`, kind]),
        '23514', /funding_perimeter_entry_profile/);
    }
  });

  test('one external account is counted once: another perimeter for it is refused, however the reference is written',
       async () => {
    const w = await merchantWorld();
    const prov = await provisioner();
    const s = uid();
    const ref = await scalar<string>('SELECT processor_account_ref FROM vr.funding_perimeter WHERE perimeter_id = $1',
      [w.perimeter]);
    const merchantB = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant B ${s}`, null]);
    const tenantB = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-b-${s}`, merchantB]);
    const perimeterFor = (holder: string, r: string, asset = 'FIAT:GHS') =>
      prov.call<string>('prov_create_perimeter', [tenantB, holder, r, asset, 'ENFORCEABLE_CLAIM', `funds-answer-${s}`]);

    // Another merchant's perimeter would make a second book count the same processor balance.
    for (const respelled of [ref, ref.toUpperCase(), ref.replace('-', ' '), ref.replace('-', '_').toUpperCase(),
                             ` ${ref.replace('-', '.')} `, ref.split('').join('-')]) {
      await rejectsWith(perimeterFor(w.processorParty, respelled), 'VR409', /already counted by a funding perimeter/);
    }
    // So would a second book on the same perimeter.
    await rejectsWith(prov.call('prov_create_servicing_book', [w.tenant, w.recordingEntity, w.perimeter]), 'VR409',
      /already has a servicing book/);

    // The same reference at another processor, or for another asset, is another external account.
    const otherHolder = await prov.call<string>('prov_create_party', ['PROCESSOR', `Processor B ${s}`, null]);
    await prov.call('prov_grant_party_role', [otherHolder, 'FUND_HOLDER', 'FIAT:GHS', 'GH', `pa-b-${s}`, null, null]);
    assert.ok(await perimeterFor(otherHolder, ref));
    await prov.call('prov_grant_party_role', [w.processorParty, 'FUND_HOLDER', 'FIAT:PEN', 'PE', `pa-pen-${s}`, null, null]);
    assert.ok(await perimeterFor(w.processorParty, ref, 'FIAT:PEN'));
  });

  test('a reservation is limited by the accessible backing as well as the entitlement: a disputed debit lowers '
     + 'the backing, not the claim', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');

    // The processor's balance is 50 lower after a debit the kernel cannot attribute. The merchant is
    // still owed 1000: the 50 is held as disputed (X900), not taken from its claim (M200).
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    assert.deepEqual(await nonZero(w.book), { P100: 950n, M200: 1000n, X900: 50n });

    // Only 950 is accessible, so no reservation goes beyond it, whatever the claim.
    await rejectsWith(payout(w, { amount: '951' }), 'VR402', /insufficient balance in P100/);
    await rejectsWith(payout(w, { amount: '900', feeCap: '51' }), 'VR402', /insufficient balance in P100/);
    assert.equal((await payout(w, { amount: '950' })).state, 'RESERVED');
    assert.deepEqual(await nonZero(w.book), { P120: 950n, M200: 50n, M220: 950n, X900: 50n });

    // The rest of the claim survives, but nothing backs it: not even 1 can be reserved.
    await rejectsWith(payout(w, { amount: '1' }), 'VR402', /insufficient balance in P100/);
    assert.equal((await nonZero(w.book)).M200, 50n);
    await assertBookIntegrity(w.book);
  });
});
