// Local-only recovery: no tabs, messages, content scripts, fetch or remote URLs.
function compareCheckpoint(checkpoint, comparedAt = new Date()) {
  if (!checkpoint?.profile || !checkpoint.following || !checkpoint.followers) {
    throw new Error('本地断点缺少关注或粉丝名单，无法对比。没有启动任何扫描。');
  }
  const normalize = (list, label) => {
    if (!Array.isArray(list)) throw new Error(`${label}断点格式异常。`);
    const values = list.map(value => {
      if (typeof value !== 'string' || !/^[a-z0-9._]{1,30}$/i.test(value.trim())) {
        throw new Error(`${label}断点含无效用户名，已停止本地计算。`);
      }
      return value.trim().toLowerCase();
    });
    return [...new Set(values)].sort();
  };
  const following = normalize(checkpoint.following.users, '关注');
  const followers = normalize(checkpoint.followers.users, '粉丝');
  if ((!following.length && checkpoint.following.expected !== 0)
    || (!followers.length && checkpoint.followers.expected !== 0)) {
    throw new Error('断点名单为空且没有零人数证据，不能计算差集。没有启动任何扫描。');
  }
  const followerSet = new Set(followers);
  return {
    profile: checkpoint.profile,
    capturedAt: checkpoint.updatedAt || '未记录',
    comparedAt: comparedAt.toISOString(),
    following, followers,
    followingExpected: checkpoint.following.expected ?? null,
    followersExpected: checkpoint.followers.expected ?? null,
    candidates: following.filter(user => !followerSet.has(user)),
    mutual: following.filter(user => followerSet.has(user))
  };
}

function checkpointText(result) {
  const {savedRosters: rosters, rosterTextSections: sections} = typeof module !== 'undefined' ? require('./report.js') : {savedRosters, rosterTextSections};
  const lists = rosters(result);
  const group = (label, users) => [label + `（${users.length}）`, ...users.map(user => '@' + user), ''];
  return [
    'Instagram 本地断点对比（非在线核验）',
    `账号：@${result.profile}`,
    `断点保存时间：${result.capturedAt}`,
    `本地对比时间（UTC）：${result.comparedAt}`,
    ...lists.map(r => r.summary),
    '只使用已保存断点，未向 Instagram 发起扫描或查询。',
    '以下差集仅为待确认：名单可能存在缺失、过时或采集误差，不能据此认定未互关或主动取关。', '',
    ...sections(lists), '',
    ...group('未在已读取粉丝名单中找到（待确认）', result.candidates),
    ...group('两份名单中同时出现', result.mutual)
  ].join('\r\n');
}

if (typeof module !== 'undefined') module.exports = {compareCheckpoint, checkpointText};

if (typeof document !== 'undefined') {
  const status = document.getElementById('status');
  const button = document.getElementById('export');
  let result;
  chrome.storage.local.get(['scanCheckpoint', 'scanState']).then(data => {
    if (['running', 'resetting'].includes(data.scanState?.status)) {
      throw new Error('扫描或清零仍在进行，暂不读取变动中的断点。请等当前任务停止后再打开本页。');
    }
    result = compareCheckpoint(data.scanCheckpoint);
    status.textContent = `本地对比完成 · @${result.profile} · 关注 ${result.following.length}/${result.followingExpected ?? '未知'} · 粉丝 ${result.followers.length}/${result.followersExpected ?? '未知'}。断点时间：${result.capturedAt}`;
    document.getElementById('candidate-title').textContent = `未在已读取粉丝名单中找到：${result.candidates.length} 个（待确认）`;
    document.getElementById('candidates').textContent = result.candidates.map(user => '@' + user).join('\n') || '无';
    document.getElementById('mutual-title').textContent = `两份名单中同时出现：${result.mutual.length} 个`;
    document.getElementById('mutual').textContent = result.mutual.map(user => '@' + user).join('\n') || '无';
    button.disabled = false;
  }).catch(error => {status.textContent = error.message;});

  button.addEventListener('click', async () => {
    if (!result) return;
    const feedback = document.getElementById('feedback');
    const stamp = result.comparedAt.replace(/[:.]/g, '-');
    const profile = String(result.profile).replace(/[^a-z0-9._-]/gi, '_');
    const url = URL.createObjectURL(new Blob(['\ufeff', checkpointText(result)], {type: 'text/plain;charset=utf-8'}));
    button.disabled = true;
    try {
      await chrome.downloads.download({url, filename: `Instagram-local-${profile}-${stamp}.txt`, saveAs: true});
      feedback.textContent = '已创建 TXT 下载，请在 Chrome 下载列表确认保存状态。';
    } catch (error) {feedback.textContent = `未保存：${error.message}`;}
    finally {button.disabled = false; setTimeout(() => URL.revokeObjectURL(url), 60000);}
  });
}
