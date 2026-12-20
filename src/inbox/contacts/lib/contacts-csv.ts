// Hand-rolled on purpose: about 20 lines, the BE has no CSV dependency and one
// export doesn't justify adding one.

/** An E.164 phone: a bare `+` and digits can never evaluate as a formula. */
const E164_RE = /^\+\d{1,15}$/;
/** A cell starting with one of these is read as a formula by spreadsheets. */
const FORMULA_START_RE = /^[=+\-@\t\r]/;

function cell(value: string | null): string {
  if (value === null) return '';
  const safe =
    FORMULA_START_RE.test(value) && !E164_RE.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** A UTF-8 BOM (so Excel opens it as UTF-8) then CRLF-ended lines. */
export function toCsv(
  header: string[],
  rows: Array<Array<string | null>>,
): string {
  const lines = [header, ...rows].map((r) => r.map(cell).join(',') + '\r\n');
  return '\uFEFF' + lines.join('');
}
