function localTimestamp(date) {
  const pad = (value, size = 2) => String(value).padStart(size, "0");
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function verifiedSnapshotVersion(version) {
  return ["5.3.2", "5.3.3", "5.4.0", "5.4.1"].includes(version);
}

function savedRosters(snapshot) {
  return [["followers", "Followers · 关注我的人（粉丝）"], ["following", "Following · 我关注的人"]].map(([key, label]) => {
    const users = snapshot?.[key], expected = snapshot?.[key + "Expected"];
    const read = Array.isArray(users) ? users.length : null;
    const total = Number.isInteger(expected) && expected >= 0 ? expected : null;
    const lines = read ? users.map(u => "@" + u)
      : [read === null ? "这份记录没有保存此名单。" : total === 0 ? "无（页面显示 0）。" : "没有读到用户名，不能据此判断人数为 0。"];
    return {key, label, read, total, summary: label + "：" + (read === null ? "未保存" : read + " 个已记录") +
      (total === null ? "" : " / 页面显示 " + total), lines};
  });
}

function rosterTextSections(rosters) {
  return rosters.flatMap(r => ["", "【" + r.summary + "】", ...r.lines]);
}

function buildTextExport(snapshot, exportedAt = new Date()) {
  if (!snapshot) throw new Error("尚无扫描结果可导出。");
  if (!verifiedSnapshotVersion(snapshot.version)) snapshot = {
    ...snapshot, partial: true, hasPrevious: false,
    unresolved: [...new Set([...(snapshot.unresolved || []), ...(snapshot.notFollowingBack || [])])],
    notFollowingBack: [], warning: "旧版结果尚未通过新版核验，请中断并清零后重新扫描。"
  };
  const scanDate = new Date(snapshot.at);
  const validScanDate = !Number.isNaN(scanDate.getTime());
  const section = (label, users) => [
    "", `${label}（${users?.length || 0}）`,
    ...(users?.length ? users.map((u) => `@${u}`) : ["无"])
  ];
  const rosters = savedRosters(snapshot);
  const text = [
    "Instagram 差集扫描结果",
    `账号：${snapshot.profile ? '@' + snapshot.profile : '未记录'}`,
    `扫描完成时间（本地，含时区）：${validScanDate ? localTimestamp(scanDate) : '未记录'}`,
    `扫描完成时间（UTC）：${validScanDate ? scanDate.toISOString() : '未记录'}`,
    `导出时间（本地，含时区）：${localTimestamp(exportedAt)}`,
    `导出时间（UTC）：${exportedAt.toISOString()}`,
    `状态：${snapshot.partial ? '部分完成' : '完成（按本次容差及核验规则）'}`,
    `容差：上下各 ${snapshot.countTolerance ?? '未记录'} 个（多读或少读均可继续核验，不代表名单完整）`,
    ...rosters.map(r => r.summary + (r.read !== null && r.total !== null ? "；差额 " + (r.total - r.read) : "")),
    `说明：${snapshot.warning || '无'}`,
    "容差仅影响是否继续补扫；未读取到的账号可能导致漏报，搜索超时不视为未互关。",
    ...rosterTextSections(rosters),
    ...section("已核验未互关", snapshot.notFollowingBack),
    ...section("待确认（不计入未互关）", snapshot.unresolved),
    ...(snapshot.hasPrevious ? section("本次从粉丝中消失", snapshot.unfollowed) : ["", "本次从粉丝中消失：暂无可比较的历史快照"]),
    ""
  ].join("\r\n");
  const profile = (snapshot.profile || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  const stamp = (validScanDate ? scanDate : exportedAt).toISOString().replace(/[:.]/g, "-");
  return { filename: `Instagram-${profile}-${stamp}.txt`, text };
}

if (typeof module !== "undefined") module.exports = { buildTextExport, localTimestamp, savedRosters, rosterTextSections };
