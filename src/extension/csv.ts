/** A negative number that arrives as text (decimal, money, a column cast to text). */
const NEGATIVE_NUMBER = /^-(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/;

/**
 * Formula injection: Excel/LibreOffice/Sheets can interpret a cell starting with =, +, -, @, a tab
 * or a CR as a formula when the CSV is later opened — a query result column isn't something
 * GatePulse controls the content of. Such text gets a leading single quote (Excel's own "force
 * text" escape). Numbers never do: quoted, `-1250.5` would open as text and drop out of every sum.
 * Text starting with `+` is still quoted even when it parses as a number, so a phone number keeps
 * its `+`.
 *
 * `copyTable` in media/panel.js applies the same rule to the clipboard: keep the two in step.
 */
function needsTextPrefix(v: unknown, s: string): boolean {
  if (typeof v === 'number') return false;
  return /^[=+\-@\t\r]/.test(s) && !NEGATIVE_NUMBER.test(s);
}

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (needsTextPrefix(v, s)) s = `'${s}`;
  return /["\n,\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns: string[], rows: Record<string, unknown>[]): string {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c])).join(','));
  return lines.join('\r\n');
}
