function archiveUsername(row) {
  const entries = row?.string_list_data;
  if (!Array.isArray(entries) || entries.length !== 1) throw new Error("账号记录格式无法识别。");
  const entry = entries[0];
  const names = [row.title, entry?.value].filter(s => s !== undefined && s !== "");
  if (entry?.href) {
    const url = new URL(entry.href);
    const match = /^\/(?:_u\/)?([a-z0-9._]{1,30})\/?$/i.exec(url.pathname);
    if (!["www.instagram.com", "instagram.com"].includes(url.hostname) || !match) throw new Error("记录不是有效的 Instagram 账号链接。");
    names.push(match[1]);
  }
  if (!names.length || names.some(name => typeof name !== "string" || !/^[a-z0-9._]{1,30}$/i.test(name.trim()))) {
    throw new Error("账号记录缺少有效用户名。");
  }
  const unique = new Set(names.map(name => name.trim().toLowerCase()));
  if (unique.size !== 1) throw new Error("同一记录中的用户名不一致。");
  return [...unique][0];
}

async function compareExportFiles(files) {
  const groups = { following: [], followers: [] };
  for (const file of files) {
    const m = /^(following|followers)(?:_([1-9]\d*))?\.json$/i.exec(file.name);
    if (!m) throw new Error("只选择 following 和 followers 的 JSON 名单，不要选其他文件。");
    groups[m[1].toLowerCase()].push({part: m[2] ? Number(m[2]) : null, file});
  }
  const sets = {};
  for (const [kind, parts] of Object.entries(groups)) {
    if (!parts.length) throw new Error("需要同时选择关注和粉丝名单。");
    parts.sort((a, b) => a.part - b.part);
    if (!(parts.length === 1 && parts[0].part === null) && parts.some((p, i) => p.part !== i + 1)) {
      throw new Error(kind + " 分卷缺失、编号重复或混用了导出文件。");
    }
    sets[kind] = new Set();
    for (const {file} of parts) {
      let data;
      try { data = JSON.parse((await file.text()).replace(/^\uFEFF/, "")); }
      catch { throw new Error("无法读取 " + file.name + "，请选择解压后的 JSON 文件。"); }
      const rows = Array.isArray(data) ? data : data?.["relationships_" + kind];
      if (!Array.isArray(rows)) throw new Error(file.name + " 的名单格式无法识别。");
      for (const row of rows) sets[kind].add(archiveUsername(row));
    }
  }
  return {
    following: sets.following.size, followers: sets.followers.size,
    lists: {followers:[...sets.followers].sort(), following:[...sets.following].sort()},
    difference: [...sets.following].filter(name => !sets.followers.has(name)).sort()
  };
}

function archiveText(result, exportedAt) {
  const helpers = typeof module !== "undefined" ? require("./report.js") : {savedRosters, rosterTextSections};
  const lists = helpers.savedRosters(result.lists);
  return ["Instagram · 本地 JSON 名单", "导出 TXT 时间（UTC）：" + exportedAt.toISOString(),
    "来源：本次选择的 JSON 文件；并非实时扫描，也不代表主动取关。",
    ...lists.map(r => r.summary), ...helpers.rosterTextSections(lists), "",
    "【只出现在关注文件中的账号：" + result.difference.length + "】", ...result.difference.map(u => "@" + u), ""].join("\r\n");
}
if (typeof module !== "undefined") module.exports = { compareExportFiles, archiveText };
if (typeof document !== "undefined") {
  const input = document.getElementById("archive-files");
  const status = document.getElementById("archive-status");
  const output = document.getElementById("archive-result");
  const save = document.getElementById("archive-save");
  let loaded;
  input.addEventListener("change", async () => {
    input.disabled = true;
    loaded = null; save.disabled = true;
    output.textContent = "";
    output.hidden = true;
    status.textContent = "正在本地比较……";
    try {
      loaded = await compareExportFiles(input.files);
      const {following, followers, difference} = loaded;
      save.disabled = false;
      status.textContent = `文件中有 ${following} 个关注、${followers} 个粉丝。只出现在关注名单中：${difference.length} 个。`;
      output.textContent = difference.map(name => "@" + name).join("\n") || "两份文件中没有这样的账号。";
      output.hidden = false;
    } catch (error) { status.textContent = error.message + " 未生成差集。"; }
    finally { input.disabled = false; input.value = ""; }
  });
  save.addEventListener("click", () => {
    if (!loaded) return;
    const now = new Date(), a = document.createElement("a");
    const url = URL.createObjectURL(new Blob(["\ufeff",archiveText(loaded, now)], {type:"text/plain;charset=utf-8"}));
    a.href = url; a.download = "Instagram-JSON-" + now.toISOString().replace(/[:.]/g, "-") + ".txt";
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
}
