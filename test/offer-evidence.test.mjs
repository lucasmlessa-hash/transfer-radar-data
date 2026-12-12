import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from '../src/normalize.mjs';
import { validateFeed } from '../scripts/validate-feed.mjs';
import { source as livelo } from '../src/sources/livelo.mjs';
import { runPipeline } from '../src/publish.mjs';
import { mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const now = new Date('2026-11-01T10:00:00Z');
const base = { bankName: 'Chase', partnerName: 'British Airways', pct: 20, startDateRaw: '11/1/2026', endDateRaw: '11/30/2026', sourceId: 'frequentmiler', sourceUrl: 'https://example.com/one' };
const make = entries => normalize(entries, now, new Map()).routes[0];

test('disagreeing sources remain visible as a conflict, not corroboration of the larger bonus', () => {
  const r = make([base, { ...base, pct: 30, sourceId: 'awardwallet', sourceUrl: 'https://example.com/two' }]);
  assert.equal(r.offerEvidence?.status, 'conflict');
  assert.deepEqual(r.offerEvidence.observations.map(o => [o.pct, o.url]), [[20, 'https://example.com/one'], [30, 'https://example.com/two']]);
  assert.equal(r.offerEvidence.checkedAt, '2026-11-01T10:00:00.000Z');
});

test('an expired listing does not create conflict with the current campaign', () => {
  const r = make([base, { ...base, pct: 50, endDateRaw: '10/31/2026' }]);
  assert.equal(r.offerEvidence?.status, 'observed');
  assert.equal(r.offerEvidence.observations.length, 1);
});

test('maximum bonus and public conditions survive normalization', () => {
  const r = make([{ ...base, bonusKind: 'up_to', conditionsText: 'Up to 20% for selected members' }]);
  assert.equal(r.offerEvidence?.observations[0].bonusKind, 'up_to');
  assert.match(r.offerEvidence.observations[0].conditionsText, /selected/);
  assert.doesNotThrow(() => validateFeed({ version: 1, generatedAt: now.toISOString(), routes: [r] }));
  r.offerEvidence.observations[0].url = 'javascript:alert(1)';
  assert.throws(() => validateFeed({ version: 1, generatedAt: now.toISOString(), routes: [r] }), /offerEvidence.*url/i);
});

const page = variations => `<script id="__NEXT_DATA__">${JSON.stringify({ props: { cards: variations.map(v => ({ status: { forceClose: false, variations: [{ status: 'Vigente', statusCard: 'active', ...v }] } })) } })}</script>`;
const shopping = { title: 'Compre e ganhe pontos', description: 'Pontos nas compras', button: { redirectLink: '/juntar-pontos/parceiros/loja' } };

// Both cards appeared on the Livelo listing on November 26, 2026.
const clubePremium = {
  title: 'Assine o Clube Premium e garanta até 390.000 pontos em 12 meses',
  description: '<p>Aproveite transferências entre contas Livelo por apenas R$ 1,00 e outras vantagens exclusivas!</p>',
  button: { redirectLink: 'https://www.livelo.com.br/adesao-promo-CDC16584' },
};
const smiles = {
  title: 'Ganhe até 80% de bônus com a Smiles',
  description: '<p>Transfira seus pontos e conheça o mundo!</p>',
  button: { redirectLink: 'https://www.livelo.com.br/livelo-para-parceiros/smiles/SMLTransfer' },
};

test('an internal account transfer perk preserves coverage of the Smiles campaign', async () => {
  const campaign = { bonus: 'Até 80% de bônus', partnercampaignalert: '25/11 até 26/11/2026' };
  const entries = await livelo.parse(page([clubePremium, smiles]), {
    loadPage: async () => `<script id="__NEXT_DATA__">${JSON.stringify({ campaign })}</script>`,
  });
  assert.deepEqual(entries.map(e => [e.partnerName, e.pct, e.bonusKind, e.endDateRaw]),
    [['Smiles', 80, 'up_to', '11/26/2026']]);
  assert.equal(entries.coverageComplete, true);
});

test('a shopping listing with internal account transfers can confirm zero partner bonuses', async () => {
  const html = page([shopping, clubePremium]);
  assert.equal(livelo.isValidEmpty(html), true);
  assert.deepEqual(await livelo.parse(html), []);
});

test('an airport ride alone does not turn a valid empty Livelo listing into a failed collection', async () => {
  const ride = { ...clubePremium, description: '<p>Aproveite transfer para aeroporto</p>', button: { redirectLink: '/clube' } };
  const html = page([shopping, ride]);
  assert.equal(livelo.isValidEmpty(html), true);
  const entries = await livelo.parse(html);
  assert.equal(entries.coverageComplete, true);
  assert.equal(entries.length, 0);
  assert.equal(livelo.isValidEmpty(page([ride])), false, 'a ride alone does not prove the listing loaded');
  for (const extra of [
    { description: ride.description + ' Transfira seus pontos para a Copa.' },
    { button: smiles.button },
  ]) {
    const mixed = page([shopping, { ...ride, ...extra }]);
    assert.equal(livelo.isValidEmpty(mixed), false);
    assert.equal((await livelo.parse(mixed)).coverageComplete, false);
  }
  const withBonus = await livelo.parse(page([ride, { ...smiles, description: 'Transfira até 31/12.' }]));
  assert.equal(withBonus.coverageComplete, true);
  assert.deepEqual(withBonus.map(r => [r.partnerName, r.pct]), [['Smiles', 80]]);
});

test('a club perk cannot suppress a separate partner transfer mentioned on the same card', async () => {
  for (const card of [
    { ...clubePremium, description: clubePremium.description + ' Transfira também seus pontos para parceiros.' },
    { ...clubePremium, button: smiles.button },
  ]) {
    const html = page([shopping, card]);
    assert.equal(livelo.isValidEmpty(html), false);
    assert.equal((await livelo.parse(html)).coverageComplete, false);
  }
});

test('money-transfer advertising does not turn an empty Livelo points-bonus listing into a failure', () => {
  const html = page([shopping, { title: 'Lançamento ARQ', description: 'Transfira 100 US$/EURO e ganhe 5.500 pontos Livelo', button: { redirectLink: 'https://www.livelo.com.br/instituicoes-financeiras/arq' } }]);
  assert.equal(livelo.isValidEmpty(html), true);
});

test('an unrecognized points-transfer card still prevents declaring a healthy empty listing', () => {
  assert.equal(livelo.isValidEmpty(page([shopping, { title: 'Transfira pontos e ganhe!', button: { redirectLink: '/livelo-para-parceiros/azul/AZLTransfer' } }])), false);
  assert.equal(livelo.isValidEmpty('<html>maintenance</html>'), false);
});

test('carrying a prior offer never advances its verification timestamp', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'radar-offer-evidence-'));
  try {
    const fixturesDir = path.join(dir, 'fixtures');
    cpSync(new URL('../fixtures/', import.meta.url), fixturesDir, { recursive: true });
    writeFileSync(path.join(fixturesDir, 'frequentmiler.html'), '<html>unavailable</html>');
    const prior = make([{ ...base, bankName: 'Amex', partnerName: 'ANA' }]);
    writeFileSync(path.join(dir, 'feed.json'), JSON.stringify({ version: 1, generatedAt: now.toISOString(), routes: [prior] }));
    const result = await runPipeline({ fixtures: true, fixturesDir, outDir: dir, now: new Date('2026-11-02T10:00:00Z') });
    assert.equal(result.ok, true);
    const carried = result.routes.find(r => r.id === 'amex-nh');
    assert.equal(carried.offerEvidence.status, 'carried');
    assert.equal(carried.offerEvidence.checkedAt, '2026-11-01T10:00:00.000Z');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('partially parsed current-offer tables never count as healthy negative coverage', async () => {
  const {readFileSync}=await import('node:fs');
  const dir=mkdtempSync(path.join(tmpdir(),'radar-incomplete-offer-'));
  try {
    const fixturesDir=path.join(dir,'fixtures'); cpSync(new URL('../fixtures/',import.meta.url),fixturesDir,{recursive:true});
    const fm=path.join(fixturesDir,'frequentmiler.html'), aw=path.join(fixturesDir,'awardwallet.html');
    // Preserve plenty of valid entries while adding one truncated offer.
    writeFileSync(fm,readFileSync(fm,'utf8').replace('</tbody>','<tr><td>Rove</td><td>20% transfer bonus from Rove to Frontier</td><td>11/1/2026</td><td></td></tr></tbody>'));
    writeFileSync(aw,readFileSync(aw,'utf8').replace('class="transfer-times"','class="transfer-times"').replace('<div class="transfer-times">','<div class="transfer-times"><div class="tt-row"><div class="tt-body tt-from">Rove</div><div class="tt-body tt-to">Frontier</div><div class="tt-body tt-ratio"><div class="tt-bonus">20% transfer bonus</div></div></div>'));
    const result=await runPipeline({fixtures:true,fixturesDir,outDir:path.join(dir,'out'),now});
    assert.equal(result.ok,true);
    assert.equal(result.health.sources.frequentmiler.status,'degraded');
    assert.equal(result.health.sources.awardwallet.status,'degraded');
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('Brazilian sources also mark partial transfer cards while ignoring financial advertising', async () => {
  const {source:esfera}=await import('../src/sources/esfera.mjs');
  const good={title:'Transfira para a Azul',description:'Até 100% de bônus até 30/11',button:{redirectLink:'/livelo-para-parceiros/azul/AZLTransfer'}};
  const unknown={title:'Transfira pontos e ganhe!',button:{redirectLink:'/livelo-para-parceiros/smiles/GOLTransfer'}};
  const arq={title:'Transfira dinheiro',description:'Transfira 100 US$/EURO e ganhe pontos Livelo',button:{redirectLink:'/instituicoes-financeiras/arq'}};
  assert.equal((await livelo.parse(page([good,unknown]))).coverageComplete,false);
  assert.notEqual((await livelo.parse(page([good,arq]))).coverageComplete,false);
  const html='<div class="carousel-item"><img alt="Só até 30/11: Ganhe até 100% de bônus, a marca da Azul e o botão Transferir"><img alt="Transfira pontos para Smiles e ganhe bônus"></div>';
  assert.equal((await esfera.parse(html)).coverageComplete,false);
});
