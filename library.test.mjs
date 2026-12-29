import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLibrary, artist, home, browse, hotSearches } from './index.js';

const signed = { musicid: '10001', musickey: 'test', loginType: 2, encryptUin: 'encrypted' };
function setup(handler, session = signed, options = {}) {
  const calls = [];
  const lib = createLibrary({
    qqReadSession: () => session,
    qqAuthRpc: async (module, method, param, s) => { calls.push({ module, method, param }); assert.equal(s, session); return handler(method, param); },
    cgi: options.cgi || (async () => ({ cdlist: [{ dissname: 'Public', songlist: [{ mid: 'song1' }] }] })),
    qqAuthCgi: options.qqAuthCgi,
    storage: options.storage,
    rpc: options.rpc,
    fetch: options.fetch,
    trackOf: t => ({ id: t.mid, name: t.name || '' }),
  });
  return { lib, calls };
}
const own = { tid: 900, dirId: 12, dirType: 0, dirName: 'Mine', uin: '10001' };
const ok = { retCode: 0, result: { tid: 900, dirId: 12 } };

test('missing encryptUin is an error, not an empty library', async () => {
  const { lib, calls } = setup(() => { throw new Error('unexpected'); }, { musicid: '10001', musickey: 'test', loginType: 2 }, { fetch: async () => new Response(JSON.stringify({ code: 0, data: { creator: {} } })) });
  await assert.rejects(lib.playlists(), /encryptUin/);
  await assert.rejects(lib.liked({}), /encryptUin/);
  assert.equal(calls.length, 0);
});

test('playlists combines owned and paginated favorites', async () => {
  const { lib } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    assert.equal(method, 'CgiGetPlaylistFavInfo');
    assert.equal(p.uin, 'encrypted');
    return p.offset === 0 ? { v_list: [{ tid: 901, name: 'Saved' }], hasmore: 1 } : { v_list: [{ tid: 902, name: 'Next' }], hasmore: 0 };
  });
  assert.deepEqual((await lib.playlists()).map(p => [p.id, p.name, p.mine]), [['900', 'Mine', true], ['901', 'Saved', false], ['902', 'Next', false]]);
});

test('liked loads every page in one call and skips songs without a MID', async () => {
  const { lib, calls } = setup((method, p) => {
    assert.equal(method, 'CgiGetDiss');
    assert.equal(p.song_num, 1000); assert.equal(p.enc_host_uin, 'encrypted');
    return p.song_begin === 20
      ? { songlist: [{ mid: 'song1' }, { mid: '', title: 'Uploaded file' }], hasmore: 1 }
      : { songlist: [{ mid: 'song1' }, { mid: 'song2' }], hasmore: 0 };
  });
  assert.deepEqual(await lib.liked({ offset: 20 }), { tracks: [{ id: 'song1', name: '' }, { id: 'song2', name: '' }], more: false });
  assert.deepEqual(calls.map(c => c.param.song_begin), [20, 1020]);
});

test('liked rejects an empty page that claims more songs', async () => {
  const { lib } = setup(() => ({ songlist: [], hasmore: 1 }));
  await assert.rejects(lib.liked({}), /incomplete/);
});

test('like resolves MID to numeric song ID and confirms state', async () => {
  let liked = false, writes = 0;
  const { lib } = setup((method, p) => {
    if (method === 'IsSongFanByMid') return { m_fan: { song1: liked } };
    if (method === 'get_song_detail_yqq') return { track_info: { mid: 'song1', id: 42 } };
    if (method === 'AddSonglist') { writes++; assert.deepEqual(p, { dirId: 201, v_songInfo: [{ songId: 42, songType: 0 }] }); liked = true; return ok; }
    throw new Error(method);
  }, { musicid: '10001', musickey: 'test', loginType: 2 });
  await lib.like({ id: 'song1', on: true });
  await lib.like({ id: 'song1', on: true });
  assert.equal(writes, 1);
  assert.deepEqual(await lib.isLiked({ ids: ['song1'] }), { song1: true });
});

test('playlist edit resolves owned directory and rejects system lists', async () => {
  const { lib, calls } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own, { tid: 901, dirId: 201, dirType: 0 }] };
    if (method === 'get_song_detail_yqq') return { track_info: { mid: p.song_mid, id: 42 } };
    if (method === 'AddSonglist') { assert.deepEqual(p, { dirId: 12, v_songInfo: [{ songId: 42, songType: 0 }] }); return ok; }
    throw new Error(method);
  });
  await lib.addToPlaylist({ id: '900', trackIds: ['song1'] });
  await assert.rejects(lib.addToPlaylist({ id: '901', trackIds: ['song1'] }), /ordinary/);
  assert.equal(calls.filter(c => c.method === 'AddSonglist').length, 1);
});

// 两次同单读取只翻一轮，排序响应按各自的已有资料筛选，失败后允许重查。
test('playlistOrder shares pages, filters known MIDs and retries incomplete reads', async () => {
  let reads = 0;
  const { lib } = setup((method, p) => {
    assert.equal(method, 'CgiGetDiss');
    if (++reads === 1) return { songlist: [], hasmore: 1 };
    return p.song_begin ? { songlist: [{ mid: 'a' }] } : { songlist: [{ mid: 'b' }], hasmore: 1 };
  });
  await assert.rejects(lib.playlistOrder({ id: '900' }), /incomplete/);
  const [x, y] = await Promise.all(['b', 'a'].map(mid => lib.playlistOrder({ id: '900', known: [mid] })));
  assert.equal(reads, 3);
  assert.deepEqual(x.ids, ['b', 'a']);
  assert.deepEqual([x.tracks[0].id, y.tracks[0].id], ['a', 'b']);
  assert.equal(x.tracks.length, 1);
});

// 普通歌单与红心独立；写红心前后必须使用真实状态，切换账号后不沿用旧结果。
test('heart reads are shared and isolated from playlist edits and account changes', async () => {
  let heart = false, reads = 0;
  const session = { ...signed };
  const { lib } = setup(method => {
    if (method === 'IsSongFanByMid') { reads++; return { m_fan: { a: heart } }; }
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    if (method === 'get_song_detail_yqq') return { track_info: { mid: 'a', id: 42 } };
    if (method === 'AddSonglist') { heart = true; return ok; }
    if (method === 'DelSonglist') return ok;
    throw new Error(method);
  }, session);
  const ask = () => lib.isLiked({ ids: ['a'] });
  await Promise.all([ask(), ask()]);
  await lib.removeFromPlaylist({ id: '900', trackIds: ['a'] });
  assert.equal((await ask()).a, false);
  assert.equal(reads, 1);
  await lib.like({ id: 'a', on: true });
  assert.equal((await ask()).a, true);
  assert.equal(reads, 4);
  session.musicid = '20002';
  heart = false;
  assert.equal((await ask()).a, false);
});
test('owned and saved playlists load every authenticated page before public CGI', async () => {
  const { lib } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    assert.equal(method, 'CgiGetDiss');
    assert.equal(p.enc_host_uin, 'encrypted');
    return { dirinfo: { title: 'Mine' }, total_song_num: 2, songlist: [{ mid: p.song_begin ? 'song2' : 'song1' }], hasmore: p.song_begin ? 0 : 1 };
  }, signed, { cgi: async () => { assert.fail('authenticated playlists must not use public CGI'); } });
  assert.deepEqual((await lib.playlist({ id: '900' })).tracks.map(t => t.id), ['song1', 'song2']);
  const saved = await lib.playlist({ id: '901' });
  assert.deepEqual([saved.name, saved.mine, saved.tracks.map(t => t.id)], ['Mine', false, ['song1', 'song2']]);
});

test('non-owned playlist falls back to public CGI when CgiGetDiss fails', async () => {
  const { lib } = setup(method => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    return { code: 1 };
  });
  assert.equal((await lib.playlist({ id: '901' })).name, 'Public');
  await assert.rejects(lib.playlist({ id: '900' }), /rejected/);
});

test('rename preserves settings and verifies them', async () => {
  let title = 'Mine';
  const info = () => ({ dirid: 12, title, desc: 'desc', picurl: 'cover', picurl2: '', tag: [{ id: 3 }], dir_show: 2 });
  const { lib } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    if (method === 'uniform_get_Dissinfo') return { dirinfo: info() };
    if (method === 'EditPlaylist') { assert.equal(p.dirNewDesc, 'desc'); assert.equal(p.dirNewtaglist, '3'); title = p.dirNewName; return ok; }
    throw new Error(method);
  });
  await lib.renamePlaylist({ id: '900', name: 'Renamed' });
});

test('failed or incomplete writes are errors', async () => {
  const { lib } = setup(method => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    if (method === 'get_song_detail_yqq') return { track_info: { mid: 'song1', id: 42 } };
    if (method === 'DelSonglist') return { retCode: 1, result: {} };
    throw new Error(method);
  });
  await assert.rejects(lib.removeFromPlaylist({ id: '900', trackIds: ['song1'] }), /confirm/);
});

test('a deleted playlist cannot reuse its in-flight order', async () => {
  let release, start, deleted = false;
  const ready = new Promise(resolve => { start = resolve; });
  const { lib } = setup(method => {
    if (method === 'GetPlaylistByUin') return { v_playlist: deleted ? [] : [own] };
    if (method === 'DelPlaylist') {
      deleted = true;
      return { retCode: 0, result: { tid: 900, dirId: 12, updateTime: 0 } };
    }
    if (deleted) throw new Error('gone');
    return new Promise(resolve => { release = resolve; start(); });
  });
  const pending = lib.playlistOrder({ id: '900' });
  await ready;
  await lib.deletePlaylist({ id: '900' });
  release({ songlist: [{ mid: 'a' }] });
  await assert.rejects(pending, /library changed/);
  await assert.rejects(lib.playlistOrder({ id: '900' }), /gone/);
});

// 两个账号在同一轮进入 account，旧操作恢复执行时不能获取新账号的缓存。
test('a switch between account resolution and its caller keeps the new heart batch', async () => {
  let session = signed, reads = 0;
  const lib = createLibrary({
    qqReadSession: () => session,
    qqAuthRpc: async (_, method, param, s) => {
      assert.equal(method, 'IsSongFanByMid');
      if (s !== signed) reads++;
      return { m_fan: { a: s === signed } };
    },
  });
  const old = lib.like({ id: 'a', on: true });
  session = { ...signed, musicid: '20002' };
  const ask = () => lib.isLiked({ ids: ['a'] });
  const [, current] = await Promise.all([old, ask()]);
  assert.equal(current.a, false);
  assert.equal((await ask()).a, false);
  assert.equal(reads, 1);
});
test('a late heart write cannot evict the next account’s pending check', async () => {
  let session = signed, finishWrite, finishRead, started, reading;
  const writing = new Promise(resolve => { started = resolve; });
  const checking = new Promise(resolve => { reading = resolve; });
  const lib = createLibrary({
    qqReadSession: () => session,
    qqAuthRpc: async (_, method, param, s) => {
      if (s !== signed) return new Promise(resolve => { finishRead = resolve; reading(); });
      if (method === 'IsSongFanByMid') return { m_fan: { a: !!finishWrite } };
      if (method === 'get_song_detail_yqq') return { track_info: { mid: 'a', id: 42 } };
      return new Promise(resolve => { finishWrite = resolve; started(); });
    },
  });
  const pending = lib.like({ id: 'a', on: true });
  await writing;
  session = { ...signed, musicid: '20002' };
  const next = lib.isLiked({ ids: ['a'] });
  await checking;
  finishWrite(ok);
  await pending;
  finishRead({ m_fan: { a: false } });
  assert.deepEqual(await next, { a: false });
});
test('create and delete verify the account playlist listing', async () => {
  let entries = [];
  const { lib } = setup(method => {
    if (method === 'GetPlaylistByUin') return { v_playlist: entries };
    if (method === 'AddPlaylist') { entries = [own]; return ok; }
    if (method === 'DelPlaylist') { entries = []; return { retCode: 0, result: { tid: 900, dirId: 12, updateTime: 0 } }; }
    throw new Error(method);
  });
  assert.equal((await lib.createPlaylist({ name: 'Mine' })).id, '900');
  await lib.deletePlaylist({ id: '900' });
});

test('system playlist is not editable and inner errors are rejected', async () => {
  const { lib } = setup(method => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [{ ...own, dirId: 201 }, { ...own, tid: 901, dirId: 205 }] };
    if (method === 'CgiGetPlaylistFavInfo') return { v_list: [], hasmore: 0 };
    return { subcode: 5, songlist: [] };
  });
  assert.deepEqual((await lib.playlists()).map(p => [p.id, p.mine]), [['901', false]]);
  await assert.rejects(lib.liked({}), /rejected/);
});

test('signed out returns empty playlists and false statuses without network', async () => {
  const { lib, calls } = setup(() => { throw new Error('unexpected'); }, null);
  assert.deepEqual(await lib.playlists(), []);
  assert.deepEqual(await lib.isLiked({ ids: ['song1', 'song2'] }), { song1: false, song2: false });
  for (const f of [() => lib.liked(), () => lib.like({ id: 'song1', on: true }), () => lib.savedAlbums(), () => lib.saveAlbum({ id: 'album1', on: true }), () => lib.createPlaylist({ name: 'x' }), () => lib.likeComment({ trackId: 'song1', commentId: 'c1', on: true })]) await assert.rejects(f, { code: 'signIn' });
  assert.equal(calls.length, 0);
});

test('profile CGI resolves encrypt_uin from musicid for library calls', async () => {
  const urls = [];
  const { lib } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [] };
    if (method === 'CgiGetPlaylistFavInfo') { assert.equal(p.uin, 'resolved'); return { v_list: [], hasmore: 0 }; }
    assert.equal(p.enc_host_uin, 'resolved');
    return { songlist: [], hasmore: 0 };
  }, { musicid: '10001', musickey: 'test', loginType: 2 }, { fetch: async url => {
    urls.push(new URL(url));
    return new Response(JSON.stringify({ code: 0, data: { creator: { encrypt_uin: 'resolved' } } }));
  } });
  await lib.playlists(); await lib.liked();
  assert.equal(urls.length, 2);
  assert.equal(urls[0].hostname, 'c6.y.qq.com');
  assert.equal(urls[0].pathname, '/rsc/fcgi-bin/fcg_get_profile_homepage.fcg');
  assert.deepEqual(Object.fromEntries(urls[0].searchParams), { ct: '20', cv: '4747474', cid: '205360838', userid: '10001', format: 'json' });
});

test('profile CGI HTTP and service errors do not access the library', async () => {
  for (const reply of [new Response('', { status: 503 }), new Response(JSON.stringify({ code: 100, data: { creator: { encrypt_uin: 'wrong' } } }))]) {
    const { lib, calls } = setup(() => { throw new Error('unexpected'); }, { musicid: '10001', musickey: 'test', loginType: 2 }, { fetch: async () => reply });
    await assert.rejects(lib.playlists());
    assert.equal(calls.length, 0);
  }
});

test('saved albums use authenticated CGI, inclusive ranges and MID metadata', async () => {
  const { lib } = setup(() => { throw new Error('unexpected'); }, signed, { qqAuthCgi: async (path, p, s) => {
    assert.equal(s, signed); assert.equal(path, '/fav/fcgi-bin/fcg_get_profile_order_asset.fcg');
    assert.deepEqual(p, { ct: 20, cid: 205360956, userid: '10001', reqtype: 2, sin: 20, ein: 39 });
    return { code: 0, data: { totalalbum: 22, albumlist: [{ albummid: 'AlbumMID', albumname: 'Album', singername: 'Singer' }] } };
  } });
  const page = await lib.savedAlbums({ offset: 20 });
  assert.equal(page.more, true); assert.equal(page.albums[0].id, 'AlbumMID'); assert.equal(page.albums[0].artists[0].name, 'Singer');
});

test('album save and unsave use MID, avoid duplicates and verify writes', async () => {
  let saved = false, writes = 0;
  const { lib } = setup((method, p) => {
    assert.deepEqual(p.v_albumMid, ['AlbumMID']);
    if (method === 'IsAlbumFan') { assert.equal(p.uin, 10001); return { m_fan: { AlbumMID: saved } }; }
    assert.equal(p.uin, '10001'); writes++; saved = method === 'FavAlbum';
    return { result: 0, v_failedAlbumId: [], v_failedAlbumMid: [] };
  });
  await lib.saveAlbum({ id: 'AlbumMID', on: true });
  await lib.saveAlbum({ id: 'AlbumMID', on: true });
  await lib.saveAlbum({ id: 'AlbumMID', on: false });
  assert.equal(writes, 2);
});

test('album errors do not masquerade as success', async () => {
  const { lib } = setup(method => method === 'IsAlbumFan' ? { m_fan: { AlbumMID: false } } : { result: 0 }, signed, { qqAuthCgi: async () => ({ code: 0, data: { totalalbum: 1, albumlist: [] } }) });
  await assert.rejects(lib.savedAlbums(), /incomplete/);
  await assert.rejects(lib.saveAlbum({ id: 'AlbumMID', on: true }), /confirm/);
});

test('playlists without dirType (current QQ response) are editable', async () => {
  const bare = { tid: 900, dirId: 12, dirName: 'Mine', uin: '10001' };
  const { lib } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [bare, { tid: 901, dirId: 201, dirName: 'Liked' }] };
    if (method === 'CgiGetPlaylistFavInfo') return { v_list: [], hasmore: 0 };
    if (method === 'AddPlaylist') return ok;
    if (method === 'get_song_detail_yqq') return { track_info: { mid: p.song_mid, id: 42 } };
    if (method === 'AddSonglist') return ok;
    throw new Error(method);
  });
  assert.deepEqual((await lib.playlists()).map(p => [p.id, p.mine]), [['900', true]]);
  assert.equal((await lib.createPlaylist({ name: 'Mine' })).id, '900');
  await lib.addToPlaylist({ id: '900', trackIds: ['song1'] });
});

test('owned playlist tolerates uploaded songs and fewer rows than the reported total', async () => {
  const { lib, calls } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    assert.equal(method, 'CgiGetDiss');
    assert.equal(p.song_num, 1000);
    return { dirinfo: { title: 'Mine' }, total_song_num: 3, songlist: [{ mid: 'song1' }, { mid: '', title: 'Uploaded file' }], hasmore: 0 };
  });
  assert.deepEqual((await lib.playlist({ id: '900' })).tracks.map(t => t.id), ['song1']);
  assert.equal(calls.filter(c => c.method === 'CgiGetDiss').length, 1);
});

test('saved playlist uses CgiGetDiss when public CGI would refuse it', async () => {
  const { lib } = setup((method, p) => {
    if (method === 'GetPlaylistByUin') return { v_playlist: [own] };
    assert.equal(method, 'CgiGetDiss');
    assert.equal(p.disstid, 901); assert.equal(p.enc_host_uin, 'encrypted');
    return { dirinfo: { title: 'Private CGI' }, total_song_num: 1, songlist: [{ mid: 'song1' }], hasmore: 0 };
  }, signed, { cgi: async () => { throw new Error('QQ Music: 0'); } });
  const result = await lib.playlist({ id: '901' });
  assert.equal(result.name, 'Private CGI');
  assert.deepEqual(result.tracks.map(t => t.id), ['song1']);
});

test('saved playlist reports an error when both sources refuse it', async () => {
  const { lib } = setup(method => method === 'GetPlaylistByUin' ? { v_playlist: [own] } : { code: -100006 }, signed, { cgi: async () => { throw new Error('QQ Music: 10'); } });
  await assert.rejects(lib.playlist({ id: '901' }), /QQ Music: 10/);
});

// 相似歌曲只查询所选歌曲：先用歌曲详情核对 MID，再按数字 ID 请求关联列表。
test('similar resolves the seed song and maps related track rows', async () => {
  const { lib, calls } = setup((method, p) => {
    if (method === 'get_song_detail_yqq') { assert.equal(p.song_mid, 'song1'); return { track_info: { mid: 'song1', id: 42 } }; }
    if (method === 'GetSimilarSongs') {
      assert.deepEqual(p, { songid: 42 });
      return { vecSongNew: [{ songs: [{ track: { mid: 'song2', name: 'Related' } }, { track: { mid: '', name: 'Uploaded' } }] }, { songs: [] }] };
    }
    throw new Error(method);
  });
  assert.deepEqual((await lib.similar({ id: 'song1' })).map(t => [t.id, t.name]), [['song2', 'Related']]);
  assert.deepEqual(calls.map(c => c.method), ['get_song_detail_yqq', 'GetSimilarSongs']);
  assert.equal(calls[1].module, 'music.recommend.TrackRelationServer');
});

test('similar rejects a mismatched seed identity without asking for relations', async () => {
  const { lib, calls } = setup(method => {
    assert.equal(method, 'get_song_detail_yqq');
    return { track_info: { mid: 'other', id: 7 } };
  });
  await assert.rejects(lib.similar({ id: 'song1' }), /identity mismatch/);
  assert.equal(calls.some(c => c.method === 'GetSimilarSongs'), false);
});

// 上游成功但清单缺省是真实的空结果；组或列表存在却结构损坏时不能吞成“没有相似歌曲”。
test('similar treats missing relation lists as no results and rejects damaged groups and lists', async () => {
  const detail = { track_info: { mid: 'song1', id: 42 } };
  for (const reply of [{ vecSongNew: null }, { vecSongNew: [] }, {}, { vecSongNew: [null, {}] }, { vecSongNew: [{ songs: null }] }]) {
    const { lib } = setup(method => method === 'get_song_detail_yqq' ? detail : reply);
    assert.deepEqual(await lib.similar({ id: 'song1' }), []);
  }
  for (const reply of [{ vecSongNew: {} }, { vecSongNew: [{ songs: {} }] }, { vecSongNew: ['broken'] }, { vecSongNew: [[]] }]) {
    const { lib } = setup(method => method === 'get_song_detail_yqq' ? detail : reply);
    await assert.rejects(lib.similar({ id: 'song1' }), /malformed/);
  }
});

// 歌曲详情这一步就遇到会话过期时也按 signIn 处理，并且不再发相似歌曲请求。
test('similar maps an expired session on the seed lookup without asking for relations', async () => {
  const expired = Object.assign(new Error('QQ Music get_song_detail_yqq: 0/104401'), { qqGlobalCode: 0, qqCode: 104401 });
  const { lib, calls } = setup(() => { throw expired; });
  await assert.rejects(lib.similar({ id: 'song1' }), { code: 'signIn' });
  assert.deepEqual(calls.map(c => c.method), ['get_song_detail_yqq']);
});

// 未登录和会话过期都按 signIn 处理；其他请求错误原样抛出。
test('similar reports sign-in for signed-out or expired sessions and surfaces request failures', async () => {
  const { lib: guest, calls } = setup(() => { throw new Error('unexpected'); }, null);
  await assert.rejects(guest.similar({ id: 'song1' }), { code: 'signIn' });
  assert.equal(calls.length, 0);

  const detail = { track_info: { mid: 'song1', id: 42 } };
  const expired = Object.assign(new Error('QQ Music GetSimilarSongs: 0/1000'), { qqGlobalCode: 0, qqCode: 1000 });
  const { lib: stale } = setup(method => { if (method === 'get_song_detail_yqq') return detail; throw expired; });
  await assert.rejects(stale.similar({ id: 'song1' }), { code: 'signIn' });

  const { lib: broken } = setup(method => { if (method === 'get_song_detail_yqq') return detail; throw new Error('QQ Music HTTP 503'); });
  await assert.rejects(broken.similar({ id: 'song1' }), /HTTP 503/);
});

// 播放上报：最近播放走私有写接口，播放量和时长走官方两个免签名通道，都只认数字歌曲 ID。
test('played and stopped report the play count and the play time beacon', async () => {
  const requests = [];
  const { lib, calls } = setup(
    method => method === 'get_song_detail_yqq' ? { track_info: { mid: 'song1', id: 42 } } : { ret: 0 },
    signed,
    { fetch: async (url, init) => { requests.push({ url, init }); return new Response('GIF89a'); } },
  );
  await lib.played({ id: 'song1' });
  // 云端最近播放由 PlayRecentlyWrite 写入，stat6 埋点本身不更新这个列表。
  const write = calls.find(c => c.method === 'ReportPlayRecentlyInfo');
  assert.equal(write.module, 'music.musicasset.PlayRecentlyWrite');
  assert.equal(write.param.data[0].id, '42');
  assert.equal(write.param.data[0].type, 2);
  assert.ok(write.param.data[0].lastTime > 0);
  assert.equal(requests[0].url, 'https://stat6.y.qq.com/sdk/fcgi-bin/sdk.fcg');
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.items[0].cmd, '25');
  assert.equal(body.items[0].int1, 3);
  assert.equal(body.items[0].int2, 42);
  assert.equal(body.common._uid, '10001');

  await lib.stopped({ id: 'song1', heard: 30000, duration: 200000, finished: false });
  assert.match(requests[1].url, /^https:\/\/stat6\.y\.qq\.com\/pc\/fcgi-bin\/cgi_music_webreport\.fcg\?/);
  assert.match(requests[1].url, /Fsong_id=42/);
  assert.match(requests[1].url, /Fplay_time=30/);
  assert.match(requests[1].url, /Fqq=10001/);
  assert.match(requests[1].url, /Fguid=[0-9a-f]{32}/);
  // 开播和结束共用一次数字 ID 查询。
  assert.equal(calls.filter(c => c.method === 'get_song_detail_yqq').length, 1);
});

// 官方只认数字歌曲 ID：歌曲详情拿不到，或没登录，就什么都不发。
test('reporting skips a song without a numeric ID, and a signed-out listener', async () => {
  const requests = [];
  const handler = async (url, init) => { requests.push({ url, init }); return new Response(''); };
  const { lib } = setup(
    () => ({ track_info: { mid: 'song1', id: '' } }),
    signed,
    { fetch: handler },
  );
  await lib.played({ id: 'song1' });
  await lib.stopped({ id: 'song1', heard: 30000, duration: 200000, finished: true });
  assert.equal(requests.length, 0);

  const { lib: guest } = setup(() => { throw new Error('must not read'); }, null, { fetch: handler });
  await guest.played({ id: 'song1' });
  await guest.stopped({ id: 'song1', heard: 30000, duration: 200000, finished: true });
  assert.equal(requests.length, 0);
});

// 上报失败不能抛出：播放器收到错误会以为播放出了问题。
test('reporting failures are swallowed', async () => {
  const { lib } = setup(
    () => { throw new Error('detail unavailable'); },
    signed,
    { fetch: async () => { throw new Error('network down'); } },
  );
  await lib.played({ id: 'song1' });
  await lib.stopped({ id: 'song1', heard: 30000, duration: 200000, finished: true });
});

// 收听历史只记 MID；读取时取详情补全，下架或取不到的歌跳过。
test('recent remembers played songs and fills their details', async () => {
  const store = new Map();
  const storage = { get: key => store.get(key), set: (key, value) => store.set(key, value) };
  const rpcCalls = [];
  const { lib } = setup(
    () => ({ track_info: { mid: 'song1', id: 42 } }),
    signed,
    {
      storage,
      fetch: async () => new Response(''),
      rpc: async (module, method, param) => {
        rpcCalls.push({ module, method, param });
        if (param.song_mid === 'gone') throw new Error('not found');
        return { track_info: { mid: param.song_mid, id: 43 } };
      },
    },
  );
  await lib.played({ id: 'song1' });
  await lib.played({ id: 'gone' });
  await lib.played({ id: 'song1' });
  assert.deepEqual(store.get('qqmusic.recent.v1'), ['song1', 'gone']);
  assert.deepEqual(await lib.recent(), [{ id: 'song1', name: '' }]);
  assert.deepEqual(rpcCalls.map(c => c.param.song_mid), ['song1', 'gone']);
});

// 发表评论用数字歌曲 ID；AddedCmId 是结果，SubCode 非 0 即被拒。
test('posting a comment returns its id, and a refusal is an error', async () => {
  const { lib, calls } = setup((method, p) => method === 'get_song_detail_yqq'
    ? { track_info: { mid: 'song1', id: 42 } }
    : { SubCode: 0, Msg: '', AddedCmId: 'cm1' });
  assert.equal((await lib.postComment({ trackId: 'song1', text: '  good song  ' })).id, 'cm1');
  assert.equal(calls.at(-1).module, 'music.globalComment.CommentWriteServer');
  assert.equal(calls.at(-1).method, 'AddComment');
  assert.deepEqual(calls.at(-1).param, { Content: 'good song', BizType: 1, BizId: '42' });

  const { lib: refused } = setup(method => method === 'get_song_detail_yqq'
    ? { track_info: { mid: 'song1', id: 42 } }
    : { SubCode: 10018, Msg: 'busy' });
  await assert.rejects(refused.postComment({ trackId: 'song1', text: 'x' }), /busy/);
});

// 收藏歌单用加密 UIN；失败列表里出现该歌单就算失败。
test('savePlaylist favs and unfavs with the encrypted UIN', async () => {
  const { lib, calls } = setup(() => ({ result: 0, v_failedPlaylistId: [] }));
  await lib.savePlaylist({ id: '900', on: true });
  await lib.savePlaylist({ id: '900', on: false });
  assert.deepEqual(calls.map(c => c.method), ['FavPlaylist', 'CancelFavPlaylist']);
  assert.deepEqual(calls[0].param, { uin: 'encrypted', v_playlistId: [900] });

  const { lib: refused } = setup(() => ({ result: 0, v_failedPlaylistId: [900] }));
  await assert.rejects(refused.savePlaylist({ id: '900', on: true }), /did not confirm/);
});

// 资源评论按 kind 换成 BizType：专辑 2、歌单 3；专辑先查数字 ID。
test('resource comments use the album and playlist BizTypes', async () => {
  const rpcCalls = [];
  const rpcHandler = (module, method, param) => {
    rpcCalls.push({ module, method, param });
    if (method === 'GetAlbumDetail') return { album: { id: 77, mid: 'alb1' } };
    if (method === 'GetNewCommentList') return { CommentList: { Comments: [{ CmId: 'c1', Content: 'hi', PubTime: 1, SeqNo: 's1', PraiseNum: 2 }], HasMore: 0, Total: 1 } };
    throw new Error(`unexpected rpc ${method}`);
  };
  const { lib } = setup(() => { throw new Error('unexpected auth rpc'); }, signed, { rpc: rpcHandler });

  const albumPage = await lib.commentsOf({ kind: 'album', id: 'alb1', offset: 0 });
  assert.equal(albumPage.comments[0].id, 'c1');
  const albumList = rpcCalls.find(c => c.method === 'GetNewCommentList');
  assert.equal(albumList.param.BizType, 2);
  assert.equal(albumList.param.BizId, '77');

  await lib.commentsOf({ kind: 'playlist', id: '900', offset: 0 });
  const playlistList = rpcCalls.filter(c => c.method === 'GetNewCommentList').at(-1);
  assert.equal(playlistList.param.BizType, 3);
  assert.equal(playlistList.param.BizId, '900');
});

// 资源评论发表复用 AddComment，BizType 跟着资源走。
test('posting a resource comment keeps the resource BizType', async () => {
  const { lib, calls } = setup(method => {
    if (method !== 'AddComment') throw new Error(`unexpected ${method}`);
    return { SubCode: 0, AddedCmId: 'cm9' };
  }, signed, { rpc: (module, method) => method === 'GetAlbumDetail' ? { album: { id: 77 } } : {} });
  const comment = await lib.postCommentOf({ kind: 'album', id: 'alb1', text: 'nice' });
  assert.equal(comment.id, 'cm9');
  assert.deepEqual(calls.at(-1).param, { Content: 'nice', BizType: 2, BizId: '77' });
});

// 评论点赞走网页老接口，登录 Cookie 和 cmd 要带上。
test('liking a comment calls the praise endpoint with the login cookie', async () => {
  const requests = [];
  const { lib } = setup(() => ({}), signed, {
    rpc: (module, method) => method === 'GetAlbumDetail' ? { album: { id: 77 } } : {},
    fetch: async (url, init) => { requests.push({ url: String(url), init }); return new Response('{"code":0}', { headers: { 'Content-Type': 'application/json' } }); },
  });
  await lib.likeCommentOf({ kind: 'album', id: 'alb1', commentId: 'c1', on: true });
  await lib.likeCommentOf({ kind: 'album', id: 'alb1', commentId: 'c1', on: false });
  assert.match(requests[0].url, /fcg_global_comment_praise_h5\.fcg/);
  assert.match(requests[0].url, /cmd=1/);
  assert.match(requests[0].url, /commentid=c1/);
  assert.match(requests[1].url, /cmd=2/);
  assert.ok(String(requests[0].init.headers.Cookie).includes('10001'));
});

// 歌曲评论点赞复用同一个接口，MID 只做校验，不该发歌曲详情请求。
test('liking a song comment uses the praise endpoint', async () => {
  const requests = [];
  const { lib, calls } = setup(() => { throw new Error('unexpected auth rpc'); }, signed, {
    fetch: async (url, init) => { requests.push({ url: String(url), init }); return new Response('{"code":0}', { headers: { 'Content-Type': 'application/json' } }); },
  });
  await lib.likeComment({ trackId: 'song1', commentId: 'c1', on: true });
  await lib.likeComment({ trackId: 'song1', commentId: 'c1', on: false });
  assert.match(requests[0].url, /fcg_global_comment_praise_h5\.fcg/);
  assert.match(requests[0].url, /cmd=1/);
  assert.match(requests[0].url, /commentid=c1/);
  assert.match(requests[1].url, /cmd=2/);
  assert.ok(String(requests[0].init.headers.Cookie).includes('10001'));
  assert.equal(calls.length, 0);
});

// 其他版本按 MID 查询，返回可播放的歌曲并排除当前歌曲自身。
test('alternatives maps other versions and drops the current song', async () => {
  const rpcCalls = [];
  const { lib } = setup(() => { throw new Error('unexpected auth rpc'); }, signed, {
    rpc: (module, method, param) => {
      rpcCalls.push({ module, method, param });
      return { versionList: [{ mid: 'song1', name: 'Song', singer: [] }, { mid: 'song2', name: 'Song (Live)', singer: [{ name: 'A' }] }, { mid: '' }] };
    },
  });
  assert.deepEqual((await lib.alternatives({ id: 'song1' })).map(t => t.id), ['song2']);
  assert.equal(rpcCalls[0].module, 'music.musichallSong.OtherVersionServer');
  assert.equal(rpcCalls[0].method, 'GetOtherVersionSongs');
  assert.deepEqual(rpcCalls[0].param, { songmid: 'song1' });
});

test('alternatives rejects a malformed version list', async () => {
  const { lib } = setup(() => { throw new Error('unexpected auth rpc'); }, signed, { rpc: () => ({ versionList: {} }) });
  await assert.rejects(lib.alternatives({ id: 'song1' }), /malformed other versions/);
});

// 歌手页把相似歌手作为追加区块；接口失败时只返回主体，不影响页面。
test('artist adds similar artists as a section', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  let failSimilar = false;
  globalThis.host = { ...realHost, storage: { get: () => null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body).req_0;
    if (failSimilar && method === 'GetSimilarSingerList') throw new Error('network down');
    const data = {
      get_singer_detail_info: { singer_info: { mid: 's1', name: 'Seed' }, songlist: [] },
      GetAlbumList: { albumList: [] },
      GetSimilarSingerList: { singerlist: [{ singerMid: 's2', singerName: 'Other' }, { singerMid: 's1', singerName: 'Seed' }] },
    }[method];
    return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data } }));
  };
  try {
    const page = await artist({ id: 's1' });
    assert.deepEqual(page.sections.map(s => s.title), ['Similar artists']);
    // 排除当前歌手自身。
    assert.deepEqual(page.sections[0].artists.map(a => a.id), ['s2']);

    failSimilar = true;
    assert.deepEqual((await artist({ id: 's1' })).sections, []);
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 首页在推荐歌单和排行榜之后追加新碟与新歌；任一接口失败只丢对应区块。
test('home adds new albums and new songs after the browse sections', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  let failAlbums = false;
  let failSongs = false;
  globalThis.host = { ...realHost, storage: { get: () => null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body).req_0;
    if ((failAlbums && method === 'get_new_album_info') || (failSongs && method === 'get_new_song_info')) throw new Error('network down');
    const data = {
      GetRecommendFeed: { List: [] },
      GetAll: { group: [] },
      get_new_album_info: { albums: [{ mid: 'a1', name: 'Album', singers: [{ mid: 's1', name: 'A' }] }] },
      get_new_song_info: { songlist: Array.from({ length: 10 }, (_, i) => ({ mid: `song${i}`, name: `Song ${i}`, singer: [{ mid: 's1', name: 'A' }] })) },
    }[method];
    return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data } }));
  };
  try {
    const page = await home();
    assert.deepEqual(page.sections.map(s => s.title), ['Featured Playlists', 'Charts', 'New Albums', 'New Songs']);
    // 首页每区只露一行，完整歌单和排行榜交给各自浏览页。
    assert.deepEqual(page.sections.map(s => [s.oneRow, s.morePage]), [[true, 'playlists'], [true, 'charts'], [true, undefined], [undefined, undefined]]);
    assert.deepEqual(page.sections[2].albums.map(a => [a.id, a.artists[0].name]), [['a1', 'A']]);
    // 新歌超过 8 首时首页只留前 8 首。
    assert.deepEqual(page.sections[3].tracks.map(t => t.id), ['song0', 'song1', 'song2', 'song3', 'song4', 'song5', 'song6', 'song7']);

    failAlbums = true;
    assert.deepEqual((await home()).sections.map(s => s.title), ['Featured Playlists', 'Charts', 'New Songs']);
    failAlbums = false;
    failSongs = true;
    assert.deepEqual((await home()).sections.map(s => s.title), ['Featured Playlists', 'Charts', 'New Albums']);
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 搜索框空着时只给可搜索的热搜词，标题优先于 query。
test('hotSearches returns searchable words', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  globalThis.host = { ...realHost, storage: { get: () => null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body).req_0;
    assert.equal(method, 'GetHotkeyForQQMusicMobile');
    return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data: { vec_hotkey: [
      { query: '晴天', title: '晴天', description: '热歌' },
      { query: '夜曲' },
      { query: '' },
      {},
    ] } } }));
  };
  try {
    assert.deepEqual(await hotSearches(), ['晴天', '夜曲']);
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 听歌排行按最近播放记录聚合：时间窗过滤、按次数排序。
test('listening stats filter play records by time and rank by count', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  const now = Date.now();
  const at = days => Math.floor((now - days * 86400000) / 1000); // 接口给秒级时间戳
  globalThis.host = {
    ...realHost,
    storage: { get: key => key === 'qqmusic.auth.v1' ? signed : null, set() {}, remove() {} },
    t: s => s,
  };
  globalThis.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body).req_0;
    assert.equal(method, 'GetPlayRecentlyInfo');
    const data = { data: { songList: [
      { track: { mid: 'a', name: 'A', singer: [] }, lastTime: at(1), listenCnt: 3 },
      { track: { mid: 'b', name: 'B', singer: [] }, lastTime: at(2), listenCnt: 9 },
      { track: { mid: 'c', name: 'C', singer: [] }, lastTime: at(40), listenCnt: 20 },
    ] } };
    return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data } }));
  };
  try {
    const week = await browse({ page: 'stats:7' });
    assert.deepEqual(week.sections[0].tracks.map(t => [t.id, t.playCount]), [['b', 9], ['a', 3]]);
    assert.deepEqual(week.sections[0].filters.filter(f => f.active).map(f => f.page), ['stats:7']);

    const all = await browse({ page: 'stats:0' });
    assert.deepEqual(all.sections[0].tracks.map(t => t.id), ['c', 'b', 'a']);
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 登录后首页最先给出听歌记录，完整排行交给 stats 页。
test('home lists listening records first when signed in', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  globalThis.host = { ...realHost, storage: { get: key => key === 'qqmusic.auth.v1' ? signed : null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body).req_0;
    const data = {
      GetRecommendFeed: { List: [] },
      GetAll: { group: [] },
      get_new_album_info: { albums: [] },
      get_new_song_info: { songlist: [] },
      get_recommend_feed: { retcode: 0, v_shelf: [] },
      GetPlayRecentlyInfo: { data: { songList: [
        { track: { mid: 'a', name: 'A', singer: [] }, lastTime: Math.floor(Date.now() / 1000), listenCnt: 4 },
      ] } },
    }[method];
    return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data } }));
  };
  try {
    const page = await home();
    assert.equal(page.sections[0].title, 'Listening Records');
    assert.equal(page.sections[0].morePage, 'stats');
    assert.deepEqual(page.sections[0].tracks.map(t => t.id), ['a']);
    // 音乐基因与猜你喜欢排在听歌记录之后。
    assert.equal(page.sections[1].title, 'Music Gene');
    assert.deepEqual(page.sections[1].links.map(l => l.page), ['gene']);
    assert.equal(page.sections[2].title, 'Guess You Like');
    assert.deepEqual(page.sections[2].stations.map(s => s.id), ['personal-fm']);
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 音乐基因按时间范围给出常听歌手，并附人格卡片；未登录只提示登录。
test('music gene lists artists by range and the personality card', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  globalThis.host = { ...realHost, storage: { get: key => key === 'qqmusic.auth.v1' ? signed : null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async (url, init) => {
    const { method, param } = JSON.parse(init.body).req_0;
    if (method === 'GetProfileReportDetail') {
      assert.equal(param.VisitAccount, '');
      const singers = param.ShowType === 24
        ? [{ Mid: 's9', Title: 'Last Year Singer', ImgUrl: '' }]
        : [{ Mid: 's1', Title: 'A', ImgUrl: '', Num: 10 }, { Mid: 's2', Title: 'B', ImgUrl: '' }, { Mid: '', Title: 'bad' }];
      return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data: { Singer: { Singers: singers } } } }));
    }
    if (method === 'GetProfileReport') {
      return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data: { Personality: { Base: { TypeTitle: 'INTJ', Slogan: 'Slogan', KeyWord: 'Key', Pic: 'p.png' } }, Ages: [{ Base: { TypeTitle: '14', Slogan: 'Age slogan' } }] } } }));
    }
    assert.equal(method, 'GetPlayRecentlyInfo');
    return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data: { data: { songList: [{ track: { mid: 'song1', name: 'Song', singer: [] }, lastTime: Math.floor(Date.now() / 1000), listenCnt: 6 }] } } } }));
  };
  try {
    const page = await browse({ page: 'gene' });
    // 画像排在最前：人格和音乐年龄各一张文字卡。
    assert.equal(page.sections[0].title, 'Music Profile');
    assert.deepEqual(page.sections[0].links.map(l => l.title), ['INTJ · Slogan', 'Music Age 14 · Age slogan']);
    assert.deepEqual(page.sections[1].links.map(l => l.page), ['artist:s1', 'artist:s2']);
    assert.equal(page.sections[1].links[0].subtitle, '10 plays');
    assert.equal(page.sections[1].columns, 6);
    assert.deepEqual(page.sections[1].filters.filter(f => f.active).map(f => f.page), ['gene']);
    // 播放记录聚合成常听歌曲，排在歌手榜之后。
    assert.equal(page.sections[2].title, 'Most Played Songs');
    assert.deepEqual(page.sections[2].tracks.map(t => [t.id, t.playCount]), [['song1', 6]]);

    const lastYear = await browse({ page: 'gene:last-year' });
    assert.deepEqual(lastYear.sections[1].links.map(l => l.page), ['artist:s9']);
    assert.deepEqual(lastYear.sections[1].filters.filter(f => f.active).map(f => f.page), ['gene:last-year']);
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 未登录时音乐基因只提示登录，不请求画像接口。
test('music gene asks for sign in', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  globalThis.host = { ...realHost, storage: { get: () => null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async () => { throw new Error('should not request'); };
  try {
    const page = await browse({ page: 'gene' });
    assert.equal(page.sections[0].empty, 'Sign in to see your music gene');
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 未登录时听歌排行只提示登录，不请求播放记录。
test('listening stats ask for sign in', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  globalThis.host = { ...realHost, storage: { get: () => null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async () => { throw new Error('should not request'); };
  try {
    const page = await browse({ page: 'stats:7' });
    assert.equal(page.sections[0].empty, 'Sign in to see your listening stats');
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});

// 热搜词和热搜结果都是插件自己的浏览页，按 page 前缀分发。
test('browse serves hot search and its results', async () => {
  const realFetch = globalThis.fetch;
  const realHost = globalThis.host;
  globalThis.host = { ...realHost, storage: { get: () => null, set() {}, remove() {} }, t: s => s };
  globalThis.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body).req_0;
    const data = method === 'GetHotkeyForQQMusicMobile'
      ? { vec_hotkey: [{ query: '晴天', title: '晴天', description: '热歌', cover_pic_url: 'http://x/1.jpg' }, { query: '' }] }
      : method === 'DoSearchForQQMusicDesktop'
        ? { code: 0, body: { song: { list: [{ mid: 'song1', name: 'Song', singer: [] }] } }, meta: { sum: 1 } }
        : null;
    return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data } }));
  };
  try {
    const hot = await browse({ page: 'hot' });
    assert.deepEqual(hot.sections[0].links.map(l => [l.title, l.subtitle, l.page]), [['晴天', '热歌', 'search:%E6%99%B4%E5%A4%A9']]);

    const results = await browse({ page: 'search:%E6%99%B4%E5%A4%A9' });
    assert.equal(results.title, '晴天');
    assert.deepEqual(results.sections[0].tracks.map(t => t.id), ['song1']);
  } finally {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete globalThis.host; else globalThis.host = realHost;
  }
});
