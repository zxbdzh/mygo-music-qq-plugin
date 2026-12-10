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
const response = (data, status = 200) => new Response(JSON.stringify(data),
  { status, headers: { 'content-type': 'application/json' } });
const requested = () => calls.map(call => `${call.url} ${JSON.stringify(call.init ?? {})}`).join('\n');

globalThis.host = {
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

test('without a credential the footprint asks for one and never reuses the QQ session', async () => {
  storage.set('qqmusic.auth.v1', { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 });
  // 旧的明文设置值也不能当作 Key：只认系统凭据库。
  settings.qqmusicApiKey = fixtureKey;
  const page = await plugin.browse({ page: 'listen' });
  assert.equal(calls.length, 0, 'missing key must not call the report API');
  assert.equal(page.title, 'Listening Footprint');
  assert.equal(page.sections[0].filters.length, 3);
  assert.match(page.sections.at(-1).empty, /credential store/);
  assert.ok(!requested().includes(fixtureMusicKey));
});

test('a wrongly formatted key is rejected locally, not sent as a credential', async () => {
  credentials.set('qqmusicApiKey', fixtureMusicKey);
  const page = await plugin.browse({ page: 'listen' });
  assert.equal(calls.length, 0);
  assert.match(page.sections.at(-1).empty, /qmk-/);
  assert.ok(!requested().includes(fixtureMusicKey));
});

test('an unsupported or unavailable credential store is reported, never bypassed', async () => {
  const store = host.credentials;
  try {
    host.credentials = undefined;
    let page = await plugin.browse({ page: 'listen' });
    assert.match(page.sections.at(-1).empty, /cannot read the system credential store/);
    host.credentials = { get() { throw new Error('store down'); } };
    page = await plugin.browse({ page: 'listen' });
    assert.match(page.sections.at(-1).empty, /credential store is unavailable/);
  } finally {
    host.credentials = store;
  }
  assert.equal(calls.length, 0);
});

test('the daily report sends the +08:00 midnight and shows total listening time', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  // 同时登录着 QQ 也只是普通会话：报告请求只能带 API Key，不能带 musickey。
  storage.set('qqmusic.auth.v1', { musicid: '12345', musickey: fixtureMusicKey, loginType: 2 });
  respond = () => response({ ret: 0, sub_ret: 0, dayData: {
    listenTime: 3725, activeHour: 21,
    singerListen: [{ singerMid: 'singerA', singerName: 'Artist A', sum: 1200 }],
    songListen: [song('songA', 'Song A', 6)],
  } });
  const page = await at('2026-12-07T00:30:00+08:00', () => plugin.browse({ page: 'listen' }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://a.y.qq.com/me/report');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${fixtureKey}`);
  assert.equal(calls[0].init.headers.Cookie, undefined);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.params, { timeKey: 'd', startTime: 1796572800 });
  assert.deepEqual(body.comm, { skill_version: '0.0.3' });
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
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, dayData: { listenTime: 1 } });
  await at('2026-12-06T23:59:00+08:00', () => plugin.browse({ page: 'listen' }));
  assert.equal(JSON.parse(calls[0].init.body).params.startTime, 1796486400);
});

test('the weekly report asks for Monday 00:00 +08:00 and labels the value as a daily average', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, weekData: { listenTime: 1800, songListen: [song('songW', 'Song W', 3)] } });
  // 周日 23:30（+08:00）仍属于上周一 00:00 开始的这一周。
  const page = await at('2026-12-06T23:30:00+08:00', () => plugin.browse({ page: 'listen:w' }));
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.params, { timeKey: 'w', startTime: 1795968000 });
  assert.equal(page.sections[0].filters.find(item => item.active).page, 'listen:w');
  assert.equal(page.sections[1].stats[0].label, 'Weekly daily average');
  // 1800 秒是日均秒数，显示为 30 分钟，不乘 7 变成周总量。
  assert.equal(page.sections[1].stats[0].value, '30 min');
});

test('the monthly report omits startTime and uses the official top lists and month facts', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, monthData: {
    topSong: [song('songM', 'Song M', 9)],
    topSinger: [{ singerMid: 'singerM', singerName: 'Artist M', sum: 3600 }],
    preferHour: { preferHour: 22 },
    consDays: { conDays: 5 },
  } });
  const page = await at('2026-12-07T00:30:00+08:00', () => plugin.browse({ page: 'listen:m' }));
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.params, { timeKey: 'm' });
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
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, sub_ret: 0, monthData: {} });
  const page = await plugin.browse({ page: 'listen:m' });
  assert.equal(page.sections.length, 2);
  assert.match(page.sections[1].empty, /No listening data/);
});

test('a missing time dimension is reported as no data, not as a service failure', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, sub_ret: 0, dayData: null });
  const page = await plugin.browse({ page: 'listen:d' });
  assert.match(page.sections.at(-1).empty, /No listening data/);
});

test('missing report fields are not turned into invented zeros', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, dayData: { songListen: [] } });
  let page = await plugin.browse({ page: 'listen' });
  assert.equal(page.sections.length, 2, 'a missing listenTime must not render 0 min');
  assert.match(page.sections[1].empty, /No listening data/);
  // 月报字段为 null 时不能靠 Number(null) 造出“0 点”或“0 天”。
  respond = () => response({ ret: 0, monthData: { preferHour: null, consDays: {}, topSong: [], topSinger: [] } });
  page = await plugin.browse({ page: 'listen:m' });
  assert.equal(page.sections.length, 2);
  assert.match(page.sections[1].empty, /No listening data/);
});

test('a rejected key is actionable and the log never contains the key', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ message: 'unauthorized' }, 401);
  const warnings = [];
  const realWarn = console.warn;
  console.warn = message => warnings.push(String(message));
  try {
    const page = await plugin.browse({ page: 'listen' });
    assert.match(page.sections.at(-1).empty, /rejected the API Key/);
  } finally {
    console.warn = realWarn;
  }
  assert.ok(warnings.length);
  assert.ok(!warnings.join('\n').includes(fixtureKey));
});

test('a service error and a business-level failure both keep the page usable', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ message: 'down' }, 503);
  let page = await plugin.browse({ page: 'listen' });
  assert.match(page.sections.at(-1).empty, /unavailable/);
  respond = () => response({ ret: 10001, sub_ret: 0 });
  page = await plugin.browse({ page: 'listen' });
  assert.match(page.sections.at(-1).empty, /unavailable/);
  assert.equal(page.sections[0].filters.length, 3, 'the range switch stays usable after a failure');
});

test('failure logs keep fixed categories and never echo raw errors, URLs, bodies or account data', async () => {
  // 合成标记，仅用于确认它们不会出现在日志或页面里，不是任何真实凭据。
  const secretMark = "SYNTH-SECRET-" + "7a3d";
  const accountMark = "SYNTH-ACCOUNT-7a3d";
  credentials.set('qqmusicApiKey', fixtureKey);
  storage.set('qqmusic.auth.v1', { musicid: accountMark, musickey: accountMark, loginType: 2 });
  const warnings = [];
  const realWarn = console.warn;
  console.warn = message => warnings.push(String(message));
  const leaks = text => [secretMark, accountMark].filter(mark => String(text).includes(mark));
  let page;
  try {
    // fetch 直接拒绝：原始 message 同时夹带 URL、查询参数和账号标记。
    respond = () => { throw new Error(`request failed for https://a.y.qq.com/me/report?key=${secretMark}&uin=${accountMark}`); };
    page = await plugin.browse({ page: 'listen' });
    assert.deepEqual(leaks(JSON.stringify(page)), []);
    assert.match(page.sections.at(-1).empty, /unavailable/);
    // 响应体不是合法 JSON：解析异常的 message 也可能回显正文片段。
    respond = () => new Response(`{"ret":0,"echo":"${secretMark}","uin":"${accountMark}"`,
      { status: 200, headers: { 'content-type': 'application/json' } });
    page = await plugin.browse({ page: 'listen' });
    assert.deepEqual(leaks(JSON.stringify(page)), []);
    assert.match(page.sections.at(-1).empty, /unavailable/);
    // 错误响应的正文同样不能被读出来写进日志或页面。
    respond = () => new Response(`${secretMark} ${accountMark}`, { status: 500 });
    page = await plugin.browse({ page: 'listen' });
    assert.deepEqual(leaks(JSON.stringify(page)), []);
    assert.match(page.sections.at(-1).empty, /unavailable/);
  } finally {
    console.warn = realWarn;
  }
  const log = warnings.join('\n');
  assert.deepEqual(leaks(log), []);
  // 日志只留固定类别；HTTP 类别另带自己校验过的数字状态码。
  assert.match(log, /failed: network/);
  assert.match(log, /failed: malformed/);
  assert.match(log, /failed: http \(HTTP 500\)/);
});

test('statistics exports numeric totals without inventing a weekly total', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, sub_ret: 0, dayData: {
    listenTime: 3725, activeHour: 21,
    singerListen: [{ singerMid: 'singerA', singerName: 'Artist A', sum: 1200 }],
    songListen: [song('songA', 'Song A', 6)],
  } });
  const today = await at('2026-12-07T00:30:00+08:00', () => plugin.statistics({ period: 'today' }));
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
  const week = await plugin.statistics({ period: 'week' });
  // 周报的 listenTime 是日均秒，只能放进 dailyAverageMs。
  assert.equal(week.dailyAverageMs, 1800 * 1000);
  assert.equal(week.totalMs, undefined);
});

test('statistics keeps month facts and top lists without a made-up total', async () => {
  credentials.set('qqmusicApiKey', fixtureKey);
  respond = () => response({ ret: 0, monthData: {
    topSong: [song('songM', 'Song M', 9)],
    topSinger: [{ singerMid: 'singerM', singerName: 'Artist M', sum: 3600 }],
    preferHour: { preferHour: 22 },
    consDays: { conDays: 5 },
  } });
  const stats = await plugin.statistics({ period: 'month' });
  assert.equal(stats.totalMs, undefined);
  assert.equal(stats.dailyAverageMs, undefined);
  assert.equal(stats.peakHour, 22);
  assert.equal(stats.longestStreakDays, 5);
  assert.equal(stats.topSongs[0].plays, 9);
  assert.equal(stats.topArtists[0].ms, 3600 * 1000);
});

test('statistics reports a missing key instead of an empty success', async () => {
  await assert.rejects(() => plugin.statistics({ period: 'today' }), /credential store/);
});
