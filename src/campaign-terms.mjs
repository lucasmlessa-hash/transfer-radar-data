// Issuer-confirmed terms apply only to the named destination, percentage and campaign window.
// Dates retain the issuer's offset; the stated closing minute is inclusive.
const campaigns = [
  { ids: ['c1-cm'], pct: 30, start: '2026-11-02', end: '2026-12-31',
    terms: { endsAt: '2026-12-31T23:59:00-05:00',
      url: 'https://awardwallet.com/blog/wp-content/uploads/2026/11/Capital-One-Copa-updated-transfer-bonus-900x264.png' } },
  { ids: ['citi-tk'], pct: 40, start: '2026-11-01', end: '2026-11-30',
    terms: { endsAt: '2026-11-30T23:59:00+03:00', bonusCap: 50000,
      url: 'https://www.turkishairlines.com/en-us/miles-and-smiles/campaigns/earn-40-percent-extra-miles-with-citi/index.html' } },
  { ids: ['liv-g3'], pct: 80, start: '2026-11-25', end: '2026-11-26',
    terms: { startsAt: '2026-11-25T10:00:00-03:00', endsAt: '2026-11-26T23:59:00-03:00', bonusCap: 300000,
      levels: [{ pct: 40, label: 'Demais clientes' }, { pct: 80, label: 'Clube Livelo, Clube Smiles, Magno ou Diamante' }],
      note: 'Cadastro obrigatório. O limite é compartilhado por CPF ou Conta Família Smiles.',
      url: 'https://api-cms-portal-blue.smiles.com.br/en/portal/campanhas/orangefriday-bancos-livelo-11-2026' } },
  { ids: ['liv-g3'], pct: 80, start: '2026-12-09', end: '2026-12-11',
    terms: { startsAt: '2026-12-09T10:00:00-03:00', endsAt: '2026-12-11T23:59:00-03:00', bonusCap: 300000,
      levels: [{ pct: 40, label: 'Demais clientes' }, { pct: 80, label: 'Clube Smiles, Magno ou Diamante' }],
      note: 'Cadastro prévio obrigatório. Limite por CPF ou Conta Família. Esfera e cartões GOL Smiles não participam.',
      url: 'https://www.smiles.com.br/portal/campanhas/bancos-12-2026' } },
  { ids: ['rove-accor', 'rove-af', 'rove-cm', 'rove-ay', 'rove-jl'], pct: 55, start: '2026-11-26', end: '2026-11-30',
    terms: { startsAt: '2026-11-26T00:00:00-05:00', endsAt: '2026-11-30T23:59:00-05:00',
      levels: [{ pct: 40, label: 'Member ou Gold' }, { pct: 50, label: 'Platinum' }, { pct: 55, label: 'Diamond' }],
      url: 'https://www.rove.com/blog/rove-black-friday' } },
];

// The legacy ledger combined UK and Canadian Amex rows on this date.
// Preserve raw records, but do not reintroduce their maximum into US history.
export function excludedCampaign(id, endDate, pct) {
  return id === 'amex-accor' && endDate === '2026-12-13' && [30, 40].includes(pct);
}

export function campaignWindow(id, pct, startDate, endDate, terms) {
  const match = campaigns.find(c => c.ids.includes(id) && c.pct === pct && c.end === endDate && (!startDate || c.start === startDate));
  if (match) return { pct, startDate: match.start, endDate, terms: structuredClone(match.terms) };
  return { pct, ...(startDate ? { startDate } : {}), endDate, ...(terms ? { terms } : {}) };
}

// Livelo and Esfera date-only offers are inclusive through the local day.
// Unspecified time must never appear as an issuer-confirmed hour.
function campaignDay(window, now) {
  const brazilian = /^https:\/\/(?:www\.)?(?:livelo\.com\.br|esfera\.com\.vc)\//i.test(window.terms?.url);
  return (brazilian ? new Date(now.getTime() - 3 * 3600000) : now).toISOString().slice(0, 10);
}

export function windowExpired(window, now) {
  if (!window) return false;
  return window.terms?.endsAt ? now.getTime() >= Date.parse(window.terms.endsAt) + 60000 : window.endDate < campaignDay(window, now);
}

export function windowUpcoming(window, now) {
  return window.terms?.startsAt ? now.getTime() < Date.parse(window.terms.startsAt) : window.startDate > campaignDay(window, now);
}
