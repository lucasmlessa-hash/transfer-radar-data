import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { refreshPointValuations } from '../scripts/refresh-point-valuations.mjs';
import { VALUATION_SOURCES } from '../src/sources/point-valuations.mjs';

const options = {
  partnersPath: fileURLToPath(new URL('../fixtures/partners-audit-2026-10.json', import.meta.url)),
  dryRun: true, now: new Date('2026-12-11T21:00:00Z'), log() {},
};

test('a complete but expired TPG table does not count as 24 verified valuations', async () => {
  const html = readFileSync(new URL('../fixtures/valuations-tpg-2026-11.html', import.meta.url), 'utf8');
  const result = await refreshPointValuations({
    ...options, sources: VALUATION_SOURCES.filter(source => source.id === 'tpg'),
    fetchImpl: async () => ({ok: true, text: async () => html}),
  });
  const { tpg } = result.sources;
  assert.equal(result.ok, false);
  assert.equal(result.verified, 0);
  assert.equal(tpg.status, 'degraded');
  assert.equal(tpg.extractedCodes.length, 24);
  assert.deepEqual(tpg.verifiedCodes, []);
  assert.deepEqual(tpg.rejectedCodes, tpg.extractedCodes);
  assert.deepEqual(tpg.missingCodes, []);
  assert.deepEqual(result.failures[0].rejectedCodes, tpg.rejectedCodes);
});

test('a second publisher cannot mask an expired or future observation', async () => {
  const publisher = (id, dates) => ({
    id, name: id, url: 'https://' + id + '.example/values', codes: ['AF', 'AV', 'UA'],
    async collect() { return { values: { AF: 1, AV: 1, UA: 1 }, dates, missingCodes: [] }; },
  });
  const result = await refreshPointValuations({...options, sources: [
    publisher('partial', {AF:'2026-12-11', AV:'2026-11-01', UA:'2026-12-12'}),
    publisher('current', {AF:'2026-12-11', AV:'2026-12-11', UA:'2026-12-11'}),
  ]});
  assert.equal(result.ok, false);
  assert.equal(result.verified, 3);
  assert.deepEqual(result.sources.partial.verifiedCodes, ['AF']);
  assert.deepEqual(result.sources.partial.rejectedCodes, ['AV','UA']);
  assert.equal(result.sources.current.status, 'ok');
  assert.deepEqual(result.sources.current.verifiedCodes, ['AF','AV','UA']);
});
