importScripts("report.js");
importScripts("monitor.js");

let resetTask = null;
function reloadAndWait(tabId) {
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      error ? reject(error) : resolve();
    };
    const updated = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    const timer = setTimeout(() => finish(new Error("页面刷新未完成；为避免旧任务写回，请等待加载后重新清零。")), 15000);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.reload(tabId).catch(finish);
  });
}
async function resetAllScans() {
  await chrome.storage.local.set({ scanState: { status: "resetting", message: "正在停止扫描并清零……" } });
  if (chrome.alarms) await watchSerial(disableWatch);
  const tabs = await chrome.tabs.query({ url: "https://www.instagram.com/*" });
  try {
    for (const tab of tabs) {
      let stopped = false;
      try {
        let timer;
        const response = await Promise.race([
          chrome.tabs.sendMessage(tab.id, { type: "STOP_SCAN" }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("停止超时")), 3000); })
        ]).finally(() => clearTimeout(timer));
        stopped = response?.ok === true;
      } catch { /* Old or disconnected scripts must be stopped by navigation. */ }
      if (!stopped) await reloadAndWait(tab.id);
    }
    // Await all content-script writes before removing data. Exported files stay.
    await chrome.storage.local.remove(["latest", "scanCheckpoint", "followingLibrary", "exportState"]);
    await chrome.storage.local.set({ scanState: { status: "idle", message: "已中断并清零。回到自己的个人主页，点击一键检查即可重新扫描。" } });
    return { ok: true };
  } finally {
    for (const tab of tabs) {
      try { await chrome.tabs.sendMessage(tab.id, { type: "RESET_DONE" }); } catch { /* Reloading. */ }
    }
  }
}

async function exportLatestResult() {
  try {
    const { latest } = await chrome.storage.local.get("latest");
    if (!latest) throw new Error("尚无已保存的扫描结果。请等待扫描完成；已有断点不能作为最终名单导出。");
    if (!chrome.downloads?.download) throw new Error("下载权限尚未生效，请在 chrome://extensions 重新加载扩展。");
    const report = buildTextExport(latest);
    await chrome.storage.local.set({ exportState: {
      status: "preparing", at: new Date().toISOString(),
      message: "正在打开 Chrome 保存窗口，请选择 TXT 的保存位置。"
    } });
    const downloadId = await chrome.downloads.download({
      url: `data:text/plain;charset=utf-8,${encodeURIComponent('\uFEFF' + report.text)}`,
      filename: report.filename, saveAs: true, conflictAction: "uniquify"
    });
    const message = "TXT 下载已创建，可在 Chrome 下载列表中查看保存状态。";
    await chrome.storage.local.set({ exportState: {
      status: "started", downloadId, filename: report.filename,
      at: new Date().toISOString(), message
    } });
    return { ok: true, message };
  } catch (error) {
    const message = error.message || String(error);
    await chrome.storage.local.set({ exportState: {
      status: "error", at: new Date().toISOString(), message: `未完成另存为：${message}`
    } });
    return { ok: false, error: message };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "RESET_SCAN") {
    if (!resetTask) resetTask = resetAllScans().catch(async error => {
      await chrome.storage.local.set({ scanState: { status: "error", message: `清零未完成，请重试：${error.message}` } });
      throw error;
    }).finally(() => { resetTask = null; });
    resetTask.then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type !== "EXPORT_TXT") return;
  exportLatestResult().then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});
