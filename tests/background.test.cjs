'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../background/service_worker.js'), 'utf8');

function harness(initial = {}) {
  let data = structuredClone(initial);
  const messages = [], alarms = new Map(), listeners = [], calls = [];
  const event = { addListener() {} };
  const chrome = {
    storage: { local: {
      get(keys, callback) {
        const value = Object.fromEntries(keys.filter(k => k in data).map(k => [k, structuredClone(data[k])]));
        if (callback) callback(value);
        return Promise.resolve(value);
      },
      async set(value) { data = { ...data, ...structuredClone(value) }; calls.push(['storage', structuredClone(value)]); },
      async remove(keys) { for (const k of [].concat(keys || [])) delete data[k]; }
    } },
    declarativeNetRequest: { async updateDynamicRules() {} },
    runtime: { onInstalled: event, onStartup: event, onMessage: { addListener(fn) { listeners.push(fn); } },
      async sendMessage(message) { messages.push(message); }, async getPlatformInfo() { return {}; } },
    alarms: { get(name, callback) { callback(alarms.get(name)); }, async create(name, value) { alarms.set(name, value); },
      async clear(name) { alarms.delete(name); return true; }, async clearAll() { alarms.clear(); }, onAlarm: event },
    tabs: { async get(id) { return { id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' }; },
      async update(id, value) { calls.push(['tab.update', id, value]); return { id, ...value }; },
      async reload() {}, async create(value) { calls.push(['tab.create', value]); return { id: 123, ...value }; }, async query() { return []; } },
    windows: { async remove() {}, async update() {} }, scripting: { async executeScript() { throw new Error('Unexpected real injection'); } }
  };
  const context = vm.createContext({ chrome, console, URL, Date, setTimeout: (fn, ms) => ms <= 2000 ? (queueMicrotask(fn), 1) : 1,
    clearTimeout() {}, setInterval() { return 1; }, clearInterval() {}, fetch() { throw new Error('Network disabled in tests'); },
    btoa: s => Buffer.from(s, 'binary').toString('base64'), Uint8Array });
  vm.runInContext(source, context, { filename: path.join(__dirname, '../background/service_worker.js') });
  return { context, chrome, calls, messages, alarms, get data() { return data; },
    run(code) { return vm.runInContext(code, context); },
    async send(request) { return new Promise(resolve => listeners[0](request, {}, resolve)); } };
}
function stubPipeline(h, result = { ok: true, postUrl: 'https://weibo.com/123456/Abc123', dryRun: false }) {
  h.context.testResult = result;
  h.run(`verifyCurrentDocumentTasks = async () => {};
    findOrCreateTab = async () => ({ id: 7 });
    waitForTabLoaded = async () => ({ id: 7, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
    createSilentRunnerWindow = async () => ({ window: { id: 8 }, tab: { id: 7 } });
    executeInTabDirect = async (id, func) => {
      if (func === directWriteCellToDoc) { chrome.runtime.sendMessage({ action: 'TEST_WRITE' }); return { ok: true }; }
      if (func === directPostToWeiboPlatform || func === directPostPollToWeiboHome) return testResult;
      if (func === directRecoverPublishedWeiboUrl) { chrome.runtime.sendMessage({ action: 'TEST_RECOVERY' }); return { ok: true, postUrl: 'https://weibo.com/123456/Old123' }; }
      return { ok: true };
    };`);
}
const task = { id: 'parsed_1', account: 'Mock账号', content: 'Mock正文', row: 2, docId: 'slot_1',
  docUrl: 'https://docs.qq.com/sheet/MOCK', targetCell: 'E2', targetSheetId: 'mock_sheet' };

test('清空账本串行保留全部待回写和待核对证据', async () => {
  const retained = Array.from({ length: 650 }, (_, i) => ({ id: `r${i}`, mode: '真实发布', postUrl: `https://weibo.com/detail/${i}`, writeBackOk: false }));
  const h = harness({ publishLedger: [{ id: 'pending', mode: '真实发布', submittedWithoutReceipt: true }, retained[0]], __unwrittenReceipts__: retained });
  const response = await h.send({ action: 'CLEAR_PUBLISH_LEDGER' });
  assert.equal(response.ok, true);
  assert.equal(h.data.publishLedger.length, 0);
  assert.equal(h.data.__unwrittenReceipts__.length, 651);
  assert.equal(new Set(h.data.__unwrittenReceipts__.map(item => item.id)).size, 651);
});

test('清空与后台新增回执并发时不丢失新记录', async () => {
  const h = harness({ publishLedger: [], __unwrittenReceipts__: [] });
  const add = h.run(`withScheduleMutation(async () => {
    const { publishLedger = [] } = await chrome.storage.local.get(['publishLedger']);
    await chrome.storage.local.set({ publishLedger: [{ id: 'new', mode: '真实发布', postUrl: 'https://weibo.com/detail/MOCK', writeBackOk: false }, ...publishLedger] });
  })`);
  const clear = h.send({ action: 'CLEAR_PUBLISH_LEDGER' });
  await Promise.all([add, clear]);
  assert.ok([...h.data.publishLedger, ...h.data.__unwrittenReceipts__].some(item => item.id === 'new'));
});

test('STOP只请求取消，不提前释放流水线排他锁', async () => {
  const h = harness();
  h.run('state.isRunning = true; activeJob = { aborted: false };');
  await h.send({ action: 'STOP_PIPELINE' });
  assert.equal(h.run('state.isRunning'), true);
  assert.equal(h.run('activeJob.aborted'), true);
  await assert.rejects(h.run('startPipeline({})'), /正在执行/);
});
test('演练不回写真实云文档，也不生成真实已发布计数', async () => {
  const h = harness(); stubPipeline(h, { ok: true, postUrl: 'https://weibo.com/detail/mock_dryrun_123', dryRun: true });
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: true, selectedTasks: [task] })})`);
  assert.equal(h.messages.some(m => m.action === 'TEST_WRITE'), false);
  assert.equal(summary.published, 0); assert.equal(summary.rehearsed, 1);
  const completed = h.messages.find(m => m.action === 'TASK_ITEM_COMPLETED').payload;
  assert.equal(completed.dryRun, true); assert.equal(completed.writeBackOk, false); assert.equal(completed.docId, 'slot_1');
});
test('真实发布前复核失败时不会调用发布函数', async () => {
  const h = harness();
  h.run('var actualPreflight = verifyCurrentDocumentTasks');
  stubPipeline(h);
  h.run(`verifyCurrentDocumentTasks = actualPreflight;
    executeInTabDirect = async (_id, fn) => {
      if (fn === directExtractDocTasks) return { ok: true, tasks: [] };
      if (fn === directPostToWeiboPlatform) { chrome.runtime.sendMessage({ action: 'TEST_POST' }); return { ok: true }; }
      return { ok: true };
    };`);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /重新扫描/);
  assert.equal(h.messages.some(m => m.action === 'TEST_POST'), false);
});

test('旧定时任务复核所得快照会随发布回执保存', async () => {
  const scheduled = { ...task, id: 'sched_mock', fromSchedule: true };
  const h = harness({ scheduledTasks: [scheduled] });
  stubPipeline(h);
  h.run(`verifyCurrentDocumentTasks = async (_tab, items) => {
    items[0].task.writeSnapshot = { account: 'Mock账号', content: 'Mock正文', accountCol: 0 };
  };`);
  await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [scheduled] })})`);
  assert.equal(h.data.scheduledTasks[0].writeSnapshot.content, 'Mock正文');
});

test('拦截重复发博时不得释放上一次仍有效的锁', async () => {
  const key = 'post::Mock账号::Mock正文';
  const h = harness({ __publishClaims__: { [key]: Date.now() } });
  stubPipeline(h);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /已拦截重复发博/);
  assert.equal(typeof h.data.__publishClaims__[key], 'number');
});
test('已关闭的发博标签页会重开后继续发布', async () => {
  const h = harness();
  stubPipeline(h);
  let opens = 0;
  h.chrome.tabs.create = async (value) => {
    opens += 1;
    h.calls.push(['tab.create', value]);
    return { id: opens === 1 ? 1004325714 : 77, ...value };
  };
  h.chrome.tabs.get = async (id) => {
    if (id === 1004325714) throw new Error('No tab with id: 1004325714');
    return { id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' };
  };
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(opens, 2);
});

test('注入发博脚本前标签页意外关闭会重开标签页并继续发布', async () => {
  const h = harness();
  stubPipeline(h);
  let postInjects = 0;
  h.run(`const origExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        globalThis.__postAttempt = (globalThis.__postAttempt || 0) + 1;
        if (globalThis.__postAttempt === 1) {
          throw new Error('标签页 [1004338706] 已关闭或不存在，无法继续注入');
        }
        return { ok: true, postUrl: 'https://weibo.com/123456/ReopenedOk' };
      }
      return origExec(id, fn, args, ...rest);
    };`);
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(summary.writtenBack, 1);
  postInjects = await h.run('globalThis.__postAttempt');
  assert.equal(postInjects, 2);
});
test('明确未提交的失败会释放内容锁，允许立刻重试同一文案', async () => {
  const h = harness();
  stubPipeline(h, { ok: false, submitted: false, error: '未找到目标账号' });
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /未找到目标账号/);
  assert.deepEqual(h.data.__publishClaims__ || {}, {});
  stubPipeline(h);
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
});
test('注入前持久化群发成员，中断后重启及锁过期仍阻断定时重发', async () => {
  const scheduled = [task, { ...task, id: 'sched_mock_2', fromSchedule: true, account: 'Mock账号二', row: 3, targetCell: 'E3' }];
  scheduled[0] = { ...scheduled[0], id: 'sched_mock_1', fromSchedule: true };
  const h = harness({ scheduledTasks: scheduled }); stubPipeline(h);
  h.run(`executeInTabDirect = async (_id, fn) => {
    if (fn === directPostToWeiboPlatform) {
      const saved = await chrome.storage.local.get(['publishLedger']);
      if (saved.publishLedger.length !== 2 || !saved.publishLedger.every(x => x.submittedWithoutReceipt)) throw new Error('落盘时序错误');
      throw new Error('Mock中断');
    }
    return { ok: true };
  };`);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: scheduled })})`), /Mock中断/);
  const restarted = harness({ ...h.data, __publishClaims__: {} }); stubPipeline(restarted);
  for (const item of scheduled) {
    await assert.rejects(restarted.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [item] })})`), /缺少回执/);
  }
  assert.equal(restarted.data.publishLedger.filter(x => x.submittedWithoutReceipt).length, 2);
});

test('缺少发布按钮明确未提交并撤销待确认记录', async () => {
  const h = harness();
  assert.match(h.run('directPostToWeiboPlatform.toString()'), /submitted:\s*false,\s*error:\s*"未在发稿页定位到【保存并发布】提交按钮"/);
  stubPipeline(h, { ok: false, submitted: false, error: '未在发稿页定位到【保存并发布】提交按钮' });
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /未在发稿页定位/);
  assert.equal(h.data.publishLedger.length, 0);
  assert.equal(h.data.__unwrittenReceipts__.length, 0);
});

test('待确认账号正文换文档行且锁过期仍阻止重发', async () => {
  const pending = { id: 'pending', submittedWithoutReceipt: true, resolvedAccount: task.account, fullContent: task.content,
    docUrl: task.docUrl, targetCell: task.targetCell };
  const h = harness({ publishLedger: [pending], __publishClaims__: {} }); stubPipeline(h);
  const moved = { ...task, docUrl: 'https://docs.qq.com/sheet/OTHER', targetCell: 'E99', row: 99, content: ` ${task.content} ` };
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [moved] })})`), /缺少回执/);
  assert.equal(h.data.publishLedger.length, 1);
});

test('成功回执升级待确认记录，且不遗留待确认副本', async () => {
  const h = harness(); stubPipeline(h);
  await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(h.data.publishLedger.length, 1);
  assert.equal(h.data.publishLedger[0].postUrl, 'https://weibo.com/123456/Abc123');
  assert.equal(h.data.publishLedger.some(x => x.submittedWithoutReceipt), false);
  assert.equal(h.data.__unwrittenReceipts__.some(x => x.submittedWithoutReceipt), false);
});

test('已明确未提交的失败不得恢复其他博文链接并伪报成功', async () => {
  const h = harness(); stubPipeline(h, { ok: false, submitted: false, error: '未找到目标账号' });
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /未找到目标账号/);
  assert.equal(h.messages.some(m => m.action === 'TEST_RECOVERY'), false);
});
test('真实发布缺回执必须失败，不制造mock链接', async () => {
  const h = harness(); stubPipeline(h, { ok: true, dryRun: false });
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /回执|链接/);
  assert.equal(h.data.publishLedger.length, 1);
  assert.equal(h.data.publishLedger[0].submittedWithoutReceipt, true);
  assert.equal(h.data.publishLedger[0].postUrl, '');
});
test('发布已成功但写回异常仍保留回执与完成状态，防止重发', async () => {
  const h = harness({ scheduledTasks: [{ ...task, id: 'sched_1', status: 'firing' }] }); stubPipeline(h);
  h.run(`const originalExecute = executeInTabDirect; executeInTabDirect = async (id, fn, ...rest) => {
    if (fn === directWriteCellToDoc) throw new Error('Mock写回故障'); return originalExecute(id, fn, ...rest);
  };`);
  await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [{ ...task, id: 'sched_1', fromSchedule: true }] })})`);
  const saved = h.data.scheduledTasks[0];
  assert.equal(saved.status, 'done'); assert.equal(saved.postUrl, 'https://weibo.com/123456/Abc123');
  assert.match(saved.writeBackError, /Mock写回故障/); assert.equal(h.data.publishLedger.length, 1);
});
test('投票仅装配不算真实发布，并保留每个草稿页', async () => {
  const h = harness(); stubPipeline(h, { ok: true, preparedOnly: true, dryRun: false });
  const pollTask = { ...task, poll: { title: 'Mock?', options: ['A', 'B'] } };
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [pollTask, { ...pollTask, row: 3 }] })})`);
  assert.equal(summary.published, 0); assert.equal(summary.prepared, 2);
  assert.equal(h.messages.some(m => m.action === 'TEST_WRITE'), false);
  assert.ok(h.calls.some(c => c[0] === 'tab.create'), '下一条任务使用新页面避免覆盖待人工发送草稿');
});
test('解析生成的无云文档任务允许立即执行并按fromSchedule追踪', async () => {
  const h = harness({ scheduledTasks: [{ id: 'parsed_1', status: 'pending', account: 'Mock账号', content: 'Mock正文', targetCell: '-', dryRun: true }] });
  h.run(`startPipeline = async config => { chrome.runtime.sendMessage({ action: 'TEST_START', payload: config }); return {}; };`);
  await h.run(`handleFireScheduleNow('parsed_1')`);
  await new Promise(resolve => setImmediate(resolve));
  const config = h.messages.find(m => m.action === 'TEST_START').payload;
  assert.equal(config.selectedTasks[0].fromSchedule, true);
  assert.notEqual(h.data.scheduledTasks[0].status, 'firing');
});
test('已完成任务不能再次立即发布', async () => {
  const h = harness({ scheduledTasks: [{ ...task, id: 'sched_done', status: 'done' }] });
  h.run('startPipeline = async () => ({});');
  await assert.rejects(h.run(`handleFireScheduleNow('sched_done')`), /完成|发布中|不可/);
});
test('批量中途失败不能把已完成任务覆盖为error', async () => {
  const h = harness({ scheduledTasks: [{ ...task, id: 'sched_1', status: 'pending' }, { ...task, id: 'sched_2', status: 'pending' }] });
  h.run(`startPipeline = async () => { const { scheduledTasks } = await chrome.storage.local.get(['scheduledTasks']);
    scheduledTasks[0].status = 'done'; scheduledTasks[0].postUrl = 'https://weibo.com/123456/Abc123';
    await chrome.storage.local.set({ scheduledTasks }); throw new Error('第二条失败'); };`);
  await h.run(`handleBatchFireSchedule(['sched_1', 'sched_2'])`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.data.scheduledTasks[0].status, 'done'); assert.equal(h.data.scheduledTasks[1].status, 'error');
});

test('批次前序任务异常中断时，尚未执行的后续任务不被写入前序报错', async () => {
  const h = harness({
    scheduledTasks: [
      { ...task, id: 'sched_a', account: '新浪热点', status: 'pending' },
      { ...task, id: 'sched_b', account: '瑞峰财经', row: 4, targetCell: 'H4', status: 'pending' },
    ],
  });
  h.run(`startPipeline = async (cfg) => {
    cfg.__startedScheduleIds?.add('sched_a');
    throw new Error('批次内账号 [新浪热点(第3行)] 已提交但未取到有效博文回执链接');
  };`);
  await h.run(`handleBatchFireSchedule(['sched_a', 'sched_b'])`);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.data.scheduledTasks[0].error, /新浪热点/);
  assert.match(h.data.scheduledTasks[1].error, /尚未执行/);
  assert.doesNotMatch(h.data.scheduledTasks[1].error, /新浪热点/);
});
test('编辑定时任务先落盘再触发，账号允许清空', async () => {
  const h = harness({ scheduledTasks: [{ ...task, id: 'sched_1', status: 'error', fireAtTimestamp: Date.now() + 999999 }] });
  h.run(`sweepAndRunDueSchedules = async () => { const { scheduledTasks } = await chrome.storage.local.get(['scheduledTasks']);
    chrome.runtime.sendMessage({ action: 'TEST_SWEEP', payload: scheduledTasks[0] }); };`);
  const ts = Date.now() - 1000;
  await h.run(`handleUpdateScheduleTask('sched_1', { account: '', fireAtTimestamp: ${ts} })`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.data.scheduledTasks[0].account, '');
  const observed = h.messages.find(m => m.action === 'TEST_SWEEP').payload;
  assert.equal(observed.fireAtTimestamp, ts); assert.equal(observed.status, 'pending');
});
test('编辑发布中的任务被拒绝，非法排程时间被拒绝', async () => {
  const h = harness({ scheduledTasks: [{ ...task, id: 'sched_1', status: 'firing' }] });
  await assert.rejects(h.run(`handleUpdateScheduleTask('sched_1', { content: '改写' })`), /发布中|执行中/);
  await assert.rejects(h.run(`handleAddScheduleTasks([{ content: 'Mock', fireAtTimestamp: NaN }])`), /时间/);
});
test('并发加入定时任务不丢失，重复ID被拒绝', async () => {
  const h = harness();
  await h.run(`Promise.all([handleAddScheduleTasks([{id:'a',content:'Mock A',fireAtTimestamp:Date.now()+999999}]),
    handleAddScheduleTasks([{id:'b',content:'Mock B',fireAtTimestamp:Date.now()+999999}])])`);
  assert.equal(h.data.scheduledTasks.length, 2);
  await assert.rejects(h.run(`handleAddScheduleTasks([{id:'a',content:'重复Mock',fireAtTimestamp:Date.now()+999999}])`), /重复/);
});
test('到期扫描不提前执行未来任务，逐条尊重各自演练模式', async () => {
  const now = Date.now();
  const h = harness({ scheduledTasks: [
    { ...task, id: 'future', status: 'pending', fireAtTimestamp: now + 4000 },
    { ...task, id: 'due-dry', status: 'pending', dryRun: true, fireAtTimestamp: now - 1000 },
    { ...task, id: 'due-live', status: 'pending', dryRun: false, fireAtTimestamp: now - 1000 }
  ] });
  h.run(`startPipeline = async config => { chrome.runtime.sendMessage({action:'TEST_START',payload:config}); };`);
  await h.run('sweepAndRunDueSchedules()');
  const config = h.messages.find(m => m.action === 'TEST_START').payload;
  assert.equal(config.selectedTasks.length, 2); assert.equal(config.useTaskDryRun, true);
});

test('切换演练模式只更新pending，保留完成历史与运行中任务', async () => {
  const h = harness({ scheduledTasks: [
    { id: 'pending', status: 'pending', dryRun: true },
    { id: 'done', status: 'done', dryRun: true },
    { id: 'firing', status: 'firing', dryRun: true }
  ] });
  const response = await h.send({ action: 'SET_DRY_RUN_MODE', dryRun: false });
  assert.equal(response.ok, true); assert.equal(h.data.dryRun, false);
  assert.deepEqual(h.data.scheduledTasks.map(t => t.dryRun), [false, true, true]);
});
test('并发立即发布自动排队（方案A），不抢占前序任务且防重复入队', async () => {
  const h = harness({ scheduledTasks: [{ ...task, id: 'a', status: 'pending' }, { ...task, id: 'b', status: 'pending' }] });
  h.run('startPipeline = () => new Promise(() => {});');
  const firstRes = await h.run(`handleFireScheduleNow('a')`);
  assert.equal(firstRes.deferred, false);
  const secondRes = await h.run(`handleFireScheduleNow('b')`);
  assert.equal(secondRes.deferred, true);
  assert.equal(secondRes.queuePosition, 1);
  assert.equal(h.data.scheduledTasks[1].status, 'pending');
  assert.equal(h.data.scheduledTasks[1].queuedImmediate, true);
  await assert.rejects(h.run(`handleFireScheduleNow('b')`), /已在排队队列中/);
});
test('执行中任务不允许被单条删除、批量删除或清空', async () => {
  const h = harness({ scheduledTasks: [{ ...task, id: 'running', status: 'firing' }] });
  await assert.rejects(h.run(`handleCancelScheduleTask('running')`), /发布中/);
  await assert.rejects(h.run(`handleBatchCancelSchedule(['running'])`), /发布中/);
  await assert.rejects(h.run('handleClearAllSchedule()'), /发布中/);
  assert.equal(h.data.scheduledTasks.length, 1);
});
test('清空队列只移除任务闹钟，保留心跳和无关闹钟', async () => {
  const h = harness({ scheduledTasks: [{ id: 'cancel', status: 'pending' }] });
  h.alarms.set('cancel', {}); h.alarms.set('unrelated', {});
  await h.run('handleClearAllSchedule()');
  assert.equal(h.alarms.has('cancel'), false); assert.equal(h.alarms.has('unrelated'), true);
  assert.equal(h.alarms.has('__schedule_heartbeat__'), true);
});
test('扫描全部失败不能伪报为没有待发任务', async () => {
  const h = harness();
  h.run(`findOrCreateTab = async () => ({id:7}); waitForTabLoaded = async () => ({});
    executeInTabDirect = async () => ({ok:false,error:'Mock表格运行时未加载'});`);
  await assert.rejects(h.run(`scanDocTasks({docUrl:'https://docs.qq.com/sheet/MOCK'})`), /所有文档扫描失败/);
});
test('配图部分下载失败阻断漏图发布', async () => {
  const h = harness(); stubPipeline(h);
  h.run(`downloadImagesViaDocTab = async () => [{dataUrl:'data:image/png;base64,AA=='}];`);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [{ ...task, imgUrls: ['https://mock.invalid/1.png','https://mock.invalid/2.png'] }] })})`), /配图提取不完整/);
  assert.equal(h.data.publishLedger?.length || 0, 0);
});
test('文档页只下到部分配图时按原链接补齐后再发布', async () => {
  const h = harness(); stubPipeline(h);
  h.run(`downloadImagesViaDocTab = async (_id, _doc, urls) => [{ url: urls[0], dataUrl: 'data:image/png;base64,QQ==', mime: 'image/png' }];
    fetchImageAsBase64 = async (url) => ({ url, dataUrl: 'data:image/jpeg;base64,/9j/QQ==', mime: 'image/jpeg' });`);
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [{ ...task, imgUrls: ['https://mock.invalid/1.png','https://mock.invalid/2.jpg'] }] })})`);
  assert.equal(summary.published, 1);
});
test('停止发生在准备阶段时不得再提交本条任务', async () => {
  const h = harness(); stubPipeline(h);
  h.run(`downloadImagesViaDocTab = async () => { activeJob.aborted = true; return [{dataUrl:'data:image/png;base64,AA=='}]; };`);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [{ ...task, imgUrls: ['https://mock.invalid/1.png'] }] })})`), /手动取消/);
  assert.equal(h.data.publishLedger?.length || 0, 0);
});
test('停止发生在发布锁认领期间时仍应阻断本条提交', async () => {
  const h = harness(); stubPipeline(h);
  h.run(`claimPublishTaskLock = async () => { activeJob.aborted = true; return true; };`);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun:false, selectedTasks:[task] })})`), /手动取消/);
  assert.equal(h.data.publishLedger?.length || 0, 0);
});
test('已保存回执的文档行重试仅补写，不重新调用发布函数', async () => {
  const h = harness({ publishLedger: [{ mode:'真实发布', docUrl:task.docUrl, targetCell:task.targetCell,
    targetSheetId:task.targetSheetId, resolvedAccount:task.account, fullContent:task.content,
    postUrl:'https://weibo.com/123456/Abc123', writeBackOk:false }] });
  stubPipeline(h);
  h.run(`const runBefore = executeInTabDirect; executeInTabDirect = async (id, fn, ...rest) => {
    if (fn === directPostToWeiboPlatform) throw new Error('禁止再次发布'); return runBefore(id, fn, ...rest); };`);
  const result = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(result.writtenBack, 1);
});
test('注入超时且未发现提交标记时仍保留待核对与防重证据', async () => {
  const h = harness(); stubPipeline(h);
  h.run(`executeInTabDirect = async (_id, fn) => {
    if (fn === directPostToWeiboPlatform) throw new Error('页面脚本执行超时 (120秒)');
    if (fn === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (fn === directCopyPublishPageResult || fn === directRecoverPublishedWeiboUrl) return { ok: false };
    return { submitted: false };
  };`);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`));
  assert.equal(h.data.publishLedger.length, 1);
  assert.equal(h.data.publishLedger[0].submittedWithoutReceipt, true);
  assert.ok(Object.keys(h.data.__publishClaims__).length);
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /缺少回执/);
});

test('补写旧回执沿用账本编号并清除该回执待补写状态', async () => {
  const receipt = { id: 'old_receipt', mode: '真实发布', docUrl: task.docUrl, targetCell: task.targetCell,
    targetSheetId: task.targetSheetId, resolvedAccount: task.account, fullContent: task.content,
    postUrl: 'https://weibo.com/123456/Abc123', writeBackOk: false };
  const h = harness({ publishLedger: [receipt], __unwrittenReceipts__: [receipt] });
  stubPipeline(h);
  const result = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(result.writtenBack, 1);
  assert.equal(h.data.publishLedger.length, 1);
  assert.equal(h.data.publishLedger[0].id, receipt.id);
  assert.equal(h.data.publishLedger[0].writeBackOk, true);
  assert.equal(h.data.__unwrittenReceipts__.length, 0);
});

test('恢复无编号旧回执不得删除其他文档或子表的无编号证据', async () => {
  const receipt = { mode: '真实发布', docUrl: task.docUrl, targetCell: task.targetCell,
    targetSheetId: task.targetSheetId, resolvedAccount: task.account, fullContent: task.content,
    postUrl: 'https://weibo.com/123456/Abc123', writeBackOk: false };
  const otherDoc = { ...receipt, docUrl: 'https://docs.qq.com/sheet/OTHER' };
  const otherSheet = { ...receipt, targetSheetId: 'other_sheet' };
  const h = harness({ publishLedger: [receipt, otherDoc, otherSheet], __unwrittenReceipts__: [receipt, otherDoc, otherSheet] });
  stubPipeline(h);
  await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(h.data.publishLedger.length, 3);
  assert.equal(h.data.__unwrittenReceipts__.length, 2);
  for (const other of [otherDoc, otherSheet]) {
    assert.ok(h.data.publishLedger.some(item => item.docUrl === other.docUrl && item.targetSheetId === other.targetSheetId && !item.writeBackOk));
    assert.ok(h.data.__unwrittenReceipts__.some(item => item.docUrl === other.docUrl && item.targetSheetId === other.targetSheetId));
  }
});

test('新增排程裁剪完成历史时保留全部待核对与待补写记录', async () => {
  const now = Date.now();
  const done = Array.from({ length: 301 }, (_, i) => ({ id: `done_${i}`, status: 'done',
    completedAt: now, fireAtTimestamp: now - i, writeBackOk: true }));
  const unresolved = { id: 'unresolved', status: 'done', submittedWithoutReceipt: true, fireAtTimestamp: now - 1000 };
  const unwritten = { id: 'unwritten', status: 'done', postUrl: 'https://weibo.com/123/Old', writeBackOk: false, fireAtTimestamp: now - 1001 };
  const h = harness({ scheduledTasks: [...done, unresolved, unwritten] });
  await h.run(`handleAddScheduleTasks([{ id: 'new', content: 'Mock', fireAtTimestamp: ${now + 60000} }])`);
  assert.ok(h.data.scheduledTasks.some(item => item.id === unresolved.id));
  assert.ok(h.data.scheduledTasks.some(item => item.id === unwritten.id));
  assert.equal(h.data.scheduledTasks.length, 303);
});

test('缺失firingAt的旧僵死任务可被识别，不永久卡在发布中', async () => {
  const h = harness({ scheduledTasks: [{ id:'stale', status:'firing' }] });
  await h.run('sweepAndRunDueSchedules()');
  assert.equal(h.data.scheduledTasks[0].status, 'error');
});
test('复用文档标签页必须匹配完整路径，不能把ABC2当成ABC', async () => {
  const h = harness();
  h.chrome.tabs.query = async () => [{id:99, url:'https://docs.qq.com/sheet/ABC2',status:'complete'}];
  const tab = await h.run(`findOrCreateTab('https://docs.qq.com/sheet/ABC', 'https://docs.qq.com/sheet/ABC?tab=one')`);
  assert.equal(tab.id, 123);
});
test('页面返回错误回执URL时不允许写回或记为已发布', async () => {
  const h = harness(); stubPipeline(h, {ok:true, postUrl:'https://example.invalid/old'});
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /有效博文回执/);
  assert.equal(h.messages.some(m => m.action === 'TEST_WRITE'), false);
});

test('清空账本后通过隔离回执集合阻止真实重发并仅补写', async () => {
  const h = harness({
    publishLedger: [],
    __unwrittenReceipts__: [{
      mode: '真实发布',
      docUrl: task.docUrl,
      targetCell: task.targetCell,
      targetSheetId: task.targetSheetId,
      resolvedAccount: task.account,
      fullContent: task.content,
      postUrl: 'https://weibo.com/123456/Abc123',
      writeBackOk: false,
    }],
  });
  stubPipeline(h);
  h.run(`const runBefore = executeInTabDirect; executeInTabDirect = async (id, fn, ...rest) => {
    if (fn === directPostToWeiboPlatform) throw new Error('禁止再次发布'); return runBefore(id, fn, ...rest); };`);
  const result = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(result.writtenBack, 1);
  assert.equal(h.data.__unwrittenReceipts__.length, 0);
});

test('预检探测到登录跳页时直接弹出登录提示且不调用发博函数', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`executeInTabDirect = async (id, fn) => {
    if (fn === directCheckWeiboPlatformReady) return { ok: false, needLogin: true, error: '发稿中台当前未登录' };
    if (fn === directPostToWeiboPlatform) throw new Error('禁止进入发博函数');
    return { ok: true };
  };`);
  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`),
    /发稿中台当前未登录/
  );
  assert.equal(h.data.publishLedger?.length || 0, 0);
});

test('点击发布后返回空结果但sessionStorage确认已提交时，留在结果页复制链接并写回', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`const runBefore = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directCheckWeiboPlatformReady) return { ok: true, ready: true };
      if (fn === directPostToWeiboPlatform) throw new Error('页面执行函数返回了空结果 (undefined/null)');
      if (fn === directCopyPublishPageResult) return { ok: true, postUrl: 'https://weibo.com/123456/ResultCopy123', source: 'publish_model' };
      if (typeof fn === 'function' && fn !== directWriteCellToDoc && fn !== directRecoverPublishedWeiboUrl) {
        return { submitted: true };
      }
      return runBefore(id, fn, args, ...rest);
    };`);
  const result = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(result.published, 1);
  assert.equal(result.writtenBack, 1);
  assert.equal(h.messages.some(m => m.action === 'TEST_WRITE'), true);
  assert.equal(h.messages.some(m => m.action === 'TEST_RECOVERY'), false);
});

test('实盘发博遇页面刷新返回空结果且确认未提交时，等待就绪后自动重试一次并成功', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`let postCalls = 0;
    const runBefore = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directCheckWeiboPlatformReady) return { ok: true, ready: true };
      if (fn === directPostToWeiboPlatform) {
        postCalls += 1;
        if (postCalls === 1) {
          throw new Error('页面执行函数返回了空结果 (undefined/null)，发稿中台页面可能处于刷新跳转或未挂载态 [当前URL: https://ai-publish-platform.weibo.com/#/post?t=mock, 状态: loading, 休眠: false]');
        }
        return { ok: true, postUrl: 'https://weibo.com/123456/RetryOk123' };
      }
      if (typeof fn === 'function' && fn !== directWriteCellToDoc && fn !== directCopyPublishPageResult && fn !== directRecoverPublishedWeiboUrl) {
        return { submitted: false };
      }
      return runBefore(id, fn, args, ...rest);
    };`);
  const result = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(result.published, 1);
  assert.equal(result.writtenBack, 1);
});

test('钉钉文档可解析checkpoint子表、asl富文本、真实行号与相对路径配图', async () => {
  const h = harness();
  const workbook = {
    sheetsMeta: [
      { id: 'sheet_media', title: '媒介排期' },
      { id: 'sheet_copy', title: '运营文案' },
    ],
    content: {
      sheet_media: {
        rows: [
          [0, 0, [[0, { value: '账号' }], [1, { value: '文案' }], [2, { value: '链接' }]]],
        ],
      },
      sheet_copy: {
        rows: [
          [0, 0, [[0, { value: '平台' }], [1, { value: '账号' }], [2, { value: '文案' }], [3, { value: '素材' }], [4, { value: '时间' }], [5, { value: '链接' }]]],
          [2, 0, [
            [0, { value: '微博' }],
            [1, { value: 'Mock测试号A' }],
            [2, { value: { type: 'asl', data: [['p', {}, '这是第一条', ['span', {}, '钉钉正文']]] } }],
            [3, { value: { type: 'asl', data: [['img', { src: '/core/api/resources/img/mock1.png' }]] } }],
            [4, { value: 0.736111111111111 }],
          ]],
          [4, 0, [
            [2, { value: '延续账号的第二条' }],
            [3, { value: { type: 'image', url: '//alidocs.dingtalk.com/core/api/resources/img/mock2.jpg' } }],
            [5, { value: 'https://weibo.com/123/AlreadyDone' }],
          ]],
          [6, 0, [
            [2, { value: '第三条待发正文' }],
            [3, { value: { type: 'image', url: 'https://alidocs.dingtalk.com/core/api/resources/img/mock3.png' } }],
          ]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  const res = await h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)})`);
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'DingTalk');
  assert.equal(res.sheetName, '运营文案');
  assert.equal(res.tasks.length, 2);
  assert.equal(res.tasks[0].row, 3);
  assert.equal(res.tasks[0].account, 'Mock测试号A');
  assert.equal(res.tasks[0].content, '这是第一条钉钉正文');
  assert.equal(res.tasks[0].time, '17:40:00');
  assert.equal(res.tasks[0].targetCell, 'F3');
  assert.deepEqual([...res.tasks[0].imgUrls], ['https://alidocs.dingtalk.com/core/api/resources/img/mock1.png']);
  assert.equal(res.tasks[1].row, 7);
  assert.equal(res.tasks[1].account, 'Mock测试号A');
  assert.equal(res.tasks[1].time, '17:40:00');
  assert.equal(res.tasks[1].targetCell, 'F7');
  assert.deepEqual([...res.tasks[1].imgUrls], ['https://alidocs.dingtalk.com/core/api/resources/img/mock3.png']);
});

test('钉钉文档时间列支持时间区间且合并单元格向下继承', async () => {
  const h = harness();
  const workbook = {
    sheetsMeta: [{ id: 's_range', title: '运营文案' }],
    content: {
      s_range: {
        rows: [
          [0, 0, [[0, { value: '发布时间' }], [1, { value: '账号名称' }], [2, { value: '文案' }], [3, { value: '链接' }]]],
          [1, 0, [[0, { value: '15:00-15:15' }], [1, { value: '冲浪新知' }], [2, { value: '钉钉文案一' }]]],
          [2, 0, [[1, { value: '数码头条' }], [2, { value: '钉钉文案二' }]]],
          [3, 0, [[0, { value: '15:30-15:45' }], [1, { value: '满贯人生' }], [2, { value: '钉钉文案三' }]]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  const res = await h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)})`);
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'DingTalk');
  assert.deepEqual(Array.from(res.tasks, (t) => t.time), ['15:00-15:15', '15:00-15:15', '15:30-15:45']);
});

test('钉钉文档扫描与反链接回写走allFrames接口读取与回读校验', async () => {
  const h = harness();
  const workbookBefore = {
    sheetsMeta: [{ id: 's1', title: '运营文案' }],
    content: {
      s1: {
        rows: [
          [0, 0, [[0, { value: '账号' }], [1, { value: '正文' }], [2, { value: '链接' }]]],
          [1, 0, [[0, { value: 'Mock测试号' }], [1, { value: '钉钉回写测试正文' }]]],
        ],
      },
    },
  };
  const workbookAfter = {
    sheetsMeta: [{ id: 's1', title: '运营文案' }],
    content: {
      s1: {
        rows: [
          [0, 0, [[0, { value: '账号' }], [1, { value: '正文' }], [2, { value: '链接' }]]],
          [1, 0, [[0, { value: 'Mock测试号' }], [1, { value: '钉钉回写测试正文' }], [2, { value: 'https://weibo.com/999/MockPost' }]]],
        ],
      },
    },
  };
  h.run(`
    chrome.tabs.query = async () => [{ id: 88, url: 'https://alidocs.dingtalk.com/i/nodes/MOCKNODE', status: 'complete' }];
    chrome.tabs.get = async (id) => ({ id, url: 'https://alidocs.dingtalk.com/i/nodes/MOCKNODE', status: 'complete' });
    let wrote = false;
    chrome.scripting.executeScript = async ({ target, args }) => {
      if (args && args.length === 2) {
        wrote = true;
        return [{ result: { ok: true, navigated: true, written: true } }];
      }
      const wb = wrote ? ${JSON.stringify(workbookAfter)} : ${JSON.stringify(workbookBefore)};
      return [{
        result: {
          isSheetFrame: true,
          hasContent: true,
          payload: { data: { documentContent: { checkpoint: { content: JSON.stringify(wb) } } } }
        }
      }];
    };
  `);

  const tasks = await h.run(`scanDocTasks({ docs: [{ id: 'd1', name: '钉钉测试表', url: 'https://alidocs.dingtalk.com/i/nodes/MOCKNODE', linkCol: 'C' }] })`);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].provider, 'DingTalk');
  assert.equal(tasks[0].targetCell, 'C2');

  const writeRes = await h.run(`writeDingTalkCellInTab(88, 'C2', 'https://weibo.com/999/MockPost', 's1')`);
  assert.equal(writeRes.ok, false);
  assert.match(writeRes.error, /阻断写入/);
});

test('钉钉写回不切用户当前页，也不在前台窗口点鼠标', async () => {
  const h = harness();
  h.chrome.debugger = {
    async attach() { h.calls.push(['debugger.attach']); },
    async detach() {},
    async sendCommand(_target, method, params) {
      h.calls.push(['cdp', method, params && params.type]);
    },
  };
  h.chrome.windows.get = async (id) => ({ id, focused: false, type: 'normal' });
  h.chrome.tabs.get = async (id) => ({
    id, windowId: 1, active: false, url: 'https://alidocs.dingtalk.com/i/nodes/MOCK', status: 'complete',
  });
  assert.equal(await h.run('dingTalkPointerAllowed(88)'), true);
  h.chrome.tabs.get = async (id) => ({
    id, windowId: 1, active: true, url: 'https://alidocs.dingtalk.com/i/nodes/MOCK', status: 'complete',
  });
  assert.equal(await h.run('dingTalkPointerAllowed(88)'), false);
  h.chrome.windows.get = async (id) => ({ id, focused: true, type: 'normal' });
  h.chrome.tabs.get = async (id) => ({
    id, windowId: 1, active: false, url: 'https://alidocs.dingtalk.com/i/nodes/MOCK', status: 'complete',
  });
  h.chrome.scripting.executeScript = async () => [{
    result: { isSheetFrame: true, currentAddr: 'A1', formulaValue: '', foundInp: true, focused: true, val: 'C2', activeTag: 'INPUT' },
  }];
  const blocked = await h.run(`writeDingTalkCellInTab(88, 'C2', 'https://weibo.com/999/MockPost', 's1')`);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /名称框未能定位/);
  assert.equal(h.calls.some((c) => c[0] === 'tab.update' && c[2] && c[2].active === true), false);
  assert.equal(h.calls.some((c) => c[0] === 'cdp' && c[1] === 'Input.dispatchMouseEvent'), false);
});

test('钉钉写回不再弹出离屏窗口', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`let docOpens = 0; const origRunner = createSilentRunnerWindow;
    createSilentRunnerWindow = async (url) => {
      if (String(url).includes('alidocs.dingtalk.com')) docOpens += 1;
      return origRunner(url);
    };`);
  const dingTask = { ...task, docUrl: 'https://alidocs.dingtalk.com/i/nodes/MOCKNODE', targetCell: 'C2' };
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [dingTask] })})`);
  assert.equal(summary.published, 1);
  assert.equal(h.run('docOpens'), 0);
  assert.equal(h.messages.some((m) => m.action === 'PIPELINE_LOG' && String(m.payload.detail).includes('不切换当前页面')), true);
});

test('转发任务把原微博链接交给发博函数，不再拦截成不支持', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`var seenRepost = null; const originalExecute = executeInTabDirect;
    executeInTabDirect = async (id, fn, args) => {
      if (fn === directPostToWeiboPlatform) { seenRepost = args[0]; return testResult; }
      return originalExecute(id, fn, args);
    };`);
  const repostTask = {
    ...task,
    content: '转发评论文案',
    repostUrl: 'https://weibo.com/6723451236/Rr20v8BXT',
    commentOriginal: true,
  };
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [repostTask] })})`);
  assert.equal(summary.published, 1);
  assert.equal(h.run('seenRepost.repostUrl'), repostTask.repostUrl);
  assert.equal(h.run('seenRepost.commentOriginal'), true);
  assert.equal(h.run('seenRepost.content'), repostTask.content);
});

test('静默发博窗口不得再使用屏幕外坐标', async () => {
  const h = harness();
  const created = [];
  h.chrome.windows.getCurrent = async () => ({ id: 3, left: 0, top: 0, width: 1280, height: 800, focused: true });
  h.chrome.windows.create = async (opts) => {
    created.push(opts);
    if (opts.left >= 2000 || opts.top >= 2000) {
      throw new Error('Invalid value for bounds. Bounds must be at least 50% within visible screen space.');
    }
    return { id: 9, tabs: [{ id: 44, url: opts.url }] };
  };
  h.chrome.windows.update = async (id, info) => { h.calls.push(['win.update', id, info]); };
  const bounds = await h.run('silentRunnerBounds({ left: 0, top: 0, width: 1280, height: 800 }, 0)');
  assert.ok(bounds.left < 2000 && bounds.top < 2000);
  assert.notEqual(bounds.left, 3600);
  const runner = await h.run(`createSilentRunnerWindow('https://ai-publish-platform.weibo.com/#/post')`);
  assert.equal(created.length, 1);
  assert.equal(created[0].focused, false);
  assert.equal(runner.tab.id, 44);
  assert.ok(h.calls.some((c) => c[0] === 'win.update' && c[1] === 3 && c[2].focused === true));
});

test('可见区域校验失败时改放到当前窗口原点再创建', async () => {
  const h = harness();
  const created = [];
  h.chrome.windows.getCurrent = async () => ({ id: 3, left: 10, top: 20, width: 1400, height: 900 });
  h.chrome.windows.create = async (opts) => {
    created.push(opts);
    if (created.length === 1) {
      throw new Error('Invalid value for bounds. Bounds must be at least 50% within visible screen space.');
    }
    return { id: 9, tabs: [{ id: 45 }] };
  };
  h.chrome.windows.update = async () => {};
  const runner = await h.run(`createSilentRunnerWindow('https://ai-publish-platform.weibo.com/#/post')`);
  assert.equal(created.length, 2);
  assert.equal(created[1].left, 10);
  assert.equal(created[1].top, 20);
  assert.equal(runner.tab.id, 45);
});

test('静默后台标签页发博挂载防降速并在结束后卸载debugger', async () => {
  const h = harness();
  stubPipeline(h);
  const debuggerCalls = [];
  h.chrome.debugger = {
    attach: async (target, version) => debuggerCalls.push(['attach', target.tabId, version]),
    sendCommand: async (target, method, params) => debuggerCalls.push(['cmd', target.tabId, method, params]),
    detach: async (target) => debuggerCalls.push(['detach', target.tabId]),
  };
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: true, silentMode: true, selectedTasks: [task] })})`);
  assert.equal(summary.rehearsed, 1);
  assert.ok(debuggerCalls.some((c) => c[0] === 'attach' && c[1] === 123), '静默发博前应挂载防降速debugger');
  assert.ok(debuggerCalls.some((c) => c[0] === 'cmd' && c[1] === 123 && c[2] === 'Emulation.setFocusEmulationEnabled'), '应发送聚焦模拟保活命令');
  assert.ok(debuggerCalls.some((c) => c[0] === 'detach' && c[1] === 123), '静默发博结束后应卸载debugger');
});

test('executeInTabDirect脚本执行挂起超时时立即报错退出不永久卡死', async () => {
  const h = harness();
  h.chrome.scripting.executeScript = () => new Promise(() => {});
  await assert.rejects(
    h.run(`executeInTabDirect(1, () => ({ ok: true }), [], 'MAIN', '', false, null, 30)`),
    /超时/
  );
});

test('无流水线运行时的近期孤儿firing任务可立即自愈为error', async () => {
  const h = harness({ scheduledTasks: [{ id: 'orphan_recent', status: 'firing', firingAt: Date.now() - 5000 }] });
  await h.run('sweepAndRunDueSchedules()');
  assert.equal(h.data.scheduledTasks[0].status, 'error');
  assert.match(h.data.scheduledTasks[0].error, /中断/);
});

test('钉钉文档接口拉取挂起超时时熔断退出不永久卡死', async () => {
  const h = harness();
  let attempts = 0;
  h.chrome.scripting.executeScript = () => {
    attempts += 1;
    return new Promise(() => {});
  };
  await assert.rejects(
    h.run(`fetchDingTalkDocumentPayloadInTab(1, 20)`),
    /钉钉文档接口拉取超时/
  );
  assert.equal(attempts, 15);
});

test('钉钉写回收到超时信号时不连接debugger', async () => {
  const h = harness();
  const calls = [];
  let attachCount = 0;
  h.chrome.tabs.get = async (id) => ({ id, active: false, windowId: 1 });
  h.chrome.windows.get = async () => ({ id: 1, focused: true });
  h.chrome.scripting.executeScript = async () => [{ result: { isSheetFrame: true, currentAddr: 'A1', formulaValue: '', activeSheetTitle: '' } }];
  h.chrome.debugger = {
    attach: async (target) => {
      attachCount += 1;
      calls.push(['attach', target.tabId]);
      if (attachCount === 1) throw new Error('Another debugger is already attached to the tab with id: 9');
    },
    sendCommand: async (target, method) => calls.push(['cmd', target.tabId, method]),
    detach: async (target) => calls.push(['detach', target.tabId]),
  };
  const res = await h.run(`writeDingTalkCellInTab(9, 'H2', 'https://weibo.com/123/Abc', '', { signal: { aborted: true } })`);
  assert.equal(res.ok, false);
  assert.match(res.error, /中止/);
  assert.equal(attachCount, 0);
  assert.equal(calls.length, 0);
});

test('结果页未取到链接时回退微博列表严格核对回执并写回文档', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`const runBefore = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directCheckWeiboPlatformReady) return { ok: true, ready: true };
      if (fn === directPostToWeiboPlatform) return { ok: false, submitted: true, error: '35秒内未捕获到回执微博链接' };
      if (fn === directCopyPublishPageResult) return { ok: false, error: '结果页未找到publish_model' };
      if (fn === directRecoverPublishedWeiboUrl) return { ok: true, postUrl: 'https://weibo.com/123456/WbListHit99', source: '微博列表操作列' };
      return runBefore(id, fn, args, ...rest);
    };`);
  const result = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(result.published, 1);
  assert.equal(result.writtenBack, 1);
  assert.equal(h.messages.some((m) => m.action === 'TEST_WRITE'), true);
});

test('handleRetryWriteBack仅执行文档补写并同步更新scheduledTasks与publishLedger状态', async () => {
  const h = harness({
    scheduledTasks: [
      { id: 'sched_1', docUrl: 'https://docs.qq.com/sheet/mock', targetCell: 'E8', postUrl: 'https://weibo.com/123/RetryOk', writeBackOk: false, writeBackError: '写入超时' },
    ],
    publishLedger: [
      { id: 'led_1', docUrl: 'https://docs.qq.com/sheet/mock', targetCell: 'E8', postUrl: 'https://weibo.com/123/RetryOk', writeBackOk: false, writeBackError: '写入超时' },
    ],
    __unwrittenReceipts__: [
      { docUrl: 'https://docs.qq.com/sheet/mock', targetCell: 'E8', postUrl: 'https://weibo.com/123/RetryOk' },
    ],
  });
  let postCalled = false;
  h.run(`
    findOrCreateTab = async () => ({ id: 77, url: 'https://docs.qq.com/sheet/mock' });
    waitForTabLoaded = async () => {};
    executeInTabDirect = async (_tabId, fn) => {
      if (fn === directPostToWeiboPlatform) throw new Error('补写不得触发发博');
      return { ok: true };
    };
  `);
  const badRes = await h.run(`handleRetryWriteBack({ docUrl: 'https://docs.qq.com/sheet/mock', targetCell: 'E8', postUrl: 'not-a-url' })`);
  assert.equal(badRes.ok, false);

  const okRes = await h.run(`handleRetryWriteBack({ scheduleId: 'sched_1', docUrl: 'https://docs.qq.com/sheet/mock', targetCell: 'E8', postUrl: 'https://weibo.com/123/RetryOk' })`);
  assert.equal(okRes.ok, true);
  assert.equal(postCalled, false);
  assert.equal(h.data.scheduledTasks[0].writeBackOk, true);
  assert.equal(h.data.scheduledTasks[0].writeBackError, '');
  assert.equal(h.data.publishLedger[0].writeBackOk, true);
  assert.equal(h.data.__unwrittenReceipts__.length, 0);
});

test('按账本补写通过scheduleId同步排程且不修改其他子表', async () => {
  const base = { docUrl: 'https://docs.qq.com/sheet/mock', targetCell: 'E8', targetSheetId: 'sheet-a',
    postUrl: 'https://weibo.com/123/RetryLinked', writeBackOk: false };
  const h = harness({ scheduledTasks: [{ ...base, id: 'sched_linked' }, { ...base, id: 'other', targetSheetId: 'sheet-b' }],
    publishLedger: [{ ...base, id: 'led_linked', scheduleId: 'sched_linked' }, { ...base, id: 'led_other', targetSheetId: 'sheet-b' }] });
  h.run(`findOrCreateTab = async () => ({id: 77}); waitForTabLoaded = async () => {}; executeInTabDirect = async () => ({ok: true});`);
  const result = await h.run(`handleRetryWriteBack(${JSON.stringify({ ...base, ledgerId: 'led_linked' })})`);
  assert.equal(result.ok, true);
  assert.equal(h.data.scheduledTasks[0].writeBackOk, true);
  assert.equal(h.data.publishLedger[0].writeBackOk, true);
  assert.equal(h.data.scheduledTasks[1].writeBackOk, false);
  assert.equal(h.data.publishLedger[1].writeBackOk, false);
});

test('补写仅清除同文档同子表的隔离回执', async () => {
  const base = { docUrl: 'https://docs.qq.com/sheet/mock', targetCell: 'E8', targetSheetId: 'sheet-a', postUrl: 'https://weibo.com/123/RetryOk' };
  const otherDoc = { ...base, docUrl: 'https://docs.qq.com/sheet/other' };
  const otherSheet = { ...base, targetSheetId: 'sheet-b' };
  const h = harness({ publishLedger: [{ ...base, id: 'a' }, { ...base, id: 'b' }, { ...otherSheet, id: 'c' }], __unwrittenReceipts__: [base, otherDoc, otherSheet] });
  h.run(`findOrCreateTab = async () => ({id: 77}); waitForTabLoaded = async () => {}; executeInTabDirect = async () => ({ok: true});`);
  const result = await h.run(`handleRetryWriteBack(${JSON.stringify({ ...base, ledgerId: 'a' })})`);
  assert.equal(result.ok, true);
  assert.equal(h.data.publishLedger[0].writeBackOk, true);
  assert.equal(h.data.publishLedger[1].writeBackOk, undefined);
  assert.equal(h.data.publishLedger[2].writeBackOk, undefined);
  assert.equal(h.data.__unwrittenReceipts__.length, 2);
});

test('handleBatchRescheduleTasks支持批量顺延待触发和异常任务并拒绝已完成或发布中任务', async () => {
  const now = Date.now();
  const h = harness({
    scheduledTasks: [
      { id: 'p1', status: 'pending', content: '待发1', fireAtTimestamp: now + 60000 },
      { id: 'e1', status: 'error', content: '异常1', error: '超时', fireAtTimestamp: now - 60000 },
      { id: 'd1', status: 'done', content: '已发1', fireAtTimestamp: now - 120000 },
    ],
    __publishClaims__: { 'sched::e1': { claimedAt: now } },
  });
  const res = await h.run(`handleBatchRescheduleTasks(['p1', 'e1'], { delayMinutes: 15 })`);
  assert.equal(res.updated, 2);
  const p1 = h.data.scheduledTasks.find((t) => t.id === 'p1');
  const e1 = h.data.scheduledTasks.find((t) => t.id === 'e1');
  assert.ok(p1.fireAtTimestamp >= now + 15 * 60000);
  assert.equal(e1.status, 'pending');
  assert.equal(e1.error, '');
  assert.equal('sched::e1' in h.data.__publishClaims__, false);
  await assert.rejects(() => h.run(`handleBatchRescheduleTasks(['d1'], { delayMinutes: 15 })`), /已完成/);
});

test('handleClearDoneSchedule清理已完成记录但保留待补写文档条目', async () => {
  const h = harness({
    scheduledTasks: [
      { id: 'p1', status: 'pending', content: '待发', dryRun: true },
      { id: 'd_ok', status: 'done', content: '已写回', dryRun: false, writeBackOk: true, docUrl: 'https://docs.qq.com/sheet/a', targetCell: 'E2', postUrl: 'https://weibo.com/1/A' },
      { id: 'd_dry', status: 'done', content: '演练', dryRun: true },
      { id: 'd_fail', status: 'done', content: '待补写', dryRun: false, writeBackOk: false, docUrl: 'https://docs.qq.com/sheet/a', targetCell: 'E3', postUrl: 'https://weibo.com/1/B' },
    ],
  });
  const res = await h.run(`handleClearDoneSchedule()`);
  assert.equal(res.cleared, 2);
  assert.equal(res.keptWriteBackFailed, 1);
  const ids = h.data.scheduledTasks.map((t) => t.id);
  assert.deepEqual(ids, ['p1', 'd_fail']);
});

test('cleanupExpiredDoneSchedules自动清理所有超过12小时的过期任务并保留未到期与待核对项', async () => {
  const now = Date.now();
  const twelveHoursPlus = 12 * 60 * 60 * 1000 + 60 * 1000;
  const twoHours = 2 * 60 * 60 * 1000;
  const h = harness({
    scheduledTasks: [
      { id: 'd_old', status: 'done', content: '12小时前已发', completedAt: now - twelveHoursPlus },
      { id: 'd_old_legacy', status: 'done', content: '旧版无completedAt', fireAtTimestamp: now - twelveHoursPlus },
      { id: 'd_recent', status: 'done', content: '2小时前已发', completedAt: now - twoHours },
      { id: 'p_old', status: 'pending', content: '过期未触发', fireAtTimestamp: now - twelveHoursPlus },
      { id: 'e_old', status: 'error', content: '过期异常', fireAtTimestamp: now - twelveHoursPlus },
      { id: 'p_future', status: 'pending', content: '未来任务', fireAtTimestamp: now + twoHours },
      { id: 'd_followup', status: 'done', content: '待核对', submittedWithoutReceipt: true, completedAt: now - twelveHoursPlus },
    ],
  });
  const removed = await h.run(`cleanupExpiredDoneSchedules(${now})`);
  assert.equal(removed, 4);
  const ids = h.data.scheduledTasks.map((t) => t.id);
  assert.deepEqual(ids, ['d_recent', 'p_future', 'd_followup']);
});

test('腾讯文档原生写回运行时未就绪返回runtimePending时，writeTencentCellQuietly会唤醒标签页并重试成功', async () => {
  const h = harness();
  h.run(`let writeCalls = 0;
    executeInTabDirect = async () => {
      writeCalls += 1;
      if (writeCalls === 1) {
        return { ok: false, runtimePending: true, error: '指定子表的原生写回运行时尚未就绪（已阻断跨表 DOM 兜底）' };
      }
      return { ok: true, cell: 'H14', verified: 'https://weibo.com/123/Mock' };
    };`);
  const res = await h.run(`writeTencentCellQuietly(77, 'H14', 'https://weibo.com/123/Mock', 's1', {}, 'https://docs.qq.com/sheet/MOCK')`);
  assert.equal(res.ok, true);
  assert.equal(res.cell, 'H14');
});

test('writeTencentCellQuietly遇到文档标签页已关闭时自动重开并完成写回', async () => {
  const h = harness();
  h.run(`let attempts = 0;
    findOrCreateTab = async (_base, url) => ({ id: 188, url, status: 'complete' });
    waitForTabLoaded = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete' });
    executeInTabDirect = async (tabId) => {
      attempts += 1;
      if (tabId === 77) throw new Error('标签页 [77] 已关闭或不存在，无法继续注入');
      return { ok: true, cell: 'H14', verified: 'https://weibo.com/123/Mock' };
    };`);
  const res = await h.run(`writeTencentCellQuietly(77, 'H14', 'https://weibo.com/123/Mock', 's1', {}, 'https://docs.qq.com/sheet/MOCK')`);
  assert.equal(res.ok, true);
  assert.equal(res.cell, 'H14');
});

test('writeTencentCellQuietly遇到Frame with ID 0 was removed且标签页仍存活时等待稳态并静默重试成功', async () => {
  const h = harness();
  h.run(`let attempts = 0;
    let awakeCalls = 0;
    chrome.tabs.get = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete', active: false, discarded: false });
    waitForTabLoaded = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete' });
    holdBackgroundTabAwake = async () => { awakeCalls += 1; return true; };
    executeInTabDirect = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
      return { ok: true, cell: 'H6', verified: 'https://weibo.com/123/MockH6' };
    };
    globalThis.__attempts = () => attempts;
    globalThis.__awakeCalls = () => awakeCalls;`);
  const res = await h.run(`writeTencentCellQuietly(77, 'H6', 'https://weibo.com/123/MockH6', 's1', {}, 'https://docs.qq.com/sheet/MOCK')`);
  assert.equal(res.ok, true);
  assert.equal(res.cell, 'H6');
  assert.equal(h.run('__attempts()'), 2);
  assert.equal(h.run('__awakeCalls()'), 0);
  assert.equal(h.calls.some((c) => c[0] === 'tab.update' && c[2]?.active === true), false);
});

test('writeTencentCellQuietly遇到Frame with ID 0 was removed且标签页已销毁时自动重开并完成写回', async () => {
  const h = harness();
  h.run(`let attempts = 0;
    chrome.tabs.get = async (id) => {
      if (id === 77) throw new Error('No tab with id: 77');
      return { id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete', active: false, discarded: false };
    };
    findOrCreateTab = async (_base, url, active, onCreate) => {
      const tab = { id: 199, url, status: 'loading', active: false };
      if (onCreate) onCreate(tab);
      return tab;
    };
    globalThis.__waitCalls = [];
    waitForTabLoaded = async (id, timeout, expectNav) => {
      globalThis.__waitCalls.push({ id, timeout, expectNav });
      return { id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete' };
    };
    executeInTabDirect = async (tabId) => {
      attempts += 1;
      if (tabId === 77) throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
      return { ok: true, cell: 'H6', verified: 'https://weibo.com/123/MockH6' };
    };`);
  const res = await h.run(`writeTencentCellQuietly(77, 'H6', 'https://weibo.com/123/MockH6', 's1', {}, 'https://docs.qq.com/sheet/MOCK')`);
  assert.equal(res.ok, true);
  assert.equal(res.cell, 'H6');
  assert.equal(h.run('globalThis.__waitCalls[0].id'), 199);
  assert.equal(h.run('globalThis.__waitCalls[0].expectNav'), true);
});

test('writeTencentCellQuietly连续两次Frame removed时在后台静默重载并挂载保活完成写回', async () => {
  const h = harness();
  h.run(`let attempts = 0;
    let awakeCalls = 0;
    let releaseCalls = 0;
    chrome.tabs.get = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete', active: false, discarded: false });
    waitForTabLoaded = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete' });
    holdBackgroundTabAwake = async () => { awakeCalls += 1; return true; };
    releaseBackgroundTab = async () => { releaseCalls += 1; };
    executeInTabDirect = async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
      return { ok: true, cell: 'H6', verified: 'https://weibo.com/123/MockH6' };
    };
    globalThis.__stats = () => ({ attempts, awakeCalls, releaseCalls });`);
  const res = await h.run(`writeTencentCellQuietly(77, 'H6', 'https://weibo.com/123/MockH6', 's1', {}, 'https://docs.qq.com/sheet/MOCK')`);
  assert.equal(res.ok, true);
  assert.equal(res.cell, 'H6');
  const stats = h.run('__stats()');
  assert.equal(stats.attempts, 3);
  assert.equal(stats.awakeCalls, 1);
  assert.equal(stats.releaseCalls, 1);
  assert.equal(h.calls.some((c) => c[0] === 'tab.update' && c[2]?.active === true), false);
});

test('writeTencentCellQuietly遇到Frame removed后发现跳转到登录页时立即报错不盲目重试', async () => {
  const h = harness();
  h.run(`let attempts = 0;
    chrome.tabs.get = async (id) => ({ id, url: 'https://docs.qq.com/desktop/login?from=doc', status: 'complete', active: false });
    executeInTabDirect = async () => {
      attempts += 1;
      throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
    };
    globalThis.__attempts = () => attempts;`);
  await assert.rejects(
    h.run(`writeTencentCellQuietly(77, 'H6', 'https://weibo.com/123/MockH6', 's1', {}, 'https://docs.qq.com/sheet/MOCK')`),
    /登录页/
  );
  assert.equal(h.run('__attempts()'), 1);
});

test('autoRetryUnwrittenReceipts在空闲心跳时自动补写待补写回执并跳过永久阻断项', async () => {
  const snap = { sheetId: 's1', row: 2, contentCol: 2, accountCol: 1, linkCol: 4, headerRow: 1, content: '正文', account: '账号', link: '' };
  const h = harness({
    publishLedger: [
      { id: 'led_retry', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/MOCK', targetSheetId: 's1', targetCell: 'E2', postUrl: 'https://weibo.com/123/AutoRetry', writeBackOk: false, writeBackError: '超时', writeSnapshot: snap },
      { id: 'led_readonly', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/MOCK', targetSheetId: 's1', targetCell: 'E3', postUrl: 'https://weibo.com/123/ReadOnly', writeBackOk: false, writeBackError: '当前文档处于只读/无编辑权限状态', writeSnapshot: snap },
    ],
    __unwrittenReceipts__: [
      { id: 'led_retry', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/MOCK', targetSheetId: 's1', targetCell: 'E2', postUrl: 'https://weibo.com/123/AutoRetry', writeBackOk: false, writeBackError: '超时', writeSnapshot: snap },
    ],
  });
  stubPipeline(h);
  const retried = await h.run(`autoRetryUnwrittenReceipts(${Date.now()})`);
  assert.equal(retried, 1);
  assert.equal(h.data.publishLedger.find((x) => x.id === 'led_retry').writeBackOk, true);
  assert.equal(h.data.publishLedger.find((x) => x.id === 'led_readonly').writeBackOk, false);
});

test('单批某条缺失回执时不阻断同批后续无关任务继续发布与写回', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`const origExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        const t = args?.[0];
        if (t?.account === '缺回执账号') return { ok: true, dryRun: false };
      }
      return origExec(id, fn, args, ...rest);
    };`);
  const t1 = { ...task, row: 2, targetCell: 'E2', account: '缺回执账号', content: '第一条缺回执' };
  const t2 = { ...task, row: 3, targetCell: 'E3', account: '正常账号', content: '第二条正常发布' };
  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [t1, t2] })})`),
    /缺回执账号/
  );
  assert.equal(h.data.publishLedger.some((x) => x.account === '正常账号' && x.writeBackOk === true), true);
});

test('多账号批次从微博列表弹窗恢复首账号链接时，缓存全部账号条目供同批后续账号直接复用', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`let listRecoverCalls = 0;
    const origExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        return { ok: true, dryRun: false, postUrl: '' };
      }
      if (fn === directRecoverPublishedWeiboUrl) {
        listRecoverCalls += 1;
        return {
          ok: true,
          postUrl: 'https://weibo.com/111/BatchA',
          postEntries: [
            { normNick: '账号甲', url: 'https://weibo.com/111/BatchA' },
            { normNick: '账号乙', url: 'https://weibo.com/222/BatchB' },
          ],
        };
      }
      return origExec(id, fn, args, ...rest);
    };`);
  const b1 = { ...task, row: 2, targetCell: 'E2', account: '账号甲', content: '同文案群发' };
  const b2 = { ...task, row: 3, targetCell: 'E3', account: '账号乙', content: '同文案群发' };
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [b1, b2] })})`);
  assert.equal(summary.published, 2);
  assert.equal(summary.writtenBack, 2);
  assert.equal(await h.run('listRecoverCalls'), 1);
});

test('连续同文案多账号任务合并为单次群发并分别写入各自台账与内容锁', async () => {
  const postCalls = [];
  const accounts = ['虚构主号', '虚构小号1', '虚构小号2', '虚构小号3', '虚构小号4', '虚构小号5'];
  const h = harness();
  stubPipeline(h);
  h.context.postCalls = postCalls;
  h.run(`executeInTabDirect = async (id, func, args) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true, accounts: ${JSON.stringify(accounts)} };
    if (func === directPostToWeiboPlatform) {
      postCalls.push(args[0]);
      const postUrlsByAccount = {};
      (args[0].accounts || [args[0].account]).forEach((acct, idx) => {
        postUrlsByAccount[acct] = 'https://weibo.com/10000' + (idx + 1) + '/MOCK' + (idx + 1);
      });
      return {
        ok: true,
        postUrl: postUrlsByAccount[args[0].account],
        postUrlsByAccount,
        submitted: true,
      };
    }
    return { ok: true };
  };`);

  const selectedTasks = accounts.map((acct, idx) => ({
    docName: '任务解析',
    row: `${idx + 1}`,
    targetCell: '-',
    account: acct,
    content: 'China Haul 测试群发正文',
    imgUrls: [],
  }));

  const summary = await h.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: false, silentMode: true, selectedTasks })})`);
  assert.equal(postCalls.length, 1);
  assert.deepEqual(Array.from(postCalls[0].accounts), accounts);
  assert.equal(summary.published, 6);
  assert.equal(h.data.publishLedger.length, 6);
  for (let i = 0; i < accounts.length; i++) {
    const rec = h.data.publishLedger.find((item) => item.resolvedAccount === accounts[i]);
    assert.ok(rec, `缺少账号 ${accounts[i]} 的台账记录`);
    assert.equal(rec.postUrl, `https://weibo.com/10000${i + 1}/MOCK${i + 1}`);
    assert.ok(h.data.__publishClaims__[`post::${accounts[i]}::China Haul 测试群发正文`]);
  }
});

test('合并群发批次个别账号缺回执时先落盘其余账号台账再报错且不释放已发锁', async () => {
  const accounts = ['虚构主号', '虚构小号1', '虚构小号2'];
  const h = harness();
  stubPipeline(h);
  h.run(`executeInTabDirect = async (id, func, args) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (func === directPostToWeiboPlatform) {
      return {
        ok: true,
        postUrl: 'https://weibo.com/100001/M1',
        postUrlsByAccount: {
          '虚构主号': 'https://weibo.com/100001/M1',
          '虚构小号1': 'https://weibo.com/100002/M2',
        },
        submitted: true,
      };
    }
    if (func === directRecoverPublishedWeiboUrl) return { ok: false, error: '列表未找到' };
    return { ok: true };
  };`);

  const selectedTasks = accounts.map((acct, idx) => ({
    docName: '任务解析',
    row: `${idx + 1}`,
    targetCell: '-',
    account: acct,
    content: '缺回执批次正文',
    imgUrls: [],
  }));

  await assert.rejects(
    () => h.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: false, silentMode: true, selectedTasks })})`),
    /虚构小号2/
  );
  assert.equal(h.data.publishLedger.length, 3);
  assert.deepEqual(
    h.data.publishLedger.map((item) => item.resolvedAccount).sort(),
    accounts.slice().sort()
  );
  const missing = h.data.publishLedger.find((item) => item.resolvedAccount === '虚构小号2');
  assert.equal(missing.postUrl, '');
  assert.equal(missing.submittedWithoutReceipt, true);
  assert.equal(missing.writeBackError, '已提交但缺少回执，请人工核对，禁止自动重发');
  for (const acct of accounts) {
    assert.ok(h.data.__publishClaims__[`post::${acct}::缺回执批次正文`], `账号 ${acct} 的锁不应被提前释放`);
  }
  assert.equal(h.data.__unwrittenReceipts__.some((item) => item.submittedWithoutReceipt && item.resolvedAccount === '虚构小号2'), true);
  await assert.rejects(() => h.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: false, silentMode: true, selectedTasks: [selectedTasks[2]] })})`), /已提交但缺少回执/);
});

test('群发两个账号返回同一回执链接时不能写回任一账号', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`executeInTabDirect = async (_id, fn) => {
    if (fn === directPostToWeiboPlatform) return { ok: true, submitted: true, postUrl: 'https://weibo.com/100001/ABC', postUrlsByAccount: { '虚构甲': 'https://weibo.com/100001/ABC', '虚构乙': 'https://weibo.com/100001/ABC' } };
    if (fn === directRecoverPublishedWeiboUrl) return { ok: false };
    if (fn === directWriteCellToDoc) throw new Error('不应写入');
    return { ok: true, ready: true };
  };`);
  const tasks = ['虚构甲', '虚构乙'].map((account, i) => ({ account, content: '重复回执测试', row: i + 1, targetCell: '-' }));
  await assert.rejects(() => h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: tasks })})`), /回执/);
  assert.equal(h.data.publishLedger.length, 2);
  assert.ok(h.data.publishLedger.every((item) => item.submittedWithoutReceipt && !item.postUrl));
});

test('发博页残留上一次结果弹窗时自动刷新并重试一次而不是整批中断', async () => {
  const calls = [];
  const h = harness();
  stubPipeline(h);
  h.run(`executeInTabDirect = async (id, func, args) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (func === directPostToWeiboPlatform) {
      calls.push(1);
      if (calls.length === 1) return { ok: false, submitted: false, error: '页面存在未关闭的弹窗，请先手动取消或关闭后重试' };
      return { ok: true, postUrl: 'https://weibo.com/123456/RetryOk', submitted: true };
    }
    return { ok: true };
  };`);
  h.context.calls = calls;

  const summary = await h.run(`startPipeline(${JSON.stringify({
    docs: [], dryRun: false, silentMode: true,
    selectedTasks: [{ docName: '任务解析', row: '1', targetCell: '-', account: '虚构重试号', content: '弹窗重试正文', imgUrls: [] }],
  })})`);
  assert.equal(calls.length, 2);
  assert.equal(summary.published, 1);
  assert.equal(h.data.publishLedger[0].postUrl, 'https://weibo.com/123456/RetryOk');
});

test('复用发稿页出现账号禁用或未找到状态时自动重载发博页并重试一次', async () => {
  const calls = [];
  let reloadedCount = 0;
  const h = harness();
  stubPipeline(h);
  h.context.calls = calls;
  h.context.chrome.tabs.reload = async () => {
    reloadedCount++;
  };
  h.run(`executeInTabDirect = async (id, func, args) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (func === directPostToWeiboPlatform) {
      calls.push(1);
      if (calls.length === 1) {
        return {
          ok: false,
          submitted: false,
          error: '未在发稿中台各分类下找到目标账号 [新浪热点]（已定位但未能勾选(新浪热点:禁用(clsDisabled,checked=false))），已阻断发送以防发错账号',
        };
      }
      return { ok: true, postUrl: 'https://weibo.com/123456/ReloadRetryOk', submitted: true };
    }
    return { ok: true };
  };`);

  const summary = await h.run(`startPipeline(${JSON.stringify({
    docs: [], dryRun: false, silentMode: true,
    selectedTasks: [{ docName: '转发解析', row: '1', targetCell: '-', account: '新浪热点', content: '重载重试正文', imgUrls: [] }],
  })})`);
  assert.equal(reloadedCount, 1);
  assert.equal(calls.length, 2);
  assert.equal(summary.published, 1);
  assert.equal(h.data.publishLedger[0].postUrl, 'https://weibo.com/123456/ReloadRetryOk');
});

test('scanDocTasks自动抓取文档顶部标题并同步为任务docName', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`executeInTabDirect = async (id, func) => {
    if (func === directExtractDocTasks) {
      return {
        ok: true,
        docTitle: '蒙牛 #祖传的喝奶说法怎么越听越烧心#11月20日18点',
        tasks: [{ row: 2, account: '新浪热点', content: '测试内容', targetCell: 'E2', targetSheetId: '1qv4tm', imgUrls: [] }],
      };
    }
    return { ok: true };
  };`);

  const docTitles = {};
  h.context.__docTitlesOut = docTitles;
  const tasks = await h.run(`scanDocTasks(${JSON.stringify({
    docs: [{ id: 'slot_1', name: '文档 1 (主表)', manualName: false, url: 'https://docs.qq.com/sheet/DSUZrVkNrdFFYb1h5?tab=1qv4tm', linkCol: 'E' }],
  })}, __docTitlesOut)`);

  assert.equal(docTitles.slot_1, '蒙牛 #祖传的喝奶说法怎么越听越烧心#11月20日18点');
  assert.equal(tasks[0].docName, '蒙牛 #祖传的喝奶说法怎么越听越烧心#11月20日18点');
});

test('合并群发批次中任一账号内容锁被占用时立即释放已占锁并阻断调用发布函数', async () => {
  const postCalls = [];
  const h = harness({
    __publishClaims__: {
      'post::虚构小号2::并发测试正文': Date.now(),
    },
  });
  stubPipeline(h);
  h.context.postCalls = postCalls;
  h.run(`executeInTabDirect = async (id, func, args) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (func === directPostToWeiboPlatform) {
      postCalls.push(args[0]);
      return { ok: true, postUrl: 'https://weibo.com/100001/MOCK' };
    }
    return { ok: true };
  };`);

  const selectedTasks = ['虚构主号', '虚构小号1', '虚构小号2'].map((acct, idx) => ({
    docName: '任务解析',
    row: `${idx + 1}`,
    targetCell: '-',
    account: acct,
    content: '并发测试正文',
    imgUrls: [],
  }));

  await assert.rejects(
    () => h.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: false, silentMode: true, selectedTasks })})`),
    /已拦截重复发博/
  );
  assert.equal(postCalls.length, 0);
  assert.equal('post::虚构主号::并发测试正文' in h.data.__publishClaims__, false);
  assert.equal('post::虚构小号1::并发测试正文' in h.data.__publishClaims__, false);
  assert.ok('post::虚构小号2::并发测试正文' in h.data.__publishClaims__);
});

test('合并群发因中台缺少账号阻断时撤销待确认台账且不误拦后续单发', async () => {
  const h = harness({});
  stubPipeline(h);
  h.run(`executeInTabDirect = async (id, func) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (func === directPostToWeiboPlatform) {
      return { ok: false, submitted: false, error: '未在发稿中台各分类下找到目标账号 [已下线账号]' };
    }
    return { ok: true };
  };`);

  const batchTasks = ['正常账号A', '已下线账号'].map((acct, idx) => ({
    docName: '任务解析',
    row: `${idx + 1}`,
    targetCell: '-',
    account: acct,
    content: '缺号阻断测试正文',
    imgUrls: [],
  }));

  await assert.rejects(
    () => h.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: false, silentMode: true, selectedTasks: batchTasks })})`),
    /未在发稿中台各分类下找到目标账号/
  );
  assert.equal(h.data.publishLedger.length, 0);
  assert.equal(h.data.__unwrittenReceipts__.length, 0);

  h.run(`executeInTabDirect = async (id, func) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (func === directPostToWeiboPlatform) return { ok: true, postUrl: 'https://weibo.com/100001/OK' };
    return { ok: true };
  };`);
  const retryRes = await h.run(`startPipeline(${JSON.stringify({
    docs: [],
    dryRun: false,
    silentMode: true,
    selectedTasks: [batchTasks[0]],
  })})`);
  assert.equal(retryRes.published, 1);
  assert.equal(h.data.publishLedger[0].postUrl, 'https://weibo.com/100001/OK');
});

test('静默模式复用插件专属后台托管标签页，前台模式复用专属托管前台标签页，均不碰用户已打开的发稿后台标签页', async () => {
  const parserTask = { ...task, docUrl: '', targetCell: '-' };

  // 1. 静默模式首次新建后台托管标签 88，第二次直接复用并重载 88，不重复弹新标签、不关闭、不碰用户标签 99
  const h1 = harness();
  stubPipeline(h1);
  let silentCreated = 0;
  h1.chrome.tabs.query = async () => [{ id: 99, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' }];
  h1.chrome.tabs.create = async (value) => {
    silentCreated += 1;
    h1.calls.push(['tab.create', value]);
    return { id: 88, ...value };
  };
  h1.chrome.tabs.get = async (id) => ({ id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
  h1.chrome.tabs.reload = async (id) => {
    h1.calls.push(['tab.reload', id]);
  };
  h1.chrome.tabs.remove = async (id) => {
    h1.calls.push(['tab.remove', id]);
  };
  await h1.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: true, silentMode: true, selectedTasks: [parserTask] })})`);
  await h1.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: true, silentMode: true, selectedTasks: [parserTask] })})`);
  assert.equal(silentCreated, 1);
  assert.equal(h1.calls.filter(([type, arg]) => type === 'tab.create' && arg.active === false).length, 1);
  assert.equal(h1.calls.filter(([type, id]) => type === 'tab.reload' && id === 88).length, 1);
  assert.deepEqual(h1.calls.filter(([type]) => type === 'tab.remove'), []);
  assert.equal(h1.calls.filter(([type, id]) => type === 'tab.update' && id === 99).length, 0);

  // 2. 前台可见模式首次新建专属托管标签 188，第二次只复用并重载 188，始终不碰用户标签 99
  const h2 = harness();
  stubPipeline(h2);
  let createdCount = 0;
  h2.chrome.tabs.query = async () => [{ id: 99, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' }];
  h2.chrome.tabs.create = async (value) => {
    createdCount += 1;
    h2.calls.push(['tab.create', value]);
    return { id: 188, ...value };
  };
  h2.chrome.tabs.get = async (id) => ({ id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
  h2.chrome.tabs.reload = async (id) => {
    h2.calls.push(['tab.reload', id]);
  };
  await h2.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: true, silentMode: false, selectedTasks: [parserTask] })})`);
  await h2.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: true, silentMode: false, selectedTasks: [parserTask] })})`);
  assert.equal(createdCount, 1);
  assert.equal(h2.calls.filter(([type, id]) => type === 'tab.reload' && id === 188).length, 1);
  assert.equal(h2.calls.filter(([type, id]) => type === 'tab.update' && id === 99).length, 0);
});

test('RETRY_TOPIC_PIN_TASK 重置失败或超时的子话题状态并触发队列重新处理', async () => {
  const topicPinnerSource = fs.readFileSync(path.join(__dirname, '../background/topic_pinner.js'), 'utf8');
  const h = harness({
    topicPinTasks: [{
      id: 'tpin_retry_1',
      mode: 'manual_apply',
      status: 'error',
      postUrl: 'https://weibo.com/2318910945/Test',
      topics: [
        { hashtag: '失败话题', status: 'error', note: '提交失败', pinAttempts: 2 },
        { hashtag: '已跳过话题', status: 'skipped_other_host', note: '已有竞争/其他主持人' },
      ],
    }],
  });
  h.run(topicPinnerSource);
  h.context.__queueTriggered = false;
  h.run(`processTopicPinQueue = async () => { __queueTriggered = true; };`);
  const resp = await h.send({ action: 'RETRY_TOPIC_PIN_TASK', taskId: 'tpin_retry_1' });
  assert.equal(resp.ok, true);
  assert.equal(h.context.__queueTriggered, true);
  const saved = h.data.topicPinTasks[0];
  assert.equal(saved.status, 'pending');
  assert.equal(saved.topics[0].status, 'pending');
  assert.equal(saved.topics[0].pinAttempts, 0);
  assert.equal(saved.topics[1].status, 'skipped_other_host');
});

test('initRefererRules 同时注册 docs.qq.com 与扩展后台直连微博 Referer/Origin 动态规则', async () => {
  const h = harness();
  let lastRulesPayload = null;
  h.chrome.runtime.id = 'mock_ext_id_123';
  h.chrome.declarativeNetRequest.updateDynamicRules = async (payload) => {
    lastRulesPayload = payload;
  };
  await h.run('initRefererRules()');
  assert.ok(lastRulesPayload);
  assert.deepEqual(Array.from(lastRulesPayload.removeRuleIds), [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009]);
  assert.equal(lastRulesPayload.addRules.length, 9);
  const sinaImgReferer = lastRulesPayload.addRules.find((r) => r.id === 1009);
  assert.equal(sinaImgReferer?.condition?.urlFilter, '||sinaimg.cn/');
  assert.equal(sinaImgReferer?.action?.requestHeaders?.[0]?.value, 'https://weibo.com/');
  const mWeiboReferer = lastRulesPayload.addRules.find((r) => r.id === 1004);
  const mWeiboOrigin = lastRulesPayload.addRules.find((r) => r.id === 1007);
  assert.equal(mWeiboReferer.action.requestHeaders[0].value, 'https://m.s.weibo.com/');
  assert.deepEqual(Array.from(mWeiboReferer.condition.initiatorDomains), ['mock_ext_id_123']);
  assert.equal(mWeiboOrigin.action.requestHeaders[0].value, 'https://m.s.weibo.com');
  assert.deepEqual(Array.from(mWeiboOrigin.condition.requestMethods), ['post']);
});

test('并发调用 startPipeline 时同步排他占位阻断重复启动', async () => {
  const h = harness();
  stubPipeline(h);
  const task = { row: '1', targetCell: '-', account: '虚构主号', content: '并发占位测试正文' };
  const p1 = h.run(`startPipeline(${JSON.stringify({ dryRun: true, selectedTasks: [task] })})`);
  const p2 = h.run(`startPipeline(${JSON.stringify({ dryRun: true, selectedTasks: [task] })})`);
  const results = await Promise.allSettled([p1, p2]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /已有流水线正在执行中/);
});

test('无 targetCell 的任务解析/本地任务命中 12 小时台账防重时阻断重复发博', async () => {
  const h = harness({
    publishLedger: [{
      id: 'led_dup_1',
      mode: '真实发布',
      resolvedAccount: '虚构主号',
      fullContent: '任务解析防重测试正文',
      postUrl: 'https://weibo.com/123456/AlreadySent',
      timestamp: Date.now() - 10 * 60 * 1000,
    }],
    __publishClaims__: {},
  });
  let postCalled = 0;
  stubPipeline(h, {
    onDirectPost: () => {
      postCalled += 1;
      return { ok: true, postUrl: 'https://weibo.com/123456/Dup' };
    },
  });
  const task = { row: '1', targetCell: '-', account: '虚构主号', content: '任务解析防重测试正文' };
  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`),
    /已拦截重复发博.*12小时内已发布过相同文案/
  );
  assert.equal(postCalled, 0);
});

test('定时维护清理：发博记录保留3天（保留未回写异常），扫描缓存超24小时自动清空', async () => {
  const now = 1_700_000_000_000;
  const fourDaysAgo = now - 4 * 24 * 60 * 60 * 1000;
  const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;
  const h = harness({
    publishLedger: [
      { id: 'old_ok', mode: '真实发布', postUrl: 'https://weibo.com/1/1', writeBackOk: true, timestamp: fourDaysAgo },
      { id: 'old_dry', mode: '安全演练', writeBackOk: false, timestamp: fourDaysAgo },
      { id: 'old_unwritten', mode: '真实发布', postUrl: 'https://weibo.com/1/2', writeBackOk: false, timestamp: fourDaysAgo },
      { id: 'recent_ok', mode: '真实发布', postUrl: 'https://weibo.com/1/3', writeBackOk: true, timestamp: twoDaysAgo },
    ],
    cachedScannedTasks: [{ row: 2, content: '旧扫描缓存' }],
    cachedScannedAt: now - 25 * 60 * 60 * 1000,
  });

  const res = await h.run(`cleanupMaintenanceStorage(${now})`);
  assert.equal(res.ledgerRemoved, 2);
  assert.equal(res.cacheCleared, 1);
  assert.deepEqual(h.data.publishLedger.map((i) => i.id), ['old_unwritten', 'recent_ok']);
  assert.deepEqual(h.data.cachedScannedTasks, []);
  assert.equal(h.data.cachedScannedAt, 0);
});

test('findOrCreateTab 区分同路径不同 tab 查询参数，避免多子表复用错标签页', async () => {
  const h = harness();
  h.chrome.tabs.query = async () => [
    { id: 91, url: 'https://docs.qq.com/sheet/ABC?tab=one', status: 'complete' },
  ];
  const tabTwo = await h.run(`findOrCreateTab('https://docs.qq.com/sheet/ABC', 'https://docs.qq.com/sheet/ABC?tab=two')`);
  assert.equal(tabTwo.id, 123);
  const tabOne = await h.run(`findOrCreateTab('https://docs.qq.com/sheet/ABC', 'https://docs.qq.com/sheet/ABC?tab=one')`);
  assert.equal(tabOne.id, 91);
});

test('多账号批次兜底从结果页恢复链接时按昵称映射，不把首条链接错配给首账号', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`findOrCreateTab = async () => ({ id: 77, url: 'https://docs.qq.com/sheet/mock' });`);
  const written = [];
  h.run(`const prevExec = executeInTabDirect; executeInTabDirect = async (id, fn, args, ...rest) => {
    if (fn === directPostToWeiboPlatform) return { ok: false, submitted: true, error: '超时' };
    if (fn === directCopyPublishPageResult) {
      return {
        ok: true,
        postUrl: 'https://weibo.com/200/UrlB',
        postEntries: [
          { nick: '账号B', normNick: '账号b', url: 'https://weibo.com/200/UrlB' },
          { nick: '账号A', normNick: '账号a', url: 'https://weibo.com/100/UrlA' },
        ],
        source: 'publish_model',
      };
    }
    if (fn === directWriteCellToDoc) {
      return { ok: true, cell: args[0], value: args[1] };
    }
    return prevExec(id, fn, args, ...rest);
  };`);
  const origWrite = h.run;
  h.run(`const execBefore = executeInTabDirect; executeInTabDirect = async (id, fn, args, ...rest) => {
    const res = await execBefore(id, fn, args, ...rest);
    if (fn === directWriteCellToDoc) globalThis.__testWrites = [...(globalThis.__testWrites || []), { cell: args[0], url: args[1] }];
    return res;
  };`);
  const t1 = { ...task, row: 2, targetCell: 'E2', account: '账号A', content: '多号恢复测试文案' };
  const t2 = { ...task, row: 3, targetCell: 'E3', account: '账号B', content: '多号恢复测试文案' };
  const res = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [t1, t2] })})`);
  assert.equal(res.published, 2);
  const writes = await h.run('globalThis.__testWrites');
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
    { cell: 'E2', url: 'https://weibo.com/100/UrlA' },
    { cell: 'E3', url: 'https://weibo.com/200/UrlB' },
  ]);
});

test('放行开关 allowDuplicateBypass 可跳过15分钟台账锁与12小时同文案拦截，CLEAR_PUBLISH_CLAIMS 可清锁', async () => {
  const lockKey = 'post::虚构主号::重复放行测试正文';
  const h = harness({
    allowDuplicateBypass: true,
    __publishClaims__: { [lockKey]: Date.now() },
    publishLedger: [{
      id: 'dup_1',
      mode: '真实发布',
      resolvedAccount: '虚构主号',
      fullContent: '重复放行测试正文',
      postUrl: 'https://weibo.com/123456/Old',
      timestamp: Date.now(),
    }],
  });
  let postCount = 0;
  stubPipeline(h, { ok: true, postUrl: 'https://weibo.com/123456/NewBypass' });
  h.run(`const prevExec = executeInTabDirect; executeInTabDirect = async (id, fn, ...rest) => {
    if (fn === directPostToWeiboPlatform) globalThis.__bypassPosts = (globalThis.__bypassPosts || 0) + 1;
    return prevExec(id, fn, ...rest);
  };`);
  const parserTask = { row: '1', targetCell: '-', account: '虚构主号', content: '重复放行测试正文' };
  const res = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [parserTask] })})`);
  postCount = await h.run('globalThis.__bypassPosts || 0');
  assert.equal(res.published, 1);
  assert.equal(postCount, 1);

  const cleared = await h.send({ action: 'CLEAR_PUBLISH_CLAIMS' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, 1);
  assert.deepEqual(h.data.__publishClaims__, {});
});

test('scanDocTasks 复用已打开腾讯文档页时不刷新也不新开临时页，等待运行时就绪后直扫', async () => {
  const h = harness();
  h.run(`
    globalThis.__reloads = [];
    globalThis.__waits = [];
    globalThis.__created = [];
    globalThis.__removed = [];
    globalThis.__extractCount = 0;
    chrome.tabs.reload = async (id, opts) => { globalThis.__reloads.push({ id, opts }); };
    chrome.tabs.create = async (opts) => { globalThis.__created.push(opts); return { id: 123, ...opts }; };
    chrome.tabs.remove = async (id) => { globalThis.__removed.push(id); };
    findOrCreateTab = async () => ({ id: 88, url: 'https://docs.qq.com/sheet/MOCK?tab=t1', status: 'complete' });
    waitForTabLoaded = async (id, timeout, expectNav) => {
      globalThis.__waits.push({ id, timeout, expectNav });
      return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=t1', status: 'complete' };
    };
    executeInTabDirect = async (_id, fn) => {
      if (fn === directExtractDocTasks) {
        globalThis.__extractCount += 1;
        if (globalThis.__extractCount === 1) {
          return { ok: false, error: '腾讯文档表格运行时尚未就绪，已阻断页面文本猜测，请等表格加载完成后再扫描' };
        }
        return {
          ok: true,
          docTitle: '更新后的文档',
          tasks: [{ row: 2, targetCell: 'E2', account: '测试账号', content: '修改后的最新正文', targetSheetId: 't1' }],
        };
      }
      return { ok: true };
    };
  `);
  const tasks = await h.run(`scanDocTasks({ docs: [{ id: 'd1', name: '测试表', url: 'https://docs.qq.com/sheet/MOCK?tab=t1', linkCol: 'E' }] })`);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].content, '修改后的最新正文');
  assert.equal(h.run('globalThis.__reloads.length'), 0);
  assert.equal(h.run('globalThis.__created.length'), 0);
  assert.equal(h.run('globalThis.__waits[0].expectNav'), false);
  assert.equal(h.run('globalThis.__extractCount'), 2);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__removed'))), []);
});

test('scanDocTasks 前台激活的腾讯文档优先直扫当前页；加载超时时兜底开临时后台页并自动关闭', async () => {
  const h = harness();
  h.run(`
    globalThis.__reloads = [];
    globalThis.__removed = [];
    globalThis.__usedTabIds = [];
    let waitCount = 0;
    chrome.tabs.reload = async (id, opts) => { globalThis.__reloads.push({ id, opts }); };
    chrome.tabs.remove = async (id) => { globalThis.__removed.push(id); };
    findOrCreateTab = async () => ({ id: 88, active: true, url: 'https://docs.qq.com/sheet/MOCK?tab=t1', status: 'complete' });
    waitForTabLoaded = async (id) => {
      waitCount += 1;
      if (waitCount === 1) throw new Error('页面加载超时');
      return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=t1', status: 'complete' };
    };
    executeInTabDirect = async (id, fn) => {
      if (fn === directExtractDocTasks) {
        globalThis.__usedTabIds.push(id);
        return {
          ok: true,
          docTitle: '前台文档',
          tasks: [{ row: 2, targetCell: 'E2', account: '测试账号', content: '兜底临时页最新正文', targetSheetId: 't1' }],
        };
      }
      return { ok: true };
    };
  `);
  const tasks = await h.run(`scanDocTasks({ docs: [{ id: 'd1', name: '测试表', url: 'https://docs.qq.com/sheet/MOCK?tab=t1', linkCol: 'E' }] })`);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].content, '兜底临时页最新正文');
  assert.equal(h.run('globalThis.__reloads.length'), 0);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__usedTabIds'))), [123]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__removed'))), [123]);
});

test('scanDocTasks 钉钉文档优先免刷新直拉接口，失败时才 bypassCache 刷新重试', async () => {
  const h = harness();
  h.run(`
    globalThis.__reloads = [];
    globalThis.__dtCalls = 0;
    chrome.tabs.reload = async (id, opts) => { globalThis.__reloads.push({ id, opts }); };
    findOrCreateTab = async () => ({ id: 99, active: false, url: 'https://alidocs.dingtalk.com/i/nodes/MOCK', status: 'complete' });
    waitForTabLoaded = async (id) => ({ id, url: 'https://alidocs.dingtalk.com/i/nodes/MOCK', status: 'complete' });
    scanDingTalkDocTab = async () => {
      globalThis.__dtCalls += 1;
      if (globalThis.__dtCalls === 1) {
        return { ok: true, docTitle: '钉钉表', tasks: [{ row: 2, targetCell: 'E2', account: '测试账号', content: '直拉最新' }] };
      }
      if (globalThis.__dtCalls === 2) {
        return { ok: false, error: '临时拉取失败' };
      }
      return { ok: true, docTitle: '钉钉表', tasks: [{ row: 2, targetCell: 'E2', account: '测试账号', content: '刷新后最新' }] };
    };
  `);
  const first = await h.run(`scanDocTasks({ docs: [{ id: 'd1', name: '钉钉表', url: 'https://alidocs.dingtalk.com/i/nodes/MOCK', linkCol: 'E' }] })`);
  assert.equal(first[0].content, '直拉最新');
  assert.equal(h.run('globalThis.__reloads.length'), 0);

  const second = await h.run(`scanDocTasks({ docs: [{ id: 'd1', name: '钉钉表', url: 'https://alidocs.dingtalk.com/i/nodes/MOCK', linkCol: 'E' }] })`);
  assert.equal(second[0].content, '刷新后最新');
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__reloads'))), [{ id: 99, opts: { bypassCache: true } }]);
});

test('getOrCreateManagedSilentWeiboTab 复用同一后台托管标签页且不激活前台，关闭后可自动重建', async () => {
  const h = harness();
  h.run(`
    globalThis.__tabCreateCount = 0;
    globalThis.__tabExists = true;
    globalThis.__tabUpdates = [];
    globalThis.__tabReloads = [];
    chrome.tabs.create = async (opts) => {
      globalThis.__tabCreateCount += 1;
      globalThis.__tabExists = true;
      return { id: 300 + globalThis.__tabCreateCount, ...opts };
    };
    chrome.tabs.get = async (id) => {
      if (!globalThis.__tabExists) throw new Error('No tab with id: ' + id);
      return { id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete', windowId: 1 };
    };
    chrome.tabs.update = async (id, opts) => {
      globalThis.__tabUpdates.push({ id, opts });
      return { id, ...opts };
    };
    chrome.tabs.reload = async (id) => { globalThis.__tabReloads.push(id); };
  `);

  const t1 = await h.run(`getOrCreateManagedSilentWeiboTab('https://ai-publish-platform.weibo.com/#/post')`);
  assert.equal(t1.id, 301);
  assert.equal(t1.active, false);
  assert.equal(h.data.__managedSilentWeiboTabId__, 301);

  const t2 = await h.run(`getOrCreateManagedSilentWeiboTab('https://ai-publish-platform.weibo.com/#/post')`);
  assert.equal(t2.id, 301);
  assert.equal(h.run('globalThis.__tabCreateCount'), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__tabUpdates'))), [{ id: 301, opts: { url: 'https://ai-publish-platform.weibo.com/#/post' } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__tabReloads'))), [301]);

  h.run('globalThis.__tabExists = false;');
  const t3 = await h.run(`getOrCreateManagedSilentWeiboTab('https://ai-publish-platform.weibo.com/#/post')`);
  assert.equal(t3.id, 302);
  assert.equal(t3.active, false);
  assert.equal(h.data.__managedSilentWeiboTabId__, 302);
});

test('钉钉多子表联合扫描且列打分不被账号ID/原文链接干扰', async () => {
  const h = harness();
  const workbook = {
    sheetsMeta: [
      { id: 's_op', title: '运营文案' },
      { id: 's_res', title: '资源包文案' },
      { id: 's_media', title: '媒介' },
    ],
    content: {
      s_op: {
        rows: [
          [0, 0, [[0, { value: '账号ID' }], [1, { value: '账号名称' }], [2, { value: '文案' }], [3, { value: '原文链接' }], [4, { value: '微博链接' }]]],
          [1, 0, [[0, { value: '10001' }], [1, { value: '主号A' }], [2, { value: '运营文案正文' }], [3, { value: 'https://example.com/ref' }]]],
        ],
      },
      s_res: {
        rows: [
          [0, 0, [[0, { value: '账号名称' }], [1, { value: '文案' }], [2, { value: '链接' }]]],
          [1, 0, [[0, { value: '资源号B' }], [1, { value: '资源包正文' }]]],
        ],
      },
      s_media: {
        rows: [
          [0, 0, [[0, { value: '账号名称' }], [1, { value: '文案' }], [2, { value: '链接' }]]],
          [1, 0, [[0, { value: '媒介号C' }], [1, { value: '不应混入的正文' }]]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  const res = await h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)})`);
  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 2);
  assert.equal(res.tasks[0].account, '主号A');
  assert.equal(res.tasks[0].targetCell, 'E2');
  assert.equal(res.tasks[0].targetSheetId, 's_op');
  assert.equal(res.tasks[1].account, '资源号B');
  assert.equal(res.tasks[1].targetCell, 'C2');
  assert.equal(res.tasks[1].targetSheetId, 's_res');
});

test('钉钉预览图走任意已打开钉钉标签页同源兜底且注册Referer规则', async () => {
  const h = harness();
  h.run(`
    globalThis.__capturedRules = null;
    chrome.declarativeNetRequest = {
      updateDynamicRules: async (arg) => { globalThis.__capturedRules = arg; }
    };
    initRefererRules();
    chrome.tabs.query = async () => [{ id: 77, url: 'https://alidocs.dingtalk.com/i/nodes/OTHER_DOC', status: 'complete' }];
    downloadImagesViaDocTab = async (tabId, docUrl, urls) => {
      return tabId === 77 ? [{ url: urls[0], dataUrl: 'data:image/png;base64,MOCKDATA' }] : [];
    };
  `);
  const rules = h.run('globalThis.__capturedRules');
  assert.equal(rules.addRules.some((r) => r.id === 1008 && r.condition.urlFilter === '||alidocs.dingtalk.com/'), true);

  const imgRes = await h.run(`handleFetchPreviewImage('https://alidocs.dingtalk.com/core/api/resources/img/abc', 'https://alidocs.dingtalk.com/i/nodes/TARGET_DOC')`);
  assert.equal(imgRes.dataUrl, 'data:image/png;base64,MOCKDATA');
});

test('钉钉含团队列时默认只保留新浪热点团队（兼容合并单元格延续）', async () => {
  const h = harness();
  const workbook = {
    sheetsMeta: [{ id: 's1', title: '运营文案' }],
    content: {
      s1: {
        rows: [
          [0, 0, [[0, { value: '团队' }], [1, { value: '账号名称' }], [2, { value: '文案' }], [3, { value: '链接' }]]],
          [1, 0, [[0, { value: '新浪新闻' }], [1, { value: '新闻号' }], [2, { value: '新闻团队文案' }]]],
          [2, 0, [[0, { value: '新浪热点' }], [1, { value: '热点号1' }], [2, { value: '热点团队文案1' }]]],
          [3, 0, [[1, { value: '热点号2' }], [2, { value: '热点团队延续行文案2' }]]],
          [4, 0, [[0, { value: '头条新闻' }], [1, { value: '头条号' }], [2, { value: '头条团队文案' }]]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  const res = await h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)})`);
  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 2);
  assert.deepEqual(Array.from(res.tasks.map((t) => t.account)), ['热点号1', '热点号2']);
});

test('单行多账号（如 瑞峰财经、新浪出行）同发一条内容并将全部回执链接写回同一单元格', async () => {
  const docUrl = 'https://docs.qq.com/sheet/DVkdxU1RPeFRsWEtw?tab=3r8plo';
  const snapshot = {
    sheetId: '3r8plo',
    row: 14,
    headerRow: 1,
    accountCol: 0,
    contentCol: 1,
    linkCol: 7,
    account: '瑞峰财经、新浪出行',
    content: '多账号同单元格发布测试正文',
    link: '',
  };
  const task = {
    id: 'sched_multi_acct_cell_1',
    fromSchedule: true,
    docUrl,
    docName: '多账号测试表',
    row: 14,
    targetCell: 'H14',
    targetSheetId: '3r8plo',
    account: '瑞峰财经、新浪出行',
    content: '多账号同单元格发布测试正文',
    writeSnapshot: snapshot,
  };
  const h = harness({ __publishClaims__: {}, scheduledTasks: [task] });
  stubPipeline(h);
  h.run(`
    globalThis.__testCapturedPostTask = null;
    globalThis.__testWrittenCells = [];
    executeInTabDirect = async (_id, func, args) => {
      if (func === directPostToWeiboPlatform) {
        globalThis.__testCapturedPostTask = args[0];
        return {
          ok: true,
          postUrl: 'https://weibo.com/111111/POST1',
          postUrlsByAccount: {
            '瑞峰财经': 'https://weibo.com/111111/POST1',
            '新浪出行': 'https://weibo.com/222222/POST2',
          },
          postEntries: [
            { nick: '瑞峰财经', normNick: '瑞峰财经', url: 'https://weibo.com/111111/POST1' },
            { nick: '新浪出行', normNick: '新浪出行', url: 'https://weibo.com/222222/POST2' },
          ],
        };
      }
      if (func === directWriteCellToDoc) {
        globalThis.__testWrittenCells.push({ cell: args[0], value: args[1] });
        return { ok: true, cell: args[0], verified: args[1] };
      }
      return { ok: true };
    };
  `);

  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, docUrl, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(summary.writtenBack, 1);
  assert.deepEqual(Array.from(h.context.__testCapturedPostTask.accounts), ['瑞峰财经', '新浪出行']);
  assert.equal(h.context.__testWrittenCells.length, 1);
  assert.equal(h.context.__testWrittenCells[0].cell, 'H14');
  assert.equal(h.context.__testWrittenCells[0].value, 'https://weibo.com/111111/POST1\nhttps://weibo.com/222222/POST2');

  assert.equal(h.data.__unwrittenReceipts__.length, 0);
  const ledgerAccounts = h.data.publishLedger.map((x) => x.resolvedAccount).sort();
  assert.deepEqual(ledgerAccounts, ['新浪出行', '瑞峰财经']);
  assert.equal(h.data.scheduledTasks[0].writeBackOk, true);
  assert.equal(h.data.scheduledTasks[0].postUrl, 'https://weibo.com/111111/POST1\nhttps://weibo.com/222222/POST2');
});

test('斜杠分隔账号（如 瑞峰财经/新浪出行）默认只取第一个账号发布，不双发', async () => {
  const docUrl = 'https://docs.qq.com/sheet/DVkdxU1RPeFRsWEtw?tab=3r8plo';
  const task = {
    id: 'sched_slash_primary_1',
    fromSchedule: true,
    docUrl,
    docName: '斜杠备选测试表',
    row: 15,
    targetCell: 'H15',
    targetSheetId: '3r8plo',
    account: '瑞峰财经/新浪出行',
    content: '斜杠备选账号默认发第一个测试正文',
    writeSnapshot: {
      sheetId: '3r8plo',
      row: 15,
      headerRow: 1,
      accountCol: 0,
      contentCol: 1,
      linkCol: 7,
      account: '瑞峰财经/新浪出行',
      content: '斜杠备选账号默认发第一个测试正文',
      link: '',
    },
  };
  const h = harness({ __publishClaims__: {}, scheduledTasks: [task] });
  stubPipeline(h);
  h.run(`
    globalThis.__testCapturedPostTask = null;
    globalThis.__testWrittenCells = [];
    executeInTabDirect = async (_id, func, args) => {
      if (func === directPostToWeiboPlatform) {
        globalThis.__testCapturedPostTask = args[0];
        return {
          ok: true,
          postUrl: 'https://weibo.com/111111/PRIMARY1',
          postUrlsByAccount: { '瑞峰财经': 'https://weibo.com/111111/PRIMARY1' },
          postEntries: [{ nick: '瑞峰财经', normNick: '瑞峰财经', url: 'https://weibo.com/111111/PRIMARY1' }],
        };
      }
      if (func === directWriteCellToDoc) {
        globalThis.__testWrittenCells.push({ cell: args[0], value: args[1] });
        return { ok: true, cell: args[0], verified: args[1] };
      }
      return { ok: true };
    };
  `);

  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, docUrl, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(summary.writtenBack, 1);
  assert.equal(h.context.__testCapturedPostTask.account, '瑞峰财经');
  assert.equal(h.context.__testCapturedPostTask.accounts, undefined);
  assert.equal(h.context.__testWrittenCells[0].value, 'https://weibo.com/111111/PRIMARY1');
  assert.deepEqual(h.data.publishLedger.map((x) => x.resolvedAccount), ['瑞峰财经']);
});

test('handleRetryWriteBack 对同单元格多条未写回回执合并写回同一单元格', async () => {
  const docUrl = 'https://docs.qq.com/sheet/DVkdxU1RPeFRsWEtw?tab=3r8plo';
  const snapshot = {
    sheetId: '3r8plo',
    row: 14,
    headerRow: 1,
    accountCol: 0,
    contentCol: 1,
    linkCol: 7,
    account: '瑞峰财经/新浪出行',
    content: '多账号补写合并测试正文',
    link: '',
  };
  const r1 = {
    id: 'led_retry_1',
    docName: '多账号测试表',
    docUrl,
    row: 14,
    targetCell: 'H14',
    targetSheetId: '3r8plo',
    account: '瑞峰财经/新浪出行',
    resolvedAccount: '瑞峰财经',
    fullContent: '多账号补写合并测试正文',
    postUrl: 'https://weibo.com/111111/RETRY1',
    mode: '真实发布',
    writeSnapshot: snapshot,
    writeBackOk: false,
  };
  const r2 = {
    ...r1,
    id: 'led_retry_2',
    resolvedAccount: '新浪出行',
    postUrl: 'https://weibo.com/222222/RETRY2',
  };
  const h = harness({
    publishLedger: [r1, r2],
    __unwrittenReceipts__: [r1, r2],
  });
  stubPipeline(h);
  h.run(`
    globalThis.__testWrittenCells = [];
    executeInTabDirect = async (_id, func, args) => {
      if (func === directWriteCellToDoc) {
        globalThis.__testWrittenCells.push({ cell: args[0], value: args[1] });
        return { ok: true, cell: args[0], verified: args[1] };
      }
      return { ok: true };
    };
  `);

  const res = await h.run(`handleRetryWriteBack(${JSON.stringify({
    ledgerId: 'led_retry_1',
    docUrl,
    docName: '多账号测试表',
    targetCell: 'H14',
    targetSheetId: '3r8plo',
    postUrl: 'https://weibo.com/111111/RETRY1',
  })})`);
  assert.equal(res.ok, true);
  assert.equal(h.context.__testWrittenCells.length, 1);
  assert.equal(h.context.__testWrittenCells[0].value, 'https://weibo.com/111111/RETRY1\nhttps://weibo.com/222222/RETRY2');
  assert.equal(h.data.__unwrittenReceipts__.length, 0);
  assert.equal(h.data.publishLedger.every((x) => x.writeBackOk === true), true);
});

test('双文档同批次执行时，文档A复核失败不阻断文档B正常发布与写回', async () => {
  const docA = 'https://docs.qq.com/sheet/DOC_A?tab=sA';
  const docB = 'https://docs.qq.com/sheet/DOC_B?tab=sB';
  const tA = {
    id: 'sched_docA_18',
    fromSchedule: true,
    docName: '文档A',
    docUrl: docA,
    targetSheetId: 'sA',
    row: 18,
    targetCell: 'H18',
    account: '新浪热点',
    content: '文档A第18行正文',
    writeSnapshot: { sheetId: 'sA', row: 18, headerRow: 1, accountCol: 0, contentCol: 1, linkCol: 7, account: '新浪热点', content: '文档A第18行正文', link: '' },
  };
  const tB = {
    id: 'sched_docB_5',
    fromSchedule: true,
    docName: '文档B',
    docUrl: docB,
    targetSheetId: 'sB',
    row: 5,
    targetCell: 'H5',
    account: '新浪出行',
    content: '文档B第5行正文',
    writeSnapshot: { sheetId: 'sB', row: 5, headerRow: 1, accountCol: 0, contentCol: 1, linkCol: 7, account: '新浪出行', content: '文档B第5行正文', link: '' },
  };
  const h = harness({ __publishClaims__: {}, scheduledTasks: [tA, tB] });
  stubPipeline(h);
  h.run(`
    globalThis.__testPostedAccounts = [];
    verifyCurrentDocumentTasks = async (_docTab, batchItems) => {
      if (batchItems[0].taskDocUrl.includes('DOC_A')) {
        throw new Error('文档第 18 行的正文、账号或链接状态已变化（正文已变化），请重新扫描；未提交发布');
      }
    };
    executeInTabDirect = async (_id, func, args) => {
      if (func === directPostToWeiboPlatform) {
        globalThis.__testPostedAccounts.push(args[0].account);
        return { ok: true, postUrl: 'https://weibo.com/222222/DOCB_OK' };
      }
      if (func === directWriteCellToDoc) {
        return { ok: true, cell: args[0], verified: args[1] };
      }
      return { ok: true };
    };
  `);

  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [tA, tB] })})`),
    /文档第 18 行的正文、账号或链接状态已变化（正文已变化）/
  );
  assert.deepEqual(Array.from(h.context.__testPostedAccounts), ['新浪出行']);
  const schedA = h.data.scheduledTasks.find((t) => t.id === 'sched_docA_18');
  const schedB = h.data.scheduledTasks.find((t) => t.id === 'sched_docB_5');
  assert.equal(schedA.status, 'error');
  assert.match(schedA.error, /正文已变化/);
  assert.equal(schedB.status, 'done');
  assert.equal(schedB.writeBackOk, true);
  assert.equal(schedB.postUrl, 'https://weibo.com/222222/DOCB_OK');
});

test('updateActionErrorBadge 仅统计定时管理中的异常任务数（status===error），并在清理后自动归零', async () => {
  const h = harness({
    scheduledTasks: [
      { id: 's1', status: 'error', error: '执行失败' },
      { id: 's2', status: 'error', error: '执行失败2' },
      { id: 's3', status: 'done', dryRun: false, targetCell: 'H2', writeBackOk: false },
      { id: 's4', status: 'pending' },
    ],
    __unwrittenReceipts__: [
      { id: 'u1', docUrl: 'https://docs.qq.com/sheet/A', targetCell: 'H9', postUrl: 'https://weibo.com/1/B' },
    ],
  });
  const badgeCalls = [];
  h.context.chrome.action = {
    setBadgeText: async (arg) => { badgeCalls.push({ type: 'text', ...arg }); },
    setBadgeBackgroundColor: async (arg) => { badgeCalls.push({ type: 'bg', ...arg }); },
    setBadgeTextColor: async (arg) => { badgeCalls.push({ type: 'fg', ...arg }); },
  };

  const count = await h.run('updateActionErrorBadge()');
  assert.equal(count, 2);
  assert.deepEqual(badgeCalls.find((c) => c.type === 'text'), { type: 'text', text: '2' });
  assert.deepEqual(badgeCalls.find((c) => c.type === 'bg'), { type: 'bg', color: '#DC2626' });

  badgeCalls.length = 0;
  h.data.scheduledTasks = [{ id: 's3', status: 'done', dryRun: false, targetCell: 'H3', writeBackOk: true }];
  const clearedCount = await h.run('updateActionErrorBadge()');
  assert.equal(clearedCount, 0);
  assert.deepEqual(badgeCalls, [{ type: 'text', text: '' }]);
});

test('verifyCurrentDocumentTasks 在文档标签页加载阶段被关闭时自动重开并完成复核', async () => {
  const h = harness();
  const snapshot = { sheetId: 'mock_sheet', row: 2, linkCol: 4, contentCol: 1, accountCol: 0, headerRow: 1, content: 'Mock正文', account: 'Mock账号', link: '' };
  h.run(`
    globalThis.__reopenCalls = 0;
    chrome.tabs.get = async (id) => {
      if (id === 1004341014) throw new Error('No tab with id: ' + id);
      return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: false };
    };
    chrome.tabs.reload = async (id) => {
      if (id === 1004341014) throw new Error('No tab with id: ' + id);
    };
    findOrCreateTab = async () => {
      globalThis.__reopenCalls += 1;
      return { id: 888, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: false };
    };
    waitForTabLoaded = async (id) => {
      if (id === 1004341014) throw new Error('标签页 [' + id + '] 已关闭或不存在，无法继续注入');
      return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete' };
    };
    executeInTabDirect = async (id, fn) => {
      if (id === 1004341014) throw new Error('标签页 [' + id + '] 已关闭或不存在，无法继续注入');
      if (fn === directExtractDocTasks) {
        return { ok: true, tasks: [{ row: 2, targetCell: 'E2', targetSheetId: 'mock_sheet', account: 'Mock账号', content: 'Mock正文', imgUrls: [], writeSnapshot: ${JSON.stringify(snapshot)} }] };
      }
      return { ok: true };
    };
  `);
  const item = {
    task: { ...task },
    taskDocUrl: task.docUrl,
    taskSheetId: task.targetSheetId,
    resolvedAccount: task.account,
  };
  await h.run(`verifyCurrentDocumentTasks({ id: 1004341014, active: false }, [${JSON.stringify(item)}], (x) => x)`);
  assert.equal(h.run('globalThis.__reopenCalls'), 1);
});

test('verifyCurrentDocumentTasks 重开标签页在加载中再次被关闭时自动新建标签页重试成功', async () => {
  const h = harness();
  const snapshot = { sheetId: 'mock_sheet', row: 2, linkCol: 4, contentCol: 1, accountCol: 0, headerRow: 1, content: 'Mock正文', account: 'Mock账号', link: '' };
  h.run(`
    globalThis.__createdTabs = 0;
    chrome.tabs.get = async (id) => {
      if (id === 1004347940 || id === 1004347949) throw new Error('No tab with id: ' + id);
      return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: false };
    };
    findOrCreateTab = async () => ({ id: 1004347949, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'loading', active: false });
    chrome.tabs.create = async (opts) => {
      globalThis.__createdTabs += 1;
      return { id: 950 + globalThis.__createdTabs, ...opts, status: 'loading' };
    };
    waitForTabLoaded = async (id) => {
      if (id === 1004347940 || id === 1004347949) throw new Error('标签页 [' + id + '] 已关闭或不存在，无法继续注入');
      return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete' };
    };
    executeInTabDirect = async (id, fn) => {
      if (id === 1004347940 || id === 1004347949) throw new Error('标签页 [' + id + '] 已关闭或不存在，无法继续注入');
      if (fn === directExtractDocTasks) {
        return { ok: true, tasks: [{ row: 2, targetCell: 'E2', targetSheetId: 'mock_sheet', account: 'Mock账号', content: 'Mock正文', imgUrls: [], writeSnapshot: ${JSON.stringify(snapshot)} }] };
      }
      return { ok: true };
    };
  `);
  const item = {
    task: { ...task },
    taskDocUrl: task.docUrl,
    taskSheetId: task.targetSheetId,
    resolvedAccount: task.account,
  };
  const res = await h.run(`verifyCurrentDocumentTasks({ id: 1004347940, active: false }, [${JSON.stringify(item)}], (x) => x)`);
  assert.equal(h.run('globalThis.__createdTabs'), 1);
  assert.equal(res.tabId, 951);
});

test('findOrCreateTab 跳过 ephemeralDocTabIds 中的临时文档标签页避免并发劫持', async () => {
  const h = harness();
  h.run(`
    ephemeralDocTabIds.add(5001);
    chrome.tabs.query = async () => [
      { id: 5001, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: false },
      { id: 5002, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: false },
    ];
  `);
  const chosen = await h.run(`findOrCreateTab('https://docs.qq.com/sheet/MOCK', 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', false)`);
  assert.equal(chosen.id, 5002);
});

test('waitForTabLoaded 遇到 chrome.tabs.onReplaced 替换标签页 ID 时自动切换追踪新标签页', async () => {
  const h = harness();
  h.run(`
    replacedTabIdMap.set(1004347940, { nextId: 1004348888, ts: Date.now() });
    chrome.tabs.get = async (id) => {
      if (id === 1004347940) throw new Error('No tab with id: 1004347940');
      return { id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete', discarded: false };
    };
  `);
  const loaded = await h.run(`waitForTabLoaded(1004347940, 5000, false)`);
  assert.equal(loaded.id, 1004348888);
});

test('executeInTabDirect 遇到 pendingUrl 或二次重定向短暂回到 loading 时继续等待就绪后成功注入', async () => {
  const h = harness();
  h.run(`
    let getCount = 0;
    let injectCount = 0;
    chrome.tabs.get = async (id) => {
      getCount += 1;
      if (getCount === 1) {
        return { id, url: 'https://docs.qq.com/sheet/MOCK', status: 'complete', discarded: false, pendingUrl: 'https://docs.qq.com/sheet/MOCK?tab=s1' };
      }
      if (getCount === 2) {
        return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=s1', status: 'loading', discarded: false };
      }
      return { id, url: 'https://docs.qq.com/sheet/MOCK?tab=s1', status: 'complete', discarded: false };
    };
    waitForTabLoaded = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=s1', status: 'complete', discarded: false });
    chrome.scripting.executeScript = async () => {
      injectCount += 1;
      return [{ result: { ok: true, hit: injectCount } }];
    };
    globalThis.__execCounts = () => ({ getCount, injectCount });
  `);
  const res = await h.run(`executeInTabDirect(1004348154, () => true, [], 'MAIN', '', false)`);
  assert.equal(res.ok, true);
  assert.equal(res.hit, 1);
  assert.equal(h.run('__execCounts().injectCount'), 1);
  assert.ok(h.run('__execCounts().getCount') >= 3);
});

test('verifyCurrentDocumentTasks 前台活跃腾讯文档已就绪时直接只读复核，不新建临时页也不原地刷新', async () => {
  const h = harness();
  const snapshot = { sheetId: 'mock_sheet', row: 2, linkCol: 4, contentCol: 1, accountCol: 0, headerRow: 1, content: 'Mock正文', account: 'Mock账号', link: '' };
  h.run(`
    globalThis.__reloadedIds = [];
    globalThis.__createdCount = 0;
    chrome.tabs.get = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: id === 500, discarded: false });
    chrome.tabs.reload = async (id) => { globalThis.__reloadedIds.push(id); };
    chrome.tabs.create = async (opts) => { globalThis.__createdCount += 1; return { id: 900 + globalThis.__createdCount, ...opts, status: 'complete' }; };
    waitForTabLoaded = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete' });
    executeInTabDirect = async (id, fn) => {
      if (fn === directExtractDocTasks) {
        return { ok: true, tasks: [{ row: 2, targetCell: 'E2', targetSheetId: 'mock_sheet', account: 'Mock账号', content: 'Mock正文', imgUrls: [], writeSnapshot: ${JSON.stringify(snapshot)} }] };
      }
      return { ok: true };
    };
  `);
  const item = {
    task: { ...task },
    taskDocUrl: task.docUrl,
    taskSheetId: task.targetSheetId,
    resolvedAccount: task.account,
  };
  const res = await h.run(`verifyCurrentDocumentTasks({ id: 500, active: true }, [${JSON.stringify(item)}], (x) => x)`);
  assert.equal(res.tabId, 500);
  assert.equal(h.run('globalThis.__createdCount'), 0);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__reloadedIds'))), []);
});

test('verifyCurrentDocumentTasks 前台活跃文档尚未就绪时自动回退共享后台临时页，同会话多行复用同一临时页', async () => {
  const h = harness();
  const snapshot = { sheetId: 'mock_sheet', row: 2, linkCol: 4, contentCol: 1, accountCol: 0, headerRow: 1, content: 'Mock正文', account: 'Mock账号', link: '' };
  h.run(`
    globalThis.__reloadedIds = [];
    globalThis.__removedIds = [];
    globalThis.__createdCount = 0;
    globalThis.__usedExtractTabs = [];
    chrome.tabs.get = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: id === 500, discarded: false });
    chrome.tabs.reload = async (id) => { globalThis.__reloadedIds.push(id); };
    chrome.tabs.remove = async (id) => { globalThis.__removedIds.push(id); };
    chrome.tabs.create = async (opts) => {
      globalThis.__createdCount += 1;
      return { id: 1004348153 + globalThis.__createdCount, ...opts, status: 'complete' };
    };
    waitForTabLoaded = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete' });
    executeInTabDirect = async (id, fn) => {
      if (fn === directExtractDocTasks) {
        globalThis.__usedExtractTabs.push(id);
        if (id === 500) {
          throw new Error('目标标签页 [500] 尚未就绪，已阻断注入');
        }
        return { ok: true, tasks: [{ row: 2, targetCell: 'E2', targetSheetId: 'mock_sheet', account: 'Mock账号', content: 'Mock正文', imgUrls: [], writeSnapshot: ${JSON.stringify(snapshot)} }] };
      }
      return { ok: true };
    };
    globalThis.__session = { freshDocs: new Map(), tempTabs: new Map() };
  `);
  const item = {
    task: { ...task },
    taskDocUrl: task.docUrl,
    taskSheetId: task.targetSheetId,
    resolvedAccount: task.account,
  };
  await h.run(`verifyCurrentDocumentTasks({ id: 500, active: true }, [${JSON.stringify(item)}], (x) => x, globalThis.__session)`);
  await h.run(`verifyCurrentDocumentTasks({ id: 500, active: true }, [${JSON.stringify(item)}], (x) => x, globalThis.__session)`);
  assert.equal(h.run('globalThis.__createdCount'), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__reloadedIds'))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__removedIds'))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__usedExtractTabs'))), [500, 1004348154, 1004348154]);
});

test('verifyCurrentDocumentTasks 已就绪的腾讯文档不原地强刷，直接读取实时协同内存', async () => {
  const h = harness();
  const snapshot = { sheetId: 'mock_sheet', row: 2, linkCol: 4, contentCol: 1, accountCol: 0, headerRow: 1, content: 'Mock正文', account: 'Mock账号', link: '' };
  h.run(`
    globalThis.__reloads = [];
    chrome.tabs.get = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete', active: false, discarded: false });
    chrome.tabs.reload = async (id, opts) => { globalThis.__reloads.push({ id, opts }); };
    waitForTabLoaded = async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=mock_sheet', status: 'complete' });
    executeInTabDirect = async (_id, fn) => {
      if (fn === directExtractDocTasks) {
        return { ok: true, tasks: [{ row: 2, targetCell: 'E2', targetSheetId: 'mock_sheet', account: 'Mock账号', content: 'Mock正文', imgUrls: [], writeSnapshot: ${JSON.stringify(snapshot)} }] };
      }
      return { ok: true };
    };
    globalThis.__session = { freshDocs: new Map(), tempTabs: new Map() };
  `);
  const item = {
    task: { ...task },
    taskDocUrl: task.docUrl,
    taskSheetId: task.targetSheetId,
    resolvedAccount: task.account,
  };
  await h.run(`verifyCurrentDocumentTasks({ id: 600, active: false }, [${JSON.stringify(item)}], (x) => x, globalThis.__session)`);
  await h.run(`verifyCurrentDocumentTasks({ id: 600, active: false }, [${JSON.stringify(item)}], (x) => x, globalThis.__session)`);
  assert.equal(h.run('globalThis.__reloads.length'), 0);
});

test('startPipeline 静默后台模式发博自动挂载防降速并在结束后卸载，防止后台60秒定时器节流超时', async () => {
  const h = harness();
  stubPipeline(h, { ok: true, postUrl: 'https://weibo.com/123456/AwakeOk01', dryRun: false });
  h.run(`
    globalThis.__awakeCalls = 0;
    globalThis.__releaseCalls = 0;
    holdBackgroundTabAwake = async () => { globalThis.__awakeCalls += 1; return true; };
    releaseBackgroundTab = async () => { globalThis.__releaseCalls += 1; };
  `);
  const summary = await h.run(`startPipeline(${JSON.stringify({ silentMode: true, dryRun: false, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(h.run('globalThis.__awakeCalls'), 1);
  assert.equal(h.run('globalThis.__releaseCalls'), 1);
});

test('startPipeline 前台可见模式发博不挂载 debugger，避免弹出顶部调试横幅', async () => {
  const h = harness();
  stubPipeline(h, { ok: true, postUrl: 'https://weibo.com/123456/NoBanner01', dryRun: false });
  h.run(`
    globalThis.__awakeCalls = 0;
    holdBackgroundTabAwake = async () => { globalThis.__awakeCalls += 1; return true; };
  `);
  const summary = await h.run(`startPipeline(${JSON.stringify({ silentMode: false, dryRun: false, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(h.run('globalThis.__awakeCalls'), 0);
});

test('startPipeline 注入发博报 Frame with ID 0 was removed 且标签页被关闭时，重开同源页核对未提交后自动重试成功', async () => {
  const h = harness();
  stubPipeline(h, { ok: true, postUrl: 'https://weibo.com/123456/FrameReopen01', dryRun: false });
  h.run(`
    let closedOldTab = false;
    let nextTabId = 123;
    let postAttempts = 0;
    chrome.tabs.create = async (opts) => {
      const id = nextTabId;
      nextTabId += 1;
      return { id, url: opts?.url || 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' };
    };
    chrome.tabs.get = async (id) => {
      if (id === 123 && closedOldTab) throw new Error('No tab with id: 123');
      return { id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete', discarded: false };
    };
    const prevExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        postAttempts += 1;
        if (postAttempts === 1) {
          closedOldTab = true;
          throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
        }
        return { ok: true, postUrl: 'https://weibo.com/123456/FrameReopen01', dryRun: false };
      }
      if (typeof fn === 'function' && fn !== directCheckWeiboPlatformReady && fn !== directWriteCellToDoc && fn !== directCopyPublishPageResult && fn !== directRecoverPublishedWeiboUrl) {
        return { submitted: false };
      }
      return prevExec(id, fn, ...rest);
    };
    globalThis.__postAttempts = () => postAttempts;
  `);
  const summary = await h.run(`startPipeline(${JSON.stringify({ silentMode: true, dryRun: false, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(h.run('__postAttempts()'), 2);
});

test('startPipeline 注入发博报 Frame with ID 0 was removed 且检测到跳转登录页时，识别为 needLogin 提示登录', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`
    let jumpedToLogin = false;
    chrome.tabs.get = async (id) => ({
      id,
      url: jumpedToLogin ? 'https://cas.erp.sina.com.cn/login?service=https%3A%2F%2Fai-publish-platform.weibo.com%2F' : 'https://ai-publish-platform.weibo.com/#/post',
      status: 'complete',
      discarded: false,
    });
    const prevExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        jumpedToLogin = true;
        throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
      }
      return prevExec(id, fn, ...rest);
    };
  `);
  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ silentMode: true, dryRun: false, selectedTasks: [task] })})`),
    /登录页/
  );
});

test('holdBackgroundTabAwake 遇到 already attached 时先解绑再重挂并发送 active 生命周期保活', async () => {
  const h = harness();
  const dbgCalls = [];
  let attachCalls = 0;
  h.chrome.debugger = {
    attach: async (target, version) => {
      attachCalls += 1;
      dbgCalls.push(['attach', target.tabId, version, attachCalls]);
      if (attachCalls === 1) throw new Error('Another debugger is already attached to the tab with id: 321.');
    },
    detach: async (target) => { dbgCalls.push(['detach', target.tabId]); },
    sendCommand: async (target, method, params) => { dbgCalls.push(['cmd', target.tabId, method, params]); },
  };
  const ok = await h.run(`holdBackgroundTabAwake(321)`);
  assert.equal(ok, true);
  assert.equal(attachCalls, 2);
  assert.ok(dbgCalls.some((c) => c[0] === 'detach' && c[1] === 321));
  assert.ok(dbgCalls.some((c) => c[0] === 'cmd' && c[1] === 321 && c[2] === 'Emulation.setFocusEmulationEnabled' && c[3]?.enabled === true));
  assert.ok(dbgCalls.some((c) => c[0] === 'cmd' && c[1] === 321 && c[2] === 'Page.setWebLifecycleState' && c[3]?.state === 'active'));
});

test('getOrCreateManagedSilentWeiboTab 在 tabs.reload 发现标签页已关闭时自动重建新标签页', async () => {
  const h = harness({ __managedSilentWeiboTabId__: 1004341014 });
  h.run(`
    globalThis.__createdCount = 0;
    chrome.tabs.get = async (id) => ({ id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
    chrome.tabs.update = async (id) => {
      if (id === 1004341014) throw new Error('No tab with id: ' + id);
      return { id };
    };
    chrome.tabs.create = async (opts) => {
      globalThis.__createdCount += 1;
      return { id: 900 + globalThis.__createdCount, ...opts };
    };
  `);
  const tab = await h.run(`getOrCreateManagedSilentWeiboTab('https://ai-publish-platform.weibo.com/#/post')`);
  assert.equal(tab.id, 901);
  assert.equal(h.run('globalThis.__createdCount'), 1);
  assert.equal(h.data.__managedSilentWeiboTabId__, 901);
});

test('残留弹窗重载重试期间标签页被关闭时自动重开并继续发布', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`
    let postAttempt = 0;
    chrome.tabs.reload = async (id) => {
      if (postAttempt === 1) throw new Error('No tab with id: ' + id);
    };
    executeInTabDirect = async (id, fn) => {
      if (fn === directWriteCellToDoc) { chrome.runtime.sendMessage({ action: 'TEST_WRITE' }); return { ok: true }; }
      if (fn === directPostToWeiboPlatform) {
        postAttempt += 1;
        if (postAttempt === 1) {
          return { ok: false, submitted: false, error: '页面存在未关闭的弹窗' };
        }
        return { ok: true, postUrl: 'https://weibo.com/123456/ReopenedAfterPopup' };
      }
      return { ok: true };
    };
    globalThis.__getPostAttempt = () => postAttempt;
  `);
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`);
  assert.equal(summary.published, 1);
  assert.equal(summary.writtenBack, 1);
  assert.equal(h.run('globalThis.__getPostAttempt()'), 2);
});

test('日志持久化：新流水线不清空历史日志，异常日志独立留存7天且按scope清理', async () => {
  const h = harness();
  stubPipeline(h, { ok: false, submitted: false, error: '首次报错样本' });
  await assert.rejects(h.run(`startPipeline(${JSON.stringify({ dryRun: false, selectedTasks: [task] })})`), /首次报错样本/);

  stubPipeline(h);
  await h.run(`startPipeline(${JSON.stringify({ dryRun: true, selectedTasks: [task] })})`);

  const logsAfterSecondRun = h.run('state.logs');
  assert.ok(logsAfterSecondRun.some((l) => l.level === 'error' && String(l.detail).includes('首次报错样本')));
  assert.ok(/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(logsAfterSecondRun[0].time));

  for (let k = 0; k < 420; k++) {
    h.run(`appendLog('普通高频信息 ${k}', 'info')`);
  }
  await h.run('errorLogMutationQueue');

  const statusResp = await h.send({ action: 'GET_PIPELINE_STATUS' });
  assert.equal(statusResp.state.logs.length, 400);
  assert.ok(statusResp.errorLogs.some((e) => String(e.detail).includes('首次报错样本')));

  await h.send({ action: 'CLEAR_LOGS', scope: 'run' });
  const afterRunClear = await h.send({ action: 'GET_PIPELINE_STATUS' });
  assert.equal(afterRunClear.state.logs.length, 0);
  assert.ok(afterRunClear.errorLogs.some((e) => String(e.detail).includes('首次报错样本')));

  const now = Date.now();
  await h.run(`chrome.storage.local.set({ errorLogs: [
    { time: '01-01 00:00:00', timestamp: ${now - 8 * 24 * 60 * 60 * 1000}, detail: '超期旧异常', level: 'error' },
    { time: '12-02 12:00:00', timestamp: ${now - 1000}, detail: '近期异常', level: 'error' }
  ] })`);
  const cleanRes = await h.run(`cleanupMaintenanceStorage(${now})`);
  assert.equal(cleanRes.errorLogRemoved, 1);
  assert.equal(h.data.errorLogs.length, 1);
  assert.equal(h.data.errorLogs[0].detail, '近期异常');

  await h.send({ action: 'CLEAR_LOGS', scope: 'error' });
  const afterErrClear = await h.send({ action: 'GET_PIPELINE_STATUS' });
  assert.equal(afterErrClear.errorLogs.length, 0);
});

test('散列发布提交后跳过结果页与微博列表取链，也不报错或写入空链接', async () => {
  const h = harness();
  stubPipeline(h);
  let copyCalls = 0;
  let wbListCalls = 0;
  let writeBackCalls = 0;
  h.run(`const prevExec = executeInTabDirect; executeInTabDirect = async (id, fn, args, ...rest) => {
    if (fn === directPostToWeiboPlatform) {
      return { ok: true, submitted: true, scatterPublish: true, skipLinkExtraction: true, postUrl: '', postEntries: [], accountMatched: true };
    }
    if (fn === directCopyPublishPageResult) { globalThis.__scatterCopyCalls = (globalThis.__scatterCopyCalls || 0) + 1; return { ok: false }; }
    if (fn === directRecoverPublishedWeiboUrl) { globalThis.__scatterListCalls = (globalThis.__scatterListCalls || 0) + 1; return { ok: false }; }
    if (fn === directWriteCellToDoc) { globalThis.__scatterWriteCalls = (globalThis.__scatterWriteCalls || 0) + 1; return { ok: true }; }
    return prevExec(id, fn, args, ...rest);
  };`);
  const scatterTask = { ...task, row: 5, targetCell: 'H5', account: '新浪热点', content: '散列发布测试正文', scatterPublish: true };
  const res = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [scatterTask] })})`);
  assert.equal(res.published, 1);
  assert.equal(res.writtenBack, 0);
  copyCalls = h.run('globalThis.__scatterCopyCalls || 0');
  wbListCalls = h.run('globalThis.__scatterListCalls || 0');
  writeBackCalls = h.run('globalThis.__scatterWriteCalls || 0');
  assert.equal(copyCalls, 0);
  assert.equal(wbListCalls, 0);
  assert.equal(writeBackCalls, 0);
  assert.equal(h.data.publishLedger.length, 1);
  assert.equal(h.data.publishLedger[0].mode, '散列发布');
  assert.equal(h.data.publishLedger[0].submittedWithoutReceipt, false);
  assert.equal(h.data.publishLedger[0].postUrl, '');
});

test('applyResolvedDriveUrlsToTasks 可将 tdimg://img/... 资源键解析为真实图片 URL', async () => {
  const h = harness();
  h.run(`executeInTabDirect = async (tabId, fn, args) => {
    const keys = args[0] || [];
    const out = {};
    for (const k of keys) {
      if (k === 'img/p/2026/mock_a.png') out[k] = 'https://docimg5.docs.qq.com/image/resolved_mock_a.png';
    }
    return out;
  };`);
  await h.run(`(async () => {
    globalThis.__tdTasks = [{ row: 22, imgUrls: ['tdimg://img/p/2026/mock_a.png'] }];
    await applyResolvedDriveUrlsToTasks(10, 'https://docs.qq.com/sheet/DV1VrWktqbHNVT2tR?tab=BB08J2', globalThis.__tdTasks);
  })()`);
  const resolvedTasks = h.run('globalThis.__tdTasks');
  assert.deepEqual([...resolvedTasks[0].imgUrls], ['https://docimg5.docs.qq.com/image/resolved_mock_a.png']);
});

test('钉钉文档可提取 modules.float 浮动图片与文本/公式图片直链', async () => {
  const h = harness();
  const workbook = {
    sheetsMeta: [{ id: 'kgqie6hm', title: '运营文案' }],
    modules: {
      float: {
        'float-13a72cf7-61774': {
          range: ['kgqie6hm', 2, 5, 1, 1],
          payload: {
            type: 'image',
            src: '/core/api/resources/img/float_hash_64',
            srcId: '8a40a099',
          },
        },
        'float-other-sheet': {
          range: ['other_sheet', 2, 5, 1, 1],
          payload: {
            type: 'image',
            src: '/core/api/resources/img/wrong_sheet',
          },
        },
      },
    },
    content: {
      kgqie6hm: {
        rows: [
          [0, 0, [[0, { value: '团队' }], [1, { value: '时间' }], [2, { value: '账号' }], [4, { value: '文案' }], [5, { value: '物料' }], [6, { value: '链接' }]]],
          [2, 0, [[0, { value: '新浪热点' }], [1, { value: '16:25' }], [2, { value: '新浪军事' }], [4, { value: '浮动图测试正文' }]]],
          [3, 0, [[0, { value: '新浪热点' }], [1, { value: '16:40' }], [2, { value: '新浪健康派' }], [4, { value: '公式图片正文' }], [5, { value: '=IMAGE("https://alidocs.dingtalk.com/core/api/resources/img/formula_65.png")' }]]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  const res = await h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)})`);
  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 2);
  assert.equal(res.tasks[0].row, 3);
  assert.deepEqual([...res.tasks[0].imgUrls], ['https://alidocs.dingtalk.com/core/api/resources/img/float_hash_64']);
  assert.equal(res.tasks[1].row, 4);
  assert.deepEqual([...res.tasks[1].imgUrls], ['https://alidocs.dingtalk.com/core/api/resources/img/formula_65.png']);
});

test('连续同批非投票任务在第2条执行前强制刷新发稿页以清空残留状态', async () => {
  const h = harness();
  stubPipeline(h);
  let weiboTabReloads = 0;
  h.chrome.tabs.reload = async () => {
    weiboTabReloads += 1;
  };
  h.run(`
    const prevExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        const acct = args[0]?.account || '默认';
        return { ok: true, submitted: true, postUrl: 'https://weibo.com/100/' + acct, accountMatched: true };
      }
      return prevExec(id, fn, args, ...rest);
    };
  `);
  const t1 = { ...task, row: 16, targetCell: 'H16', account: '新浪热点', content: '第一条测试文案' };
  const t2 = { ...task, row: 17, targetCell: 'H17', account: '苹果君', content: '第二条测试文案' };
  const res = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [t1, t2] })})`);
  assert.equal(res.published, 2);
  assert.equal(weiboTabReloads, 1);
});

test('结果页复制链接超时后立即转入微博列表兜底，不重复卡满多轮55秒超时', async () => {
  const h = harness();
  stubPipeline(h);
  let copyCalls = 0;
  let listCalls = 0;
  h.run(`
    const prevExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        return { ok: false, submitted: true, error: '页面跳转' };
      }
      if (fn === directCopyPublishPageResult) {
        globalThis.__timeoutCopyCalls = (globalThis.__timeoutCopyCalls || 0) + 1;
        throw new Error('executeScript 注入异常: 页面脚本执行超时 (55秒)');
      }
      if (fn === directRecoverPublishedWeiboUrl) {
        globalThis.__timeoutListCalls = (globalThis.__timeoutListCalls || 0) + 1;
        return { ok: true, postUrl: 'https://weibo.com/100/ListRecovered', source: '微博列表获取链接弹窗' };
      }
      return prevExec(id, fn, args, ...rest);
    };
  `);
  const res = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [task] })})`);
  copyCalls = h.run('globalThis.__timeoutCopyCalls || 0');
  listCalls = h.run('globalThis.__timeoutListCalls || 0');
  assert.equal(res.published, 1);
  assert.equal(copyCalls, 1);
  assert.equal(listCalls, 1);
});

test('散列发布12小时内同账号同文案也会被台账防重拦截', async () => {
  const h = harness({
    publishLedger: [{
      id: 'led_scatter_1',
      mode: '散列发布',
      resolvedAccount: '新浪热点',
      fullContent: '散列防重测试正文',
      postUrl: '',
      timestamp: Date.now() - 20 * 60 * 1000,
    }],
  });
  stubPipeline(h);
  const scatterDup = { ...task, row: 18, targetCell: 'H18', account: '新浪热点', content: '散列防重测试正文', scatterPublish: true };
  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [scatterDup] })})`),
    /已拦截重复发博/
  );
});

test('钉钉文档存在配图列时跳过链接列右侧备注说明列中的图片链接', async () => {
  const h = harness();
  const workbook = {
    sheetsMeta: [{ id: 'kgqie6hm', title: '运营文案' }],
    content: {
      kgqie6hm: {
        rows: [
          [0, 0, [[0, { value: '团队' }], [1, { value: '时间' }], [2, { value: '账号' }], [4, { value: '文案' }], [5, { value: '配图' }], [6, { value: '链接' }], [7, { value: '相关说明' }]]],
          [2, 0, [[0, { value: '新浪热点' }], [1, { value: '14:03' }], [2, { value: '硬核大脑' }], [4, { value: '第6行钉钉正文' }], [7, { value: 'https://alidocs.dingtalk.com/core/api/resources/img/not_post_image.png' }]]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  const res = await h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)})`);
  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 1);
  assert.deepEqual([...res.tasks[0].imgUrls], []);
});

test('重开标签页重试命中页内120秒防重复拦截时不得撤销待确认台账和15分钟内容锁', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`
    const prevExec = executeInTabDirect;
    let attempts = 0;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('No tab with id: 7');
        }
        return {
          ok: false,
          submitted: false,
          error: '已拦截重复提交：120秒内该页面已对该博文执行过发布动作，已自动阻断二次点击',
        };
      }
      return prevExec(id, fn, args, ...rest);
    };
  `);
  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [task] })})`),
    /已拦截重复提交/
  );
  assert.ok(h.data.publishLedger.some((item) => item.submittedWithoutReceipt === true));
  const lockKey = `post::${task.account}::${task.content}`;
  assert.equal(typeof h.data.__publishClaims__[lockKey], 'number');
});

test('localimg:// 与 data:image/ 本地配图支持后台拉取、预览、五账号合并群发、定时编辑及过期孤立清理', async () => {
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const oldOrphanTime = Date.now() - 25 * 60 * 60 * 1000;
  const freshOrphanTime = Date.now() - 10 * 60 * 1000;
  const h = harness({
    'localImgAsset:img_shared_1': { id: 'img_shared_1', filename: 'poster1.png', mime: 'image/png', dataUrl: pngDataUrl, createdAt: oldOrphanTime },
    'localImgAsset:img_orphan_old': { id: 'img_orphan_old', filename: 'old.png', mime: 'image/png', dataUrl: pngDataUrl, createdAt: oldOrphanTime },
    'localImgAsset:img_orphan_fresh': { id: 'img_orphan_fresh', filename: 'fresh.png', mime: 'image/png', dataUrl: pngDataUrl, createdAt: freshOrphanTime },
    __localImgAssetIndex__: [
      { id: 'img_shared_1', createdAt: oldOrphanTime },
      { id: 'img_orphan_old', createdAt: oldOrphanTime },
      { id: 'img_orphan_fresh', createdAt: freshOrphanTime },
    ],
    scheduledTasks: [{
      id: 'sched_img_1',
      docName: '任务解析',
      docUrl: '',
      row: '1',
      targetCell: '-',
      account: '账号1',
      content: '定时任务图文',
      imgUrls: ['localimg://img_shared_1'],
      fireAtTimestamp: Date.now() + 600000,
      status: 'pending',
      dryRun: true,
    }],
  });

  // 1. fetchImageAsBase64 & handleFetchPreviewImage 解析 localimg:// 与 data:image/
  const fetchedLocal = await h.run(`fetchImageAsBase64('localimg://img_shared_1')`);
  assert.equal(fetchedLocal.mime, 'image/png');
  assert.equal(fetchedLocal.filename, 'poster1.png');
  assert.equal(fetchedLocal.dataUrl, pngDataUrl);

  const fetchedData = await h.run(`fetchImageAsBase64(${JSON.stringify(pngDataUrl)})`);
  assert.equal(fetchedData.mime, 'image/png');
  assert.equal(fetchedData.dataUrl, pngDataUrl);

  const previewResp = await h.send({ action: 'FETCH_PREVIEW_IMAGE', url: 'localimg://img_shared_1', docUrl: '' });
  assert.equal(previewResp.ok, true);
  assert.equal(previewResp.dataUrl, pngDataUrl);

  // 2. 五账号同文案同 localimg:// 配图自动合并为一次群发并完整携带 imagesData
  const postCalls = [];
  h.context.recordPostCall = (t) => postCalls.push(structuredClone(t));
  stubPipeline(h);
  h.run(`
    const prevExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        recordPostCall(args[0]);
        return {
          ok: true,
          dryRun: false,
          postUrlsByAccount: {
            '账号1': 'https://weibo.com/1001/P1',
            '账号2': 'https://weibo.com/1002/P2',
            '账号3': 'https://weibo.com/1003/P3',
            '账号4': 'https://weibo.com/1004/P4',
            '账号5': 'https://weibo.com/1005/P5',
          },
        };
      }
      return prevExec(id, fn, args, ...rest);
    };
  `);

  const fiveTasks = ['账号1', '账号2', '账号3', '账号4', '账号5'].map((acct, idx) => ({
    docName: '任务解析',
    row: String(idx + 1),
    targetCell: '-',
    account: acct,
    content: '一套图文发五个号',
    imgUrls: ['localimg://img_shared_1'],
  }));
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: fiveTasks })})`);
  assert.equal(summary.published, 5);
  assert.equal(postCalls.length, 1);
  assert.deepEqual([...postCalls[0].accounts], ['账号1', '账号2', '账号3', '账号4', '账号5']);
  assert.equal(postCalls[0].imagesData.length, 1);
  assert.equal(postCalls[0].imagesData[0].dataUrl, pngDataUrl);

  // 3. handleUpdateScheduleTask 支持更新 imgUrls 并过滤重复及超限项
  const updateResp = await h.send({
    action: 'UPDATE_SCHEDULE_TASK',
    taskId: 'sched_img_1',
    updates: { imgUrls: ['localimg://img_shared_1', 'localimg://img_shared_1'] },
  });
  assert.equal(updateResp.ok, true);
  assert.deepEqual([...h.data.scheduledTasks[0].imgUrls], ['localimg://img_shared_1']);

  // 4. pruneOrphanLocalImages 保留被引用的与24小时内的，清理超24小时未引用的孤立图片
  const removedCount = await h.run(`pruneOrphanLocalImages(${Date.now()})`);
  assert.equal(removedCount, 1);
  assert.ok('localImgAsset:img_shared_1' in h.data);
  assert.ok('localImgAsset:img_orphan_fresh' in h.data);
  assert.equal('localImgAsset:img_orphan_old' in h.data, false);
});

test('handleRetryWriteBack 同单元格存在待核对兄弟回执时不报 anchorContent ReferenceError 且同步排程状态', async () => {
  const docUrl = 'https://docs.qq.com/sheet/MIX_SIBLING?tab=s1';
  const h = harness({
    scheduledTasks: [{
      id: 'sched_mix',
      status: 'done',
      docUrl,
      targetSheetId: 's1',
      targetCell: 'H8',
      postUrl: 'https://weibo.com/111/A',
      submittedWithoutReceipt: true,
      writeBackOk: false,
    }],
    publishLedger: [
      { id: 'led_done', scheduleId: 'sched_mix', mode: '真实发布', docUrl, targetSheetId: 's1', targetCell: 'H8', postUrl: 'https://weibo.com/111/A', fullContent: '同格正文A', writeBackOk: false },
      { id: 'led_pending', scheduleId: 'sched_mix', mode: '真实发布', docUrl, targetSheetId: 's1', targetCell: 'H8', postUrl: '', fullContent: '同格正文A', submittedWithoutReceipt: true, writeBackOk: false },
    ],
    __unwrittenReceipts__: [
      { id: 'led_done', scheduleId: 'sched_mix', mode: '真实发布', docUrl, targetSheetId: 's1', targetCell: 'H8', postUrl: 'https://weibo.com/111/A', fullContent: '同格正文A', writeBackOk: false },
      { id: 'led_pending', scheduleId: 'sched_mix', mode: '真实发布', docUrl, targetSheetId: 's1', targetCell: 'H8', postUrl: '', fullContent: '同格正文A', submittedWithoutReceipt: true, writeBackOk: false },
    ],
  });
  h.run(`findOrCreateTab = async () => ({ id: 81 }); waitForTabLoaded = async () => {}; writeTencentCellQuietly = async () => ({ ok: true });`);
  const res = await h.run(`handleRetryWriteBack(${JSON.stringify({
    ledgerId: 'led_done',
    scheduleId: 'sched_mix',
    docUrl,
    targetSheetId: 's1',
    targetCell: 'H8',
    postUrl: 'https://weibo.com/111/A',
  })})`);
  assert.equal(res.ok, true);
  assert.equal(h.data.publishLedger.find((x) => x.id === 'led_done').writeBackOk, true);
  assert.equal(h.data.scheduledTasks[0].writeBackOk, false);
  assert.match(h.data.scheduledTasks[0].writeBackError, /待核对/);
});

test('handleRetryWriteBack 仅传 scheduleId 且排程缺少 writeSnapshot 时仍从 publishLedger.scheduleId 取回快照', async () => {
  const docUrl = 'https://docs.qq.com/sheet/SNAP_LOOKUP?tab=s1';
  const snapshot = { sheetId: 's1', row: 9, headerRow: 1, accountCol: 0, contentCol: 1, linkCol: 7, account: 'Mock账号', content: '快照补写正文', link: '' };
  const h = harness({
    scheduledTasks: [{
      id: 'sched_snap',
      status: 'error',
      error: '之前失败',
      docUrl,
      targetSheetId: 's1',
      targetCell: 'H9',
      postUrl: 'https://weibo.com/111/SNAP9',
      writeBackOk: false,
    }],
    publishLedger: [{
      id: 'led_snap',
      scheduleId: 'sched_snap',
      mode: '真实发布',
      docUrl,
      targetSheetId: 's1',
      targetCell: 'H9',
      postUrl: 'https://weibo.com/111/SNAP9',
      fullContent: '快照补写正文',
      writeSnapshot: snapshot,
      writeBackOk: false,
    }],
  });
  h.run(`
    globalThis.__capturedSnap = null;
    findOrCreateTab = async () => ({ id: 82 });
    waitForTabLoaded = async () => {};
    executeInTabDirect = async (_id, fn, args) => {
      if (fn === directWriteCellToDoc) {
        globalThis.__capturedSnap = args[3];
        return { ok: true };
      }
      return { ok: true };
    };
  `);
  const res = await h.run(`handleRetryWriteBack(${JSON.stringify({
    scheduleId: 'sched_snap',
    docUrl,
    targetSheetId: 's1',
    targetCell: 'H9',
    postUrl: 'https://weibo.com/111/SNAP9',
  })})`);
  assert.equal(res.ok, true);
  assert.equal(h.run(`globalThis.__capturedSnap?.row`), 9);
  assert.equal(h.data.scheduledTasks[0].status, 'done');
  assert.equal(h.data.scheduledTasks[0].writeBackOk, true);
});

test('writeTencentCellQuietly 重开文档标签页返回新 tabId，startPipeline 同步更新 currentDocTab 与 freshDocs', async () => {
  const docUrl = 'https://docs.qq.com/sheet/REOPEN_SYNC?tab=s1';
  const h = harness();
  stubPipeline(h);
  const seenVerifyTabs = [];
  const seenFreshTabs = [];
  h.context.recordVerifyDocTab = (tabId, freshTabId) => {
    seenVerifyTabs.push(tabId);
    seenFreshTabs.push(freshTabId);
  };
  h.chrome.tabs.get = async (id) => {
    if (id === 70) throw new Error('No tab with id: 70');
    return { id, url: id >= 70 && id <= 71 ? docUrl : 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' };
  };
  h.run(`
    let docTabSeq = 0;
    findOrCreateTab = async (matchUrl) => {
      if (String(matchUrl).includes('docs.qq.com')) {
        docTabSeq += 1;
        return { id: docTabSeq === 1 ? 70 : 71, url: '${docUrl}', status: 'complete' };
      }
      return { id: 7, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' };
    };
    waitForTabLoaded = async (id) => ({ id, url: id >= 70 ? '${docUrl}' : 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
    verifyCurrentDocumentTasks = async (docTab, _items, _resAcct, verifySession) => {
      const fresh = verifySession?.freshDocs?.get('${docUrl.split('#')[0]}|s1');
      recordVerifyDocTab(docTab?.id || null, fresh?.tabId || null);
      return { tabId: docTab?.id };
    };
    let postSeq = 0;
    executeInTabDirect = async (id, fn) => {
      if (fn === directWriteCellToDoc) {
        if (id === 70) throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
        return { ok: true, cell: 'E2' };
      }
      if (fn === directPostToWeiboPlatform) {
        postSeq += 1;
        return { ok: true, postUrl: 'https://weibo.com/123456/Reopen' + postSeq, dryRun: false };
      }
      return { ok: true };
    };
  `);
  const t1 = { ...task, id: 't1', row: 2, targetCell: 'E2', docUrl, targetSheetId: 's1', content: '重开同步正文1' };
  const t2 = { ...task, id: 't2', row: 3, targetCell: 'E3', docUrl, targetSheetId: 's1', content: '重开同步正文2' };
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [t1, t2] })})`);
  assert.equal(summary.writtenBack, 2);
  assert.deepEqual(seenVerifyTabs, [70, 71]);
  assert.equal(seenFreshTabs[1], 71);
});

test('startPipeline 弹窗残留重试触发超时时清空旧 postRes，保留待核对账本与内容锁并注入取消标记', async () => {
  const h = harness();
  stubPipeline(h);
  let cancelInjected = false;
  h.chrome.scripting.executeScript = async ({ func, args }) => {
    if (String(func).includes('__weiboSyncCancelledJobs') && Array.isArray(args) && args[0]) {
      cancelInjected = true;
    }
    return [{ result: true }];
  };
  h.run(`
    const prevExec = executeInTabDirect;
    let postAttempt = 0;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        postAttempt += 1;
        if (postAttempt === 1) {
          return { ok: false, submitted: false, error: '页面存在未关闭的弹窗，请先手动取消或关闭后重试' };
        }
        throw new Error('executeScript 注入异常: 页面脚本执行超时 (120秒)');
      }
      if (fn === directCopyPublishPageResult || fn === directRecoverPublishedWeiboUrl) {
        return { ok: false };
      }
      if (typeof fn === 'function' && String(fn).includes('__weiboSyncLastSubmit')) {
        return { submitted: null, unknown: true, reason: 'no_storage', stage: 'upload_images' };
      }
      return prevExec(id, fn, args, ...rest);
    };
  `);
  await assert.rejects(
    h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [task] })})`),
    /页面脚本执行超时/
  );
  assert.equal(cancelInjected, true);
  assert.ok(h.data.publishLedger.some((item) => item.submittedWithoutReceipt === true));
  const lockKey = `post::${task.account}::${task.content}`;
  assert.equal(typeof h.data.__publishClaims__[lockKey], 'number');
});

test('chrome.debugger.onDetach 触发后 startPipeline 会在后续任务重新挂载防降速 debugger', async () => {
  const detachListeners = [];
  const debuggerCalls = [];
  const event = { addListener() {} };
  let data = {};
  const chrome = {
    storage: {
      local: {
        get(keys, cb) {
          const val = Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, structuredClone(data[k])]));
          if (cb) cb(val);
          return Promise.resolve(val);
        },
        async set(v) { data = { ...data, ...structuredClone(v) }; },
        async remove(keys) { for (const k of [].concat(keys || [])) delete data[k]; },
      },
    },
    declarativeNetRequest: { async updateDynamicRules() {} },
    runtime: { onInstalled: event, onStartup: event, onMessage: { addListener() {} }, async sendMessage() {}, async getPlatformInfo() { return {}; } },
    alarms: { get(_n, cb) { cb(undefined); }, async create() {}, async clear() { return true; }, async clearAll() {}, onAlarm: event },
    tabs: {
      async get(id) { return { id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' }; },
      async update(id, v) { return { id, ...v }; },
      async reload() {},
      async create(v) { return { id: 123, ...v }; },
      async query() { return []; },
    },
    windows: { async remove() {}, async update() {} },
    scripting: { async executeScript() { return [{ result: { ok: true } }]; } },
    debugger: {
      onDetach: { addListener(fn) { detachListeners.push(fn); } },
      async attach(target, version) { debuggerCalls.push(['attach', target.tabId, version]); },
      async sendCommand(target, method) { debuggerCalls.push(['cmd', target.tabId, method]); },
      async detach(target) { debuggerCalls.push(['detach', target.tabId]); },
    },
  };
  const ctx = vm.createContext({
    chrome, console, URL, Date,
    setTimeout: (fn, ms) => (ms <= 2000 ? (queueMicrotask(fn), 1) : 1),
    clearTimeout() {}, setInterval() { return 1; }, clearInterval() {},
    fetch() { throw new Error('Network disabled'); },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'), Uint8Array,
  });
  vm.runInContext(source, ctx, { filename: path.join(__dirname, '../background/service_worker.js') });
  ctx.fireDetach = () => detachListeners.forEach((fn) => fn({ tabId: 123 }, 'canceled_by_user'));
  vm.runInContext(`
    verifyCurrentDocumentTasks = async () => {};
    findOrCreateTab = async () => ({ id: 7 });
    waitForTabLoaded = async (id) => ({ id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
    let count = 0;
    executeInTabDirect = async (_id, fn) => {
      if (fn === directPostToWeiboPlatform) {
        count += 1;
        if (count === 1) fireDetach();
        return { ok: true, postUrl: 'https://weibo.com/detail/mock_' + count, dryRun: true };
      }
      return { ok: true };
    };
  `, ctx);
  const t1 = { ...task, id: 'd1', row: 2, content: '第一条演练文案' };
  const t2 = { ...task, id: 'd2', row: 3, content: '第二条演练文案' };
  const summary = await vm.runInContext(`startPipeline(${JSON.stringify({ dryRun: true, silentMode: true, selectedTasks: [t1, t2] })})`, ctx);
  assert.equal(summary.rehearsed, 2);
  const attachCount = debuggerCalls.filter((c) => c[0] === 'attach' && c[1] === 123).length;
  assert.ok(attachCount >= 2, `onDetach 后第二条任务应重新挂载 debugger，实际 attachCount=${attachCount}`);
});

test('Frame removed 遇到静默 SSO 瞬时跳转并在第2次探测回跳发稿页时自动重试发布成功', async () => {
  const h = harness();
  stubPipeline(h);
  let tabGetSeq = 0;
  h.chrome.tabs.get = async (id) => {
    if (id === 123) {
      tabGetSeq += 1;
      // 首次探测处于 CAS 登录瞬跳页，第2次探测已自动跳回发稿中台
      if (tabGetSeq === 4) {
        return { id, url: 'https://cas.erp.sina.com.cn/sso/login?service=weibo', status: 'complete' };
      }
    }
    return { id, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' };
  };
  h.run(`
    const prevExec = executeInTabDirect;
    let postAttempt = 0;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        postAttempt += 1;
        if (postAttempt === 1) {
          throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
        }
        return { ok: true, postUrl: 'https://weibo.com/123456/SsoBounceOk', dryRun: false };
      }
      if (typeof fn === 'function' && String(fn).includes('__weiboSyncLastSubmit')) {
        return { submitted: false, stage: 'wait_editor' };
      }
      return prevExec(id, fn, args, ...rest);
    };
  `);
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [{ ...task, content: 'SSO瞬跳自愈正文' }] })})`);
  assert.equal(summary.published, 1);
  assert.equal(summary.writtenBack, 1);
  assert.equal(h.calls.some((c) => c[0] === 'tab.update' && c[1] === 123 && c[2]?.autoDiscardable === false), true);
});

test('弹窗残留二次重试期间抛出 Frame removed 但页内已记录 submitted 时自动衔接回执提取并完成写回', async () => {
  const h = harness();
  stubPipeline(h);
  h.run(`
    const prevExec = executeInTabDirect;
    let postAttempt = 0;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        postAttempt += 1;
        if (postAttempt === 1) {
          return { ok: false, submitted: false, error: '页面存在未关闭的弹窗，请先手动取消或关闭后重试' };
        }
        throw new Error('executeScript 注入异常: Frame with ID 0 was removed.');
      }
      if (typeof fn === 'function' && String(fn).includes('__weiboSyncLastSubmit')) {
        return { submitted: true, stage: 'before_click_publish' };
      }
      if (fn === directCopyPublishPageResult) {
        return { ok: true, postUrl: 'https://weibo.com/123456/PopupFrameRecovered', source: 'publish_model' };
      }
      return prevExec(id, fn, args, ...rest);
    };
  `);
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, silentMode: true, selectedTasks: [{ ...task, content: '弹窗重试Frame自愈正文' }] })})`);
  assert.equal(summary.published, 1);
  assert.equal(summary.writtenBack, 1);
});

test('用户已打开腾讯文档时，getOrCreateBackgroundTencentWriteTab 创建并复用独立后台写入页以触发云端实时同步', async () => {
  const h = harness();
  const docUrl = 'https://docs.qq.com/sheet/REALTIME_SYNC?tab=BB08J2';
  let createdCount = 0;
  h.chrome.tabs.create = async (opts) => {
    createdCount += 1;
    return { id: 900 + createdCount, url: opts.url, active: false, status: 'complete' };
  };
  h.chrome.tabs.get = async (id) => {
    if (id === 501) return { id: 501, url: docUrl, active: true, status: 'complete' };
    if (id === 901) return { id: 901, url: docUrl, active: false, status: 'complete' };
    throw new Error(`No tab: ${id}`);
  };
  h.run(`waitForTabLoaded = async (id) => ({ id, url: '${docUrl}', active: false, status: 'complete' });`);

  const first = await h.run(`getOrCreateBackgroundTencentWriteTab('${docUrl}', { id: 501, url: '${docUrl}', active: true })`);
  assert.equal(first.id, 901);
  assert.equal(createdCount, 1);

  // 同一文档二次写入应直接复用后台页，不再重复创建
  const second = await h.run(`getOrCreateBackgroundTencentWriteTab('${docUrl}', { id: 501, url: '${docUrl}', active: true })`);
  assert.equal(second.id, 901);
  assert.equal(createdCount, 1);

  // 已经是后台托管页时不得套娃再开新页
  const nested = await h.run(`getOrCreateBackgroundTencentWriteTab('${docUrl}', { id: 901, url: '${docUrl}', active: false })`);
  assert.equal(nested.id, 901);
  assert.equal(createdCount, 1);
});

test('bgTencentTabCleanup 闹钟跨 SW 休眠精准关闭空闲后台腾讯文档页，且不误关用户已激活页面', async () => {
  const h = harness();
  const docUrl1 = 'https://docs.qq.com/sheet/IDLE_CLOSE_1?tab=s1';
  const docUrl2 = 'https://docs.qq.com/sheet/IDLE_CLOSE_2?tab=s1';
  const alarmsCreated = [];
  const removedTabs = [];
  h.chrome.alarms.create = async (name, opts) => {
    alarmsCreated.push({ name, opts });
  };
  h.chrome.tabs.remove = async (id) => {
    removedTabs.push(id);
  };
  h.chrome.tabs.get = async (id) => {
    if (id === 911) return { id: 911, url: docUrl1, active: false, status: 'complete' };
    if (id === 912) return { id: 912, url: docUrl2, active: true, status: 'complete' };
    throw new Error(`No tab: ${id}`);
  };

  await h.run(`scheduleBackgroundTencentTabCleanup('tencent:${docUrl1}', 911, 10000)`);
  await h.run(`scheduleBackgroundTencentTabCleanup('tencent:${docUrl2}', 912, 10000)`);
  assert.ok(alarmsCreated.some((a) => a.name === 'bgTencentTabCleanup'));

  // 模拟 SW 重启清空内存 Map 后，闹钟在到期后触发
  h.run(`managedBackgroundDocTabs.clear();`);
  const res = await h.run(`cleanupExpiredBackgroundTencentTabs(Date.now() + 20000)`);
  assert.equal(res.closed, 1);
  assert.equal(res.remaining, 0);
  // 911(后台非激活) 应被关闭，912(用户已激活查看) 不得被强关
  assert.deepEqual(removedTabs, [911]);
});

test('钉钉后台写入页与静默发博托管页空闲闹钟回收：忙碌/激活态不误关，空闲到期自动关闭', async () => {
  const h = harness();
  const dtUrl = 'https://alidocs.dingtalk.com/i/nodes/MOCK_DT';
  const wbUrl = 'https://ai-publish-platform.weibo.com/#/post';
  const removedTabs = [];
  const alarms = [];
  h.chrome.alarms.create = async (name, opts) => { alarms.push({ name, opts }); };
  h.chrome.tabs.remove = async (id) => { removedTabs.push(id); };
  h.chrome.tabs.get = async (id) => {
    if (id === 921) return { id: 921, url: dtUrl, active: false, status: 'complete' };
    if (id === 922) return { id: 922, url: wbUrl, active: false, status: 'complete' };
    if (id === 923) return { id: 923, url: wbUrl, active: true, status: 'complete' };
    throw new Error(`No tab: ${id}`);
  };

  // 1) 钉钉后台页到期自动关闭
  await h.run(`scheduleBackgroundTencentTabCleanup('dingtalk:${dtUrl}', 921, 5000)`);
  const dtRes = await h.run(`cleanupExpiredBackgroundTencentTabs(Date.now() + 10000)`);
  assert.equal(dtRes.closed, 1);
  assert.deepEqual(removedTabs, [921]);

  // 2) 静默发博页在流水线运行中时不得关闭，应顺延
  h.run(`managedSilentWeiboTabId = 922; state.isRunning = true;`);
  await h.run(`scheduleIdleSilentWeiboTabCleanup(922, 5000)`);
  const busyRes = await h.run(`cleanupIdleSilentWeiboTab(Date.now() + 10000)`);
  assert.equal(busyRes.closed, false);
  assert.equal(busyRes.reason, 'pipeline_busy');
  assert.deepEqual(removedTabs, [921]);

  // 3) 流水线空闲且到期后关闭非激活静默发博页
  h.run(`state.isRunning = false;`);
  await h.run(`scheduleIdleSilentWeiboTabCleanup(922, 5000)`);
  const idleRes = await h.run(`cleanupIdleSilentWeiboTab(Date.now() + 10000)`);
  assert.equal(idleRes.closed, true);
  assert.deepEqual(removedTabs, [921, 922]);

  // 4) 若用户主动切到静默发博页查看（active=true），到期时不强关
  h.run(`managedSilentWeiboTabId = 923;`);
  await h.run(`scheduleIdleSilentWeiboTabCleanup(923, 5000)`);
  const activeRes = await h.run(`cleanupIdleSilentWeiboTab(Date.now() + 10000)`);
  assert.equal(activeRes.closed, false);
  assert.equal(activeRes.reason, 'user_active');
  assert.deepEqual(removedTabs, [921, 922]);
  assert.ok(alarms.some((a) => a.name === 'silentWeiboTabCleanup'));
});

test('方案A：前序任务完成后自动按 FIFO 顺序推进排队的立即发布与手动任务', async () => {
  const h = harness({
    scheduledTasks: [
      { ...task, id: 'sched_q1', status: 'pending', content: '排队任务1' },
      { ...task, id: 'sched_q2', status: 'pending', content: '排队任务2' },
    ],
  });
  h.run(`
    globalThis.__runOrder = [];
    globalThis.__releaseFirst = null;
    startPipeline = async (config) => {
      const tag = (config.selectedTasks && config.selectedTasks[0]?.id) || (config.selectedTasks && config.selectedTasks[0]?.content) || 'manual';
      globalThis.__runOrder.push(tag);
      if (tag === 'sched_q1') {
        await new Promise((resolve) => { globalThis.__releaseFirst = resolve; });
      }
      return { processed: 1, published: 1, writtenBack: 0, queuedWriteBacks: 0, dryRun: false };
    };
  `);

  const r1 = await h.run(`handleFireScheduleNow('sched_q1')`);
  assert.equal(r1.deferred, false);
  await new Promise((r) => setImmediate(r));

  const r2 = await h.run(`handleFireScheduleNow('sched_q2')`);
  assert.equal(r2.deferred, true);
  assert.equal(r2.queuePosition, 1);

  const r3 = await h.send({ action: 'START_PIPELINE', config: { dryRun: false, selectedTasks: [{ ...task, id: 'manual_q3', content: '手动排队任务3' }] } });
  assert.equal(r3.ok, true);
  assert.equal(r3.queued, true);
  assert.equal(r3.queuePosition, 2);

  h.run('globalThis.__releaseFirst();');
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 15));
    const len = h.run('globalThis.__runOrder.length');
    if (len >= 3) break;
  }
  assert.deepEqual(Array.from(h.run('globalThis.__runOrder')), ['sched_q1', 'sched_q2', 'manual_q3']);
  assert.equal(h.run('pipelineQueue.length'), 0);
});

test('方案A：STOP_PIPELINE 清空排队队列并恢复排队定时任务为干净 pending；取消排队任务也会同步出队', async () => {
  const h = harness({
    scheduledTasks: [
      { ...task, id: 'sched_run', status: 'pending' },
      { ...task, id: 'sched_wait1', status: 'pending', fireAtTimestamp: Date.now() + 60000 },
      { ...task, id: 'sched_wait2', status: 'pending', fireAtTimestamp: Date.now() + 120000 },
    ],
  });
  h.run('startPipeline = () => new Promise(() => {});');
  await h.run(`handleFireScheduleNow('sched_run')`);
  await h.run(`handleFireScheduleNow('sched_wait1')`);
  await h.run(`handleFireScheduleNow('sched_wait2')`);
  assert.equal(h.run('pipelineQueue.length'), 2);

  await h.run(`handleCancelScheduleTask('sched_wait1')`);
  assert.equal(h.run('pipelineQueue.length'), 1);

  const stopRes = await h.send({ action: 'STOP_PIPELINE' });
  assert.equal(stopRes.ok, true);
  assert.match(stopRes.message, /清空 1 批排队任务/);
  assert.equal(h.run('pipelineQueue.length'), 0);
  const wait2 = h.data.scheduledTasks.find((t) => t.id === 'sched_wait2');
  assert.equal(wait2.status, 'pending');
  assert.equal(wait2.queuedImmediate, false);
});

test('方案C：asyncWriteBack 模式下发博不等待上一条慢回写，后台串行回写完成后更新账本与状态', async () => {
  const h = harness({
    scheduledTasks: [
      { ...task, id: 'sched_c1', row: 2, targetCell: 'E2', content: '异步文案1', status: 'firing', fromSchedule: true },
      { ...task, id: 'sched_c2', row: 3, targetCell: 'E3', content: '异步文案2', status: 'firing', fromSchedule: true },
    ],
  });
  stubPipeline(h);
  h.run(`
    globalThis.__events = [];
    globalThis.__writeResolvers = [];
    let postSeq = 0;
    const origExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, args, ...rest) => {
      if (fn === directPostToWeiboPlatform) {
        postSeq += 1;
        globalThis.__events.push('post:' + postSeq);
        return { ok: true, postUrl: 'https://weibo.com/123456/AsyncPost' + postSeq, dryRun: false };
      }
      if (fn === directWriteCellToDoc) {
        globalThis.__events.push('write_start:' + args[0]);
        await new Promise((resolve) => globalThis.__writeResolvers.push(resolve));
        globalThis.__events.push('write_end:' + args[0]);
        return { ok: true, cell: args[0] };
      }
      return origExec(id, fn, args, ...rest);
    };
  `);

  const batch = [
    { ...task, id: 'sched_c1', row: 2, targetCell: 'E2', content: '异步文案1', fromSchedule: true },
    { ...task, id: 'sched_c2', row: 3, targetCell: 'E3', content: '异步文案2', fromSchedule: true },
  ];
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, asyncWriteBack: true, selectedTasks: batch })})`);
  assert.equal(summary.published, 2);
  assert.equal(summary.queuedWriteBacks, 2);
  assert.equal(summary.writtenBack, 0);

  // 第 2 条发博必须在第 1 条慢回写结束前就已经完成
  const eventsBeforeResolve = h.run('globalThis.__events.slice()');
  assert.ok(eventsBeforeResolve.includes('post:1'));
  assert.ok(eventsBeforeResolve.includes('post:2'));
  assert.equal(eventsBeforeResolve.includes('write_end:E2'), false);
  assert.equal(h.run('asyncWriteBackState.pending'), 2);
  assert.equal(h.data.scheduledTasks[0].writeBackPending, true);

  // 异步回写进行中时，autoRetryUnwrittenReceipts 与后台页清理必须退避
  const autoRetrySkipped = await h.run('autoRetryUnwrittenReceipts()');
  assert.equal(autoRetrySkipped, 0);
  const cleanupBusy = await h.run('cleanupExpiredBackgroundTencentTabs(Date.now() + 99999)');
  assert.equal(cleanupBusy.reason, 'writeback_busy');

  // 逐个放行后台串行回写
  for (let round = 0; round < 10; round++) {
    h.run('while (globalThis.__writeResolvers.length) globalThis.__writeResolvers.shift()();');
    await new Promise((r) => setTimeout(r, 15));
    if (h.run('asyncWriteBackState.pending') === 0) break;
  }

  assert.equal(h.run('asyncWriteBackState.pending'), 0);
  assert.equal(h.data.scheduledTasks.every((t) => t.status === 'done' && t.writeBackOk === true && t.writeBackPending === false), true);
  assert.equal(h.data.publishLedger.every((item) => item.writeBackOk === true && item.writeBackPending === false), true);
  assert.equal(h.data.__unwrittenReceipts__.length, 0);
});

test('方案C：异步回写失败时保留已发回执与报错，清除 writeBackPending 允许后续补写', async () => {
  const h = harness({
    scheduledTasks: [{ ...task, id: 'sched_cfail', status: 'firing', fromSchedule: true }],
  });
  stubPipeline(h);
  h.run(`
    const origExec = executeInTabDirect;
    executeInTabDirect = async (id, fn, ...rest) => {
      if (fn === directWriteCellToDoc) throw new Error('Mock异步回写网络断开');
      return origExec(id, fn, ...rest);
    };
  `);
  const summary = await h.run(`startPipeline(${JSON.stringify({ dryRun: false, asyncWriteBack: true, selectedTasks: [{ ...task, id: 'sched_cfail', fromSchedule: true }] })})`);
  assert.equal(summary.published, 1);
  assert.equal(summary.queuedWriteBacks, 1);

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 10));
    if (h.run('asyncWriteBackState.pending') === 0) break;
  }

  const saved = h.data.scheduledTasks[0];
  assert.equal(saved.status, 'done');
  assert.equal(saved.postUrl, 'https://weibo.com/123456/Abc123');
  assert.equal(saved.writeBackOk, false);
  assert.equal(saved.writeBackPending, false);
  assert.match(saved.writeBackError, /Mock异步回写网络断开/);
  assert.equal(h.data.publishLedger.length, 1);
  assert.equal(h.data.publishLedger[0].writeBackOk, false);
  assert.equal(h.data.publishLedger[0].writeBackPending, false);
  assert.match(h.data.publishLedger[0].writeBackError, /Mock异步回写网络断开/);
});

test('pruneOrphanLocalImages 保留快捷发博草稿中引用的 localimg 图片', async () => {
  const oldTs = Date.now() - 48 * 60 * 60 * 1000;
  const h = harness({
    __localImgAssetIndex__: [
      { id: 'img_qp_keep', createdAt: oldTs },
      { id: 'img_orphan_drop', createdAt: oldTs },
    ],
    'localImgAsset:img_qp_keep': { id: 'img_qp_keep', dataUrl: 'data:image/png;base64,AA==' },
    'localImgAsset:img_orphan_drop': { id: 'img_orphan_drop', dataUrl: 'data:image/png;base64,BB==' },
    quickPostDraft: {
      accounts: ['新浪热点'],
      content: '草稿文案',
      imgUrls: [{ url: 'localimg://img_qp_keep', filename: 'a.png' }],
    },
  });
  const removed = await h.run('pruneOrphanLocalImages()');
  assert.equal(removed, 1);
  assert.ok(h.data['localImgAsset:img_qp_keep']);
  assert.equal(h.data['localImgAsset:img_orphan_drop'], undefined);
});

test('微博完整复制旁路桥接：捕获bid并拉取ajax原图，匹配粘贴正文后落盘localimg且拒绝无关文本', async () => {
  const h = harness();
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  h.context.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/ajax/statuses/show?id=RxhqWeD2j')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: 1,
          mblogid: 'RxhqWeD2j',
          text_raw: '#测试桥接话题# 这是一条带两张原图的测试微博全文 网页链接',
          pic_ids: ['p1', 'p2'],
          pic_infos: {
            p1: { largest: { url: 'https://wx1.sinaimg.cn/large/p1.jpg' } },
            p2: { mw2000: { url: 'https://wx2.sinaimg.cn/mw2000/p2.png' } },
          },
        }),
      };
    }
    if (u.includes('sinaimg.cn')) {
      return {
        ok: true,
        status: 200,
        blob: async () => ({ arrayBuffer: async () => fakePng.buffer.slice(fakePng.byteOffset, fakePng.byteOffset + fakePng.byteLength) }),
      };
    }
    return { ok: false, status: 404 };
  };

  assert.equal(h.run(`normalizeWeiboBridgeImageUrl('https://wx1.sinaimg.cn/orj360/abc.jpg')`), 'https://wx1.sinaimg.cn/large/abc.jpg');
  assert.equal(h.run(`normalizeWeiboBridgeImageUrl('https://tvax1.sinaimg.cn/crop.0.0.100/avatar.jpg')`), '');

  const capRes = await h.send({
    action: 'WEIBO_TOOLKIT_COPY_CAPTURE',
    payload: {
      bid: 'RxhqWeD2j',
      domImageUrls: ['https://wx1.sinaimg.cn/orj360/p1.jpg'],
      cardText: '#测试桥接话题# 这是一条带两张原图的测试微博',
    },
  });
  assert.equal(capRes.ok, true);

  // 无关文案不命中
  const missRes = await h.send({
    action: 'MATCH_WEIBO_COPY_BRIDGE',
    pastedText: '完全不相关的另一段聊天记录内容',
  });
  assert.equal(missRes.ok, true);
  assert.equal(missRes.matched, false);
  assert.equal(missRes.images.length, 0);

  // 清洗后的完整复制文案命中并自动下载 2 张原图落盘为 localimg://
  const hitRes = await h.send({
    action: 'MATCH_WEIBO_COPY_BRIDGE',
    pastedText: '#测试桥接话题# 这是一条带两张原图的测试微博全文',
  });
  assert.equal(hitRes.ok, true);
  assert.equal(hitRes.matched, true);
  assert.equal(hitRes.images.length, 2);
  assert.ok(hitRes.images.every((img) => String(img.url).startsWith('localimg://') && String(img.dataUrl).startsWith('data:image/png;base64,')));
  assert.equal((h.data.__localImgAssetIndex__ || []).length, 2);
});

test('Weibo Toolkit 旁路桥接：纯视频微博（接口 pic_ids 为空）绝不把 DOM 视频封面误导入为配图', async () => {
  const h = harness();
  let sinaimgFetchCount = 0;
  h.context.fetch = async (url) => {
    const u = String(url);
    if (u.includes('weibo.com/ajax/statuses/show?id=VideoOnlyBid')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: 1,
          mblogid: 'VideoOnlyBid',
          text_raw: '#厉娜说看许飞唱歌有点心疼# 《后会友期》纯视频博文 http://t.cn/AXQDwE15',
          pic_ids: [],
          pic_infos: {},
          page_info: {
            type: 'video',
            page_pic: 'https://wx3.sinaimg.cn/orj480/video_cover_poster.jpg',
          },
        }),
      };
    }
    if (u.includes('sinaimg.cn')) {
      sinaimgFetchCount += 1;
      return { ok: true, status: 200, blob: async () => ({ arrayBuffer: async () => new ArrayBuffer(8) }) };
    }
    return { ok: false, status: 404 };
  };

  const capRes = await h.send({
    action: 'WEIBO_TOOLKIT_COPY_CAPTURE',
    payload: {
      bid: 'VideoOnlyBid',
      // 模拟 DOM 侧意外扫到了视频封面图
      domImageUrls: ['https://wx3.sinaimg.cn/orj480/video_cover_poster.jpg'],
      cardText: '#厉娜说看许飞唱歌有点心疼# 《后会友期》纯视频博文',
    },
  });
  assert.equal(capRes.ok, true);

  const matchRes = await h.send({
    action: 'MATCH_WEIBO_COPY_BRIDGE',
    pastedText: '#厉娜说看许飞唱歌有点心疼# 《后会友期》纯视频博文 http://t.cn/AXQDwE15',
  });
  assert.equal(matchRes.ok, true);
  assert.equal(matchRes.matched, true);
  assert.equal(matchRes.images.length, 0);
  assert.equal(sinaimgFetchCount, 0);

  // 场景 2：即使接口请求失败（dom-fallback）且 DOM 带入封面图，只要是视频卡或带 t.cn 短链也不导入未校验 DOM 图
  h.context.fetch = async () => ({ ok: false, status: 403 });
  await h.send({
    action: 'WEIBO_TOOLKIT_COPY_CAPTURE',
    payload: {
      bid: 'VideoFallbackFail',
      isVideoCard: true,
      domImageUrls: ['https://wx3.sinaimg.cn/orj480/video_cover_poster2.jpg'],
      cardText: '#视频回退兜底测试# 纯视频博文',
    },
  });
  const fallbackRes = await h.send({
    action: 'MATCH_WEIBO_COPY_BRIDGE',
    pastedText: '#视频回退兜底测试# 纯视频博文 http://t.cn/AXQDwE15',
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.matched, true);
  assert.equal(fallbackRes.images.length, 0);

  // 场景 3：旧 schemaVersion 缓存会被自动作废，不再把重载前的视频封面吐出来
  h.data.__weiboCopyBridgeCache__ = {
    bid: 'OldStale',
    cardText: '#厉娜说看许飞唱歌有点心疼# 旧缓存测试',
    imageUrls: ['https://wx3.sinaimg.cn/large/stale_cover.jpg'],
    phase: 'ready',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  };
  const staleRes = await h.send({
    action: 'MATCH_WEIBO_COPY_BRIDGE',
    pastedText: '#厉娜说看许飞唱歌有点心疼# 旧缓存测试',
  });
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.matched, false);
  assert.equal(staleRes.images.length, 0);
});

test('clearQuickPostDraftContentIfMatches：正文与转发链匹配时清理草稿内容但保留已选账号，已改写新文案时不误清', async () => {
  const h = harness({
    quickPostDraft: {
      accounts: ['新浪热点', '新浪AI'],
      content: '#散列首条清理# 正文A',
      repostUrl: 'https://weibo.com/1/Orig',
      commentOriginal: true,
      imgUrls: [{ url: 'localimg://img_1', filename: 'a.png', mime: 'image/png' }],
    },
  });

  // 文案不匹配时不误清
  const skipped = await h.run(`clearQuickPostDraftContentIfMatches('#别的文案# 正文B', '')`);
  assert.equal(skipped, false);
  assert.equal(h.data.quickPostDraft.content, '#散列首条清理# 正文A');

  // 匹配时清空正文、转发链与配图，但保留已选账号
  const cleared = await h.run(`clearQuickPostDraftContentIfMatches('#散列首条清理# 正文A', 'https://weibo.com/1/Orig')`);
  assert.equal(cleared, true);
  assert.deepEqual(Array.from(h.data.quickPostDraft.accounts), ['新浪热点', '新浪AI']);
  assert.equal(h.data.quickPostDraft.content, '');
  assert.equal(h.data.quickPostDraft.repostUrl, '');
  assert.equal(h.data.quickPostDraft.commentOriginal, false);
  assert.equal(h.data.quickPostDraft.imgUrls.length, 0);
});

test('SEND_WEIBO_TO_QUICK_POST：直接覆盖快捷直发正文与配图，保留已选账号，且视频帖不误带封面', async () => {
  const h = harness({
    quickPostDraft: {
      accounts: ['民生温度计', '瑞峰财经'],
      content: '旧草稿文案',
      repostUrl: 'https://weibo.com/1/OldRepost',
      commentOriginal: true,
      imgUrls: [{ url: 'localimg://old_img', filename: 'old.png', mime: 'image/png' }],
    },
    lastActivePopupTab: 'sync',
  });

  // 场景 1：带图微博（copiedText 优先，接口权威 2 张原图覆盖旧配图，保留 2 个已选账号）
  const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  h.context.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/ajax/statuses/show?id=PhotoBid01')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: 1,
            mblogid: 'PhotoBid01',
            text_raw: '#接口正文# 测试',
            pic_ids: ['p1', 'p2'],
            pic_infos: {
              p1: { large: { url: 'https://wx1.sinaimg.cn/large/p1.jpg' } },
              p2: { large: { url: 'https://wx2.sinaimg.cn/large/p2.jpg' } },
            },
          };
        },
      };
    }
    if (u.includes('sinaimg.cn/large/p1.jpg') || u.includes('sinaimg.cn/large/p2.jpg')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'image/jpeg' },
        blob: async () => ({
          type: 'image/jpeg',
          arrayBuffer: async () => fakeJpg.buffer.slice(fakeJpg.byteOffset, fakeJpg.byteOffset + fakeJpg.byteLength),
        }),
      };
    }
    throw new Error('Unexpected fetch: ' + u);
  };

  const photoRes = await h.send({
    action: 'SEND_WEIBO_TO_QUICK_POST',
    payload: {
      bid: 'PhotoBid01',
      copiedText: '#完整直发测试# 这是 Toolkit 提取的完整正文',
      domImageUrls: [],
      isVideoCard: false,
    },
  });
  assert.equal(photoRes.ok, true);
  assert.equal(photoRes.imageCount, 2);
  assert.equal(photoRes.preservedAccounts, 2);
  assert.equal(h.data.lastActivePopupTab, 'quickPost');
  assert.deepEqual(Array.from(h.data.quickPostDraft.accounts), ['民生温度计', '瑞峰财经']);
  assert.equal(h.data.quickPostDraft.content, '#完整直发测试# 这是 Toolkit 提取的完整正文');
  assert.equal(h.data.quickPostDraft.repostUrl, '');
  assert.equal(h.data.quickPostDraft.commentOriginal, false);
  assert.equal(h.data.quickPostDraft.imgUrls.length, 2);
  assert.ok(h.data.quickPostDraft.imgUrls[0].url.startsWith('localimg://'));

  // 场景 2：纯视频微博且无 copiedText 时，回退接口正文 + 视频短链，且不导入视频封面图
  h.context.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/ajax/statuses/show?id=VideoBid02')) {
      return {
        ok: true,
        async json() {
          return {
            ok: 1,
            mblogid: 'VideoBid02',
            text_raw: '【#视频直发兜底#】完整正文',
            page_info: {
              type: 'video',
              short_url: 'https://t.cn/AXVideo02',
              page_pic: 'https://wx3.sinaimg.cn/large/cover02.jpg',
            },
            pic_ids: ['cover02'],
            pic_infos: {
              cover02: { large: { url: 'https://wx3.sinaimg.cn/large/cover02.jpg' } },
            },
          };
        },
      };
    }
    throw new Error('Unexpected fetch: ' + u);
  };

  const videoRes = await h.send({
    action: 'SEND_WEIBO_TO_QUICK_POST',
    payload: {
      bid: 'VideoBid02',
      copiedText: '',
      domImageUrls: ['https://wx3.sinaimg.cn/large/cover02.jpg'],
      isVideoCard: true,
    },
  });
  assert.equal(videoRes.ok, true);
  assert.equal(videoRes.imageCount, 0);
  assert.deepEqual(Array.from(h.data.quickPostDraft.accounts), ['民生温度计', '瑞峰财经']);
  assert.equal(h.data.quickPostDraft.content, '【#视频直发兜底#】完整正文 http://t.cn/AXVideo02');
  assert.equal(h.data.quickPostDraft.imgUrls.length, 0);
});

test('快捷发博含新浪热点独立首发标记时：先单独发布新浪热点，再合并群发组内其余账号', async () => {
  const dispatchedBatches = [];
  let reloadCount = 0;
  const h = harness({});
  stubPipeline(h);
  h.context.dispatchedBatches = dispatchedBatches;
  h.context.chrome.tabs.reload = async () => {
    reloadCount++;
  };
  h.run(`executeInTabDirect = async (id, func, args) => {
    if (func === directCheckWeiboPlatformReady) return { ok: true, ready: true };
    if (func === directPostToWeiboPlatform) {
      const taskArg = args[0] || {};
      const accts = Array.isArray(taskArg.accounts) && taskArg.accounts.length ? taskArg.accounts.slice() : [taskArg.account];
      dispatchedBatches.push(accts);
      const urls = {};
      accts.forEach((a, idx) => {
        urls[a] = 'https://weibo.com/100001/Batch' + dispatchedBatches.length + '_' + (idx + 1);
      });
      return { ok: true, submitted: true, postUrl: urls[accts[0]], postUrlsByAccount: urls };
    }
    return { ok: true };
  };`);

  const selectedTasks = [
    { docId: 'quick_post', docName: '快捷发博', row: 1, targetCell: '-', account: '新浪热点', content: '#热点首发测试# 同文案内容', imgUrls: [], publishFirstSolo: true },
    { docId: 'quick_post', docName: '快捷发博', row: 2, targetCell: '-', account: '民生温度计', content: '#热点首发测试# 同文案内容', imgUrls: [], publishFirstSolo: false },
    { docId: 'quick_post', docName: '快捷发博', row: 3, targetCell: '-', account: '瑞峰财经', content: '#热点首发测试# 同文案内容', imgUrls: [], publishFirstSolo: false },
  ];

  const summary = await h.run(`startPipeline(${JSON.stringify({ docs: [], dryRun: false, silentMode: true, selectedTasks })})`);
  assert.equal(summary.published, 3);
  assert.equal(dispatchedBatches.length, 2);
  assert.deepEqual(Array.from(dispatchedBatches[0]), ['新浪热点']);
  assert.deepEqual(Array.from(dispatchedBatches[1]), ['民生温度计', '瑞峰财经']);
  assert.equal(reloadCount, 1);
});

test('SEND_WEIBO_TO_QUICK_POST：识别为投票微博时直接解析出投票任务卡片并保留快捷直发原草稿', async () => {
  const h = harness({
    lastActivePopupTab: 'quickPost',
    quickPostDraft: {
      accounts: ['新浪热点', '民生温度计'],
      content: '快捷直发原有草稿不能被投票覆盖',
      repostUrl: '',
      commentOriginal: false,
      imgUrls: [],
    },
    cachedParsedTasks: [{ id: 'old_1', account: '新浪AI', content: '旧解析任务' }],
  });
  let deepCloneCalls = 0;
  h.context.__onDeepClone = () => { deepCloneCalls++; };
  h.run(`extractPollFromWeiboUrl = async (url) => {
    __onDeepClone();
    if (String(url).includes('5199999999999999')) {
      return { content: '深度克隆正文', pollTitle: '你更看好谁', pollOptions: ['甲方', '乙方', '丙方', '丁方'] };
    }
    throw new Error('模拟深度克隆失败');
  };`);

  h.context.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/ajax/statuses/show?id=VoteBid01')) {
      return {
        ok: true,
        async json() {
          return {
            ok: 1,
            idstr: '5123456789012345',
            mblogid: 'VoteBid01',
            user: { id: 1618051664 },
            text_raw: '#你支持哪一方# 欢迎参与投票 http://t.cn/VoteShort01',
            page_info: {
              object_type: 'vote',
              object_id: '1022:23171620260101',
              page_url: 'https://vote.weibo.com/h5/index/index?vote_id=123',
              vote_info: {
                question: '你支持哪一方？',
                vote_options: [{ title: '支持正方' }, { title: '支持反方' }],
              },
            },
          };
        },
      };
    }
    throw new Error('Unexpected fetch: ' + u);
  };

  // 场景 1：接口直接含完整 2 项投票，0 额外开窗直接解析出投票任务卡片
  const voteRes = await h.send({
    action: 'SEND_WEIBO_TO_QUICK_POST',
    payload: {
      bid: 'VoteBid01',
      copiedText: '#你支持哪一方# 欢迎参与投票 http://t.cn/VoteShort01',
      isVoteCard: false,
    },
  });
  assert.equal(voteRes.ok, true);
  assert.equal(voteRes.targetTab, 'parser');
  assert.equal(voteRes.isVote, true);
  assert.equal(voteRes.pollParsed, true);
  assert.equal(voteRes.pollTitle, '你支持哪一方？');
  assert.equal(voteRes.pollOptionCount, 2);
  assert.equal(deepCloneCalls, 0);
  assert.equal(h.data.lastActivePopupTab, 'parser');
  assert.equal(h.data.cachedParsedInput, 'https://weibo.com/1618051664/VoteBid01');
  assert.equal(h.data.cachedParsedTasks.length, 1);
  assert.equal(h.data.cachedParsedTasks[0].docName, '投票克隆');
  assert.equal(h.data.cachedParsedTasks[0].content, '#你支持哪一方# 欢迎参与投票');
  assert.equal(h.data.cachedParsedTasks[0].poll.title, '你支持哪一方？');
  assert.deepEqual(Array.from(h.data.cachedParsedTasks[0].poll.options), ['支持正方', '支持反方']);
  // 快捷直发原有草稿和已选账号不被污染
  assert.equal(h.data.quickPostDraft.content, '快捷直发原有草稿不能被投票覆盖');
  assert.deepEqual(Array.from(h.data.quickPostDraft.accounts), ['新浪热点', '民生温度计']);

  // 场景 2：接口未返回选项，前端 DOM isVoteCard 触发后台深度克隆并直接产出 4 项投票任务
  h.context.fetch = async () => ({ ok: false });
  const domVoteRes = await h.send({
    action: 'SEND_WEIBO_TO_QUICK_POST',
    payload: {
      bid: '',
      mid: '5199999999999999',
      postUrl: 'https://weibo.com/detail/5199999999999999',
      copiedText: 'DOM投票卡片正文',
      isVoteCard: true,
    },
  });
  assert.equal(domVoteRes.ok, true);
  assert.equal(domVoteRes.targetTab, 'parser');
  assert.equal(domVoteRes.pollParsed, true);
  assert.equal(domVoteRes.pollOptionCount, 4);
  assert.equal(deepCloneCalls, 1);
  assert.equal(h.data.cachedParsedTasks.length, 1);
  assert.deepEqual(Array.from(h.data.cachedParsedTasks[0].poll.options), ['甲方', '乙方', '丙方', '丁方']);

  // 场景 3：深度克隆也失败时优雅降级为填入链接输入框，不丢任务
  const fallbackRes = await h.send({
    action: 'SEND_WEIBO_TO_QUICK_POST',
    payload: {
      bid: '',
      mid: '5188888888888888',
      postUrl: 'https://weibo.com/detail/5188888888888888',
      copiedText: '降级投票卡片正文',
      isVoteCard: true,
    },
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.targetTab, 'parser');
  assert.equal(fallbackRes.pollParsed, false);
  assert.equal(h.data.cachedParsedInput, 'https://weibo.com/detail/5188888888888888');
  assert.equal(h.data.cachedParsedTasks.length, 0);

  // 场景 4：回归防脏文本：即使 copiedText 混入投票卡片重复标题、票数与选项行，优先使用接口纯正文且从 page_info 提取投票标题
  h.context.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/ajax/statuses/show?id=VoteDirty04')) {
      return {
        ok: true,
        async json() {
          return {
            ok: 1,
            idstr: '5123456789099999',
            mblogid: 'VoteDirty04',
            user: { id: 1618051664 },
            text_raw: '#热知识点# 亲朋无一字，________ http://t.cn/VoteDirty',
            page_info: {
              object_type: 'vote',
              content1: '亲朋无一字，________',
              card_info: {
                vote_info: {
                  items: [
                    { title: '凭轩涕泗流' },
                    { title: '老病有孤舟' },
                    { title: '戎马关山北' },
                    { title: '今上岳阳楼' },
                  ],
                },
              },
            },
          };
        },
      };
    }
    throw new Error('Unexpected fetch: ' + u);
  };
  const cleanRes = await h.send({
    action: 'SEND_WEIBO_TO_QUICK_POST',
    payload: {
      bid: 'VoteDirty04',
      copiedText: '#热知识点# 亲朋无一字，________\n亲朋无一字，________\n14\n凭轩涕泗流\n56\n老病有孤舟\n12\n戎马关山北\n今上岳阳楼',
      isVoteCard: false,
    },
  });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.pollParsed, true);
  assert.equal(cleanRes.pollTitle, '亲朋无一字，________');
  assert.equal(h.data.cachedParsedTasks[0].content, '#热知识点# 亲朋无一字，________');
  assert.equal(h.data.cachedParsedTasks[0].poll.title, '亲朋无一字，________');
  assert.deepEqual(
    Array.from(h.data.cachedParsedTasks[0].poll.options),
    ['凭轩涕泗流', '老病有孤舟', '戎马关山北', '今上岳阳楼']
  );

  // 场景 5：纯兜底去冗余函数校验（无 API 正文时也能剥离混入 copiedText 的标题/票数/选项）
  const stripped = h.run(`cleanVotePostBodyText(${JSON.stringify(
    '#热知识点# 亲朋无一字，________\n亲朋无一字，________\n14\n凭轩涕泗流\n56\n老病有孤舟\n戎马关山北\n今上岳阳楼'
  )}, ['凭轩涕泗流', '老病有孤舟', '戎马关山北', '今上岳阳楼'], '亲朋无一字，________')`);
  assert.equal(stripped, '#热知识点# 亲朋无一字，________');
});








