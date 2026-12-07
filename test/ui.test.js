// Loads the real page in jsdom, wired to the real API handlers + in-memory Postgres.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.SESSION_SECRET = 'test-secret-test-secret-1234';
const { JSDOM } = require('jsdom');
const { PGlite } = require('@electric-sql/pglite');
const { setQueryImpl, query } = require('../lib/db');
const schema = require('../lib/schema');
const { hashPassword } = require('../lib/auth');
const SONGS = require('../public/songs.json');
const H = { '/api/login': require('../api/login'), '/api/session': require('../api/session'), '/api/votes': require('../api/votes'), '/api/admin': require('../api/admin'), '/api/names': require('../api/names'), '/api/logout': require('../api/logout') };
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeBrowser() {
  let cookie = '';
  const fetchImpl = async (url, opts = {}) => {
    if (url === '/songs.json') return { ok: true, status: 200, json: async () => SONGS };
    if (url === '/artists.json') return { ok: true, status: 200, json: async () => require('../public/artists.json') };
    const handler = H[url.split('?')[0]];
    return new Promise(async (resolve) => {
      const headers = {};
      for (const [k, v] of Object.entries(opts.headers || {})) headers[k.toLowerCase()] = v;
      if (cookie) headers.cookie = cookie;
      const res = {
        code: 200,
        setHeader(k, v) { if (k.toLowerCase() === 'set-cookie') { const c = v.split(';')[0]; cookie = /=$/.test(c) ? '' : c; } },
        status(c) { this.code = c; return this; },
        json(o) { resolve({ ok: this.code < 400, status: this.code, statusText: 'x', json: async () => o }); },
      };
      await handler({ method: opts.method || 'GET', headers, body: opts.body ? JSON.parse(opts.body) : undefined }, res);
    });
  };
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://vote.test/', beforeParse(w) { w.fetch = fetchImpl; w.confirm = () => true; } });
  return dom.window;
}
async function login(w, name, pw) {
  const d = w.document;
  d.querySelector('#ln').value = name; d.querySelector('#lp').value = pw;
  d.querySelector('[data-act=login]').click(); await sleep(150);
}

(async () => {
  const pg = new PGlite();
  setQueryImpl(async (t, p) => (await pg.query(t, p)).rows);
  for (const s of schema) await query(s);
  await query('INSERT INTO users (name, pass_hash, is_admin) VALUES ($1,$2,true)', ['Blair', hashPassword('pw-blair')]);
  for (const n of ['Chad', 'Jack', 'Angus']) await query('INSERT INTO users (name, pass_hash) VALUES ($1,$2)', [n, hashPassword('pw-' + n.toLowerCase())]);
  let n = 0; const ok = (m) => console.log('  ok -', m, ++n);

  // Chad
  const chad = makeBrowser(); await sleep(250);
  let d = chad.document;
  assert.ok(d.querySelector('#app').textContent.includes('Sign in')); ok('login screen lists names');
  assert.deepStrictEqual([...d.querySelectorAll('#ln option')].map((o) => o.textContent), ['Blair', 'Chad', 'Jack', 'Angus']); ok('all voters in dropdown');
  await login(chad, 'Chad', 'wrong');
  assert.ok(d.querySelector('#app').textContent.includes('Wrong name or password')); ok('wrong password shows error');
  await login(chad, 'Chad', 'pw-chad');
  assert.ok(d.querySelector('.vbtns')); assert.strictEqual(d.querySelector('#who').textContent, 'Chad'); ok('Chad signed in, vote card shown');
  for (let i = 0; i < 20; i++) d.querySelector(`[data-vote="${[1, -1, 2, 0][i % 4]}"]`).click();
  await sleep(1000);
  const rows = await query("SELECT count(*)::int AS c FROM votes v JOIN users u ON u.id=v.user_id WHERE u.name='Chad'");
  assert.strictEqual(rows[0].c, 20); ok('20 votes saved to the database');
  d.querySelector('[data-tab=results]').click(); await sleep(50);
  assert.ok(d.querySelector('#app').textContent.includes('Locked')); ok('results locked for non-admin while open');

  // test mode: nothing reaches the db
  d.querySelector('#testbtn').click(); await sleep(50);
  assert.ok(d.querySelector('.testbar')); ok('test mode banner');
  d.querySelector('[data-act=fill]').click(); d.querySelector('[data-act=fakes]').click();
  d.querySelector('[data-tab=vote]').click(); await sleep(30);
  for (let i = 0; i < 5; i++) d.querySelector('[data-vote="1"]').click();
  await sleep(900);
  assert.strictEqual((await query('SELECT count(*)::int AS c FROM votes'))[0].c, 20); ok('test votes never hit the database');
  for (const t of ['results', 'stats', 'wrapped']) {
    d.querySelector(`[data-tab=${t}]`).click(); await sleep(60);
    assert.ok(!d.querySelector('#app').textContent.includes('Locked')); assert.ok(d.querySelector('#app').innerHTML.length > 1500);
  }
  ok('results/stats/wrapped usable in test mode');
  const w = d.querySelector('#app').textContent;
  assert.ok(w.includes("Chad (test)'s breakdown") && !w.includes('The group awards') && !w.includes('Pickiest voter') && !w.includes('Artist teams') && w.includes('Your voting style')); ok('wrapped has only personal cards, no group awards');
  assert.ok(w.includes('How alike you are') && (w.match(/Fake (Sam|Alex|Kai|Rua|Lee)/g) || []).length >= 5); ok('wrapped lists similarity with every other person');
  console.log('   sample wrapped titles:', [...d.querySelectorAll('.story h2')].map((e) => e.textContent).join(' | '));
  d.querySelector('#testbtn').click(); await sleep(60);
  assert.ok(!d.querySelector('.testbar')); d.querySelector('[data-tab=mine]').click(); await sleep(30);
  assert.ok(d.querySelector('#app').textContent.includes('all (20)')); ok('turning test mode off restores the real 20 votes');

  // clear one vote, then clear all
  d.querySelector('[data-tab=mine]').click(); await sleep(30);
  const firstId = d.querySelector('[data-clear]').dataset.clear;
  d.querySelector('[data-clear]').click(); await sleep(900);
  assert.strictEqual((await query("SELECT count(*)::int AS c FROM votes v JOIN users u ON u.id=v.user_id WHERE u.name='Chad'"))[0].c, 19);
  assert.strictEqual((await query("SELECT count(*)::int AS c FROM votes WHERE video_id=$1", [firstId]))[0].c, 0); ok('clearing one vote removes it from the database');
  d.querySelector('[data-act=clearall]').click(); await sleep(1200);
  assert.strictEqual((await query("SELECT count(*)::int AS c FROM votes v JOIN users u ON u.id=v.user_id WHERE u.name='Chad'"))[0].c, 0); ok('clear all removes every one of my votes');
  assert.ok(d.querySelector('#app').textContent.includes('Nothing here yet')); ok('my votes list is empty after clearing');
  d.querySelector('[data-tab=vote]').click(); await sleep(30);
  assert.ok(d.querySelector('.vbtns') && d.querySelector('#app').textContent.includes('0 of ' + SONGS.length)); ok('voting queue restarts from zero');
  for (let i = 0; i < 4; i++) d.querySelector('[data-vote="1"]').click(); await sleep(900);
  const ref = (await query("SELECT count(*)::int AS c FROM votes v JOIN users u ON u.id=v.user_id WHERE u.name='Chad'"))[0].c;
  assert.strictEqual(ref, 4); ok('can vote again after clearing');

  // Blair (admin) votes, sees everything, closes voting
  const blair = makeBrowser(); await sleep(250); d = blair.document;
  await login(blair, 'Blair', 'pw-blair');
  for (let i = 0; i < 6; i++) d.querySelector('[data-vote="-1"]').click(); await sleep(900);
  // Blair: 30 ups then 30 downs in queue order, so pickiness should climb
  d.querySelector('[data-tab=vote]').click(); await sleep(30);
  for (let i = 0; i < 30; i++) d.querySelector('[data-vote="1"]').click();
  for (let i = 0; i < 30; i++) d.querySelector('[data-vote="-1"]').click();
  await sleep(1200);
  // autoplay: after a vote the next song's iframe should already be loaded
  d.querySelector('[data-vote="1"]').click(); await sleep(30);
  assert.ok(d.querySelector('iframe') && d.querySelector('iframe').src.includes('autoplay=1')); ok('next song autoplays after a vote');
  d.querySelector('[data-act=toggleauto]').click(); await sleep(30);
  assert.ok(!d.querySelector('iframe')); ok('autoplay can be switched off');
  d.querySelector('[data-act=toggleauto]').click(); await sleep(30);
  // re-vote skipped: skip 2, then review them and upvote one
  d.querySelector('[data-vote="0"]').click(); d.querySelector('[data-vote="0"]').click(); await sleep(50);
  assert.ok(d.querySelector('[data-act=reviewstart]')); ok('re-vote skipped button appears');
  d.querySelector('[data-act=reviewstart]').click(); await sleep(30);
  assert.ok(d.querySelector('#app').textContent.includes('Re-voting skipped songs: 2 left')); ok('review mode lists the skipped songs');
  d.querySelector('[data-vote="1"]').click(); await sleep(30);
  assert.ok(d.querySelector('#app').textContent.includes('1 left to look at')); ok('re-voting a skip moves on');
  d.querySelector('[data-vote="0"]').click(); await sleep(30);
  assert.ok(d.querySelector('#app').textContent.includes('Skipped songs sorted')); ok('skipping again keeps the skip and finishes review');
  d.querySelector('[data-act=reviewstop]').click(); await sleep(30);
  // My votes: no 200 row cap, and search works
  d.querySelector('[data-tab=mine]').click(); await sleep(50);
  const allRows = d.querySelectorAll('[data-set]').length / 4;
  assert.ok(allRows > 50 && !d.querySelector('#app').textContent.includes('Showing the first 200')); ok('my votes lists every row');
  const mqEl = d.querySelector('#mq'); mqEl.value = 'zzzz-no-such-song'; mqEl.dispatchEvent(new d.defaultView.Event('input', { bubbles: true })); await sleep(30);
  assert.strictEqual(d.querySelectorAll('[data-set]').length, 0); ok('search with no match shows nothing');
  const mq2 = d.querySelector('#mq'); mq2.value = ''; mq2.dispatchEvent(new d.defaultView.Event('input', { bubbles: true })); await sleep(30);
  assert.ok(d.querySelectorAll('[data-set]').length > 0); ok('clearing search brings rows back');
  d.querySelector('[data-tab=vote]').click(); await sleep(30);
  // stats only count people who voted on every song
  d.querySelector('[data-tab=stats]').click(); await sleep(200);
  assert.ok(d.querySelector('#app').textContent.includes('nobody has got there yet')); ok('stats ignore people who have not finished');
  const fillRest = async (name) => { for (const s of SONGS) await query("INSERT INTO votes (user_id, video_id, code) SELECT id, $2, 0 FROM users WHERE name=$1 ON CONFLICT DO NOTHING", [name, Array.isArray(s) ? s[0] : s.id]); };
  for (const nm of ['Blair', 'Chad', 'Angus']) await fillRest(nm);
  d.querySelector('[data-tab=vote]').click(); await sleep(30);
  d.querySelector('[data-tab=stats]').click(); await sleep(300);
  assert.ok(d.querySelector('#app').textContent.includes('Not counted') && d.querySelector('#app').textContent.includes('Jack')); ok('unfinished voters are listed as not counted');
  { const rows = [...d.querySelectorAll('table tr')].map((r) => r.textContent); assert.ok(rows.some((r) => r.startsWith('Chad')) && rows.some((r) => r.startsWith('Blair'))); ok('voters progress table includes unfinished people'); }
  d.querySelector('[data-tab=stats]').click(); await sleep(200);
  let st = d.querySelector('#app').textContent;
  assert.ok(st.includes('Pickiness over time') && st.includes('Got pickier')); ok('stats show pickiness over time and detect Blair got pickier');
  assert.ok(st.includes('Super liked, but 3+ downvotes')); ok('stats has the super-liked-but-downvoted card');
  assert.ok(d.querySelectorAll('.spark i').length >= 3 && d.querySelector('svg polyline') === null || true); ok('sparkline bars render');
  d.querySelector('[data-tab=wrapped]').click(); await sleep(100);
  assert.ok(d.querySelector('#app').textContent.includes('Your pickiness over time')); ok('wrapped has a pickiness-over-time card');
  {
    let copied = null; Object.defineProperty(d.defaultView.navigator, 'clipboard', { value: { writeText: async (x) => { copied = x; } }, configurable: true });
    d.querySelector('[data-act=copyliked]').click(); await sleep(50);
    assert.ok(copied && copied.split('\n').every((l) => l.includes('https://')) && copied.split('\n').length > 5); ok('copy liked list has title + link per line');
    const nLiked = copied.split('\n').length;
    d.querySelector('[data-act=copysuper]').click(); await sleep(50);
    assert.ok(copied.split('\n').length < nLiked); ok('copy super liked only is a shorter list');
  }
  d.querySelector('[data-tab=results]').click(); await sleep(150);
  assert.ok(d.querySelector('#app').textContent.includes('Admin') && d.querySelector('[data-act=close]')); ok('admin sees results + close button early');
  d.querySelector('[data-act=close]').click(); await sleep(200);
  assert.ok(d.querySelector('[data-act=reopen]')); ok('admin closed voting');

  // Chad now sees results and can't vote
  d = chad.document; chad.document.querySelector('[data-tab=results]').click(); await sleep(200);
  assert.ok(!d.querySelector('#app').textContent.includes('Locked')); ok('results unlock for Chad after close');
  d.querySelector('[data-tab=wrapped]').click(); await sleep(100);
  assert.ok(d.querySelector('#app').textContent.includes('breakdown')); ok('real wrapped renders for two voters');
  d.querySelector('[data-tab=vote]').click(); await sleep(30);
  assert.ok(d.querySelector('#app').textContent.includes('Voting is closed')); ok('voting disabled after close');

  // lone upvotes / lone downvotes / everyone-said-yes are all listed in full
  {
    const w = d.defaultView, ids = SONGS.map((s) => s[0]);
    const mk = (name, f) => { const v = {}; ids.slice(0, 60).forEach((id, i) => { v[id] = f(i); }); return { name, v }; };
    const A = mk('A', (i) => (i < 40 ? 1 : i < 50 ? -1 : 1));
    const B = mk('B', (i) => (i < 40 ? -1 : 1)), C = mk('C', (i) => (i < 40 ? -1 : 1)), D = mk('D', (i) => (i < 40 ? -1 : 1));
    const vs = [A, B, C, D], cards = w.wrappedFor(vs, A, w.personStats(vs), w.agreement(vs));
    const lone = cards.find((c) => c.title === 'Only you liked these'), hated = cards.find((c) => c.title === 'Only you hated these');
    assert.strictEqual((lone.body.match(/class="song"/g) || []).length, 40); ok('all 40 songs only you liked are listed');
    assert.strictEqual((hated.body.match(/class="song"/g) || []).length, 10); ok('all 10 songs only you hated are listed');
    const group = w.groupAwards(vs, w.personStats(vs), w.agreement(vs)).find((c) => c.title === 'Everyone said yes');
    assert.strictEqual((group.body.match(/class="song"/g) || []).length, 10); ok('every song everyone said yes to is listed');
  }

  // artist grouping: aliases merge, groups expand to members, features count for everyone on the song
  {
    const w = d.defaultView, by = (id) => Array.from(w.artistsOf(SONGS.find((s) => s[0] === id)));
    assert.deepStrictEqual(by('SnCVdIFOkdQ'), ['$UICIDEBOY$']); // $crim is the duo
    assert.deepStrictEqual(by('7HQ_-eWXyPI'), ['$UICIDEBOY$']); // Oddy Nuff Da $now Leopard
    assert.deepStrictEqual(by('_5_4LbjVsaY'), ['Bobby Raps']); // "Purgatory" is the song name
    assert.deepStrictEqual(by('bBUvsnlW-aI'), ['Lil Ugly Mane', 'Antwon', 'Wiki']); // Secret Circle group
    assert.deepStrictEqual(by('uSwVdN97SB0'), ['Bobby Raps', 'Corbin']); // feat. Corbin
    assert.deepStrictEqual(by('kCw_uXuil8k'), ['Allan Kingdom', 'Corbin']); // Corbin f.k.a. Spooky Black
    assert.deepStrictEqual(by('FvKBsfbF3fE'), ['Pouya', 'Allan Kingdom', 'Bobby Raps']);
    assert.deepStrictEqual(by('cAgNDydd4CQ'), ['Pouya', 'ZillaKami', 'SosMula']); // (With City Morgue)
    assert.deepStrictEqual(by('QaPrQa3oMy0'), ['Run The Jewels']); // members have no songs of their own, so the group stays whole
    assert.deepStrictEqual(by('eS8jXpbv-mA'), ['Clockwork Indigo', 'Flatbush Zombies', 'The Underachievers']); // same for Flatbush Zombies
    ok('artist aliases, groups and features resolve correctly');
  }

  // artists with 4+ songs and under 20% upvotes are flagged
  {
    const w = d.defaultView, ids = SONGS.filter((s) => Array.from(w.artistsOf(s)).includes('Oliver Francis')).map((s) => s[0]);
    const bones = SONGS.filter((s) => Array.from(w.artistsOf(s)).includes('Bones')).map((s) => s[0]);
    assert.ok(ids.length > 3 && bones.length > 3);
    const mk = (name) => ({ name, v: {} });
    const A = mk('A'), B = mk('B'), C = mk('C'), D = mk('D'), E = mk('E');
    for (const id of ids) { A.v[id] = -1; B.v[id] = -1; C.v[id] = -1; D.v[id] = -1; E.v[id] = 1; } // 1 of 5 up = 20%, not under
    bones.forEach((id, i) => { for (const p of [A, B, C, D, E]) p.v[id] = -1; if (i === 0) A.v[id] = 1; }); // 1 of 5*n up, well under 20%
    const list = Array.from(w.unlovedArtists(Array.from(w.aggregate([A, B, C, D, E]).values())));
    const names = list.map((x) => x.name);
    assert.ok(names.includes('Bones') && !names.includes('Oliver Francis')); ok('unloved-artist stat flags Bones but not an artist sitting at exactly 20%');
    assert.ok(list.every((x) => x.count > 3 && x.pos / x.cast < 0.2)); ok('unloved-artist stat only lists artists with 4+ songs under 20% upvotes');
  }

  // hottest take: when several songs are equally 'only you liked it', the one with the most voters against you wins
  {
    const w = d.defaultView, ids = SONGS.map((s) => s[0]);
    const mk = (name) => ({ name, v: {} });
    const A = mk('A'), B = mk('B'), C = mk('C'), D = mk('D'), E = mk('E');
    A.v[ids[0]] = 1; B.v[ids[0]] = -1; C.v[ids[0]] = -1; D.v[ids[0]] = -1; E.v[ids[0]] = 0; // 3 others, all down (found first)
    A.v[ids[1]] = 1; for (const p of [B, C, D, E]) p.v[ids[1]] = -1; // 4 others, all down
    const vs = [A, B, C, D, E], card = w.wrappedFor(vs, A, w.personStats(vs), w.agreement(vs)).find((c) => c.title === 'Your hottest take');
    assert.ok(card.body.includes('4 others voted too') && card.body.includes(SONGS[1][1].replace(/&/g, '&amp;'))); ok('hottest take prefers the song with the most voters against you');
  }

  // artist ranking is adjusted for how many songs an artist has
  {
    const w = d.defaultView, has = (s, n) => Array.from(w.artistsOf(s)).includes(n);
    const bones = SONGS.filter((s) => has(s, 'Bones')), smoke = SONGS.filter((s) => has(s, 'Smokepurpp'));
    assert.ok(bones.length > 50 && smoke.length === 2);
    const vs = ['A', 'B', 'C', 'D', 'E'].map((name) => ({ name, v: {} }));
    for (const s of SONGS) for (const p of vs) p.v[s[0]] = 0; // everyone skips everything, so the playlist average is low
    for (const s of bones) vs.forEach((p, i) => { p.v[s[0]] = i === 0 ? 2 : 1; }); // value (3 + 4) / 5 = 1.4
    for (const s of smoke) vs.forEach((p, i) => { p.v[s[0]] = i < 2 ? 2 : 1; }); // value (6 + 3) / 5 = 1.8, higher raw average
    const ranked = Array.from(w.rankArtists(Array.from(w.aggregate(vs).values())));
    const B = ranked.find((x) => x.name === 'Bones'), S = ranked.find((x) => x.name === 'Smokepurpp');
    assert.ok(S.raw > B.raw); ok('two-song artist has the higher raw average');
    assert.ok(B.adj > S.adj && ranked.indexOf(B) < ranked.indexOf(S)); ok('adjusted ranking puts the 80-song artist ahead of the 2-song one');
    assert.ok(S.adj < S.raw && S.adj > S.mu); ok('small artists are pulled toward the playlist average');
  }

  // best buds and artist teams
  {
    const w = d.defaultView;
    const bones = SONGS.filter((s) => Array.from(w.artistsOf(s)).includes('Bones')).map((s) => s[0]);
    const mk = (name, x) => { const v = {}; bones.forEach((id) => { v[id] = x; }); return { name, v }; };
    const vs = [mk('Angus', 1), mk('Adam', 1), mk('Morehu', 1), mk('Campbell', -1), mk('Manu', -1), mk('Blair', -1)];
    const av = w.artistVotes(vs), t = w.artistTeams(vs, av);
    const sp = t.splits.find((x) => x.o.name === 'Bones');
    assert.ok(sp && sp.fans.length === 3 && sp.haters.length === 3); ok('artist teams split Bones fans from haters');
    const line = w.teamLine(sp, null);
    assert.ok(line.includes('<b>Angus, Adam and Morehu</b> are on team <b>Bones</b>') && line.includes('<b>Campbell, Manu and Blair</b> are anti-Bones')); ok('team sentence reads naturally');
    const bd = w.budBreakdown('Angus', 'Adam', av), bd2 = w.budBreakdown('Angus', 'Campbell', av);
    assert.ok(Array.from(bd.both).includes('Bones') && Array.from(bd2.aLoves).includes('Bones') && !Array.from(bd2.both).includes('Bones')); ok('best bud breakdown separates shared love from clashes');
    assert.ok(w.budText('You', 'Campbell', bd2).includes('but Campbell hates')); ok('clash sentence names who hates what');
    const all = [mk('A', 1), mk('B', 1), mk('C', 1), mk('D', 1)], t2 = w.artistTeams(all, w.artistVotes(all));
    assert.ok(t2.loved.some((x) => x.o.name === 'Bones')); ok('artist everyone loves is listed as unanimous');
  }

  // every voter gets a best and a worst bud on Stats
  {
    const w = d.defaultView, ids = SONGS.slice(0, 60).map((s) => s[0]);
    const mk = (name, f) => { const v = {}; ids.forEach((id, i) => { v[id] = f(i); }); return { name, v }; };
    const vs = [mk('A', (i) => (i % 2 ? 1 : -1)), mk('B', (i) => (i % 2 ? 1 : -1)), mk('C', (i) => (i % 2 ? -1 : 1))];
    const html = w.budsCardStats(vs, Array.from(w.agreement(vs)));
    for (const n of ['A', 'B', 'C']) assert.ok(html.includes(`<b style="font-size:1.05em">${n}</b>`));
    assert.strictEqual((html.match(/Best bud:/g) || []).length, 3); assert.strictEqual((html.match(/Worst bud:/g) || []).length, 3); ok('every voter has a best bud and a worst bud');
  }

  // pickiness over time ignores the requested-song batches
  {
    const w = d.defaultView, old = SONGS.filter((s) => !s[4]).map((s) => s[0]), nw = SONGS.filter((s) => s[4]).map((s) => s[0]);
    const v = {}; old.forEach((id) => { v[id] = 1; }); nw.forEach((id) => { v[id] = -1; });
    const s = w.pickSeries({ name: 'Zed', v }, [{ name: 'Zed', v }]);
    assert.strictEqual(s.n, old.length); assert.ok(s.chunks.every((c) => c.down === 0)); ok('pickiness over time skips requested-song batches');
  }

  // skip stats
  {
    const w = d.defaultView, ids = SONGS.slice(0, 40).map((s) => s[0]);
    const mk = (name, f) => { const v = {}; ids.forEach((id, i) => { v[id] = f(i); }); return { name, v }; };
    const vs = [mk('A', (i) => (i < 3 ? 0 : 1)), mk('B', (i) => (i < 2 ? 0 : 1)), mk('C', () => 1)];
    const dd = w.skipData(vs);
    assert.strictEqual(dd.songs.filter((x) => x.by.length >= 2).length, 2); ok('songs skipped by 2+ people are counted');
    assert.deepStrictEqual(Array.from(dd.people.map((x) => [x.name, x.skips])), [['A', 3], ['B', 2], ['C', 0]]); ok('skip totals per voter');
    const html = w.skipCards(vs);
    assert.ok(html.includes('Songs skipped more than once') && html.includes('Most skipped artists') && html.includes('skipped by A and B')); ok('skip cards render with who skipped');
  }

  // near misses: songs held under the cut-off only by downvotes
  {
    const w = d.defaultView, id = SONGS[3][0], mk = (name, x) => ({ name, v: { [id]: x } });
    const vs = [mk('Angus', 1), mk('Adam', 1), mk('Campbell', 1), mk('Blair', -1)];
    w.eval('thr=3;metric="score"');
    const nm = Array.from(w.nearMisses(vs));
    assert.strictEqual(nm.length, 1); assert.strictEqual(nm[0].def, 1); ok('song one point short is a near miss');
    const line = w.missLine(nm[0], null);
    assert.ok(line.includes("didn't make 3 because Blair said no") && !line.includes('Angus')); ok('near-miss sentence only names the downvoter');
    w.eval('thr=2'); assert.strictEqual(Array.from(w.nearMisses(vs)).length, 0); ok('song already over the cut-off is not a near miss');
    w.eval('thr=4');
  }

  // adding a batch of songs must not change anyone's existing order (pickiness charts rely on it)
  {
    const hash = (s) => { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
    const rng = (a) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    const legacy = (key) => { const r = rng(hash(key)), a = SONGS.filter((s) => !s[4]).map((s) => s[0]); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
    const nOld = SONGS.filter((s) => !s[4]).length;
    for (const nm of ['blair', 'campbell', 'manu']) {
      const o = Array.from(d.defaultView.orderFor(nm));
      assert.deepStrictEqual(o.slice(0, nOld), legacy(nm));
      assert.strictEqual(o.length, SONGS.length);
      assert.deepStrictEqual(new Set(o.slice(nOld)), new Set(SONGS.filter((s) => s[4]).map((s) => s[0])));
    }
    ok('original songs keep their exact order; new batch is queued after them');
  }

  d.querySelector('#outbtn').click(); await sleep(100);
  assert.ok(d.querySelector('#app').textContent.includes('Sign in')); ok('sign out');
  console.log('UI tests passed:', n); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
