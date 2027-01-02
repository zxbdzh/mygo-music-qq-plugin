// QQ 音乐官方听歌报告（QQ Music Skills）：
// 日/周/月各查一次 /me/report，再按宿主足迹页的 stats / links / tracks 版式展示。
// 候选 Key 由宿主单次传入，已保存的只读系统凭据库。登录态 musickey 不能替代它。

const REPORT_URL = "https://a.y.qq.com/me/report";
// 宿主凭据库的键名；宿主会按插件 id 再哈希成系统凭据目标，插件之间互不可见。
const CREDENTIAL_KEY = "qqmusicApiKey";
// 官方契约要求每次请求带上当前 skill 版本，取 qqmusic-skills SKILL.md 顶部的 version。
const SKILL_VERSION = "0.0.5";
const GENERATION = "qqmusic.reportGeneration";
// 官方按 +08:00 划分日、周、月；固定偏移，不依赖运行机器的本地时区。
const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const KEY_FORMAT = /^qmk-[A-Za-z0-9_-]+$/;
const MID_FORMAT = /^[A-Za-z0-9]{1,64}$/;

const footprints = [
  // data 是回包里对应时间维度的字段名；月报没有时长字段，只取官方 Top 榜。
  { key: "d", name: "Today", data: "dayData", songs: "Today's Top Songs", artists: "Today's Top Artists", songsOf: data => data.songListen, artistsOf: data => data.singerListen },
  { key: "w", name: "This Week", data: "weekData", songs: "This Week's Top Songs", artists: "This Week's Top Artists", songsOf: data => data.songListen, artistsOf: data => data.singerListen },
  { key: "m", name: "This Month", data: "monthData", songs: "This Month's Top Songs", artists: "This Month's Top Artists", songsOf: data => data.topSong, artistsOf: data => data.topSinger },
];

// 旧宿主只会走这两个入口，不能绕过归属确认直接使用旧 Key。
const upgrade = () => host.t("Update Oh MyGO Music to connect your QQ Music report");

export async function statistics() {
  throw new Error(upgrade());
}

export async function listeningFootprint() {
  return { title: host.t("Listening Footprint"), sections: [{ empty: upgrade() }] };
}

function savedReportKey(owner) {
  let value;
  try {
    value = host.credentials.get(CREDENTIAL_KEY);
  } catch {
    return { code: "store" };
  }
  if (!value) return { code: "missing" };
  try {
    const saved = JSON.parse(value);
    if (owner && saved?.owner === owner && typeof saved.key === "string" && KEY_FORMAT.test(saved.key)) return { key: saved.key };
  } catch {
    // 旧版脚本写入的是裸 Key，不能据此推断归属。
  }
  return { code: "unconfirmed" };
}

// 退出时即使系统凭据库不可用，旧确认也不能在同号重登或回到访客后复活。
export function invalidateListeningBinding() {
  if (host.storage.get(GENERATION) !== undefined) host.storage.remove(GENERATION);
}

function binding(currentOwner, create) {
  let generation = host.storage.get(GENERATION);
  if (typeof generation !== "string" || !/^[0-9a-f]{64}$/.test(generation)) {
    if (!create) return "";
    generation = host.crypto.randomHex();
    // 普通存储只放随机代际标记，不放 Key、Key 摘要或账号。
    host.storage.set(GENERATION, generation);
  }
  return currentOwner() + ":" + generation;
}

function chinaDate(now) {
  const local = new Date(now + CHINA_OFFSET_MS);
  return { year: local.getUTCFullYear(), month: local.getUTCMonth(), day: local.getUTCDate(), weekday: local.getUTCDay() };
}

// 北京时间某天 0 点对应的 Unix 秒；dayDelta 用于回退到本周一。
function chinaMidnightSeconds(date, dayDelta = 0) {
  return Math.floor((Date.UTC(date.year, date.month, date.day + dayDelta) - CHINA_OFFSET_MS) / 1000);
}

// startTime 官方只认秒：日报为目标日 0 点，周报为目标周周一 0 点；月报忽略该参数。
function reportStart(timeKey, now) {
  if (timeKey === "m") return undefined;
  const today = chinaDate(now);
  if (timeKey === "d") return chinaMidnightSeconds(today);
  // getUTCDay 周日为 0；回退 (weekday + 6) % 7 天即本周一。
  return chinaMidnightSeconds(today, -((today.weekday + 6) % 7));
}

async function reportRequest(spec, key, signal) {
  const params = { timeKey: spec.key, deviceList: [1, 2, 3] };
  const startTime = reportStart(spec.key, Date.now());
  if (startTime !== undefined) params.startTime = startTime;
  const response = await fetch(REPORT_URL, {
    method: "POST",
    signal,
    redirect: "error",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ params, comm: { skill_version: SKILL_VERSION } }),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) return { code: "rejected" };
    return { code: response.status === 429 ? "limited" : "network" };
  }
  let body;
  try {
    body = await response.json();
  } catch {
    return { code: "malformed" };
  }
  // 官方成功回包不带 ret/sub_ret，只有出现非 0 的数值才算失败；缺省和 null 按 0 处理。
  const codeOf = value => {
    if (value === undefined || value === null || value === "") return 0;
    if (Number.isInteger(value)) return value;
    if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
    return NaN;
  };
  const codes = [codeOf(body?.ret), codeOf(body.sub_ret)];
  if (codes.some(code => !Number.isFinite(code))) return { code: "malformed" };
  if (codes.includes(429)) return { code: "limited" };
  if (codes.includes(401) || codes.includes(403)) return { code: "rejected" };
  if (codes.some(code => code !== 0)) return { code: "business" };
  // 明确的 null 和空对象是合法空报告，不能把任意成功 JSON 当成验证通过。
  // 其余时间维度官方返回 null；缺失时至少要求出现一个维度键，避免把 {} 当成验证通过。
  const data = body[spec.data];
  if (data == null) return ["dayData", "weekData", "monthData"].some(field => field in body) ? { data: {} } : { code: "malformed" };
  // 歌名也可能以 qmk- 开头，只拦截本次请求的完整密钥回显。
  if (!data || typeof data !== "object" || Array.isArray(data) || JSON.stringify(data).includes(key)) return { code: "malformed" };
  const fields = spec.key === "m" ? ["topSong", "topSinger", "preferHour", "consDays"]
    : ["songListen", "singerListen", "listenTime", "activeHour"];
  if (Object.keys(data).length && !fields.some(field => field in data)) return { code: "malformed" };
  for (const [rows, name] of [[spec.songsOf(data), "songName"], [spec.artistsOf(data), "singerName"]]) {
    if (rows == null) continue;
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== "object" || Array.isArray(row) ||
        typeof row[name] !== "string" || !row[name].trim() ||
        (row.sum != null && !validNumber(row.sum)))) return { code: "malformed" };
  }
  for (const detail of [data.preferHour, data.consDays]) {
    if (detail != null && (typeof detail !== "object" || Array.isArray(detail))) return { code: "malformed" };
  }
  for (const value of [data.listenTime, data.activeHour, data.preferHour?.preferHour, data.consDays?.conDays]) {
    if (value != null && !validNumber(value)) return { code: "malformed" };
  }
  const hour = data.activeHour ?? data.preferHour?.preferHour;
  if (hour != null && (!Number.isInteger(Number(hour)) || Number(hour) > 23)) return { code: "malformed" };
  return { data };
}

const periods = ["today", "week", "month"];

// 候选 Key 仅用于本次请求。宿主确认页面仍然有效后才会提交，插件不保存候选值。
export async function listeningReport({ period, key, signal } = {}, currentOwner) {
  const spec = footprints[periods.indexOf(period)];
  if (!spec) return { code: "malformed" };
  try {
    if (key !== undefined && (typeof key !== "string" || key.length > 2400 || !KEY_FORMAT.test(key))) return { code: "format" };
    const owner = binding(currentOwner, key !== undefined);
    if (key === undefined) {
      const saved = savedReportKey(owner);
      if (saved.code) return saved;
      key = saved.key;
    }
    if (typeof key !== "string" || key.length > 2400 || !KEY_FORMAT.test(key)) return { code: "format" };
    const { data, code } = await reportRequest(spec, key, signal);
    if (binding(currentOwner, false) !== owner) return { code: "changed" };
    if (code) return { code };
    return { owner, statistics: reportStatistics(period, spec, data), footprint: reportFootprint(spec, data) };
  } catch {
    // fetch 异常、URL、响应体均不得进入脚本日志或宿主错误。
    return { code: "network" };
  }
}

function durationText(seconds) {
  const zh = typeof host.language === "function" && host.language() === "zh-CN";
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return zh ? `${total} 秒` : `${total} sec`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return zh ? `${minutes} 分钟` : `${minutes} min`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (zh) return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

function hourText(hour) {
  return typeof host.language === "function" && host.language() === "zh-CN" ? `${hour} 点` : `${String(hour).padStart(2, "0")}:00`;
}

function daysText(days) {
  return typeof host.language === "function" && host.language() === "zh-CN" ? `${days} 天` : `${days} days`;
}

// 官方歌曲条目的 sum 是播放次数；歌手条目的 sum 是听歌秒数。
function reportTracks(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    const id = String(row?.songMid || "");
    const name = String(row?.songName || "");
    if (!MID_FORMAT.test(id) || !name) return null;
    const artistId = String(row?.singerMid || "");
    const artistName = String(row?.singerName || "");
    return {
      id, name,
      artists: artistName ? [{ id: artistId, name: artistName }] : [],
      album: { id: "", name: "", imageUrl: "" },
      duration: 0,
      playCount: Math.max(0, Number(row?.sum) || 0),
      url: `https://y.qq.com/n/ryqq/songDetail/${id}`,
    };
  }).filter(Boolean);
}

// 歌手条目复用插件已有的 artist 页，点进去看这个歌手的歌曲和专辑。
// 官方歌手条目的 sum 是听歌秒数，不是播放次数。
function reportArtists(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    const id = String(row?.singerMid || "");
    const name = String(row?.singerName || "");
    if (!MID_FORMAT.test(id) || !name) return null;
    const seconds = reportNumber(row?.sum);
    return {
      title: name,
      subtitle: Number.isFinite(seconds) && seconds > 0 ? durationText(seconds) : "",
      imageUrl: `https://y.gtimg.cn/music/photo_new/T001R300x300M000${id}.jpg`,
      page: `artist:${id}`,
    };
  }).filter(Boolean);
}

function validNumber(value) {
  return (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
    Number.isFinite(Number(value)) && Number(value) >= 0;
}

function reportNumber(value) {
  // 缺字段和 0 是两回事：这里的数值 0 有效，缺省不能被 Number(null) 变成 0。
  return validNumber(value) ? Number(value) : NaN;
}

// 统计协议只交原始数值；周报的 listenTime 是日均秒，必须放进 dailyAverageMs，
// 不能当成本周总时长。缺失的周期和字段直接省略，不编造零值。
function reportStatistics(selected, spec, data) {
  const stats = { schema: 1, periods, period: selected };
  const seconds = reportNumber(data.listenTime);
  if (Number.isFinite(seconds) && seconds >= 0) {
    if (selected === "today") stats.totalMs = Math.round(seconds * 1000);
    // 官方周报只给本周日均秒，字段名必须如实反映。
    else if (selected === "week") stats.dailyAverageMs = Math.round(seconds * 1000);
  }
  const hour = reportNumber(selected === "month" ? data.preferHour?.preferHour : data.activeHour);
  if (Number.isInteger(hour) && hour >= 0 && hour <= 23) stats.peakHour = hour;
  if (selected === "month") {
    const streak = reportNumber(data.consDays?.conDays);
    if (Number.isInteger(streak) && streak > 0) stats.longestStreakDays = streak;
  }

  const songs = spec.songsOf(data) || [];
  const topSongs = songs.filter(row => row?.songName).slice(0, 20).map(row => {
    const item = { name: String(row.songName) };
    const songId = String(row?.songMid || "");
    if (MID_FORMAT.test(songId)) item.id = songId;
    const plays = reportNumber(row.sum);
    if (Number.isFinite(plays) && plays > 0) item.plays = plays;
    return item;
  });
  if (topSongs.length) stats.topSongs = topSongs;

  const artists = spec.artistsOf(data) || [];
  const topArtists = artists.filter(row => row?.singerName).slice(0, 20).map(row => {
    const item = { name: String(row.singerName) };
    const id = String(row?.singerMid || "");
    if (MID_FORMAT.test(id)) item.id = id;
    // 官方歌手页的同一张头像，缺失时让宿主退回首字头像。
    if (MID_FORMAT.test(id)) item.cover = `https://y.gtimg.cn/music/photo_new/T001R300x300M000${id}.jpg`;
    const played = reportNumber(row.sum);
    // 歌手条目的 sum 是听歌秒数，不是播放次数。
    if (Number.isFinite(played) && played >= 0) item.ms = Math.round(played * 1000);
    return item;
  });
  if (topArtists.length) stats.topArtists = topArtists;
  return stats;
}

function footprintStats(footprint, data) {
  if (footprint.key === "d") {
    const seconds = reportNumber(data.listenTime);
    if (!Number.isFinite(seconds) || seconds < 0) return [];
    const hour = reportNumber(data.activeHour);
    return [{
      // 日报的 listenTime 是当天总秒数，不是均值。
      label: host.t("Today's listening"),
      value: durationText(seconds),
      hint: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? `${host.t("Active hour")} ${hourText(hour)}` : "",
    }];
  }
  if (footprint.key === "w") {
    const seconds = reportNumber(data.listenTime);
    if (!Number.isFinite(seconds) || seconds < 0) return [];
    // 官方周报的 listenTime 是本周日均秒数；标签必须明示“日均”，不能当周总量。
    return [{ label: host.t("Weekly daily average"), value: durationText(seconds) }];
  }
  // 月报没有可靠的总时长，不填“本月收听”；只展示官方给出的最爱时段和连续天数。
  const stats = [];
  const hour = reportNumber(data.preferHour?.preferHour);
  if (Number.isInteger(hour) && hour >= 0 && hour <= 23) stats.push({ label: host.t("Favorite hour"), value: hourText(hour) });
  const streak = reportNumber(data.consDays?.conDays);
  if (Number.isInteger(streak) && streak > 0) stats.push({ label: host.t("Listening streak"), value: daysText(streak) });
  return stats;
}

function reportFootprint(footprint, data) {
  const title = host.t("Listening Footprint");
  const filters = footprints.map(item => ({ title: host.t(item.name), page: `listen:${item.key}`, active: item.key === footprint.key }));
  const sections = [{ filters }];
  const stats = footprintStats(footprint, data);
  if (stats.length) sections.push({ stats });
  const artists = reportArtists(footprint.artistsOf(data));
  if (artists.length) sections.push({ title: host.t(footprint.artists), links: artists, columns: 4 });
  const tracks = reportTracks(footprint.songsOf(data));
  if (tracks.length) sections.push({ title: host.t(footprint.songs), tracks });
  if (sections.length === 1) sections.push({ empty: host.t("No listening data for this period") });
  return { title, sections };
}
