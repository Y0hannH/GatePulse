/**
 * Offline self-test for the CSV export: numbers stay numbers, text that a spreadsheet would read as
 * a formula is quoted.
 */
import assert from 'assert';

import { csvCell, toCsv } from '../src/extension/csv';

function test(name: string, fn: () => void): void {
  fn();
  console.log(`✔ ${name}`);
}

console.log('--- csvCell ---');
const cases: [string, unknown, string][] = [
  ['a negative number', -1250.5, '-1250.5'],
  ['a positive number', 42, '42'],
  ['a small negative number', -1e-7, '-1e-7'],
  ['a negative decimal sent as text', '-1250.50', '-1250.50'],
  ['a negative integer sent as text', '-7', '-7'],
  ['a negative decimal without its leading zero', '-.5', '-.5'],
  ['a formula behind a minus', "-2+3+cmd|' /C calc'!A0", "'-2+3+cmd|' /C calc'!A0"],
  ['a lone minus', '-', "'-"],
  ['text starting with a minus', '-n/a', "'-n/a"],
  ['a phone number', '+33612345678', "'+33612345678"],
  ['a formula', '=SUM(A1)', "'=SUM(A1)"],
  ['an at sign', '@x', "'@x"],
  ['a leading tab', '\t=1+1', "'\t=1+1"],
  ['a leading carriage return', '\r=1+1', '"\'\r=1+1"'],
  ['null', null, ''],
  ['undefined', undefined, ''],
  ['a boolean', true, 'true'],
  ['a comma and a quote', 'Road, "Red"', '"Road, ""Red"""'],
  ['a line break', 'a\nb', '"a\nb"'],
];
for (const [name, value, expected] of cases) {
  test(name, () => assert.strictEqual(csvCell(value), expected));
}

console.log('--- toCsv ---');
test('header and rows, in column order', () => {
  assert.strictEqual(
    toCsv(
      ['Label', 'Amount'],
      [
        { Amount: -1250.5, Label: 'Refund' },
        { Label: '=1+1', Amount: '-3.20' },
      ],
    ),
    "Label,Amount\r\nRefund,-1250.5\r\n'=1+1,-3.20",
  );
});
