// A file size for the customer: SI units (1 kB = 1,000 bytes), one decimal,
// a trailing `.0` dropped. Display only: the caps are `MEDIA.*.maxBytes`, also
// SI, so a file shown as "5 MB" is exactly at the image cap.

const UNITS = ['B', 'kB', 'MB', 'GB'] as const;

/** `412 kB`, `8.4 MB`, `22 MB`. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 1000)
    return `${Math.max(0, Math.round(n || 0))} B`;
  let unit = 0;
  let value = n;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  let rounded = Math.round(value * 10) / 10;
  // 999,960 bytes rounds to 1000.0 kB: show it as 1 MB instead.
  if (rounded >= 1000 && unit < UNITS.length - 1) {
    rounded = Math.round(rounded / 100) / 10;
    unit += 1;
  }
  const text = rounded.toFixed(1).replace(/\.0$/, '');
  return `${text} ${UNITS[unit]}`;
}
