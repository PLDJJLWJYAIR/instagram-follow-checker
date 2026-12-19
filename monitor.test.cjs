const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
const roster = users => ({kind:'list', count:users.length, endCount:users.length, users});
const listen = () => ({addListener() {}});
function worker(initial) {
  const data = {latest:{keep:'scan'}, scanCheckpoint:{keep:'checkpoint'}, followerWatch:initial};
  const alarms = new Map(), tabs = new Map(), notifications = [];
  const chrome = {
    runtime:{getURL:n=>'chrome-extension://mock/'+n,onMessage:listen(),onStartup:listen(),onInstalled:listen()},
    windows:{getAll:async()=>[{id:2,incognito:false,focused:true}]},
    storage:{local:{get:async()=>structuredClone(data),set:async v=>Object.assign(data,structuredClone(v)),remove:async k=>delete data[k]}},
    alarms:{get:async n=>alarms.get(n),create:async(n,a)=>alarms.set(n,a),clear:async n=>alarms.delete(n),onAlarm:listen()},
    tabs:{onRemoved:listen(),onUpdated:listen(),get:async id=>tabs.get(id),create:async t=>{tabs.set(99,t);return {id:99};},
      remove:async id=>tabs.delete(id),sendMessage:async(_id,m)=>m.type==='WATCH_IDENTIFY'?{ok:true,profile:'demo'}:{ok:true,owned:true}},
    notifications:{create:async(id,o)=>notifications.push(o)}
  };
  const ctx=vm.createContext({chrome,console,crypto:require('node:crypto').webcrypto,URL,Date});
  vm.runInContext(source('monitor.js'),ctx);
  const run = code => vm.runInContext(code,ctx);
  return {ctx, data, alarms,tabs,notifications,run, evaluate(s,r) {
    return structuredClone(run('evaluateWatch')(s,r,1000));
  }};
}

test('first exact list establishes baseline; equal/rising counts leave it untouched; drop from a higher observed count triggers comparison', () => {
  const h=worker();
  let s=h.evaluate({},roster(['a','b','c']));
  assert.deepEqual(s.baseline,['a','b','c']); assert.equal(s.event,undefined);
  for(const n of [3,5]) s=h.evaluate(s,{kind:'count', count:n});
  assert.equal(s.seen,5); assert.deepEqual(s.baseline,['a','b','c']);
  s=h.evaluate(s,roster(['a','c','d','e']));
  assert.deepEqual(s.event.names,['b']); assert.deepEqual(s.baseline,['a','c','d','e']);
});
test('incomplete, contradictory, duplicate, and unconfirmed zero evidence never change baseline; retry at the same count', () => {
  const h=worker(), base={baseline:['a','b','c'],seen:3};
  for(const r of [{kind:'list',count:2,users:['a'],endCount:2},{...roster(['a','b']),endCount:3},roster(['a','a']),roster([])]) {
    const s=h.evaluate(base,r); assert.equal(s.pending,true);assert.deepEqual(s.baseline,base.baseline);assert.equal(s.event,undefined);
    assert.deepEqual(h.evaluate(s,roster(['a','c'])).event.names,['b']);
  }
});
test('abnormal churn and credible zero require another matching full read', () => {
  const h=worker(),base={baseline:Array.from({length:14},(_,i)=>'u'+i),seen:14};
  for(const r of [roster(['u1','u3']),{...roster([]),empty:true}]) {
    const first=h.evaluate(base,r);assert.equal(first.event,undefined);assert.deepEqual(first.baseline,base.baseline);
    assert.equal(h.evaluate(first,r).event.names.length,14-r.count);
  }
});
test('enable, worker restart, baseline, drop, one notification, disable and late response: manual scan data stays isolated', async () => {
  const h=worker(); await h.run('watchQueue');
  const ui={url:'chrome-extension://mock/popup.html'};
  h.tabs.set(1,{url:'https://www.instagram.com/demo/',active:true});
  const cmd=(m,s=ui)=>h.run('watchMessage')(m,s);
  await cmd({type:'WATCH_ON',tabId:1});
  assert.equal(h.alarms.get('ig-follower-watch').periodInMinutes,360);
  assert.equal(h.tabs.get(99).active,false); assert.ok(h.alarms.has('ig-follower-watch-timeout'));
  const jobReply=async users=>{
    const id=h.data.followerWatch.job.id;
    const sender={tab:{id:99},frameId:0,url:h.tabs.get(99).url};
    assert.equal((await cmd({type:'WATCH_READY',id},{...sender,tab:{id:1}})).ok,false);
    assert.equal((await cmd({type:'WATCH_READY',id},sender)).ok,true);
    assert.equal((await cmd({type:'WATCH_READY',id},sender)).ok,false);
    await cmd({type:'WATCH_RESULT',id,result:roster(users)},sender);
    assert.equal(h.tabs.has(99),false);
    return [id,sender];
  };
  await jobReply(['a','b','c']); assert.equal(h.notifications.length,0);
  h.alarms.clear(); await h.run('restoreWatch()'); assert.equal(h.alarms.size,1);
  h.data.followerWatch.attempt=0; await h.run('startWatchCheck()');
  const [id,sender]=await jobReply(['a','c']); assert.match(h.notifications[0].message,/@b/);
  await cmd({type:'WATCH_RESULT',id,result:roster(['a','c'])},sender);
  assert.equal(h.notifications.length,1);
  h.data.followerWatch.attempt=0; await h.run('startWatchCheck()');
  const last=h.data.followerWatch.job.id; await cmd({type:'WATCH_OFF'});
  assert.equal((await cmd({type:'WATCH_RESULT',id:last,result:roster([])},sender)).ok,false);
  assert.equal(h.data.followerWatch,undefined); assert.equal(h.alarms.size,0);
  assert.deepEqual(h.data.latest,{keep:'scan'}); assert.deepEqual(h.data.scanCheckpoint,{keep:'checkpoint'});
});
test('restrictions pause scheduled checks, ordinary failures do not notify, and timeout invalidates a job', async () => {
  const h=worker({profile:'demo',baseline:['a'],seen:1}); await h.run('watchQueue');
  await h.run('startWatchCheck()');
  await h.run('finishWatch')(h.data.followerWatch,{kind:'paused',message:'稍后再试'});
  h.data.followerWatch.attempt=0; await h.run('startWatchCheck()');assert.equal(h.tabs.size,0);
  await h.run('startWatchCheck(true)');h.data.followerWatch.job.expires=Date.now()-100;
  await h.run('restoreWatch()'); assert.equal(h.tabs.size,0);assert.equal(h.data.followerWatch.job,null);
  assert.deepEqual(h.data.followerWatch.baseline,['a']);assert.equal(h.notifications.length,0);
});

test('real monitor reader never opens a list on stable/rising counts; only opens followers on decrease', async () => {
  const ctx=vm.createContext({URL,AbortController,console,setTimeout:fn=>{queueMicrotask(fn);return 1},clearTimeout,
    location:{href:'https://www.instagram.com/demo/'},chrome:{runtime:{onMessage:listen()}}});
  const run=code=>vm.runInContext(code,ctx);
  run(source('content-v2.js'));
  run(`var opened=0,dialog=null,n=3;
    monitorIdentity=()=>({profile:'demo',count:n,link:{click(){opened++;dialog={};}}});
    activeDialog=()=>dialog; closeDialog=async()=>{dialog=null;}; checkListAvailable=()=>{};
    scanPass=async(_dialog,set)=>{set.add('a');set.add('b');};`);
  for(const seen of [2,3]) assert.equal((await run(`monitorRead({profile:'demo',seen:${seen}})`)).kind,'count');
  assert.equal(run('opened'),0);
  run('n=2'); const r=await run("monitorRead({profile:'demo',seen:3})"); assert.equal(r.endCount,2);assert.equal(run('opened'),1);
  assert.equal((await run("monitorRead({profile:'someone_else',seen:3})")).kind,'error');
  assert.equal(run('opened'),1);
});

test('identity guard requires own edit action and an exact follower count (not an abbreviated count)', () => {
  const ctx=vm.createContext({URL,location:{href:'https://www.instagram.com/demo/',origin:'https://www.instagram.com'},chrome:{runtime:{onMessage:listen()}}});
  const run=code=>vm.runInContext(code,ctx);
  run(source('content-v2.js'));
  run(`var mine=true,exact=null,display='1.2K followers';
    isVisible=()=>true;
    var link={pathname:'/demo/followers/',get innerText(){return display},getAttribute:()=>null,
      querySelector:()=>exact?{getAttribute:()=>exact}:null};
    var document={querySelector:()=>({querySelectorAll:sel=>sel.includes("accounts/edit")?
      (mine?[{pathname:'/accounts/edit/'}]:[]):[link]})};`);
  assert.throws(()=>run('monitorIdentity()'),/精确粉丝数/);
  run("exact='1,234'");
  assert.equal(run('monitorIdentity().count'),1234);
  run("exact=null; display='562粉丝'");
  assert.equal(run('monitorIdentity().count'),562);
  run('mine=false');assert.throws(()=>run('monitorIdentity()'),/自己的个人主页/);
});
test('blocked notifications retain names in popup storage, and no manual check more often than cooldown', async () => {
  const h=worker({profile:'demo',baseline:['a','b'],seen:2});await h.run('watchQueue');
  await h.run('startWatchCheck(true)');
  h.ctx.chrome.notifications.create=async()=>{throw Error('denied')};
  await h.run('finishWatch')(h.data.followerWatch,roster(['b']));
  assert.deepEqual(h.data.followerWatch.event.names,['a']);
  assert.match(h.data.followerWatch.message,/面板/);
  await assert.rejects(h.run('startWatchCheck(true)'),/不足 5 分钟/);
});
