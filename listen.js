// QQ 音乐官方听歌报告（QQ Music Skills）：
// 日/周/月各查一次 /me/report，再按宿主足迹页的 stats / links / tracks 版式展示。
// 这里的 API Key 与登录态 musickey 是两套凭据：Key 只从宿主系统凭据库读取
// （host.credentials），读不到时绝不回退到 settings、storage 或 qqmusic.auth.v1。

const REPORT_URL = "https://a.y.qq.com/me/report";
// 宿主凭据库的键名；宿主会按插件 id 再哈希成系统凭据目标，插件之间互不可见。
const CREDENTIAL_KEY = "qqmusicApiKey";
// 官方契约要求每次请求带上当前 skill 版本，取 qqmusic-skills SKILL.md 顶部的 version。
const SKILL_VERSION = "0.0.3";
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

function apiKeyState() {
  // 旧宿主没有凭据通道：明确说不支持，不退回 settings/storage 的明文保存。
  if (!host.credentials || typeof host.credentials.get !== "function") return { state: "unsupported", key: "" };
  let value;
  try {
    value = host.credentials.get(CREDENTIAL_KEY);
  } catch {
    // 系统凭据库不可用时只报告缺失，不尝试任何降级存储。
    return { state: "unavailable", key: "" };
  }
  const key = typeof value === "string" ? value.trim() : "";
  if (!key) return { state: "missing", key: "" };
  // 只认官方 qmk-… 格式；误存的登录 musickey 在本地就被挡下。
  return KEY_FORMAT.test(key) ? { state: "ok", key } : { state: "invalid", key: "" };
}

function keyProblem(state) {
  switch (state) {
    case "invalid":
      return host.t("The QQ Music API Key in the system credential store is not valid; it should start with qmk-");
    case "unsupported":
      return host.t("This app version cannot read the system credential store");
    case "unavailable":
      return host.t("The system credential store is unavailable");
    default:
      return host.t("Add the QQ Music API Key to the system credential store to see your listening footprint (see the README)");
  }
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

// 失败只携带固定类别和自校验过的数字状态码。
// fetch/JSON 的原始 message 可能夹带 URL、请求参数或响应体片段，不能让它们进日志。
function reportFailure(code, status) {
  const error = new Error(code);
  error.reportCode = code;
  if (Number.isInteger(status) && status >= 100 && status <= 599) error.reportStatus = status;
  return error;
}

async function reportRequest(timeKey, key, now = Date.now()) {
  const params = { timeKey };
  const startTime = reportStart(timeKey, now);
  if (startTime !== undefined) params.startTime = startTime;
  const response = await fetch(REPORT_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ params, comm: { skill_version: SKILL_VERSION } }),
  });
  if (!response.ok) {
    // 401/403 说明 Key 被拒；页面据此提示去更新，不显示原始响应或响应体。
    const code = response.status === 401 || response.status === 403 ? "setup" : "http";
    throw reportFailure(code, response.status);
  }
  // JSON 解析异常的 message 可能回显响应体片段（含账号数据），只归为格式错误。
  let body;
  try {
    body = await response.json();
  } catch {
    throw reportFailure("malformed");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw reportFailure("malformed");
  const ret = Number(body.ret ?? 0), sub = Number(body.sub_ret ?? 0);
  if (ret !== 0 || sub !== 0) throw reportFailure("business");
  return body;
}

// 固定类别 + 校验过的 HTTP 状态码；其他异常（Fetch 拒绝、程序错误）统一记为 network。
function reportLogLine(error) {
  const code = error?.reportCode ?? "network";
  const status = error?.reportStatus;
  return `QQ Music listening footprint failed: ${code}${status ? ` (HTTP ${status})` : ""}`;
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

function reportNumber(value) {
  // 缺字段和 0 是两回事：这里的数值 0 有效，缺省不能被 Number(null) 变成 0。
  return value == null || value === "" ? NaN : Number(value);
}

// 统计协议只交原始数值；周报的 listenTime 是日均秒，必须放进 dailyAverageMs，
// 不能当成本周总时长。缺失的周期和字段直接省略，不编造零值。
export async function statistics({ period } = {}) {
  const selected = ["today", "week", "month"].includes(period) ? period : "today";
  const stats = { schema: 1, periods: ["today", "week", "month"], period: selected };
  const apiKey = apiKeyState();
  if (apiKey.state !== "ok") throw new Error(keyProblem(apiKey.state));
  const key = { today: "d", week: "w", month: "m" }[selected];
  const spec = footprints.find(item => item.key === key);
  let report;
  try {
    report = await reportRequest(key, apiKey.key);
  } catch (error) {
    // 与足迹页一致：日志只留固定类别和状态码，页面拿到可读原因。
    console.warn(reportLogLine(error));
    throw new Error(error?.reportCode === "setup"
      ? host.t("QQ Music rejected the API Key; update it in the system credential store")
      : host.t("Listening footprint is unavailable right now"));
  }
  const data = report[spec.data];
  if (data == null) return stats;
  if (typeof data !== "object" || Array.isArray(data)) return stats;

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

export async function listeningFootprint(page, now = Date.now()) {
  const title = host.t("Listening Footprint");
  const spec = page.startsWith("listen:") ? page.slice(7) : "";
  const footprint = footprints.find(item => item.key === spec) || footprints[0];
  const filters = footprints.map(item => ({ title: host.t(item.name), page: `listen:${item.key}`, active: item.key === footprint.key }));
  const sections = [{ filters }];
  const apiKey = apiKeyState();
  if (apiKey.state !== "ok") {
    sections.push({ empty: keyProblem(apiKey.state) });
    return { title, sections };
  }
  let report;
  try {
    report = await reportRequest(footprint.key, apiKey.key, now);
  } catch (error) {
    // 报告不可用不能连带别的 QQ 功能；日志只留固定类别和状态码。
    console.warn(reportLogLine(error));
    sections.push({
      empty: error?.reportCode === "setup"
        ? host.t("QQ Music rejected the API Key; update it in the system credential store")
        : host.t("Listening footprint is unavailable right now"),
    });
    return { title, sections };
  }
  const data = report[footprint.data];
  if (data == null) {
    sections.push({ empty: host.t("No listening data for this period") });
    return { title, sections };
  }
  if (typeof data !== "object" || Array.isArray(data)) {
    sections.push({ empty: host.t("Listening footprint is unavailable right now") });
    return { title, sections };
  }
  const stats = footprintStats(footprint, data);
  if (stats.length) sections.push({ stats });
  const artists = reportArtists(footprint.artistsOf(data));
  if (artists.length) sections.push({ title: host.t(footprint.artists), links: artists, columns: 4 });
  const tracks = reportTracks(footprint.songsOf(data));
  if (tracks.length) sections.push({ title: host.t(footprint.songs), tracks });
  if (sections.length === 1) sections.push({ empty: host.t("No listening data for this period") });
  return { title, sections };
}
