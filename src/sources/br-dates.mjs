// The shared raw format expects D/M without a year, M/D/YYYY with a year.
// Convert explicit Brazilian dates at the source, never by guessing the order.
export function brazilianDate(raw) {
  const m = raw?.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?$/);
  if (!m) return '';
  const [, day, month, year] = m;
  return year ? month + '/' + day + '/' + (year.length === 2 ? '20' + year : year) : raw;
}
