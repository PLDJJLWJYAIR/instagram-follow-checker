const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'content-v2.js'), 'utf8');

test('symmetric tolerance accepts plus/minus three, rejects four, unknown totals and missing lists', () => {
  const h = harness();
  for (let gap = -4; gap <= 4; gap++) {
    assert.equal(h.run(`acceptableCount({users: Array.from({length: ${10-gap}}), expected: 10})`), Math.abs(gap) <= 3);
  }
  assert.equal(h.run('acceptableCount({users: [], expected: 3})'), false);
  assert.equal(h.run('acceptableCount({users: [], expected: 0})'), true);
  assert.equal(h.run('acceptableCount({users: ["a"], expected: null})'), false);
});

test('extra one to three followers proceeds without retry but cannot certify negatives or history', async () => {
  for (const excess of [1, 2, 3]) {
    const h = harness();
    h.run(`
      var calls = [], completeness;
      collectList = async kind => {
        calls.push(kind);
        return kind === 'following'
          ? {users: ['mutual', 'candidate'], expected: 3, complete: false}
          : {users: ['mutual', ...Array.from({length: ${excess}}, (_,i) => 'extra'+i)], expected: 1, complete: false};
      };
      searchMembership = async (kind, users, progress, evidence) => {
        if (kind === 'followers') completeness = evidence.complete;
        return {found: [], absent: [], unknown: users};
      };
    `);
    await h.run('runAutomaticScan()');
    assert.deepEqual(Array.from(h.run('calls')), ['following', 'followers']);
    assert.deepEqual(h.delays, []);
    assert.equal(h.run('completeness'), false);
    assert.equal(h.data.scanState.status, 'complete');
    assert.deepEqual(h.data.latest.notFollowingBack, []);
    assert.deepEqual(h.data.latest.unresolved, ['candidate']);
    assert.equal(h.data.latest.followersComplete, false);
    assert.equal(h.data.latest.hasPrevious, false);
    assert.match(h.data.latest.warning, /±3/);
  }
});

test('local checkpoint comparison accepts 563/562 without any online requests or writes', () => {
  const {compareCheckpoint, checkpointText} = require('./checkpoint.js');
  const checkpoint = {profile: 'example', updatedAt: '2026-10-23T12:00:00.000Z',
    following: {users: Array.from({length:431}, (_,i) => 'user'+i), expected:431},
    followers: {users: Array.from({length:563}, (_,i) => 'user'+(i+10)), expected:562}};
  const before = JSON.stringify(checkpoint);
  const result = compareCheckpoint(checkpoint, new Date('2026-10-23T12:01:00.123Z'));
  assert.equal(result.candidates.length, 10);
  assert.equal(result.mutual.length, 421);
  assert.equal(JSON.stringify(checkpoint), before);
  assert.match(checkpointText(result), /【Followers · 关注我的人（粉丝）：563 个已记录 \/ 页面显示 562】\r\n@user10/);
  assert.match(checkpointText(result), /【Following · 我关注的人：431 个已记录 \/ 页面显示 431】\r\n@user0/);
  assert.match(checkpointText(result), /待确认/);
  assert.match(checkpointText(result), /2026-10-23T12:01:00.123Z/);
  const code = fs.readFileSync(path.join(__dirname, 'checkpoint.js'), 'utf8');
  assert.doesNotMatch(code, /fetch\s*\(|XMLHttpRequest|chrome\.tabs|sendMessage|storage\.local\.(set|remove)/);
});

test('local checkpoint comparison normalizes usernames and rejects missing lists', () => {
  const {compareCheckpoint} = require('./checkpoint.js');
  assert.throws(() => compareCheckpoint({profile: 'example'}), /缺少/);
  const checkpoint = {profile:'example', following:{users:[' One ', 'one', 'two'], expected:2}, followers:{users:['ONE'], expected:1}};
  const result = compareCheckpoint(checkpoint);
  assert.deepEqual(result.candidates, ['two']);
  assert.deepEqual(result.mutual, ['one']);
  checkpoint.followers.users = [];
  assert.throws(() => compareCheckpoint(checkpoint), /名单为空/);
});

function exportHarness(initial, download) {
  const data = structuredClone(initial);
  const context = vm.createContext({
    Date, encodeURIComponent,
    importScripts() {},
    buildTextExport: require('./report.js').buildTextExport,
    chrome: {
      downloads: download ? { download } : undefined,
      runtime: { onMessage: { addListener() {} } },
      storage: { local: {
        get: async () => structuredClone(data),
        set: async (values) => Object.assign(data, structuredClone(values))
      } }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), context);
  return { data, run: () => vm.runInContext('exportLatestResult()', context) };
}

test('export without a completed snapshot reports why instead of silently doing nothing', async () => {
  const h = exportHarness({scanCheckpoint: {following: {users: ['a']}}}, () => assert.fail('no download expected'));
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /尚无已保存/);
  assert.equal(h.data.exportState.status, 'error');
});

test('background export starts save-as without any popup and persists feedback', async () => {
  let options;
  const h = exportHarness({latest: {at: '2026-09-16T12:34:56.789Z', profile: 'me', notFollowingBack: ['example']}}, async (value) => { options = value; return 42; });
  assert.equal((await h.run()).ok, true);
  assert.equal(options.saveAs, true);
  assert.match(decodeURIComponent(options.url), /@example/);
  assert.equal(h.data.exportState.downloadId, 42);
});

test('export reports unavailable downloads permission and cancelled saves', async () => {
  const initial = {latest: {at: '2026-09-16T12:34:56.789Z'}};
  const missing = exportHarness(initial);
  assert.match((await missing.run()).error, /下载权限/);
  const cancelled = exportHarness(initial, async () => { throw new Error('User cancelled'); });
  assert.equal((await cancelled.run()).ok, false);
  assert.match(cancelled.data.exportState.message, /User cancelled/);
});

function harness(initial = {}) {
  const data = structuredClone(initial);
  const delays = [];
  let elapsed = 0;
  const context = vm.createContext({
    URL, Date, console, AbortController, clearTimeout,
    elapsed: () => elapsed,
    setTimeout: (fn, ms) => { delays.push(ms); elapsed += ms; queueMicrotask(fn); return 1; },
    location: { href: 'https://www.instagram.com/me/', origin: 'https://www.instagram.com' },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      storage: { local: {
        get: async () => structuredClone(data),
        set: async (values) => Object.assign(data, structuredClone(values)),
        remove: async (keys) => { for (const key of [keys].flat()) delete data[key]; }
      } }
    }
  });
  vm.runInContext(source, context);
  return { data, delays, run: (code) => vm.runInContext(code, context) };
}

test('search timeout stays unknown; delayed exact match stays mutual; empty alone never proves absence', async () => {
  const h = harness();
  await h.run(`
    var input = { value: '' }, tick = 0, observerCallback, queries = {};
    isVisible = () => true;
    MutationObserver = class { constructor(cb) { observerCallback = cb; } observe() {} disconnect() {} };
    var dialog = { isConnected: true, querySelector: () => input, querySelectorAll(selector) {
      if (selector === 'a[href]') {
        tick++;
        if (input.value === 'mutual' && tick >= 10) return [{getAttribute: () => '/mutual/'}];
        return [];
      }
      if (selector === 'span, p, div' && input.value === 'absent') return [{textContent: 'No results found.'}];
      return [];
    }};
    openList = async () => ({ dialog }); closeDialog = async () => {};
    setInputValue = (field, value) => { field.value = value; tick = 0; if (value) { queries[value] = (queries[value] || 0) + 1; observerCallback(); } };
  `);
  const result = await h.run(`searchMembership('followers', ['slow', 'mutual', 'absent'])`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { found: ['mutual'], absent: [], unknown: ['slow', 'absent'] });
  assert.equal(h.run('queries.absent'), 1);
  assert.equal(h.run('queries.absen'), 1);
});

test('resumed scan reads new follows, ignores old follower seed, and excludes stale follows', async () => {
  const h = harness({ scanCheckpoint: { profile: 'me', updatedAt: new Date().toISOString(),
    following: { users: ['stale'], expected: 3 }, followers: { users: ['new'], expected: 1 } } });
  await h.run(`
    var calls = [];
    collectList = async (kind, options) => {
      calls.push({kind, seeds: options.seedUsers});
      const users = kind === 'following' ? ['stale', 'new', 'mutual'] : ['mutual'];
      await options.onCheckpoint(users, users.length);
      return { users, expected: users.length, complete: true };
    };
    searchMembership = async (kind, candidates) => kind === 'followers'
      ? { found: [], absent: candidates, unknown: [] }
      : { found: candidates.filter(u => u === 'new'), absent: ['stale'], unknown: [] };
  `);
  const result = await h.run('scanAll()');
  assert.deepEqual(Array.from(result.notFollowingBack), ['new']);
  assert.equal(h.run('calls.find(c => c.kind === "followers").seeds.length'), 0);
  assert.equal(h.run('calls.find(c => c.kind === "following").seeds.length'), 0);
});

test('30/430 following stops after two rounds, never opens followers, preserves previous result', async () => {
  const previous = {version: '5.3.2', profile: 'me', notFollowingBack: ['saved']};
  const h = harness({latest: previous});
  await h.run(`
    var calls = [];
    collectList = async (kind, options) => {
      calls.push(kind);
      const users = Array.from({length: 30}, (_, i) => 'user' + i);
      await options.onCheckpoint(users, 430);
      return { users, expected: 430, complete: false };
    };
    searchMembership = async (kind, candidates) => ({found: [], absent: [], unknown: candidates});
  `);
  await h.run('runAutomaticScan()');
  assert.deepEqual(Array.from(h.run('calls')), ['following', 'following']);
  assert.deepEqual(h.delays, [5000]);
  assert.deepEqual(h.data.latest, previous);
  assert.ok(h.data.scanCheckpoint);
  assert.equal(h.data.scanState.status, 'error');
  assert.match(h.data.scanState.message, /30\/430/);
});

test('reading does not stop at cached count before traversing the current list', async () => {
  const h = harness();
  await h.run(`
    var passes = 0, container = {scrollTop: 0, scrollHeight: 1000, clientHeight: 500};
    scrollContainer = () => container;
    setScrollTop = (el, top) => { el.scrollTop = top; };
    collectVisible = (_dialog, users) => { passes++; if (passes >= 3) users.add('new'); };
    var users = new Set(['old']);
  `);
  await h.run(`scanPass({}, users, 1, {direction: 1, initialWait: 0, maxSteps: 4, stepRatio: 0.8, delay: 0, stableLimit: 2, endWait: 0})`);
  assert.equal(h.run("users.has('new')"), true);
});

test('gaps of one to three finish without retries but preserve exact counts and history guard', async () => {
  for (const gap of [1, 2, 3]) {
    const h = harness();
    await h.run(`
      var calls = [];
      collectList = async (kind, options) => {
        calls.push(kind);
        const result = {users: ['mutual'], expected: ${1 + gap}, complete: false};
        await options.onCheckpoint(result.users, result.expected);
        return result;
      };
      searchMembership = async () => ({found: [], absent: [], unknown: []});
    `);
    await h.run('runAutomaticScan()');
    assert.equal(h.run('calls.length'), 2);
    assert.deepEqual(h.delays, []);
    assert.equal(h.data.latest.partial, false);
    assert.equal(h.data.latest.followingExpected, 1 + gap);
    assert.equal(h.data.latest.followersComplete, false);
    assert.equal(h.data.latest.hasPrevious, false);
    assert.equal(h.data.scanCheckpoint, undefined);
  }
});

test('one list collection contains only one traversal even outside tolerance', async () => {
  const h = harness();
  await h.run(`
    var passes = 0;
    openList = async () => ({dialog: {}, expected: 416});
    closeDialog = async () => {};
    scanPass = async (_dialog, users) => { passes++; users.add('only_one'); };
  `);
  await h.run("collectList('following')");
  assert.equal(h.run('passes'), 1);
  assert.equal(h.run("acceptableCount({users: [], expected: 2})"), false);
  assert.equal(h.run("acceptableCount({users: ['a'], expected: null})"), false);
  assert.equal(h.run("acceptableCount({users: ['a','b'], expected: 1})"), true);
});

test('TXT includes exact scan/export timestamps, counts, result groups and full lists', () => {
  const { buildTextExport } = require('./report.js');
  const report = buildTextExport({
    version: '5.3.2',
    at: '2026-09-16T13:04:05.123Z', profile: 'me',
    following: ['one', 'two'], followingExpected: 3,
    followers: ['two'], followersExpected: 1,
    notFollowingBack: ['one'], unresolved: ['pending'],
    partial: true, countTolerance: 3, hasPrevious: false,
    warning: '缺口在容差内'
  }, new Date('2026-09-16T13:10:11.456Z'));
  assert.equal(report.filename, 'Instagram-me-2026-09-16T13-04-05-123Z.txt');
  assert.match(report.text, /2026-09-16T13:04:05\.123Z/);
  assert.match(report.text, /2026-09-16T13:10:11\.456Z/);
  assert.match(report.text, /2 个已记录 \/ 页面显示 3；差额 1/);
  assert.match(report.text, /待确认（不计入未互关）（1）\r\n@pending/);
  assert.match(report.text, /【Followers · 关注我的人（粉丝）：1 个已记录 \/ 页面显示 1】\r\n@two\r\n\r\n【Following · 我关注的人：2 个已记录 \/ 页面显示 3】\r\n@one\r\n@two/);
  assert.match(report.text, /暂无可比较的历史快照/);
  assert.doesNotThrow(() => buildTextExport({at: 'invalid'}));
});

test('TXT distinguishes a missing roster, unread names, and a recorded zero without borrowing other names', () => {
  const {buildTextExport} = require('./report.js');
  const partial = {following:['only_following'], followingExpected:1, partial:true};
  for (const [fields, msg] of [
    [{}, '这份记录没有保存此名单。'],
    [{followers:[], followersExpected:571}, '没有读到用户名，不能据此判断人数为 0。'],
    [{followers:[], followersExpected:0}, '无（页面显示 0）。']
  ]) {
    const text = buildTextExport({...partial,...fields}).text;
    const followers = text.match(/【Followers[^】]*】\r\n([^【]+)/)[1].trim();
    assert.equal(followers, msg);
    assert.match(text, /【Following[^】]+】\r\n@only_following/);
  }
});

test('full-name empty but partial keyword finds exact account: preserve mutual relationship', async () => {
  const h = harness();
  await h.run(`
    var input = {value: ''}, callback;
    isVisible = () => true;
    MutationObserver = class { constructor(cb) {callback = cb;} observe() {} disconnect() {} };
    var dialog = {isConnected: true, querySelector: () => input, querySelectorAll(selector) {
      if (selector === 'a[href]' && input.value === 'frien') return [{getAttribute: () => '/friendly_user/'}];
      if (selector === 'span, p, div' && input.value === 'friendly_user') return [{textContent: 'No results found.'}];
      return [];
    }};
    openList = async () => ({dialog}); closeDialog = async () => {};
    setInputValue = (field, value) => {field.value = value; if (value) callback();};
  `);
  const result = await h.run("searchMembership('followers', ['friendly_user'])");
  assert.deepEqual(Array.from(result.found), ['friendly_user']);
  assert.deepEqual(Array.from(result.absent), []);
});

test('partial search never matches a different account with a similar name', async () => {
  const h = harness();
  await h.run(`
    var input = {value: ''};
    isVisible = () => true;
    MutationObserver = class { observe() {} disconnect() {} };
    var dialog = {isConnected: true, querySelector: () => input, querySelectorAll(selector) {
      return selector === 'a[href]' ? [{getAttribute: () => '/friendly_other/'}] : [];
    }};
    openList = async () => ({dialog}); closeDialog = async () => {};
    setInputValue = (field, value) => {field.value = value;};
  `);
  const result = await h.run("searchMembership('followers', ['friendly_user'])");
  assert.deepEqual(Array.from(result.unknown), ['friendly_user']);
});

test('negative results require complete lists and successful positive controls at both ends', async () => {
  for (const mode of ['healthy', 'incomplete', 'failed-after', 'failed-before']) {
    const h = harness();
    await h.run(`
      var checks = 0;
      openList = async () => ({dialog: {querySelector: () => ({})}});
      closeDialog = async () => {};
      queryMembership = async (_dialog, _input, user) => {
        if (user === 'known') {
          checks++;
          return ${JSON.stringify(mode)} === 'failed-before' || (${JSON.stringify(mode)} === 'failed-after' && checks > 1) ? 'empty' : 'found';
        }
        return 'empty';
      };
    `);
    const result = await h.run(`searchMembership('followers', ['not_mutual'], async () => {}, {complete: ${mode !== 'incomplete'}, controls: ['known']})`);
    assert.equal(result.absent.length, mode === 'healthy' ? 1 : 0);
    assert.equal(result.unknown.length, mode === 'healthy' ? 0 : 1);
  }
});

test('hundreds of candidates trigger circuit breaker, not hundreds of negative searches', async () => {
  const h = harness();
  await h.run(`
    collectList = async kind => ({users: Array.from({length: 400}, (_,i) => (kind === 'following' ? 'user' : 'other')+i), expected: 400, complete: true});
    searchMembership = async (_kind, users) => { if (users.length) throw new Error('Must not bulk-search'); return {found: [], absent: [], unknown: []}; };
  `);
  const result = await h.run('scanAll()');
  assert.equal(result.notFollowingBack.length, 0);
  assert.equal(result.unresolved.length, 400);
  assert.match(result.warning, /候选数量异常/);
});

test('three uncertain searches stop remaining search work and preserve candidates as unknown', async () => {
  const h = harness();
  await h.run(`
    var queries = 0;
    openList = async () => ({dialog: {querySelector: () => ({})}}); closeDialog = async () => {};
    queryMembership = async () => { queries++; return 'unknown'; };
  `);
  const result = await h.run("searchMembership('followers', ['alpha','bravo','charlie','delta','echo'])");
  assert.equal(result.unknown.length, 5);
  assert.equal(h.run('queries'), 6);
});

test('stop aborts an active wait and acknowledges only after all scan writes stop', async () => {
  const h = harness();
  await h.run(`
    var begun, signalStarted = new Promise(resolve => {begun = resolve;});
    scanAll = async () => {
      begun();
      await new Promise((resolve, reject) => scanController.signal.addEventListener('abort', () => reject(new Error('cancelled')), {once: true}));
      throw new Error('unreachable');
    };
    var running = runAutomaticScan();
  `);
  await h.run('signalStarted');
  await h.run('stopAutomaticScan()');
  assert.equal(h.run('automaticRunning'), false);
  assert.equal(h.data.latest, undefined);
  assert.equal(h.data.scanState.status, 'running'); // reset coordinator clears this next
  assert.throws(() => h.run('runAutomaticScan()'), /清零/);
});

test('interruptible sleep rejects immediately when reset cancels a run', async () => {
  const context = vm.createContext({URL, Date, AbortController, setTimeout, clearTimeout,
    chrome: {runtime: {onMessage: {addListener() {}}}}});
  vm.runInContext(source, context);
  const result = vm.runInContext(`scanController = new AbortController(); var waiting = sleep(60000); scanController.abort(); waiting`, context);
  await assert.rejects(result, /中断/);
});

test('reset stops all extension tabs before clearing results and preserves downloaded files', async () => {
  const data = {latest: {}, scanCheckpoint: {}, followingLibrary: {}, exportState: {}};
  const events = [];
  let updated;
  const context = vm.createContext({setTimeout, clearTimeout, importScripts() {}, chrome: {
    runtime: {onMessage: {addListener() {}}},
    tabs: {query: async () => [{id: 1}, {id: 2}],
      onUpdated: {addListener: fn => {updated = fn;}, removeListener() {}},
      sendMessage: async (id, msg) => {events.push(msg.type+id); return id === 1 ? {ok: true} : undefined;},
      reload: async id => {events.push('reload'+id); updated(id, {status: 'complete'});}},
    storage: {local: {set: async v => Object.assign(data, v), remove: async keys => {events.push('clear'); for(const key of keys) delete data[key];}}}
  }});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), context);
  assert.equal((await vm.runInContext('resetAllScans()', context)).ok, true);
  assert.ok(events.indexOf('STOP_SCAN1') < events.indexOf('clear'));
  assert.ok(events.indexOf('reload2') < events.indexOf('clear'));
  assert.equal(data.latest, undefined);
  assert.equal(data.scanCheckpoint, undefined);
  assert.equal(data.followingLibrary, undefined);
  assert.equal(data.scanState.status, 'idle');
});

test('old snapshot exports cannot present old false positives as confirmed', () => {
  const { buildTextExport } = require('./report.js');
  const report = buildTextExport({version: '5.2.0', at: new Date().toISOString(), notFollowingBack: ['example'], hasPrevious: true, unfollowed: ['example']});
  assert.match(report.text, /已核验未互关（0）/);
  assert.match(report.text, /待确认（不计入未互关）（1）\r\n@example/);
  assert.match(report.text, /旧版结果尚未通过新版核验/);
  assert.match(report.text, /暂无可比较的历史快照/);
});

test('stop waits for in-flight storage write before acknowledging reset', async () => {
  const h = harness();
  await h.run(`
    var releaseWrite, entered, enteredWrite = new Promise(resolve => {entered = resolve;});
    var baseSet = chrome.storage.local.set;
    chrome.storage.local.set = async value => {
      if (value.scanCheckpoint) {
        entered();
        await new Promise(resolve => {releaseWrite = resolve;});
      }
      await baseSet(value);
    };
    scanAll = async () => {await chrome.storage.local.set({scanCheckpoint: {old: true}}); checkCancelled();};
    var runningWrite = runAutomaticScan();
  `);
  await h.run('enteredWrite');
  let done = false;
  const stopping = h.run('stopAutomaticScan()').then(() => {done = true;});
  await Promise.resolve();
  assert.equal(done, false);
  h.run('releaseWrite()');
  await stopping;
  assert.equal(done, true);
  assert.deepEqual(h.data.scanCheckpoint, {old: true});
  assert.equal(h.data.latest, undefined);
});

test('incomplete followers stop before any relationship search or result write', async () => {
  const h = harness();
  h.run(`
    var calls = [], searches = 0;
    collectList = async kind => {
      calls.push(kind);
      return {users: ['mutual'], expected: kind === 'following' ? 1 : 562, complete: kind === 'following'};
    };
    searchMembership = async () => {searches++; throw new Error('must not search');};
  `);
  await h.run('runAutomaticScan()');
  assert.deepEqual(Array.from(h.run('calls')), ['following', 'followers', 'followers']);
  assert.equal(h.run('searches'), 0);
  assert.equal(h.data.latest, undefined);
  assert.equal(h.data.scanState.status, 'error');
  assert.match(h.data.scanState.message, /粉丝列表加载异常/);
});

test('unknown totals and excessive account counts fail closed', async () => {
  for (const expected of [null, 1]) {
    const h = harness();
    h.run(`collectList = async () => ({users: ['a', 'b', 'c', 'd', 'e'], expected: ${expected}, complete: false});`);
    await assert.rejects(h.run('scanAll()'), /列表加载异常/);
  }
});

function listFixture(h, {label = '为你推荐', empty = false, hidden = false} = {}) {
  h.run(`
    isVisible = el => !el.hidden;
    var marker = {textContent: ${JSON.stringify(label)}, hidden: ${hidden},
      compareDocumentPosition: anchor => anchor.before ? 2 : 4};
    var labels = [marker];
    ${empty ? "labels.unshift({textContent: '所有关注你的用户都会显示在这里哦。'});" : ''}
    var anchors = [
      {before: true, contains: () => false, getAttribute: () => '/mutual/'},
      {before: false, contains: () => false, getAttribute: () => '/suggested/'}
    ];
    var dialog = {isConnected: true, querySelectorAll: selector =>
      selector === 'a[href]' ? anchors : selector.startsWith('h1,') ? labels : []};
    var users = new Set();
  `);
}

test('collector keeps real accounts before recommendation boundary but excludes suggested accounts', () => {
  for (const label of ['为你推荐', 'Suggested for you', '為你推薦']) {
    const h = harness();
    listFixture(h, {label});
    h.run('collectVisible(dialog, users, 1)');
    assert.deepEqual(Array.from(h.run('[...users]')), ['mutual']);
  }
});

test('nonzero total with empty-list fallback aborts before scrolling and excludes all suggestions', async () => {
  const h = harness();
  listFixture(h, {empty: true});
  h.run("scrollContainer = () => {throw new Error('must not scroll');};");
  await assert.rejects(h.run('scanPass(dialog, users, 562, {})'), /列表显示为空/);
  assert.equal(h.run('users.size'), 0);
  // A real zero is allowed, but recommendations still are not relationships.
  await h.run('scanPass(dialog, users, 0, {})');
  assert.equal(h.run('users.size'), 0);
});

test('search does not validate a recommendation as a relationship or as negative evidence', async () => {
  const h = harness();
  listFixture(h);
  h.run(`
    var input = {value: ''};
    MutationObserver = class {observe() {} disconnect() {}};
    setInputValue = (field, value) => {field.value = value;};
  `);
  assert.equal(await h.run("queryMembership(dialog, input, 'suggested', 'suggested')"), 'unknown');
  assert.equal(await h.run("queryMembership(dialog, input, 'mutual', 'mutual')"), 'found');
});

test('hidden recommendation labels do not suppress normal account rows', () => {
  const h = harness();
  listFixture(h, {hidden: true});
  h.run('collectVisible(dialog, users, 2)');
  assert.equal(h.run('users.size'), 2);
});

test('successful second round unlocks followers only after following count is acceptable', async () => {
  const h = harness();
  h.run(`
    var calls = [], rounds = 0;
    collectList = async (kind, options) => {
      calls.push(kind);
      if (kind === 'following') rounds++;
      const users = Array.from({length: kind === 'following' && rounds === 1 ? 2 : 10}, (_, i) => 'u'+i);
      await options.onCheckpoint(users, 10);
      return {users, expected: 10, complete: users.length === 10};
    };
    searchMembership = async () => ({found: [], absent: [], unknown: []});
  `);
  await h.run('runAutomaticScan()');
  assert.deepEqual(Array.from(h.run('calls')), ['following', 'following', 'followers']);
  assert.equal(h.data.scanState.status, 'complete');
  assert.equal(h.data.latest.following.length, 10);
});

function pagingFixture(h) {
  h.run(`
    var box = {scrollHeight: 1100, clientHeight: 500, scrollTop: 0};
    var users = new Set(), moves = [], notices = [], saved = [], dialog = {isConnected: true};
    var options = {delay: 300, stepRatio: .78, maxSteps: 260,
      onWait: n => notices.push(n), onCheckpoint: () => saved.push(users.size)};
    scrollContainer = () => box;
    setScrollTop = (el, top) => { moves.push([elapsed(), top]); el.scrollTop = top; };
    collectVisible = (_dialog, names) => { for(let i=0; i<48; i++) names.add('u'+i); };
  `);
}

test('a late page can grow in height before mounting new rows; no repeated scrolling at the old bottom', async () => {
  const h = harness();
  pagingFixture(h);
  h.run(`
    var firstRows = collectVisible;
    collectVisible = (dialog, names) => {
      firstRows(dialog, names);
      if (elapsed() >= 6000) box.scrollHeight = 2000;
      if (box.scrollTop >= 1400) for (let i=48; i<96; i++) names.add('u'+i);
    };
  `);
  await h.run('scanPass(dialog, users, 96, options)');
  assert.equal(h.run('users.size'), 96);
  assert.ok(h.run('notices.includes(48) && saved.includes(96)'));
  assert.equal(h.run('moves.filter(([ms, top]) => ms < 6000 && top === 600).length'), 1);
});

test('first batch may arrive after opening a dialog with no scroll container', async () => {
  const h = harness();
  pagingFixture(h);
  h.run(`
    scrollContainer = () => elapsed() < 5000 ? null : box;
    collectVisible = (_, names) => {if (elapsed() >= 5000 && box.scrollTop >= 600) names.add('late');};
  `);
  await h.run('scanPass(dialog, users, 1, options)');
  assert.ok(h.run("users.has('late') && elapsed() >= 5000"));
});

test('360/440 that never grows has a bounded passive wait and saves only observed rows', async () => {
  const h = harness();
  pagingFixture(h);
  h.run("collectVisible = (_, names) => {for(let i=0; i<360; i++) names.add('u'+i);};");
  await h.run('scanPass(dialog, users, 440, options)');
  assert.equal(h.run('users.size'), 360);
  assert.ok(h.run('elapsed() >= 12000 && elapsed() < 15000'));
  assert.deepEqual(Array.from(h.run('saved')), [360]);
  assert.equal(h.run('moves.length'), 2);
});

test('an explicit restriction during pagination stops this run without retry or mixing in old follower evidence', async () => {
  const previous = {version: '5.3.2', profile: 'me', notFollowingBack: ['saved']};
  const h = harness({latest: previous, scanCheckpoint: {profile: 'me', followers: {users:['old']}, updatedAt: new Date().toISOString()}});
  pagingFixture(h);
  h.run(`
    var opens = [], closed = 0;
    isVisible = () => true;
    dialog.querySelectorAll = () => elapsed() >= 3000 ? [{textContent: 'Try Again Later'}] : [];
    openList = async kind => { opens.push(kind); return {dialog, expected:440}; };
    closeDialog = async () => { closed++; };
  `);
  await h.run('runAutomaticScan()');
  assert.deepEqual(Array.from(h.run('opens')), ['following']);
  assert.match(h.data.scanState.message, /操作受限/);
  assert.deepEqual(h.data.latest, previous);
  assert.equal(h.data.scanCheckpoint.following.users.length, 48);
  assert.equal(h.data.scanCheckpoint.followers, null);
  assert.ok(!h.delays.includes(5000));
});

const {compareExportFiles, archiveText} = require('./local-files.js');
const file = (name, data) => ({name, text: async () => JSON.stringify(data)});
const row = (user, field = 'value') => ({
  title: field === 'title' ? user : '',
  string_list_data: [{href: 'https://www.instagram.com/_u/' + user + '/', ...(field === 'value' ? {value:user} : {})}]
});
test('file-only difference assembles export parts, deduplicates exact usernames, and respects an empty file', async () => {
  const following = file('following.json', {relationships_following: [row('Mutual','title'), row('one'), row('two')]});
  const result = await compareExportFiles([file('followers_2.json', [row('TWO'), row('other')]), following,
    file('followers_1.json', [row('mutual'), row('OTHER')])]);
  assert.deepEqual(result, {following:3, followers:3, lists:{followers:['mutual','other','two'],following:['mutual','one','two']}, difference:['one']});
  assert.match(archiveText(result, new Date(0)), /【Followers[^】]+】\r\n@mutual\r\n@other\r\n@two\r\n\r\n【Following[^】]+】\r\n@mutual\r\n@one\r\n@two/);
  assert.equal((await compareExportFiles([following, file('followers.json', [])])).difference.length, 3);
});
test('file-only comparison refuses unreadable, missing, incompatible or ambiguous input', async () => {
  const following = file('following.json', {relationships_following:[row('one')]});
  const badRow = row('one'); badRow.string_list_data[0].value = 'other';
  for (const files of [
    [], [following], [following, file('followers_2.json',[])], [following, file('followers_1.json',[]), file('followers_3.json',[])],
    [following, file('followers.json',[badRow])], [following, file('followers.json',{relationships_following:[]})],
    [following, {name:'followers.json',text:async () => '{'}], [following, file('followers.json',[{}])],
    [following, file('followers.json',[]), file('followers_1.json',[])]
  ]) await assert.rejects(compareExportFiles(files));
});
