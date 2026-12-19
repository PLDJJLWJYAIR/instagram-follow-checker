const WATCH_ALARM = "ig-follower-watch";
const WATCH_TIMEOUT = "ig-follower-watch-timeout";
const WATCH_PERIOD = 360;
const WATCH_ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAARElEQVR4nGO4op1CU8QwasGoBfSx4D8OMGrBqAV4LMBlIn4woiwY+pE8MiwgRiOxFmDaQaQuEiwgG41aMGrBqAV0sAAAmz12L7k0/gcAAAAASUVORK5CYII=";
let watchQueue = Promise.resolve();
let watchedTabId;
function watchSerial(fn) {
  const result = watchQueue.then(fn);
  watchQueue = result.catch(() => {});
  return result;
}

async function readWatch() { return (await chrome.storage.local.get("followerWatch")).followerWatch; }
async function putWatch(followerWatch) {
  await chrome.storage.local.set({followerWatch});
  watchedTabId = followerWatch.job ? followerWatch.job.tabId : null;
}
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const needsRoster = (s, n) => !s.baseline || s.pending || (validCount(s.seen) && n < s.seen);

function evaluateWatch(s, r, now) {
  const next = {...s, job: null, checked: now};
  const n = r.count;
  if (r.kind === "paused" || r.kind === "error") {
    next.paused = r.kind === "paused";
    next.message = r.message || "本次无法读取。";
    if (validCount(n)) { next.seen = n; next.pending = needsRoster(s, n); }
    return next;
  }
  if (!validCount(n)) { next.message = "未读到精确人数，未更改基线。"; return next; }
  next.seen = n;
  if (!needsRoster(s, n)) {
    next.message = `粉丝 ${n}，较上次${n === s.seen ? "持平" : "增加"}，未打开名单。`;
    return next;
  }
  const users = r.users;
  if (r.kind !== "list" || !Array.isArray(users) || !users.every(u => typeof u === "string" && /^[a-z0-9._]{1,30}$/.test(u))
      || users.length !== n || new Set(users).size !== n || r.endCount !== n || (!n && r.empty !== true)) {
    next.pending = true;
    next.message = `主页 ${n}，名单未核齐（已读 ${validCount(r.read) ? r.read : users?.length ?? "?"}）。保留原基线，下次再检查，不报名字。`;
    return next;
  }
  const list = [...users].sort();
  const current = new Set(list);
  const missing = (s.baseline || []).filter(u => !current.has(u));
  const suspicious = missing.length && (n === 0 || missing.length > Math.max(5, Math.ceil(s.baseline.length * .2)));
  if (suspicious && JSON.stringify(s.suspect) !== JSON.stringify(list)) {
    next.pending = true; next.suspect = list;
    next.message = "名单变化异常大，保留原基线；需要另一次完整检查得到相同名单才提醒。";
    return next;
  }
  next.baseline = list; next.baselineAt = now; next.pending = false; delete next.suspect;
  if (missing.length) next.event = {at: now, names: missing};
  next.message = !s.baseline ? `已建立 ${n} 个粉丝的基线，不发送通知。`
    : missing.length ? `对比完整名单：有 ${missing.length} 个旧账号不在本次名单中。`
    : "已核对完整名单，上次基线中的账号均在本次名单中。";
  return next;
}

function watchURL(s) { return `https://www.instagram.com/${s.profile}/#igfc-watch=${s.job.id}`; }
async function cleanupWatchTab(s) {
  if (s?.job?.tabId == null) return;
  const id = s.job.tabId;
  try {
    const tab = await chrome.tabs.get(id);
    const ack = await chrome.tabs.sendMessage(id, {type:"WATCH_CANCEL", id:s.job.id}).catch(() => null);
    const url = new URL(tab.pendingUrl || tab.url);
    if (!tab.active && url.origin === "https://www.instagram.com" &&
        (url.href === watchURL(s) || (ack?.owned && [`/${s.profile}/`,`/${s.profile}/followers/`].includes(url.pathname)))) await chrome.tabs.remove(id);
  } catch { /* Already closed or navigated. */ }
}
async function disableWatch() {
  const s = await readWatch();
  await chrome.storage.local.remove("followerWatch");
  watchedTabId = null;
  await chrome.alarms.clear(WATCH_ALARM);
  await chrome.alarms.clear(WATCH_TIMEOUT);
  await cleanupWatchTab(s);
}
async function finishWatch(s, result) {
  const next = evaluateWatch(s, result, Date.now());
  await putWatch(next);
  await chrome.alarms.clear(WATCH_TIMEOUT);
  await cleanupWatchTab(s);
  if (next.event && next.event !== s.event) {
    const names = next.event.names;
    try {
      await chrome.notifications.create("igfc-follower-change", {type:"basic", iconUrl:WATCH_ICON,
        title:"Instagram 粉丝名单有变化",
        message:names.slice(0,3).map(n => "@" + n).join("、") + (names.length > 3 ? ` 等 ${names.length} 个账号` : "") + " 不在本次粉丝名单中。"});
    } catch { next.message += " 桌面通知未发出，可在面板查看。"; await putWatch(next); }
  }
}

async function startWatchCheck(manual = false) {
  const s = await readWatch();
  if (!s || s.job || (s.paused && !manual)) return;
  if (s.attempt && Date.now() - s.attempt < 5 * 60000) {
    if (manual) throw new Error("距上次检查不足 5 分钟，请稍后再试。"); return;
  }
  const {scanState} = await chrome.storage.local.get("scanState");
  if (scanState?.status === "resetting" || (scanState?.status === "running" && Date.now() - Date.parse(scanState.updatedAt || scanState.startedAt) < 15*60000)) {
    s.message = "一键扫描正在进行，本次长期检测已跳过。"; await putWatch(s); return;
  }
  const windows = await chrome.windows.getAll({windowTypes:["normal"]});
  const target = windows.find(w => !w.incognito && w.focused) || windows.find(w => !w.incognito);
  if (!target) return;
  s.attempt = Date.now(); s.paused = false;
  s.job = {id:crypto.randomUUID(), expires:s.attempt + 8*60000};
  s.message = "正在后台读取主页粉丝数……";
  await putWatch(s);
  try {
    await chrome.alarms.create(WATCH_TIMEOUT, {when:s.job.expires});
    const tab = await chrome.tabs.create({windowId:target.id, url:watchURL(s), active:false});
    s.job.tabId = tab.id; await putWatch(s);
  } catch (e) { await finishWatch(s, {kind:"error", message:e.message}); }
}

async function restoreWatch() {
  const s = await readWatch();
  watchedTabId = s?.job?.tabId ?? null;
  if (!s) {
    await chrome.alarms.clear(WATCH_TIMEOUT);
    await chrome.alarms.clear(WATCH_ALARM);
    return;
  }
  if (!await chrome.alarms.get(WATCH_ALARM)) await chrome.alarms.create(WATCH_ALARM, {periodInMinutes:WATCH_PERIOD});
  if (s.job) {
    if (Date.now() >= s.job.expires) await finishWatch(s, {kind:"error", message:"本次检查已超时，原基线未变。"});
    else if (!await chrome.alarms.get(WATCH_TIMEOUT)) await chrome.alarms.create(WATCH_TIMEOUT, {when:s.job.expires});
  }
}

async function watchMessage(m, sender) {
  const s = await readWatch();
  if (m.type === "WATCH_READY" || m.type === "WATCH_RESULT") {
    if (!s?.job || s.job.id !== m.id || sender.tab?.id !== s.job.tabId || sender.frameId !== 0) return {ok:false};
    if (m.type === "WATCH_READY") {
      if (![watchURL(s), watchURL(s).split("#")[0]].includes(sender.url) || s.job.started) return {ok:false};
      s.job.started = true; await putWatch(s);
      return {ok:true, profile:s.profile, needsBase:!s.baseline || !!s.pending, seen:s.seen ?? null};
    }
    if (!s.job.started) return {ok:false};
    await finishWatch(s, m.result); return {ok:true};
  }
  if (sender.url !== chrome.runtime.getURL("popup.html") || sender.tab) return {ok:false};
  if (m.type === "WATCH_OFF") await disableWatch();
  else if (m.type === "WATCH_NOW") await startWatchCheck(true);
  else if (m.type === "WATCH_ON") {
    if (s) throw new Error("长期检测已开启。");
    if ((await chrome.storage.local.get("scanState")).scanState?.status === "resetting") throw new Error("正在清零，请稍后再试。");
    const tab = await chrome.tabs.get(m.tabId);
    if (tab.incognito || !tab.url?.startsWith("https://www.instagram.com/")) throw new Error("请在普通窗口中打开自己的 Instagram 主页。");
    const own = await chrome.tabs.sendMessage(tab.id, {type:"WATCH_IDENTIFY"});
    if (!own?.ok || !/^[a-z0-9._]{1,30}$/.test(own.profile)) throw new Error(own?.error || "无法确认是自己的主页，请刷新后再试。");
    await chrome.alarms.create(WATCH_ALARM, {periodInMinutes:WATCH_PERIOD});
    await putWatch({profile:own.profile, message:"等待建立基线。"});
    await startWatchCheck(true);
  }
  return {ok:true};
}

chrome.runtime.onMessage.addListener((m,sender,reply) => {
  if (!["WATCH_READY","WATCH_RESULT","WATCH_ON","WATCH_OFF","WATCH_NOW"].includes(m?.type)) return;
  watchSerial(() => watchMessage(m,sender)).then(reply, e => reply({ok:false,error:e.message}));
  return true;
});
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === WATCH_ALARM) watchSerial(() => startWatchCheck()).catch(console.error);
  if (a.name === WATCH_TIMEOUT) watchSerial(restoreWatch).catch(console.error);
});
chrome.tabs.onRemoved.addListener(id => {
  if (watchedTabId !== undefined && watchedTabId !== id) return;
  watchSerial(async () => {
    const s = await readWatch();
    if (s?.job?.tabId === id) await finishWatch(s, {kind:"error",message:"后台检查标签页已关闭，保留原基线。"});
  }).catch(console.error);
});
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (watchedTabId !== undefined && watchedTabId !== id) return;
  if (info.status !== "complete" || !tab.url?.startsWith("https://www.instagram.com/")) return;
  watchSerial(async () => {
    const s = await readWatch();
    if (s?.job?.tabId !== id) return;
    if (/^\/(?:accounts\/login|challenge|checkpoint)\b/.test(new URL(tab.url).pathname)) {
      await finishWatch(s, {kind:"paused",message:"页面要求登录或验证，已暂停自动访问。"});
    } else if (!s.job.started && [watchURL(s), watchURL(s).split("#")[0]].includes(tab.url)) {
      await chrome.tabs.sendMessage(id, {type:"WATCH_START",id:s.job.id}).catch(() => {});
    }
  }).catch(console.error);
});
chrome.runtime.onStartup.addListener(() => watchSerial(async () => {
  await restoreWatch();
  const s = await readWatch();
  if (s && Date.now() - (s.attempt || 0) >= WATCH_PERIOD * 60000) await startWatchCheck();
}).catch(console.error));
chrome.runtime.onInstalled.addListener(() => watchSerial(restoreWatch).catch(console.error));
watchSerial(restoreWatch).catch(console.error);
