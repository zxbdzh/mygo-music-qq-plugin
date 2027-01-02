// Run with node --test listen.test.mjs. Fixtures follow the official /me/report contract;
// no real account, API key or QQ session is involved.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const fixtureKey = 'qmk-fixture-key';
const fixtureMusicKey = 'MUSICKEY-FIXTURE-VALUE';
let calls = [];
let settings = {};
let respond;
const storage = new Map();
const credentials = new Map();
const generation = 'a'.repeat(64);
const generationKey = 'qqmusic.reportGeneration';
const response = (data, status = 200) => new Response(JSON.stringify(data),
  { status, headers: { 'content-type': 'application/json' } });
const requested = () => calls.map(call => `${call.url} ${JSON.stringify(call.init ?? {})}`).join('\n');

globalThis.host = {
  crypto: { randomHex: () => 'b'.repeat(64) },
  platform: 'linux', arch: 'amd64', dir: '.', dataDir: '.',
  setting: key => settings[key] ?? '', t: text => text, language: () => 'en',
  storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value),
    remove: key => storage.delete(key) },
  credentials: { get: key => credentials.get(key), set: (key, value) => credentials.set(key, value),
    remove: key => credentials.delete(key) },
};

globalThis.fetch = async (input, init) => {
  calls.push({ url: input instanceof Request ? input.url : String(input), init });
  return respond(input, init);
};

const plugin = await import(new URL('./index.js', import.meta.url));

beforeEach(() => {
  calls = [];
  settings = {};
  storage.clear();
  credentials.clear();
  respond = () => { throw new Error('Unexpected fetch'); };
});

// 固定到某个真实时刻，页面的日/周边界才能被夹具钉住。
async function at(iso, run) {
  const realNow = Date.now;
  Date.now = () => Date.parse(iso);
  try { return await run(); } finally { Date.now = realNow; }
}

const song = (mid, name, sum, singerMid = `singer${mid}`) => ({
  songMid: mid, songName: name, singerMid, singerName: `Singer ${name}`, sum,
});

const credential = 'qqmusicApiKey';
function connect(id = 'guest') {
  storage.set(generationKey, generation);
  credentials.set(credential, JSON.stringify({ key: fixtureKey, owner: id + ':' + generation }));
}
const report = (period = 'today', key) => plugin.qqReportV1({ period, ...(key === undefined ? {} : { key }) });
const footprint = async period => (await report(period)).footprint;

test('legacy hosts and unconfirmed keys cannot request a report', async () => {
  connect();
  await plugin.browse({ page: 'listen' });
  await assert.rejects(() => plugin.statistics({ period: 'today' }));
  credentials.clear();
  settings.qqmusicApiKey = fixtureKey;
  storage.set('qqmusic.auth.v1', { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 });
  assert.deepEqual(await report(), { code: 'missing' });
  credentials.set(credential, fixtureKey);
  assert.deepEqual(await report(), { code: 'unconfirmed' });
  assert.equal(credentials.get(credential), fixtureKey);
  assert.deepEqual(await report('today', fixtureMusicKey), { code: 'format' });
  assert.equal(calls.length, 0);
});

test('a store outage blocks automatic reads but still permits explicit verification', async () => {
  const store = host.credentials;
  try {
    host.credentials = { get() { throw new Error(fixtureKey); } };
    assert.deepEqual(await report(), { code: 'store' });
    assert.equal(calls.length, 0);
    respond = () => response({ ret: 0, dayData: {} });
    const result = await report('today', fixtureKey);
    assert.equal(result.owner, 'guest:' + storage.get(generationKey));
    assert.equal(result.statistics.period, 'today');
    assert.equal(calls.length, 1);
    assert.equal(credentials.size, 0);
  } finally {
    host.credentials = store;
  }
});

test('one candidate request returns both views without writing or exposing the key', async () => {
  connect();
  const before = credentials.get(credential);
  const candidate = 'qmk-new-fixture';
  respond = () => response({ ret: 0, dayData: { listenTime: 15 } });
  const result = await report('today', candidate);
  assert.equal(result.statistics.totalMs, 15000);
  assert.equal(result.footprint.sections[1].stats[0].value, '15 sec');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + candidate);
  assert.ok(!JSON.stringify([result, calls[0].url, calls[0].init.body]).includes(candidate));
  assert.equal(credentials.get(credential), before);
  assert.deepEqual([...storage], [[generationKey, generation]]);
  assert.deepEqual(settings, {});
});

// 官方示例的成功回包不带 ret/sub_ret，插件曾因必填判断把每份真实报告都判成异常。
test('official success envelope without ret or sub_ret is accepted', async () => {
  connect();
  respond = () => response({
    traceId: 'trace-fixture', ts: 1,
    dayData: { listenTime: 42, activeHour: 9, songListen: [song('songA', 'Track', 3)] },
    weekData: null, monthData: null,
  });
  const result = await report('today');
  assert.equal(result.code, undefined);
  assert.equal(result.statistics.totalMs, 42000);
  assert.equal(result.footprint.sections[1].stats[0].value, '42 sec');
  respond = () => response({ sub_ret: null, dayData: { listenTime: 1 } });
  assert.equal((await report('today')).statistics.totalMs, 1000);
  respond = () => response({ dayData: null, weekData: null, monthData: null });
  assert.equal((await report('week')).statistics.period, 'week');
  respond = () => response({ ret: 'oops', dayData: {} });
  assert.deepEqual(await report('today'), { code: 'malformed' });
});


// 旧版把带 qmk- 前缀的普通歌名也当成了本次请求的密钥回显。
for (const candidate of ['qmk-new-fixture', undefined]) {
  test(`${candidate ? 'candidate' : 'saved'} key: both views keep key-like names and reject actual echoes`, async () => {
    connect();
    const before = credentials.get(credential);
    const key = candidate ?? fixtureKey;
    const read = async name => {
      respond = () => response({ ret: 0, dayData: { songListen: [song('songA', name, 1)] } });
      const result = await report('today', candidate);
      assert.ok(calls.at(-1).init.headers.Authorization === 'Bearer ' + key);
      assert.ok(!JSON.stringify(result).includes(key));
      return result;
    };
    const result = await read('qmk-demo');
    assert.equal(result.code, undefined);
    assert.equal(result.statistics.topSongs[0].name, 'qmk-demo');
    assert.equal(result.footprint.sections.find(section => section.tracks).tracks[0].name, 'qmk-demo');
    assert.deepEqual(await read(key), { code: 'malformed' });
    assert.deepEqual(await read('prefix-' + key + '-suffix'), { code: 'malformed' });
    assert.equal(credentials.get(credential), before);
  });
}

test('the daily report sends the +08:00 midnight and shows total listening time', async () => {
  connect('12345');
  // 同时登录着 QQ 也只是普通会话：报告请求只能带 API Key，不能带 musickey。
  storage.set('qqmusic.auth.v1', { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 });
  respond = () => response({ ret: 0, sub_ret: 0, dayData: {
    listenTime: 3725, activeHour: 21,
    singerListen: [{ singerMid: 'singerA', singerName: 'Artist A', sum: 1200 }],
    songListen: [song('songA', 'Song A', 6)],
  } });
  const page = await at('2026-12-07T00:30:00+08:00', () => footprint('today'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://a.y.qq.com/me/report');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${fixtureKey}`);
  assert.equal(calls[0].init.headers.Cookie, undefined);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.params, { deviceList: [1, 2, 3], timeKey: 'd', startTime: 1796572800 });
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(body.comm, { skill_version: '0.0.5' });
  const [, stats, artists, songs] = page.sections;
  assert.equal(stats.stats[0].label, "Today's listening");
  assert.equal(stats.stats[0].value, '1 hr 2 min');
  assert.equal(stats.stats[0].hint, 'Active hour 21:00');
  assert.equal(artists.title, "Today's Top Artists");
  assert.equal(artists.links[0].page, 'artist:singerA');
  assert.equal(artists.links[0].subtitle, '20 min');
  assert.equal(songs.tracks[0].id, 'songA');
  assert.equal(songs.tracks[0].playCount, 6);
  assert.equal(songs.tracks[0].album.imageUrl, '');
  assert.ok(!requested().includes(fixtureMusicKey), 'the QQ session must not leak into the report request');
});

test('the day starts at +08:00 midnight, not at UTC midnight', async () => {
  connect();
  respond = () => response({ ret: 0, dayData: { listenTime: 1 } });
  await at('2026-12-06T23:59:00+08:00', () => footprint('today'));
  assert.equal(JSON.parse(calls[0].init.body).params.startTime, 1796486400);
});

test('the weekly report asks for Monday 00:00 +08:00 and labels the value as a daily average', async () => {
  connect();
  respond = () => response({ ret: 0, weekData: { listenTime: 1800, songListen: [song('songW', 'Song W', 3)] } });
  // 周日 23:30（+08:00）仍属于上周一 00:00 开始的这一周。
  const page = await at('2026-12-06T23:30:00+08:00', () => footprint('week'));
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.params, { deviceList: [1, 2, 3], timeKey: 'w', startTime: 1795968000 });
  assert.equal(page.sections[0].filters.find(item => item.active).page, 'listen:w');
  assert.equal(page.sections[1].stats[0].label, 'Weekly daily average');
  // 1800 秒是日均秒数，显示为 30 分钟，不乘 7 变成周总量。
  assert.equal(page.sections[1].stats[0].value, '30 min');
});

test('the monthly report omits startTime and uses the official top lists and month facts', async () => {
  connect();
  respond = () => response({ ret: 0, monthData: {
    topSong: [song('songM', 'Song M', 9)],
    topSinger: [{ singerMid: 'singerM', singerName: 'Artist M', sum: 3600 }],
    preferHour: { preferHour: 22 },
    consDays: { conDays: 5 },
  } });
  const page = await at('2026-12-07T00:30:00+08:00', () => footprint('month'));
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.params, { deviceList: [1, 2, 3], timeKey: 'm' });
  assert.equal('startTime' in body.params, false);
  const stats = page.sections[1].stats;
  // 月报没有可靠总时长，不能出现“本月收听”这类编造的数字。
  assert.deepEqual(stats.map(stat => stat.label), ['Favorite hour', 'Listening streak']);
  assert.equal(stats[0].value, '22:00');
  assert.equal(stats[1].value, '5 days');
  assert.equal(page.sections[2].links[0].subtitle, '1 hr');
  assert.equal(page.sections[3].tracks[0].playCount, 9);
});

test('an empty month report still shows a no-data message instead of a broken page', async () => {
  connect();
  respond = () => response({ ret: 0, sub_ret: 0, monthData: {} });
  const page = await footprint('month');
  assert.equal(page.sections.length, 2);
  assert.match(page.sections[1].empty, /No listening data/);
});

test('a missing time dimension is reported as no data, not as a service failure', async () => {
  connect();
  respond = () => response({ ret: 0, sub_ret: 0, dayData: null });
  const page = await footprint('today');
  assert.match(page.sections.at(-1).empty, /No listening data/);
});

test('missing report fields are not turned into invented zeros', async () => {
  connect();
  respond = () => response({ ret: 0, dayData: { songListen: [] } });
  let page = await footprint('today');
  assert.equal(page.sections.length, 2, 'a missing listenTime must not render 0 min');
  assert.match(page.sections[1].empty, /No listening data/);
  // 月报字段为 null 时不能靠 Number(null) 造出“0 点”或“0 天”。
  respond = () => response({ ret: 0, monthData: { preferHour: null, consDays: {}, topSong: [], topSinger: [] } });
  page = await footprint('month');
  assert.equal(page.sections.length, 2);
  assert.match(page.sections[1].empty, /No listening data/);
});

test('failures are classified without echoing errors or replacing an old key', async () => {
  connect();
  const old = credentials.get(credential);
  const marker = 'qmk-fake-secret-never-log';
  const cases = [
    ['rejected', () => response({ marker }, 401)],
    ['rejected', () => response({}, 403)],
    ['limited', () => response({}, 429)],
    ['network', () => response({}, 503)],
    ['network', () => { throw new Error('https://invalid.example/?key=' + marker); }],
    ['business', () => response({ ret: 10001 })],
    ['malformed', () => new Response(marker)],
    ['malformed', () => response({})],
    ['malformed', () => response({ ret: 0 })],
    ['malformed', () => response({ ret: 0, dayData: [] })],
    ['malformed', () => response({ ret: 0, dayData: { error: 'invalid' } })],
    ['malformed', () => response({ ret: 0, dayData: { listenTime: false } })],
    ['malformed', () => response({ ret: 0, dayData: { songListen: {} } })],
    ['malformed', () => response({ ret: 0, dayData: { songListen: [{}] } })],
    ['malformed', () => response({ ret: 0, dayData: { activeHour: 24 } })],
    ['malformed', () => response({ ret: 0, dayData: { songListen: [song('a', marker, 1)] } })],
  ];
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    for (const [code, reply] of cases) {
      respond = reply;
      assert.deepEqual(await report('today', marker), { code });
      assert.equal(credentials.get(credential), old);
    }
  } finally {
    console.warn = warn;
  }
  assert.equal(calls.length, cases.length);
  assert.ok(!JSON.stringify(warnings).includes(marker));
});

test('account changes during verification and sign-out invalidate the old confirmation', async () => {
  const session = { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 };
  storage.set('qqmusic.auth.v1', session);
  connect(session.musicid);
  respond = () => {
    storage.set('qqmusic.auth.v1', { ...session, musicid: '67890' });
    return response({ ret: 0, dayData: {} });
  };
  assert.deepEqual(await report('today', fixtureKey), { code: 'changed' });
  assert.deepEqual(await report(), { code: 'unconfirmed' });
  plugin.signOut();
  storage.set('qqmusic.auth.v1', session);
  assert.deepEqual(await report(), { code: 'unconfirmed' });
  assert.equal(calls.length, 1);
});

test('a completed login invalidates in-flight guest and same-account verification', async () => {
  const session = { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 };
  for (const id of ['guest', session.musicid]) {
    connect(id);
    if (id !== 'guest') storage.set('qqmusic.auth.v1', session);
    let finish;
    respond = () => new Promise(resolve => { finish = resolve; });
    const pending = report('today', fixtureKey);
    respond = () => response({ code: 0, req_0: { code: 0, data: { info: { nick: 'Fixture' } } } });
    await plugin.qqFinishSignIn(session);
    finish(response({ ret: 0, dayData: {} }));
    assert.deepEqual(await pending, { code: 'changed' });
    assert.deepEqual(await report(), { code: 'unconfirmed' });
    assert.equal(storage.has(generationKey), false);
  }
  assert.equal(calls.length, 4);
});

test('only a matching local session can reuse the saved credential after restart', async () => {
  connect('12345');
  const restarted = await import(new URL('./index.js?report-restart', import.meta.url));
  assert.deepEqual(await restarted.qqReportV1({ period: 'today' }), { code: 'unconfirmed' });
  storage.set('qqmusic.auth.v1', { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 });
  respond = () => response({ ret: 0, dayData: null });
  const result = await restarted.qqReportV1({ period: 'today' });
  assert.equal(result.statistics.period, 'today');
  assert.equal(calls.length, 1);
  restarted.signOut();
  assert.deepEqual(await report(), { code: 'unconfirmed' });
  assert.equal(calls.length, 1);
});

test('sign-out invalidates both guest and same-account bindings during a credential outage', async () => {
  const session = { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 };
  for (const id of ['guest', session.musicid]) {
    connect(id);
    if (id !== 'guest') storage.set('qqmusic.auth.v1', session);
    const old = credentials.get(credential);
    const store = host.credentials;
    try {
      host.credentials = { get() { throw new Error('offline'); }, set() { throw new Error('offline'); } };
      plugin.signOut();
    } finally { host.credentials = store; }
    if (id !== 'guest') storage.set('qqmusic.auth.v1', session);
    const restarted = await import(new URL('./index.js?outage=' + id, import.meta.url));
    assert.deepEqual(await restarted.qqReportV1({ period: 'today' }), { code: 'unconfirmed' });
    assert.equal(credentials.get(credential), old);
    assert.equal(storage.has(generationKey), false);
    assert.equal(calls.length, 0);
  }
});

test('cancelling a report also cancels the single fetch', async () => {
  const controller = new AbortController();
  respond = (_, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error(fixtureKey)), { once: true });
  });
  const pending = plugin.qqReportV1({ period: 'week', key: fixtureKey, signal: controller.signal });
  assert.equal(calls[0].init.signal, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { code: 'network' });
  assert.equal(calls.length, 1);
  assert.equal(credentials.size, 0);
});

test('statistics exports numeric totals without inventing a weekly total', async () => {
  connect();
  respond = () => response({ ret: 0, sub_ret: 0, dayData: {
    listenTime: 3725, activeHour: 21,
    singerListen: [{ singerMid: 'singerA', singerName: 'Artist A', sum: 1200 }],
    songListen: [song('songA', 'Song A', 6)],
  } });
  const today = await at('2026-12-07T00:30:00+08:00', () => report('today').then(result => result.statistics));
  assert.equal(today.schema, 1);
  assert.deepEqual(today.periods, ['today', 'week', 'month']);
  assert.equal(today.totalMs, 3725 * 1000);
  assert.equal(today.dailyAverageMs, undefined);
  assert.equal(today.peakHour, 21);
  assert.equal(today.topSongs[0].name, 'Song A');
  assert.equal(today.topSongs[0].plays, 6);
  assert.equal(today.topArtists[0].name, 'Artist A');
  assert.equal(today.topArtists[0].ms, 1200 * 1000);
  assert.match(today.topArtists[0].cover, /T001R300x300M000singerA/);

  respond = () => response({ ret: 0, weekData: { listenTime: 1800 } });
  const week = await report('week').then(result => result.statistics);
  // 周报的 listenTime 是日均秒，只能放进 dailyAverageMs。
  assert.equal(week.dailyAverageMs, 1800 * 1000);
  assert.equal(week.totalMs, undefined);
});

test('statistics keeps month facts and top lists without a made-up total', async () => {
  connect();
  respond = () => response({ ret: 0, monthData: {
    topSong: [song('songM', 'Song M', 9)],
    topSinger: [{ singerMid: 'singerM', singerName: 'Artist M', sum: 3600 }],
    preferHour: { preferHour: 22 },
    consDays: { conDays: 5 },
  } });
  const stats = await report('month').then(result => result.statistics);
  assert.equal(stats.totalMs, undefined);
  assert.equal(stats.dailyAverageMs, undefined);
  assert.equal(stats.peakHour, 22);
  assert.equal(stats.longestStreakDays, 5);
  assert.equal(stats.topSongs[0].plays, 9);
  assert.equal(stats.topArtists[0].ms, 3600 * 1000);
});
