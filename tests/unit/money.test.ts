import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { formatMinorUnits, MoneyFormatError, parseMinorUnits } from '../../modules/finance/money.ts';
import { statement } from '../../modules/finance/kernel.ts';

describe('money', () => {
  test('accepts canonical minor-unit strings up to 38 digits', () => {
    assert.equal(parseMinorUnits('1'), 1n);
    assert.equal(parseMinorUnits('1050'), 1050n);
    assert.equal(parseMinorUnits('0', { allowZero: true }), 0n);
    assert.equal(parseMinorUnits('9'.repeat(38)), 10n ** 38n - 1n);
  });

  test('rejects anything that could round, overflow or hide a sign', () => {
    for (const bad of ['0', '01', '-1', '+1', '1.0', '1e3', ' 1', '1 ', '', '1_000', '١', '9'.repeat(39), '0x10']) {
      assert.throws(() => parseMinorUnits(bad), MoneyFormatError, bad);
    }
    for (const bad of [1, 1n, null, undefined, {}]) {
      assert.throws(() => parseMinorUnits(bad), MoneyFormatError);
    }
  });

  test('formats bigints canonically and refuses negatives', () => {
    assert.equal(formatMinorUnits(0n), '0');
    assert.equal(formatMinorUnits(123n), '123');
    assert.throws(() => formatMinorUnits(-1n), MoneyFormatError);
    assert.throws(() => formatMinorUnits(10n ** 38n), MoneyFormatError);
  });
});

describe('kernel statements', () => {
  test('build positional and named calls without interpolating values', () => {
    assert.deepEqual(statement('cancel_order', ['x']), { text: 'SELECT vr_api.cancel_order($1) AS result', values: ['x'] });
    assert.deepEqual(statement('expire_hold', { p_instruction_id: 'y' }),
      { text: 'SELECT vr_api.expire_hold(p_instruction_id => $1) AS result', values: ['y'] });
    assert.throws(() => statement('expire_hold', { 'p_x); DROP TABLE vr.journal; --': 1 }), /invalid parameter name/);
  });
});
