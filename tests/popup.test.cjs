const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '../popup/popup.js');
const html = fs.readFileSync(path.join(__dirname, '../popup/popup.html'), 'utf8');

class Element {
  constructor() {
    this.listeners = new Map();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.value = '';
    this.textContent = '';
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 100;
    this.checked = false;
    this.disabled = false;
    this._html = '';
    this.nodes = new Map();
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      contains: (name) => this.classes.has(name),
      toggle: (name, value = !this.classes.has(name)) => value ? this.classes.add(name) : this.classes.delete(name),
    };
  }
  set className(value) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  set innerHTML(value) { this._html = value; this.children = []; this.nodes.clear(); }
  get innerHTML() { return this._html; }
  addEventListener(name, fn) {
    this.listeners.set(name, [...(this.listeners.get(name) || []), fn]);
  }
  async emit(name, event = {}) {
    for (const fn of this.listeners.get(name) || []) await fn({ target: this, ...event });
  }
  click() { return this.emit('click'); }
  appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
  prepend(child) { this.children.unshift(child); child.parentElement = this; return child; }
  insertBefore(child, ref) {
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    child.parentElement = this;
    return child;
  }
  get firstChild() { return this.children[0] || null; }
  removeChild(child) { this.children = this.children.filter((el) => el !== child); return child; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((el) => el !== this); }
  focus() {}
  querySelector(selector) {
    if (selector === '.task-done-badge') return this.children.find((el) => el.classList.contains('task-done-badge')) || null;
    if (!this.nodes.has(selector)) {
      const node = new Element();
      if (selector === '.task-item-cb') {
        const match = this._html.match(/<input[^>]*class="task-item-cb"[^>]*>/);
        node.dataset.taskIndex = match?.[0].match(/data-task-index="(\d+)"/)?.[1];
        node.checked = /\schecked(?:\s|>)/.test(match?.[0] || '');
      }
      if (selector === '.task-delete-btn') {
        const match = this._html.match(/<button[^>]*class="[^"]*task-delete-btn[^"]*"[^>]*>/);
        node.dataset.taskIndex = match?.[0].match(/data-task-index="(\d+)"/)?.[1];
      }
      node.closest = (selector) => selector === '.task-item-card' ? this : null;
      this.nodes.set(selector, node);
    }
    return this.nodes.get(selector);
  }
  querySelectorAll(selector) {
    if (selector === '.chip') return this.chips || [];
    if (selector === '.task-item-card') return this.children.filter((el) => el.classList.contains('task-item-card'));
    if (['.task-item-cb', '.task-item-cb:checked', '.sched-card-header', '.task-delete-btn'].includes(selector)) {
      const cards = this.children.filter((el) => el.classList.contains('task-item-card'));
      const subSel = selector.endsWith(':checked') ? '.task-item-cb' : selector;
      const nodes = cards.map((card) => card.querySelector(subSel));
      return selector.endsWith(':checked') ? nodes.filter((node) => node.checked) : nodes;
    }
    if (selector === '.filter-chip') {
      if (!this.nodes.has(selector)) this.nodes.set(selector, [...this._html.matchAll(/data-doc="([^"]+)"/g)].map((match) => {
        const chip = new Element();
        chip.dataset.doc = match[1];
        return chip;
      }));
      return this.nodes.get(selector);
    }
    return [];
  }
}

async function loadPopup(stored = {}, responses = {}, overrides = {}) {
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1], new Element()]));
  elements.get('dryRunToggle').checked = true;
  elements.get('silentModeToggle').checked = true;
  elements.get('btnStop').disabled = true;
  elements.get('btnParserRunNow').disabled = true;
  elements.get('btnParserToSchedule').disabled = true;
  elements.get('schedDocFilter').value = 'all';
  elements.get('ledgerDocFilter').value = 'all';
  const aliasChip = new Element();
  aliasChip.dataset = { aliasFrom: '测试', aliasTo: '测试账号' };
  const delayChip = new Element();
  delayChip.dataset = { min: '10' };
  const editChip = new Element();
  editChip.dataset = { editMin: '30' };
  const schedFilterChips = ['pending', 'error', 'done', 'all'].map((f) => {
    const c = new Element();
    c.dataset = { filter: f };
    if (f === 'pending') c.classList.add('active');
    return c;
  });
  elements.get('quickAliasChips').chips = [aliasChip];
  const storage = { scheduledTasks: [], schedulePaused: true, ...stored };
  const sent = [];
  const alerts = [];
  const messages = [];
  let ready;
  const document = {
    addEventListener: (name, fn) => { if (name === 'DOMContentLoaded') ready = fn; },
    getElementById(id) {
      if (elements.has(id)) return elements.get(id);
      for (const el of elements.values()) {
        const found = el.children.find((child) => child.id === id);
        if (found) return found;
      }
      return null;
    },
    createElement: () => new Element(),
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === '.chip') return [aliasChip, delayChip, editChip];
      if (selector === '.chip[data-min]') return [delayChip];
      if (selector === '[data-edit-min]') return [editChip];
      if (selector.includes('#schedFilterChips')) return schedFilterChips;
      return [];
    },
  };
  const storageGetCalls = [];
  const chrome = {
    storage: { local: {
      get(keys, callback) {
        storageGetCalls.push([...keys]);
        const result = Object.fromEntries(keys.filter((key) => key in storage).map((key) => [key, structuredClone(storage[key])]));
        if (callback) { queueMicrotask(() => callback(result)); return; }
        return Promise.resolve(result);
      },
      set(values) { Object.assign(storage, structuredClone(values)); return Promise.resolve(); },
    } },
    runtime: {
      getURL: (file) => file,
      onMessage: { addListener: (fn) => messages.push(fn) },
      sendMessage(request, callback) {
        sent.push(request);
        const configured = responses[request.action];
        const response = typeof configured === 'function' ? configured(request) : configured || { ok: true };
        if (callback) { queueMicrotask(() => callback(response)); return; }
        return Promise.resolve(response);
      },
    },
    tabs: { query: async () => [], create: async () => ({}) },
  };
  const context = vm.createContext({
    document,
    chrome,
    console,
    navigator: overrides.navigator || {},
    ...(overrides.requestAnimationFrame ? { requestAnimationFrame: overrides.requestAnimationFrame } : {}),
    setTimeout: overrides.setTimeout || (() => 0),
    clearTimeout() {},
    alert: (text) => alerts.push(text),
    confirm: overrides.confirm || (() => true),
    ...(overrides.prompt ? { prompt: overrides.prompt } : {}),
    URL,
    Blob,
    ...(overrides.FileReader ? { FileReader: overrides.FileReader } : {}),
  });
  const instrumented = fs.readFileSync(sourcePath, 'utf8').replace(/\n\}\);\s*$/, `
  globalThis.__test = { refreshScheduleQueue, renderTaskList, getSelectedTasks, getAccountAliases, detectPollFromLines,
    parseBatchTaskText, parseTableTime, escapeHtml, openEditScheduleModal, formatPipelineSummary,
    setScannedTasks: (tasks) => { scannedTasks = tasks; },
    setParsedTasks: (tasks) => { parsedTaskGroups = tasks; renderParsedTasksPreview(); } };
});`);
  vm.runInContext(instrumented, context, { filename: sourcePath });
  await ready();
  await new Promise((resolve) => setImmediate(resolve));
  return { api: context.__test, elements, storage, storageGetCalls, sent, alerts, messages, aliasChip, delayChip, editChip, schedFilterChips };
}

test('扫描选择跨搜索、文档切换与排程广播保留，操作只处理当前筛选', async () => {
  const app = await loadPopup();
  const tasks = [
    { docId: 'a', docName: '甲表', docUrl: 'https://example.invalid/a', row: 2, account: 'Mock甲', content: '苹果' },
    { docId: 'b', docName: '乙表', docUrl: 'https://example.invalid/b', row: 2, account: 'Mock乙', content: '香蕉' },
  ];
  app.api.setScannedTasks(tasks);
  app.api.renderTaskList(tasks);
  const list = app.elements.get('taskListContainer');
  let cb = list.querySelectorAll('.task-item-cb')[0];
  cb.checked = false;
  await cb.emit('change');
  const search = app.elements.get('taskSearchInput');
  search.value = '香蕉';
  await search.emit('input');
  assert.deepEqual([...app.api.getSelectedTasks().map((t) => t.account)], ['Mock乙']);
  await app.elements.get('btnToggleSelectAll').click();
  search.value = '';
  await search.emit('input');
  assert.deepEqual(list.querySelectorAll('.task-item-cb').map((node) => node.checked), [false, false]);
  await list.children[0].querySelector('.sched-card-header').click();
  await app.elements.get('taskDocFilterChips').querySelectorAll('.filter-chip').find((chip) => chip.dataset.doc === '乙表').click();
  assert.equal(app.api.getSelectedTasks().length, 0, '隐藏的已选任务不参与当前筛选操作');
  await app.elements.get('btnToggleSelectAll').click();
  for (const fn of app.messages) fn({ action: 'SCHEDULE_UPDATED' });
  await new Promise((resolve) => setImmediate(resolve));
  await app.elements.get('taskDocFilterChips').querySelectorAll('.filter-chip').find((chip) => chip.dataset.doc === 'all').click();
  assert.deepEqual(list.querySelectorAll('.task-item-cb').map((node) => node.checked), [true, true]);
  cb = list.querySelectorAll('.task-item-cb')[0];
  cb.checked = false;
  await cb.emit('change');
  for (const fn of app.messages) fn({ action: 'SCHEDULE_UPDATED' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(list.querySelectorAll('.task-item-cb')[0].checked, false);
  assert.match(app.elements.get('btnToggleSelectAll').title, /当前筛选/);
});

test('排程默认值随队列变化，用户明确选择优先且任务删除后清理选择', async () => {
  const app = await loadPopup();
  const task = { docId: 'a', docUrl: 'https://example.invalid/a', row: 2, content: 'Mock正文' };
  app.api.setScannedTasks([task]);
  app.api.renderTaskList([task]);
  app.storage.scheduledTasks = [{ ...task, id: 'Mock排程', status: 'pending' }];
  for (const fn of app.messages) fn({ action: 'SCHEDULE_UPDATED' });
  await new Promise((resolve) => setImmediate(resolve));
  const list = app.elements.get('taskListContainer');
  assert.equal(list.querySelectorAll('.task-item-cb')[0].checked, false);
  const cb = list.querySelectorAll('.task-item-cb')[0];
  cb.checked = true;
  await cb.emit('change');
  app.api.renderTaskList([{ ...task, docName: 'Mock新名称' }]);
  assert.equal(list.querySelectorAll('.task-item-cb')[0].checked, true);
  app.api.renderTaskList([]);
  app.api.renderTaskList([task]);
  assert.equal(list.querySelectorAll('.task-item-cb')[0].checked, false);
});

test('手动话题置顶回车重入被同步拦截，失败后释放守卫', async () => {
  let rejectRequest;
  const app = await loadPopup({}, { MANUAL_TOPIC_PIN: () => new Promise((_resolve, reject) => { rejectRequest = reject; }) });
  const input = app.elements.get('manualPinUrlInput');
  input.value = 'https://example.invalid/Mock';
  const first = app.elements.get('btnManualPinSubmit').click();
  input.emit('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(app.sent.filter((m) => m.action === 'MANUAL_TOPIC_PIN').length, 1);
  rejectRequest(new Error('Mock发送失败'));
  await first;
  assert.equal(app.elements.get('btnManualPinSubmit').disabled, false);
  assert.ok(app.elements.get('logWindow').children.some((node) => node.textContent.includes('Mock发送失败')));
  const retry = app.elements.get('btnManualPinSubmit').click();
  assert.equal(app.sent.filter((m) => m.action === 'MANUAL_TOPIC_PIN').length, 2);
  rejectRequest(new Error('Mock再次失败'));
  await retry;
});

test('后台定时任务启动广播同步启用停止按钮，并保持发布入口可排队提交（方案A）', async () => {
  const app = await loadPopup();
  app.api.setParsedTasks([{ account: '虚构账号', content: '隔离文案', poll: null }]);
  for (const fn of app.messages) fn({ action: 'PIPELINE_PROGRESS', payload: { stage: '定时执行', percentage: 30, isRunning: true } });
  assert.equal(app.elements.get('btnStop').disabled, false);
  for (const id of ['btnStart', 'btnScanTasks', 'btnParserRunNow', 'btnParserToSchedule']) {
    assert.equal(app.elements.get(id).disabled, false, id);
  }
});

test('初始化已运行的任务结束后停止按钮复位', async () => {
  const app = await loadPopup({}, { GET_PIPELINE_STATUS: { ok: true, state: { isRunning: true, stage: '发布中', percentage: 50 } } });
  assert.equal(app.elements.get('btnStop').disabled, false);
  for (const fn of app.messages) fn({ action: 'PIPELINE_PROGRESS', payload: { stage: '完成', percentage: 100, isRunning: false } });
  assert.equal(app.elements.get('btnStart').disabled, false);
  assert.equal(app.elements.get('btnScanTasks').disabled, false);
  assert.equal(app.elements.get('btnStop').disabled, true);
  assert.equal(app.elements.get('btnParserRunNow').disabled, true);
});

test('解析预览在流水线运行中仍允许排队提交，且不丢失停止入口', async () => {
  const app = await loadPopup();
  const tasks = [{ account: '虚构账号', content: '隔离文案', poll: null }];
  app.api.setParsedTasks(tasks);
  assert.equal(app.elements.get('btnParserRunNow').disabled, false);
  for (const fn of app.messages) fn({ action: 'PIPELINE_PROGRESS', payload: { stage: '运行', percentage: 30, isRunning: true } });
  app.api.setParsedTasks(tasks);
  assert.equal(app.elements.get('btnParserRunNow').disabled, false);
  assert.equal(app.elements.get('btnParserToSchedule').disabled, false);
  for (const fn of app.messages) fn({ action: 'PIPELINE_PROGRESS', payload: { stage: '停止中', percentage: 30, isRunning: true } });
  assert.equal(app.elements.get('btnStop').disabled, false);
  for (const fn of app.messages) fn({ action: 'PIPELINE_PROGRESS', payload: { stage: '已停止', percentage: 30, isRunning: false } });
  assert.equal(app.elements.get('btnParserRunNow').disabled, false);
  assert.equal(app.elements.get('btnParserToSchedule').disabled, false);
});

test('后台拒绝重复启动后仍保留已有流水线的停止入口', async () => {
  const app = await loadPopup({}, {
    START_PIPELINE: { ok: false, error: '已有流水线正在执行中' },
    GET_PIPELINE_STATUS: { ok: true, state: { isRunning: true, stage: '运行', percentage: 30 } },
  });
  app.api.setParsedTasks([{ account: '虚构账号', content: '隔离文案', poll: null }]);
  await app.elements.get('btnParserRunNow').click();
  assert.equal(app.elements.get('btnStop').disabled, false);
  assert.equal(app.elements.get('btnStart').disabled, false);
  assert.equal(app.elements.get('btnParserRunNow').disabled, false);
});

test('恢复关闭的静默模式，不在初始化时变回开启', async () => {
  const app = await loadPopup({ silentMode: false });
  assert.equal(app.elements.get('silentModeToggle').checked, false);
});

test('别名快捷按钮和编辑时间按钮不会污染统一定时时间', async () => {
  const app = await loadPopup({ accountAliases: {} });
  app.elements.get('customScheduleTime').value = '2026-12-01T10:00';
  await app.aliasChip.click();
  await app.editChip.click();
  assert.equal(app.elements.get('customScheduleTime').value, '2026-12-01T10:00');
  await app.delayChip.click();
  assert.match(app.elements.get('customScheduleTime').value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
});

test('用户删除所有别名后，空字典不会自动恢复默认', async () => {
  const app = await loadPopup({ accountAliases: {} });
  assert.equal(Object.keys(await app.api.getAccountAliases()).length, 0);
  assert.equal(Object.keys(app.storage.accountAliases).length, 0);
});

test('数字与零均可安全渲染，不抛replace异常', async () => {
  const { api } = await loadPopup();
  assert.equal(api.escapeHtml(42), '42');
  assert.equal(api.escapeHtml(0), '0');
  assert.equal(api.escapeHtml(null), '');
  assert.equal(api.escapeHtml('<x>"&'), '&lt;x&gt;&quot;&amp;');
});

test('普通多行短文和编号列表不会被静默截成投票', async () => {
  const { api } = await loadPopup({ accountAliases: {} });
  assert.equal(api.detectPollFromLines(['今日天气', '晴空万里', '适宜出游']), null);
  assert.equal(api.detectPollFromLines(['今日工作安排', '1. 整理素材', '2. 检查文案']), null);
  assert.equal(api.detectPollFromLines(['美好的一天！', '晴空万里', '适宜出游']), null);
  const parsed = await api.parseBatchTaskText('今日天气\n晴空万里\n适宜出游');
  assert.equal(parsed[0].content, '今日天气\n晴空万里\n适宜出游');
  assert.equal(parsed[0].poll, null);
});

test('明确问句和强制投票模式仍能识别投票', async () => {
  const { api } = await loadPopup();
  assert.equal(api.detectPollFromLines(['你会选哪个？', 'A. 苹果', 'B. 香蕉']).options.length, 2);
  assert.equal(api.detectPollFromLines(['今日选择', '苹果', '香蕉'], true).options.length, 2);
});

test('定时队列非空时可完整渲染pending/done/error卡片', async () => {
  const app = await loadPopup();
  app.storage.scheduledTasks = ['pending', 'done', 'error'].map((status, i) => ({
    id: `sched_${i}`, status, content: '测试正文', account: '虚构账号', fireAtTimestamp: Date.now() + 60000,
  }));
  await app.schedFilterChips.find((c) => c.dataset.filter === 'all').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.elements.get('schedListContainer').children.length, 3);
});

test('不同文档相同行具有独立卡片，完成消息只标记对应文档', async () => {
  const app = await loadPopup();
  const tasks = [
    { docId: 'slot_a', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 2, targetCell: 'E2', content: '甲' },
    { docId: 'slot_b', docUrl: 'https://docs.qq.com/sheet/b', targetSheetId: 's1', row: 2, targetCell: 'E2', content: '乙' },
  ];
  app.api.setScannedTasks(tasks);
  app.api.renderTaskList(tasks);
  const cards = app.elements.get('taskListContainer').children;
  assert.notEqual(cards[0].id, cards[1].id);
  for (const fn of app.messages) fn({ action: 'TASK_ITEM_COMPLETED', payload: { ...tasks[1], dryRun: false, writeBackOk: true } });
  assert.equal(cards[0].classList.contains('is-completed'), false);
  assert.equal(cards[1].classList.contains('is-completed'), true);
  const badge = cards[1].querySelector('.sched-card-left-meta, .task-item-meta').children[0];
  assert.match(badge.textContent, /E2 已写回/);
});

test('演练与投票草稿不会显示为已写回', async () => {
  const app = await loadPopup();
  const task = { docId: 'slot_a', docUrl: 'https://docs.qq.com/sheet/a', row: 2, targetCell: 'E2', content: '甲' };
  app.api.setScannedTasks([task]);
  for (const state of [{ dryRun: true }, { preparedOnly: true }, { dryRun: false, writeBackOk: false }]) {
    app.api.renderTaskList([task]);
    for (const fn of app.messages) fn({ action: 'TASK_ITEM_COMPLETED', payload: { ...task, ...state } });
    const card = app.elements.get('taskListContainer').children[0];
    const badge = card.querySelector('.sched-card-left-meta, .task-item-meta').children[0];
    assert.ok(badge);
    assert.doesNotMatch(badge.textContent, /已写回/);
  }
});

test('编辑保存失败时不继续触发立即发布', async () => {
  const app = await loadPopup({}, { UPDATE_SCHEDULE_TASK: { ok: false, error: '任务已在执行' } });
  app.elements.get('editModalTaskId').value = 'sched_test';
  app.elements.get('editModalAccount').value = '虚构账号';
  app.elements.get('editModalContent').value = '隔离测试';
  await app.elements.get('btnEditModalFireNow').click();
  assert.equal(app.sent.some((request) => request.action === 'FIRE_SCHEDULE_NOW'), false);
  assert.equal(app.alerts.length, 0);
  const logText = app.elements.get('logWindow').children.map((node) => node.textContent || node.innerHTML || '').join('\n');
  assert.ok(logText.includes('任务已在执行'));
});

test('单条定时任务立即执行失败会显示后台错误', async () => {
  const app = await loadPopup({}, { FIRE_SCHEDULE_NOW: { ok: false, error: '当前有任务正在执行' } });
  app.storage.scheduledTasks = [{ id: 'sched_test', status: 'pending', content: '隔离测试' }];
  const button = new Element();
  button.dataset.id = 'sched_test';
  app.elements.get('schedListContainer').querySelectorAll = (selector) => selector === '.btn-fire-now' ? [button] : [];
  await app.api.refreshScheduleQueue();
  await button.click();
  assert.ok(app.elements.get('logWindow').children.some((el) => el.textContent.includes('当前有任务正在执行')));
});

test('打开无日期任务不会继承上一条的日期', async () => {
  const app = await loadPopup();
  app.elements.get('editModalDateTime').value = '2026-12-01T12:00';
  app.storage.scheduledTasks = [{ id: 'sched_test', content: '隔离测试' }];
  await app.api.openEditScheduleModal('sched_test');
  assert.equal(app.elements.get('editModalDateTime').value, '');
});

test('批量立即发布不会通过textContent销毁计数span', async () => {
  const app = await loadPopup();
  app.storage.scheduledTasks = [{ id: 'sched_test', content: '隔离测试', status: 'pending' }];
  const checkbox = new Element();
  checkbox.dataset.id = 'sched_test';
  const list = app.elements.get('schedListContainer');
  list.querySelectorAll = (selector) => selector === '.sched-item-cb' ? [checkbox] : [];
  const selectAll = app.elements.get('schedSelectAllCb');
  selectAll.checked = true;
  await selectAll.emit('change');
  const button = app.elements.get('btnBatchFireSched');
  const original = button.textContent;
  await button.click();
  assert.equal(button.textContent, original);
});

test('日期与时刻越界会报错，而不是自动滚动成另一日期', async () => {
  const { api } = await loadPopup();
  for (const value of ['25:30', '12:99', '2026-02-30 12:30', '2026-13-01 12:30']) {
    assert.throws(() => api.parseTableTime(value), /时间|日期/);
  }
  assert.ok(Number.isFinite(api.parseTableTime('18:30').ts));
  assert.ok(Number.isFinite(api.parseTableTime('2026-12-01 18:30').ts));
  assert.throws(() => api.parseTableTime('2026-12-01'), /时刻|日期/);
  const dayOnly = api.parseTableTime('28日 09:15');
  assert.equal(new Date(dayOnly.ts).getDate(), 28);
  assert.equal(new Date(dayOnly.ts).getHours(), 9);
  assert.equal(new Date(dayOnly.ts).getMinutes(), 15);
  const pmCn = api.parseTableTime('下午 2:05');
  assert.equal(new Date(pmCn.ts).getHours(), 14);
  assert.equal(new Date(pmCn.ts).getMinutes(), 5);
  const pmEn = api.parseTableTime('2:05 PM');
  assert.equal(new Date(pmEn.ts).getHours(), 14);
  assert.equal(new Date(pmEn.ts).getMinutes(), 5);
  assert.throws(() => api.parseTableTime('=A3+TIME(0,5,0)'), /时间公式/);
});

test('支持解析时间区间并在同一区间多条任务加入定时时自动均匀错峰', async () => {
  const app = await loadPopup();
  const { api } = app;

  const range1 = api.parseTableTime('2099-11-27 14:05-14:30');
  assert.equal(range1.isRange, true);
  assert.equal(new Date(range1.startTs).getHours(), 14);
  assert.equal(new Date(range1.startTs).getMinutes(), 5);
  assert.equal(new Date(range1.endTs).getHours(), 14);
  assert.equal(new Date(range1.endTs).getMinutes(), 30);

  const range2 = api.parseTableTime('15点半~16点');
  assert.equal(range2.isRange, true);
  assert.equal(new Date(range2.startTs).getHours(), 15);
  assert.equal(new Date(range2.startTs).getMinutes(), 30);
  assert.equal(new Date(range2.endTs).getHours(), 16);
  assert.equal(new Date(range2.endTs).getMinutes(), 0);

  assert.throws(() => api.parseTableTime('2099-11-27 15:00-14:00'), /时间区间无效/);

  // 模拟扫描结果中 3 条同处于 2099-11-27 15:00-15:15 区间的任务点击定时发布
  app.api.setScannedTasks([
    { row: 2, account: '冲浪新知', content: '文案1', time: '2099-11-27 15:00-15:15', targetCell: 'F2' },
    { row: 3, account: '数码头条', content: '文案2', time: '2099-11-27 15:00-15:15', targetCell: 'F3' },
    { row: 4, account: '满贯人生', content: '文案3', time: '2099-11-27 15:00-15:15', targetCell: 'F4' },
  ]);
  app.elements.get('taskListContainer').querySelectorAll = (sel) => (
    sel === '.task-item-cb:checked'
      ? [{ dataset: { taskIndex: '0' } }, { dataset: { taskIndex: '1' } }, { dataset: { taskIndex: '2' } }]
      : []
  );
  await app.elements.get('btnAddToSchedule').click();
  const addMsg = app.sent.find((m) => m.action === 'ADD_SCHEDULE_TASKS');
  assert.ok(addMsg, '应发送 ADD_SCHEDULE_TASKS');
  assert.equal(addMsg.tasks.length, 3);
  const mins = Array.from(addMsg.tasks, (t) => new Date(t.fireAtTimestamp).getMinutes());
  assert.deepEqual(mins, [0, 5, 10]);
});

test('定时完成列表准确区分演练、投票草稿与回写失败', async () => {
  const app = await loadPopup();
  const base = Date.now();
  app.storage.scheduledTasks = [
    { id: 'dry', status: 'done', content: '演练', dryRun: true, fireAtTimestamp: base + 3000 },
    { id: 'poll', status: 'done', content: '投票', dryRun: false, preparedOnly: true, fireAtTimestamp: base + 2000 },
    { id: 'failed-write', status: 'done', content: '实盘', dryRun: false, writeBackError: '无权限', fireAtTimestamp: base + 1000 },
    { id: 'pending-receipt', status: 'done', content: '待核对', dryRun: false, submittedWithoutReceipt: true, postUrl: '', writeBackError: '已提交但缺少回执，请人工核对，禁止自动重发', fireAtTimestamp: base + 500 },
  ];
  await app.schedFilterChips.find((c) => c.dataset.filter === 'done').click();
  await new Promise((r) => setImmediate(r));
  const cards = app.elements.get('schedListContainer').children;
  assert.match(cards[0].innerHTML, /演练完成/);
  assert.match(cards[1].innerHTML, /待人工发送/);
  assert.match(cards[2].innerHTML, /发布成功（回写失败）/);
  assert.match(cards[3].innerHTML, /待核对回执/);
  assert.match(cards[3].innerHTML, /待核对:/);
});

test('定时管理卡片与筛选栏支持直接打开来源文档链接', async () => {
  const app = await loadPopup();
  const base = Date.now() + 60000;
  app.storage.scheduledTasks = [
    {
      id: 'with-doc',
      status: 'pending',
      account: '测试账号',
      content: '带文档链接任务',
      docName: '腾讯排期表',
      docUrl: 'https://docs.qq.com/sheet/DVkdxU1RPeFRsWEtw?tab=3r8plo',
      fireAtTimestamp: base,
    },
    {
      id: 'no-doc',
      status: 'pending',
      account: '测试账号2',
      content: '任务解析无链接',
      docName: '任务解析',
      fireAtTimestamp: base + 1000,
    },
  ];
  await app.api.refreshScheduleQueue();
  const cards = app.elements.get('schedListContainer').children;
  assert.match(cards[0].innerHTML, /href="https:\/\/docs\.qq\.com\/sheet\/DVkdxU1RPeFRsWEtw\?tab=3r8plo"[^>]*>腾讯排期表 ↗<\/a>/);
  assert.doesNotMatch(cards[1].innerHTML, /sched-doc-link/);

  const docFilter = app.elements.get('schedDocFilter');
  const openBtn = app.elements.get('btnOpenSchedDoc');
  const clearBtn = app.elements.get('btnClearSchedDoc');
  assert.equal(openBtn.style.display, 'none');
  assert.equal(clearBtn.style.display, 'none');
  docFilter.value = 'https://docs.qq.com/sheet/DVkdxU1RPeFRsWEtw?tab=3r8plo';
  await docFilter.emit('change');
  await new Promise((r) => setImmediate(r));
  assert.equal(openBtn.style.display, 'inline-flex');
  assert.equal(clearBtn.style.display, 'inline-flex');

  await clearBtn.click();
  const cancelMsg = app.sent.find((m) => m.action === 'BATCH_CANCEL_SCHEDULE');
  assert.ok(cancelMsg);
  assert.deepEqual(Array.from(cancelMsg.taskIds), ['with-doc']);
});

test('批次摘要不会将演练与已装配投票计入真实发布', async () => {
  const { api } = await loadPopup();
  const text = api.formatPipelineSummary({ processed: 5, published: 1, rehearsed: 2, prepared: 2, writtenBack: 1 });
  assert.match(text, /已处理 5 条/);
  assert.match(text, /真实发布 1 条/);
  assert.match(text, /演练 2 条/);
  assert.match(text, /待人工发送 2 条/);
});

test('开关运行模式交由后台处理，不直接重写定时任务', async () => {
  const app = await loadPopup({ scheduledTasks: [], schedulePaused: true });
  app.storage.scheduledTasks = [{ id: 'done', status: 'done', dryRun: true }];
  app.elements.get('dryRunToggle').checked = false;
  await app.elements.get('dryRunToggle').emit('change');
  assert.equal(app.storage.scheduledTasks[0].dryRun, true);
  assert.ok(app.sent.some((request) => request.action === 'SET_DRY_RUN_MODE' && request.dryRun === false));
});

test('清空账本请求交给后台串行处理', async () => {
  const app = await loadPopup({
    publishLedger: [
      { id: 'item_1', mode: '真实发布', postUrl: 'https://weibo.com/123/Abc', writeBackOk: false },
      { id: 'item_2', mode: '真实发布', postUrl: 'https://weibo.com/123/Def', writeBackOk: true },
      { id: 'item_3', mode: '安全演练', postUrl: '', writeBackOk: false },
    ],
    __unwrittenReceipts__: [],
  });
  const btnClear = app.elements.get('btnClearLedger');
  await btnClear.click();
  assert.ok(app.sent.some((request) => request.action === 'CLEAR_PUBLISH_LEDGER'));
  assert.equal(app.storage.publishLedger.length, 3);
  assert.equal(app.storage.__unwrittenReceipts__.length, 0);
});

test('含图投票草稿装配在卡片上展示需人工补传', async () => {
  const app = await loadPopup();
  const task = { docId: 'slot_a', docUrl: 'https://docs.qq.com/sheet/a', row: 2, targetCell: 'E2', content: '投票' };
  app.api.setScannedTasks([task]);
  app.api.renderTaskList([task]);
  for (const fn of app.messages) {
    fn({ action: 'TASK_ITEM_COMPLETED', payload: { ...task, preparedOnly: true, manualImagesRequired: true } });
  }
  const card = app.elements.get('taskListContainer').children[0];
  const badge = card.querySelector('.sched-card-left-meta, .task-item-meta').children[0];
  assert.match(badge.textContent, /需人工补传/);
});

test('智能解析投票卡片渲染全部选项并包含补加选项交互入口', async () => {
  const app = await loadPopup();
  app.api.setParsedTasks([
    {
      account: '测试号',
      content: '你觉得张康乐这次的造型可以打几分？',
      poll: {
        title: '你觉得张康乐这次的造型可以打几分？',
        options: ['10分满分！太惊艳了！', '8-9分，帅得很突出', '6-7分，中规中矩吧', '5分以下，感觉一般般'],
      },
    },
  ]);
  const card = app.elements.get('parsedTasksPreviewContainer').children[0];
  assert.match(card.innerHTML, /投票\(4项\)/);
  assert.match(card.innerHTML, /5分以下，感觉一般般/);
  assert.match(card.innerHTML, /btn-add-parsed-opt/);
  assert.match(card.innerHTML, /\+ 补加选项/);
});

test('无@符号的账号名冒号前缀多任务（含video链接与首行问句）可正确拆分且不误判投票', async () => {
  const { api } = await loadPopup();
  const sample = [
    '瑞峰财经：如果有一个不被打扰的下午，你最想做什么呢?',
    '有人想安静独处，有人想尽兴玩一场，我们想要的自由往往就是一句「按自己的需求来」。#智能通信自助餐# #按需消费才是真自由#',
    '💡联通魔方，满足多种使用场景，按需自由搭配，就像你的生活，本该由你自己选择。https://video.weibo.com/show?fid=1034:5364349145907229',
    '',
    '新浪科普：#智能通信自助餐# #按需消费才是真自由#全国首个万兆AI商圈落地广州正佳广场，中国联通以万兆光网+AI重塑消费体验：消费者秒级支付，商户直播不卡顿、AI精准引流，运营管理更智能。从扫码点餐到直播带货，让每一刻都精彩在线！https://video.weibo.com/show?fid=1034:5364106023075912',
  ].join('\n');

  const tasks = await api.parseBatchTaskText(sample);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].account, '瑞峰财经');
  assert.equal(tasks[0].poll, null);
  assert.ok(tasks[0].content.startsWith('如果有一个不被打扰的下午'));
  assert.ok(tasks[0].content.includes('https://video.weibo.com/show?fid=1034:5364349145907229'));

  assert.equal(tasks[1].account, '新浪科普');
  assert.equal(tasks[1].poll, null);
  assert.ok(tasks[1].content.startsWith('#智能通信自助餐#'));
  assert.ok(tasks[1].content.includes('https://video.weibo.com/show?fid=1034:5364106023075912'));
});

test('无空行紧邻的已知账号前缀与多账号顿号连写均可准确拆分，正文小标题不误判', async () => {
  const { api } = await loadPopup();

  const tight = await api.parseBatchTaskText([
    '瑞峰财经：第一条财经快讯正文',
    '网友热议：这不会被误判成新账号',
    '新浪科普：第二条科普长文正文',
  ].join('\n'));
  assert.equal(tight.length, 2);
  assert.equal(tight[0].account, '瑞峰财经');
  assert.ok(tight[0].content.includes('网友热议：这不会被误判成新账号'));
  assert.equal(tight[1].account, '新浪科普');
  assert.equal(tight[1].content, '第二条科普长文正文');

  const multiLeading = await api.parseBatchTaskText('瑞峰财经、新浪科普：双账号共发一条正文');
  assert.equal(multiLeading.length, 2);
  assert.deepEqual([...multiLeading.map((t) => t.account)], ['瑞峰财经', '新浪科普']);
  assert.equal(multiLeading[0].content, '双账号共发一条正文');
});

test('别名直写与行尾指令后缀剥离对齐原系统规则', async () => {
  const { api } = await loadPopup();
  const tasks = await api.parseBatchTaskText('对焦：今日科技看点 https://video.weibo.com/show?fid=1034:999 @锐视频 辛苦发下');
  assert.equal(tasks.length, 2);
  assert.deepEqual([...tasks.map((t) => t.account)], ['对焦Focus', '锐视频RAYVIDEO']);
  assert.equal(tasks[0].content, '今日科技看点 https://video.weibo.com/show?fid=1034:999');
});

test('结尾含特殊空白符与N小号随机抽号指令（如辛苦+3小号发）可正确剥离并展开多账号', async () => {
  const { api } = await loadPopup();
  const sample = [
    '【测试长标题】这是一段带话题和短链的测试正文。#测试话题# http://t.cn/MOCK123',
    '',
    ' @BOOM视频值班 辛苦+3小号发',
  ].join('\n');
  const tasks = await api.parseBatchTaskText(sample);
  assert.equal(tasks.length, 4);
  assert.equal(tasks[0].account, 'BOOM视频');
  assert.equal(new Set(tasks.map((t) => t.account)).size, 4);
  assert.equal(tasks[0].content, '【测试长标题】这是一段带话题和短链的测试正文。#测试话题# http://t.cn/MOCK123');
});

test('投票任务末尾含评论区聊聊与辛苦发布投票指令时完整保留全部3个选项', async () => {
  const { api } = await loadPopup();
  const sample = [
    '【#测试话题A#】节目中嘉宾谈到情绪消费。#测试话题B#',
    '平时花钱，你更愿意为哪种东西买单？',
    '买潮玩、周边，花小钱买情绪价值',
    '买大牌、硬通货，贵一点但能用很久',
    '评论区聊聊',
    '',
    ' @BOOM视频值班 辛苦发布投票',
  ].join('\n');
  const tasks = await api.parseBatchTaskText(sample);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].account, 'BOOM视频');
  assert.equal(tasks[0].poll.days, 30);
  assert.equal(tasks[0].poll.title, '平时花钱，你更愿意为哪种东西买单？');
  assert.deepEqual([...tasks[0].poll.options], [
    '买潮玩、周边，花小钱买情绪价值',
    '买大牌、硬通货，贵一点但能用很久',
    '评论区聊聊',
  ]);
});

test('带转发链接的多段@账号派单文本可剥离头部并精准拆分为对应账号转发任务', async () => {
  const app = await loadPopup();
  const { api } = app;
  const sample = [
    '@Mock主号值班 辛苦转发评论支持',
    '《前主编》11月12日账号推广',
    '转发链接：https://weibo.com/6723451236/Rr20v8BXT',
    '',
    '@对焦 @BOOM 视频',
    '#英国国王查尔斯承认历史不公#新浪新闻@前主编 Global | 第一段转发评论正文。',
    '',
    '@手机头条 @新浪新闻滚动',
    '#英国国王查尔斯承认历史不公#新浪新闻@前主编 Global | 第二段转发评论正文。',
    '',
    '@瑞峰财经 @微资讯',
    '#英国国王查尔斯承认历史不公#新浪新闻@前主编 Global | 第三段转发评论正文。',
  ].join('\n');
  const tasks = await api.parseBatchTaskText(sample);
  assert.equal(tasks.length, 6);
  assert.deepEqual([...tasks.map((t) => t.account)], [
    '对焦Focus', 'BOOM视频', '手机头条', '新浪新闻滚动', '瑞峰财经', '微资讯',
  ]);
  assert.equal(tasks[0].repostUrl, 'https://weibo.com/6723451236/Rr20v8BXT');
  assert.equal(tasks[0].commentOriginal, true);
  assert.equal(tasks[0].content, '#英国国王查尔斯承认历史不公#新浪新闻@前主编 Global | 第一段转发评论正文。');
  assert.equal(tasks[1].content, '#英国国王查尔斯承认历史不公#新浪新闻@前主编 Global | 第一段转发评论正文。');

  api.setParsedTasks(tasks);
  const card = app.elements.get('parsedTasksPreviewContainer').children[0];
  assert.match(card.innerHTML, /parsed-repost-url-input/);
  assert.match(card.innerHTML, /https:\/\/weibo\.com\/6723451236\/Rr20v8BXT/);
  assert.match(card.innerHTML, /parsed-comment-orig-input/);
  assert.match(card.innerHTML, /parsed-content-input/);

  await app.elements.get('btnParserRunNow').click();
  const started = app.sent.find((m) => m.action === 'START_PIPELINE');
  assert.equal(started.config.selectedTasks[0].repostUrl, 'https://weibo.com/6723451236/Rr20v8BXT');
  assert.equal(started.config.selectedTasks[0].commentOriginal, true);
  assert.equal(started.config.selectedTasks[2].repostUrl, 'https://weibo.com/6723451236/Rr20v8BXT');

  api.setParsedTasks(tasks);
  await app.elements.get('btnParserToSchedule').click();
  assert.equal(app.elements.get('enqueueScheduleModal').style.display, 'flex');
  await app.elements.get('btnEnqueueConfirm').click();
  const queued = app.sent.find((m) => m.action === 'ADD_SCHEDULE_TASKS');
  assert.equal(queued.tasks[0].repostUrl, 'https://weibo.com/6723451236/Rr20v8BXT');
  assert.equal(queued.tasks[0].commentOriginal, true);
});

test('账本合并清账保留记录并按编号去重，展示人工补录核对信息', async () => {
  const pending = { id: 'manual', mode: '真实发布', submittedWithoutReceipt: true, account: '虚构账号', fullContent: '虚构正文', docName: '模拟表', row: 2 };
  const app = await loadPopup({ publishLedger: [pending], __unwrittenReceipts__: [pending, { ...pending, id: 'retained', account: '另一个虚构账号' }] });
  await app.elements.get('tabNavLedger').click();
  await new Promise((r) => setImmediate(r));
  const cards = app.elements.get('ledgerListContainer').children;
  assert.equal(cards.length, 2);
  assert.match(cards[0].innerHTML, /虚构账号/);
  assert.match(cards[0].innerHTML, /虚构正文/);
  assert.match(cards[1].innerHTML, /btn-manual-receipt/);
});

test('发博账本支持一键复制全部成功发布账号名与链接及单条复制入口', async () => {
  const copied = [];
  const app = await loadPopup(
    {
      publishLedger: [
        { id: '1', account: '瑞峰财经', docName: '主表', mode: '真实发布', postUrl: 'https://weibo.com/111/Aaa' },
        { id: '2', account: '新浪科普', docName: '主表', mode: '安全演练', postUrl: '' },
        { id: '3', account: '对焦Focus', docName: '主表', mode: '真实发布', postUrl: 'https://weibo.com/222/Bbb' },
      ],
    },
    {},
    {
      navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    }
  );

  await app.elements.get('tabNavLedger').click();
  await new Promise((r) => setImmediate(r));
  const cards = app.elements.get('ledgerListContainer').children;
  assert.equal(cards.length, 3);
  assert.match(cards[0].innerHTML, /btn-copy-ledger-url/);
  assert.match(cards[0].innerHTML, /复制链接/);
  assert.match(cards[0].innerHTML, /btn-copy-ledger-item/);
  assert.match(cards[0].innerHTML, /账号\+链接/);
  assert.doesNotMatch(cards[1].innerHTML, /btn-copy-ledger-url/);
  assert.doesNotMatch(cards[1].innerHTML, /btn-copy-ledger-item/);

  await app.elements.get('btnCopyLedgerLinks').click();
  assert.equal(copied.length, 1);
  assert.equal(copied[0], '瑞峰财经 https://weibo.com/111/Aaa\n对焦Focus https://weibo.com/222/Bbb');
});

test('发博账本支持按文档/任务解析/演练草稿/账号筛选及按文档分组展示', async () => {
  const now = Date.now();
  const app = await loadPopup({
    publishLedger: [
      { id: '1', account: '瑞峰财经', docName: '表A', docUrl: 'https://docs.qq.com/sheet/A', mode: '真实发布', writeBackOk: true, postUrl: 'https://weibo.com/1/A', timestamp: now },
      { id: '2', account: '新浪科普', docName: '任务解析', mode: '真实发布', writeBackOk: false, postUrl: 'https://weibo.com/2/B', timestamp: now - 1000 },
      { id: '3', account: '瑞峰财经', docName: '表B', docUrl: 'https://docs.qq.com/sheet/B', mode: '安全演练', postUrl: '', timestamp: now - 2000 },
    ],
  });

  await app.elements.get('tabNavLedger').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.elements.get('ledgerListContainer').children.length, 3);

  // 按账号筛选
  app.elements.get('ledgerAccountFilter').value = '瑞峰财经';
  await app.elements.get('ledgerAccountFilter').listeners.get('change')[0]();
  assert.equal(app.elements.get('ledgerListContainer').children.length, 2);

  // 按文档分组
  app.elements.get('ledgerAccountFilter').value = 'all';
  app.elements.get('ledgerGroupMode').value = 'doc';
  await app.elements.get('ledgerGroupMode').listeners.get('change')[0]();
  const groups = app.elements.get('ledgerListContainer').children;
  assert.equal(groups.length, 3);
  assert.match(groups[0].children[0].innerHTML, /📁 表A/);
  assert.match(groups[1].children[0].innerHTML, /📁 任务解析/);

  // 任务解析无云文档记录不应混入“待处理”
  const pendingChip = Array.from(app.elements.get('ledgerFilterChips')?.children || [])
    .find((c) => c?.dataset?.ledgerFilter === 'writeback_fail');
  if (pendingChip) {
    await pendingChip.click();
    assert.equal(app.elements.get('ledgerListContainer').children.length, 0);
  }
});

test('扫图后支持在前端渲染配图缩略图、防盗链回退拉取以及点击放大预览', async () => {
  const app = await loadPopup(
    {},
    {
      FETCH_PREVIEW_IMAGE: {
        ok: true,
        dataUrl: 'data:image/png;base64,MOCKFALLBACK',
      },
    }
  );
  const img1 = 'https://docs.qq.com/image/mock1.png';
  const img2 = 'https://docs.qq.com/image/mock2.png';
  const thumb1 = { dataset: { taskIndex: '0', imgIndex: '0', rawUrl: img1 }, src: img1, style: {}, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } };
  const thumb2 = { dataset: { taskIndex: '0', imgIndex: '1', rawUrl: img2 }, src: img2, style: {}, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } };

  app.elements.get('taskListContainer').querySelectorAll = (selector) => {
    if (selector === '.task-thumb-img, .modal-thumb-img') return [thumb1, thumb2];
    return [];
  };

  app.api.renderTaskList([
    {
      docId: 'slot_a',
      docUrl: 'https://docs.qq.com/sheet/a',
      row: 2,
      account: '测试号',
      content: '带图博文测试',
      imgUrls: [img1, img2],
    },
  ]);

  const card = app.elements.get('taskListContainer').children[0];
  assert.match(card.innerHTML, /task-images-row/);
  assert.match(card.innerHTML, /task-thumb-img/);

  // 触发防盗链加载失败回退
  await thumb1.listeners.error();
  assert.ok(app.sent.some((req) => req.action === 'FETCH_PREVIEW_IMAGE' && req.url === img1));
  assert.equal(thumb1.src, 'data:image/png;base64,MOCKFALLBACK');

  // 点击第一张缩略图打开放大预览弹窗并切换第二张
  thumb1.listeners.click({});
  assert.equal(app.elements.get('imagePreviewModal').style.display, 'flex');
  assert.equal(app.elements.get('imagePreviewCounter').textContent, '1 / 2');
  assert.equal(app.elements.get('imagePreviewImg').src, 'data:image/png;base64,MOCKFALLBACK');

  await app.elements.get('btnImagePreviewNext').click();
  assert.equal(app.elements.get('imagePreviewCounter').textContent, '2 / 2');
  assert.equal(app.elements.get('imagePreviewImg').src, img2);

  await app.elements.get('btnImagePreviewClose').click();
  assert.equal(app.elements.get('imagePreviewModal').style.display, 'none');
});

test('定时管理与发博账本展示回写失败原因并提供一键补写文档入口', async () => {
  const app = await loadPopup({
    scheduledTasks: [
      {
        id: 'sched_wb_fail',
        docUrl: 'https://docs.qq.com/sheet/mock',
        docName: '主表',
        row: 8,
        targetCell: 'E8',
        account: '测试号',
        content: '回写失败测试正文',
        fireAtTimestamp: Date.now() - 1000,
        fireAtTime: '12:00',
        status: 'done',
        dryRun: false,
        preparedOnly: false,
        postUrl: 'https://weibo.com/123/WbFail8',
        writeBackOk: false,
        writeBackError: '表格写入超时',
      },
    ],
    publishLedger: [
      {
        id: 'led_wb_fail',
        docUrl: 'https://docs.qq.com/sheet/mock',
        docName: '主表',
        row: 8,
        targetCell: 'E8',
        account: '测试号',
        contentSummary: '回写失败测试正文',
        mode: '真实发布',
        postUrl: 'https://weibo.com/123/WbFail8',
        writeBackOk: false,
        writeBackError: '表格写入超时',
      },
    ],
  });

  await app.elements.get('tabNavSchedule').click();
  await app.schedFilterChips.find((c) => c.dataset.filter === 'done').click();
  await new Promise((r) => setImmediate(r));
  const schedCard = app.elements.get('schedListContainer').children[0];
  assert.match(schedCard.innerHTML, /回写失败原因: 表格写入超时/);
  assert.match(schedCard.innerHTML, /btn-retry-writeback/);

  await app.elements.get('tabNavLedger').click();
  await new Promise((r) => setImmediate(r));
  const ledgerCard = app.elements.get('ledgerListContainer').children[0];
  assert.match(ledgerCard.innerHTML, /回写失败原因: 表格写入超时/);
  assert.match(ledgerCard.innerHTML, /btn-retry-ledger-writeback/);
});

test('弹窗重开时自动恢复上次扫描缓存的任务列表，并在真实写回完成后自动剔除已发条目', async () => {
  const cachedItem = {
    docId: 'slot_1',
    docName: '主表',
    docUrl: 'https://docs.qq.com/sheet/mock',
    targetSheetId: 's1',
    row: 5,
    targetCell: 'E5',
    account: '测试号',
    content: '缓存待发正文',
    imgUrls: [],
  };
  const app = await loadPopup({
    cachedScannedTasks: [cachedItem],
    cachedScannedAt: Date.now() - 60000,
  });

  const taskCards = app.elements.get('taskListContainer').children;
  assert.equal(taskCards.length, 1);
  assert.match(app.elements.get('taskCountBadge').textContent, /缓存/);

  for (const fn of app.messages) {
    fn({
      action: 'TASK_ITEM_COMPLETED',
      payload: {
        docId: 'slot_1',
        docUrl: 'https://docs.qq.com/sheet/mock',
        targetSheetId: 's1',
        row: 5,
        targetCell: 'E5',
        dryRun: false,
        preparedOnly: false,
        writeBackOk: true,
      },
    });
  }
  assert.equal(app.storage.cachedScannedTasks.length, 0);
});

test('定时管理默认只展示待触发任务并按触发时间升序排序，全部视图下异常置顶', async () => {
  const app = await loadPopup();
  const base = Date.now() + 60000;
  app.storage.scheduledTasks = [
    { id: 'later', status: 'pending', content: '较晚任务', account: 'A', fireAtTimestamp: base + 300000 },
    { id: 'done1', status: 'done', content: '已完成', account: 'B', fireAtTimestamp: base - 10000 },
    { id: 'err1', status: 'error', content: '异常任务', account: 'C', fireAtTimestamp: base + 10000 },
    { id: 'sooner', status: 'pending', content: '较早任务', account: 'D', fireAtTimestamp: base + 60000 },
  ];
  await app.api.refreshScheduleQueue();
  const pendingCards = app.elements.get('schedListContainer').children;
  assert.equal(pendingCards.length, 2);
  assert.equal(pendingCards[0].id, 'sched-card-sooner');
  assert.equal(pendingCards[1].id, 'sched-card-later');

  await app.schedFilterChips.find((c) => c.dataset.filter === 'all').click();
  await new Promise((r) => setImmediate(r));
  const allCards = app.elements.get('schedListContainer').children;
  assert.equal(allCards.length, 4);
  assert.equal(allCards[0].id, 'sched-card-err1');
  assert.equal(allCards[1].id, 'sched-card-sooner');
  assert.equal(allCards[3].id, 'sched-card-done1');
});

test('清理已完成按钮发送CLEAR_DONE_SCHEDULE消息且不触发全量清空', async () => {
  const app = await loadPopup();
  await app.elements.get('btnClearDoneSched').click();
  assert.ok(app.sent.some((m) => m.action === 'CLEAR_DONE_SCHEDULE'));
  assert.equal(app.sent.some((m) => m.action === 'CLEAR_ALL_SCHEDULE'), false);
});

test('定时队列支持按账号和正文关键词搜索过滤', async () => {
  const app = await loadPopup();
  const base = Date.now() + 60000;
  app.storage.scheduledTasks = [
    { id: 's1', status: 'pending', account: '新浪军事', content: '航母最新动态', docName: '主表', fireAtTimestamp: base },
    { id: 's2', status: 'pending', account: '新浪手机', content: '旗舰新机评测', docName: '副表', fireAtTimestamp: base + 1000 },
  ];
  app.elements.get('schedSearchInput').value = '军事';
  await app.elements.get('schedSearchInput').emit('input');
  await new Promise((r) => setImmediate(r));
  const cards = app.elements.get('schedListContainer').children;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'sched-card-s1');
});

test('同步发布列表对已排程行标记已排程并默认取消勾选防重复入队', async () => {
  const docUrl = 'https://docs.qq.com/sheet/mock';
  const app = await loadPopup({
    scheduledTasks: [
      { id: 'p1', status: 'pending', docUrl, targetSheetId: 's1', row: 2, content: '已排程行' },
    ],
  });
  const tasks = [
    { docId: 'slot_1', docUrl, targetSheetId: 's1', row: 2, targetCell: 'E2', account: 'A', content: '已排程行' },
    { docId: 'slot_1', docUrl, targetSheetId: 's1', row: 3, targetCell: 'E3', account: 'B', content: '未排程行' },
  ];
  app.api.setScannedTasks(tasks);
  app.api.renderTaskList(tasks);
  const cards = app.elements.get('taskListContainer').children;
  assert.equal(cards.length, 2);
  assert.match(cards[0].innerHTML, /已排程/);
  assert.doesNotMatch(cards[0].innerHTML, /checked/);
  assert.match(cards[1].innerHTML, /checked/);
});

test('高频实盘流默认直接显示立即发布与定时发布且点击直接执行，开启演练时显示提示条并可一键关闭', async () => {
  const app = await loadPopup({
    docPresets: [{ id: 'slot_1', name: '主表', url: 'https://docs.qq.com/sheet/mock', linkCol: 'E' }],
  });
  assert.equal(app.elements.get('dryRunToggle').checked, false);
  assert.equal(app.elements.get('dryRunActiveBanner').style.display, 'none');
  assert.equal(app.elements.get('btnStartText').textContent, '立即发布');
  assert.equal(app.elements.get('btnAddToSchedule').textContent, '定时发布');

  app.api.setScannedTasks([]);
  await app.elements.get('btnStart').click();
  assert.equal(app.sent.some((m) => m.action === 'START_PIPELINE' && m.config?.dryRun === false), true);

  app.elements.get('dryRunToggle').checked = true;
  await app.elements.get('dryRunToggle').emit('change');
  assert.equal(app.elements.get('dryRunActiveBanner').style.display, 'flex');
  assert.equal(app.elements.get('btnStartText').textContent, '🛡️ 演练执行');

  await app.elements.get('btnDisableDryRunQuick').click();
  assert.equal(app.elements.get('dryRunToggle').checked, false);
  assert.equal(app.elements.get('dryRunActiveBanner').style.display, 'none');
  assert.equal(app.sent.some((m) => m.action === 'SET_DRY_RUN_MODE' && m.dryRun === false), true);
});

test('同步发布搜索框过滤任务列表并支持任务解析一键收起原文', async () => {
  const app = await loadPopup();
  const tasks = [
    { docId: 'slot_1', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 2, targetCell: 'E2', account: '新浪军事', content: '航母消息' },
    { docId: 'slot_1', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 3, targetCell: 'E3', account: '新浪手机', content: '新品发布' },
  ];
  app.api.setScannedTasks(tasks);
  app.elements.get('taskSearchInput').value = '手机';
  await app.elements.get('taskSearchInput').emit('input');
  const cards = app.elements.get('taskListContainer').children;
  assert.equal(cards.length, 1);
  assert.match(cards[0].innerHTML, /新浪手机/);

  await app.elements.get('btnToggleParserInput').click();
  assert.equal(app.elements.get('taskParserInput').style.display, 'none');
  await app.elements.get('btnToggleParserInput').click();
  assert.equal(app.elements.get('taskParserInput').style.display, 'block');
});

test('任务解析优先使用中台动态缓存的cachedPlatformAccounts进行小号抽号', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['虚构主号', '动态小号甲', '动态小号乙'],
  });
  const parsed = await app.api.parseBatchTaskText('这是测试正文\n@虚构主号 辛苦+2小号发');
  const accts = parsed.map((t) => t.account);
  assert.ok(accts.includes('虚构主号'));
  assert.ok(accts.includes('动态小号甲'));
  assert.ok(accts.includes('动态小号乙'));
  assert.equal(accts.length, 3);
});

test('同步发布扫表后点击加入定时管理直接入队，不再弹出二次确认框', async () => {
  const app = await loadPopup();
  app.api.setScannedTasks([
    { docId: 'slot_1', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 2, targetCell: 'E2', account: '虚构测试账号', content: '测试定时入队正文' },
  ]);
  app.elements.get('taskListContainer').querySelectorAll = (sel) => (sel === '.task-item-cb:checked' ? [{ dataset: { taskIndex: '0' } }] : []);
  await app.elements.get('btnAddToSchedule').click();
  assert.notEqual(app.elements.get('enqueueScheduleModal').style.display, 'flex');
  const addMsg = app.sent.find((m) => m.action === 'ADD_SCHEDULE_TASKS');
  assert.ok(addMsg);
  assert.equal(addMsg.tasks.length, 1);
  assert.equal(addMsg.tasks[0].account, '虚构测试账号');
});

test('指令行含大号+N个小号发布与特殊空白符时可正确识别并展开账号', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['虚构主号', '小号1', '小号2', '小号3', '小号4', '小号5'],
  });
  const sample = [
    '【双11囤Token成消费新场景】#现在省钱还靠双十一吗# 测试正文内容。（央视）https://video.weibo.com/show?fid=1034:5364194120237091',
    '',
    '  @虚构主号值班 辛苦老师大号+5个小号发布',
  ].join('\n');
  const parsed = await app.api.parseBatchTaskText(sample);
  assert.ok(parsed.some((t) => t.account === '虚构主号'));
  assert.equal(parsed.filter((t) => t.account.startsWith('小号')).length, 5);
  assert.ok(parsed[0].content.includes('【双11囤Token成消费新场景】'));
  assert.ok(parsed[0].content.includes('https://video.weibo.com/show?fid=1034:5364194120237091'));
});

test('指令行含连接词(和/一起)与含空格别名(@新浪 AI)时不拆出残缺账号', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪AI', '虚构主号', '小号A', '小号B'],
  });
  const sample = [
    '测试一条AI行业快讯正文内容。',
    '',
    '@新浪 AI @虚构主号值班 辛苦帮忙和2个小号一起发布',
  ].join('\n');
  const parsed = await app.api.parseBatchTaskText(sample);
  const accts = parsed.map((t) => t.account);
  assert.ok(accts.includes('新浪AI'));
  assert.ok(accts.includes('虚构主号'));
  assert.ok(accts.includes('小号A'));
  assert.ok(accts.includes('小号B'));
  assert.equal(accts.includes('新浪'), false);
  assert.equal(accts.length, 4);
});

test('普通多段任务中含转发字样和文末微博链接时不误切掉前文，且@账号不带末尾标点', async () => {
  const app = await loadPopup();
  const sample = [
    '@虚构账号甲！ 辛苦发下',
    '这条新闻引发网友大量转发讨论。',
    '',
    '@虚构账号乙。',
    '第二条正文附带参考链接 https://weibo.com/12345678/AbCdEf99',
  ].join('\n');
  const parsed = await app.api.parseBatchTaskText(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].account, '虚构账号甲');
  assert.equal(parsed[1].account, '虚构账号乙');
  assert.equal(parsed[0].repostUrl, '');
});

test('顶部全局停止按钮在流水线运行时显示并可随时发送STOP_PIPELINE', async () => {
  const app = await loadPopup({}, { GET_PIPELINE_STATUS: { ok: true, state: { isRunning: true } } });
  const globalStop = app.elements.get('btnGlobalStop');
  assert.equal(globalStop.style.display, 'inline-flex');
  assert.equal(globalStop.disabled, false);
  await globalStop.click();
  assert.ok(app.sent.some((m) => m.action === 'STOP_PIPELINE'));
});

test('同步发布支持文档卡槽折叠持久化、空态隐藏过滤栏与多文档芯片渲染', async () => {
  const app = await loadPopup({ docSlotsCollapsed: true });
  const container = app.elements.get('docSlotsContainer');
  const toggleBtn = app.elements.get('btnToggleDocSlots');
  const filterBar = app.elements.get('taskFilterBar');
  const docChips = app.elements.get('taskDocFilterChips');

  assert.equal(container.style.display, 'none');
  assert.equal(toggleBtn.textContent, '展开');
  app.api.renderTaskList([]);
  assert.equal(filterBar.style.display, 'none');

  await toggleBtn.click();
  assert.equal(container.style.display, 'flex');
  assert.equal(toggleBtn.textContent, '收起');
  assert.equal(app.storage.docSlotsCollapsed, false);

  const tasks = [
    { docId: 'slot_1', docName: '主表', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 2, targetCell: 'E2', account: '虚构号1', content: '内容A' },
    { docId: 'slot_2', docName: '副表', docUrl: 'https://docs.qq.com/sheet/b', targetSheetId: 's2', row: 3, targetCell: 'E3', account: '虚构号2', content: '内容B' },
  ];
  app.api.setScannedTasks(tasks);
  app.api.renderTaskList(tasks);

  assert.equal(filterBar.style.display, 'block');
  assert.equal(docChips.style.display, 'flex');
  assert.match(docChips.innerHTML, /全部 \(2\)/);
  assert.match(docChips.innerHTML, /主表/);
  assert.match(docChips.innerHTML, /副表/);
});

test('同步发布选中数量变化时动态更新数量角标与加入定时按钮文案', async () => {
  const app = await loadPopup();
  const tasks = [
    { docId: 'slot_1', docName: '主表', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 2, targetCell: 'E2', account: '虚构号1', content: '内容A' },
    { docId: 'slot_1', docName: '主表', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 3, targetCell: 'E3', account: '虚构号2', content: '内容B' },
  ];
  app.api.setScannedTasks(tasks);
  app.elements.get('taskListContainer').querySelectorAll = (sel) => (sel === '.task-item-cb:checked' ? [{ dataset: { taskIndex: '0' } }] : []);
  app.api.renderTaskList(tasks);

  assert.equal(app.elements.get('taskCountBadge').textContent, '已选 1 / 共 2 条');
  assert.equal(app.elements.get('btnAddToSchedule').textContent, '定时发布 (1)');

  app.api.setScannedTasks([]);
  app.api.renderTaskList([]);
  assert.equal(app.elements.get('taskFilterBar').style.display, 'none');
  assert.equal(app.elements.get('taskCountBadge').textContent, '0 条');
});

test('文档卡槽支持自定义名称并持久化，同时联动更新已扫描任务的文档名', async () => {
  const app = await loadPopup({
    docPresets: [
      { id: 'slot_1', name: '文档 1 (主表)', url: 'https://docs.qq.com/sheet/a', linkCol: 'E' },
      { id: 'slot_2', name: '文档 2 (副表)', url: 'https://docs.qq.com/sheet/b', linkCol: 'E' },
    ],
  });
  const tasks = [
    { docId: 'slot_1', docName: '文档 1 (主表)', docUrl: 'https://docs.qq.com/sheet/a', targetSheetId: 's1', row: 2, targetCell: 'E2', account: '虚构号1', content: '内容A' },
    { docId: 'slot_2', docName: '文档 2 (副表)', docUrl: 'https://docs.qq.com/sheet/b', targetSheetId: 's2', row: 3, targetCell: 'E3', account: '虚构号2', content: '内容B' },
  ];
  app.api.setScannedTasks(tasks);
  app.api.renderTaskList(tasks);

  const firstRow = app.elements.get('docSlotsContainer').children[0];
  const nameInput = firstRow.querySelector('.doc-slot-name-input');
  nameInput.value = '双11主推表';
  await nameInput.emit('input');

  assert.equal(app.storage.docPresets[0].name, '双11主推表');
  assert.equal(tasks[0].docName, '双11主推表');
  assert.match(app.elements.get('taskDocFilterChips').innerHTML, /双11主推表/);

  nameInput.value = '   ';
  await nameInput.emit('blur');
  assert.equal(app.storage.docPresets[0].name, '文档 1 (主表)');
  assert.equal(nameInput.value, '文档 1 (主表)');
});

test('大号+N小号抽号自动过滤仅蓝V、同时评论给原微博等非账号复选框与已下线账号', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: [
      '新浪热点',
      '仅蓝V',
      '仅蓝v',
      '仅视频',
      '同时评论给原微博',
      '全选',
      '新浪运动',
      '新浪航天',
      '新浪医典',
      '新浪科普',
      '新浪生活',
      '新浪文旅',
    ],
  });
  const text = [
    '【郎平期待朱婷在国际赛场为中国代言】#郎平不认同竞技体育菜是原罪#在《体坛零距离》节目最后，郎平谈及对朱婷未来的期待。 http://t.cn/AXzrLUX3',
    '',
    '@新浪热点值班 辛苦大号+3小号发',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(text);
  assert.equal(tasks.length, 4);
  assert.equal(tasks[0].account, '新浪热点');
  const subAccounts = tasks.slice(1).map((t) => t.account);
  for (const bad of ['仅蓝V', '仅蓝v', '仅视频', '同时评论给原微博', '全选', '新浪运动', '新浪航天', '新浪医典']) {
    assert.equal(subAccounts.includes(bad), false, `不应抽到非账号或已下线账号: ${bad}`);
  }
  assert.deepEqual(new Set(subAccounts), new Set(['新浪科普', '新浪生活', '新浪文旅']));
});

test('@新浪热点值班 仅跟 N小号（无大号/+小号/和小号）时仅抽取小号，不加入新浪热点', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: [
      '新浪热点',
      '新浪科普',
      '新浪生活',
      '新浪文旅',
      '新浪手机',
    ],
  });
  const text = [
    '郎平“吐槽”女儿饭量大，做事情商低，鲁豫：这是亲妈吗？#郎平讲到职业时简直在发光##热浪之外#http://t.cn/A6x2BV4c',
    '',
    ' @新浪热点值班 辛苦4小号',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(text);
  assert.equal(tasks.length, 4);
  const accts = tasks.map((t) => t.account);
  assert.equal(accts.includes('新浪热点'), false);
  assert.deepEqual(new Set(accts), new Set(['新浪科普', '新浪生活', '新浪文旅', '新浪手机']));
});

test('点击智能解析预览左侧的一键粘贴解析按钮可将剪贴板内容填入解析框并立即完成解析预览', async () => {
  const clipText = '测试剪贴板派单正文\n@新浪热点值班 辛苦4小号';
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '小号1', '小号2', '小号3', '小号4'],
  }, {}, {
    navigator: { clipboard: { readText: async () => clipText } },
  });
  const input = app.elements.get('taskParserInput');
  input.style.display = 'none';
  await app.elements.get('btnPasteParser').click();
  assert.equal(input.value, clipText);
  assert.equal(input.style.display, 'none');
  assert.equal(app.elements.get('btnToggleParserInput').textContent, '展开原文');
  assert.equal(app.elements.get('parserCountBadge').textContent, '已解析 4 条任务');
});

test('运行状态日志倒序渲染，最新日志在最上面且靠近顶部时保持置顶', async () => {
  const app = await loadPopup({}, {
    GET_PIPELINE_STATUS: {
      ok: true,
      state: {
        isRunning: false,
        stage: '',
        percentage: 0,
        logs: [
          { detail: '第一条旧日志', level: 'info', time: '10:00:01' },
          { detail: '第二条日志', level: 'info', time: '10:00:02' },
        ],
      },
    },
  });
  const logWindow = app.elements.get('logWindow');
  assert.equal(logWindow.children.length, 2);
  assert.ok(logWindow.children[0].textContent.includes('第二条日志'));
  assert.ok(logWindow.children[1].textContent.includes('第一条旧日志'));
  assert.equal(logWindow.scrollTop, 0);

  logWindow.scrollTop = 10;
  for (const fn of app.messages) {
    fn({
      action: 'PIPELINE_LOG',
      payload: { detail: '第三条最新日志', level: 'success', time: '10:00:03' },
    });
  }
  assert.ok(logWindow.children[0].textContent.includes('第三条最新日志'));
  assert.equal(logWindow.scrollTop, 0);

  logWindow.scrollTop = 80;
  for (const fn of app.messages) {
    fn({
      action: 'PIPELINE_LOG',
      payload: { detail: '第四条日志', level: 'info', time: '10:00:04' },
    });
  }
  assert.ok(logWindow.children[0].textContent.includes('第四条日志'));
  assert.equal(logWindow.scrollTop, 80);
});

test('立即巡检失败时日志打印错误原因且不再误报暂无新微博', async () => {
  const app = await loadPopup({}, {
    GET_TOPIC_PIN_STATE: {
      ok: true,
      config: { autoMonitorEnabled: true, monitorUid: '2318910945', monitorIntervalSec: 180 },
      tasks: [],
      monitorStatus: { alarmActive: true, nextRunAt: Date.now() + 60000, lastRunAt: Date.now() - 30000, ok: true, newPost: false },
    },
    SAVE_TOPIC_PIN_CONFIG: { ok: true, config: { autoMonitorEnabled: true, monitorUid: '2318910945', monitorIntervalSec: 180 } },
    RUN_TOPIC_MONITOR_NOW: { ok: true, res: { ok: false, reason: '微博登录态失效' } },
  });
  await app.elements.get('btnRunTopicMonitorNow').click();
  const logWindow = app.elements.get('logWindow');
  const logsText = logWindow.children.map((c) => c.textContent).join('\n');
  assert.match(logsText, /巡检失败: 微博登录态失效/);
  assert.doesNotMatch(logsText, /暂无新微博/);
  assert.match(app.elements.get('topicMonitorStatusText').textContent, /巡检运行中/);
});

test('设置页支持展示、新增、删除与恢复支持的发布账号，并联动任务解析', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '新浪科普', '新浪生活'],
  });

  // 1. 初始渲染包含当前支持的 3 个账号
  assert.equal(app.elements.get('supportedAccountsCountBadge').textContent, '3 个账号');
  const container = app.elements.get('supportedAccountsListContainer');
  assert.equal(container.children.length, 3);

  // 2. 新增发布账号
  app.elements.get('newSupportedAccountInput').value = '新浪新账号';
  await app.elements.get('btnAddSupportedAccount').click();
  assert.equal(app.elements.get('supportedAccountsCountBadge').textContent, '4 个账号');
  assert.deepEqual(app.storage.customAccounts, ['新浪新账号']);

  // 新增账号可被任务解析识别
  const parsedAdded = await app.api.parseBatchTaskText('@新浪新账号\n测试新增账号发博文案');
  assert.equal(parsedAdded.length, 1);
  assert.equal(parsedAdded[0].account, '新浪新账号');

  // 3. 删除发布账号（从列表中移除并写入 disabledAccounts，任务解析抽号不再抽到它）
  const lifePill = container.children.find((p) => p.children?.[0]?.textContent === '新浪生活');
  assert.ok(lifePill);
  const lifeDelBtn = lifePill.children[1];
  assert.ok(lifeDelBtn);
  await lifeDelBtn.click();
  assert.equal(app.elements.get('supportedAccountsCountBadge').textContent, '3 个账号');
  assert.ok(app.storage.disabledAccounts.includes('新浪生活'));

  const parsedWithoutLife = await app.api.parseBatchTaskText('测试文案\n@新浪热点值班 辛苦+全部小号');
  const extractedAccounts = parsedWithoutLife.map((t) => t.account);
  assert.equal(extractedAccounts.includes('新浪生活'), false);
  assert.ok(extractedAccounts.includes('新浪新账号'));

  // 4. 恢复默认清空自定义与移除记录
  await app.elements.get('btnResetDefaultAccounts').click();
  assert.deepEqual(app.storage.customAccounts, []);
  assert.deepEqual(app.storage.disabledAccounts, []);
  assert.equal(app.elements.get('supportedAccountsCountBadge').textContent, '3 个账号');
});

test('话题置顶页面支持状态筛选、关键词搜索、批量粘贴链接与批量重试异常任务', async () => {
  const app = await loadPopup({}, {
    GET_TOPIC_PIN_STATE: {
      ok: true,
      config: { autoMonitorEnabled: true, monitorUid: '2318910945', monitorIntervalSec: 150 },
      tasks: [
        {
          id: 'tp_1',
          mode: 'manual_pin',
          status: 'done',
          postUrl: 'https://weibo.com/2318910945/Done1',
          topics: [{ hashtag: '科技前沿', status: 'pinned', note: '已置顶' }],
        },
        {
          id: 'tp_2',
          mode: 'auto_monitor',
          status: 'waiting_review',
          postUrl: 'https://weibo.com/2318910945/Wait2',
          topics: [{ hashtag: '体育快讯', status: 'waiting_review', note: '审核中' }],
        },
        {
          id: 'tp_3',
          mode: 'manual_pin',
          status: 'error',
          postUrl: 'https://weibo.com/2318910945/Err3',
          error: '网络超时',
          topics: [{ hashtag: '财经热点', status: 'error', note: '失败' }],
        },
      ],
      monitorStatus: { alarmActive: true, ok: true, lastRunAt: Date.now() - 10000, newPost: false },
    },
    MANUAL_TOPIC_PIN: { ok: true },
    RETRY_ALL_ERROR_TOPIC_PIN_TASKS: { ok: true, retriedCount: 1 },
  });

  // 1. 巡检状态条显示运行中，重试异常按钮显示异常数量
  const monEl = app.elements.get('topicMonitorStatusText');
  assert.ok(monEl.classList.contains('is-running'));
  assert.equal(app.elements.get('btnRetryAllErrorTopicPins').style.display, 'inline-flex');
  assert.equal(app.elements.get('btnRetryAllErrorTopicPins').textContent, '🔁 重试异常 (1)');

  // 2. 关键词搜索过滤
  const searchInput = app.elements.get('topicPinSearchInput');
  searchInput.value = '体育快讯';
  await searchInput.emit('input');
  const listEl = app.elements.get('topicPinListContainer');
  assert.match(listEl.innerHTML, /Wait2/);
  assert.doesNotMatch(listEl.innerHTML, /Done1/);
  assert.doesNotMatch(listEl.innerHTML, /Err3/);

  // 清空搜索后，点击批量重试异常
  searchInput.value = '';
  await searchInput.emit('input');
  await app.elements.get('btnRetryAllErrorTopicPins').click();
  assert.ok(app.sent.some((m) => m.action === 'RETRY_ALL_ERROR_TOPIC_PIN_TASKS'));

  // 3. 手动置顶支持一次提交多条空格/换行分隔的微博链接
  app.sent.length = 0;
  app.elements.get('manualPinUrlInput').value = 'https://weibo.com/1/A\nhttps://weibo.com/1/B';
  await app.elements.get('btnManualPinSubmit').click();
  const manualCalls = app.sent.filter((m) => m.action === 'MANUAL_TOPIC_PIN');
  assert.equal(manualCalls.length, 2);
  assert.equal(manualCalls[0].url, 'https://weibo.com/1/A');
  assert.equal(manualCalls[1].url, 'https://weibo.com/1/B');
});

test('待发任务清单支持单条删除、批量删除已选与清空清单并同步缓存', async () => {
  const app = await loadPopup({
    cachedScannedTasks: [
      { docUrl: 'https://alidocs.dingtalk.com/i/nodes/1', docName: '主表', row: 2, account: '新浪财经', content: '任务一' },
      { docUrl: 'https://alidocs.dingtalk.com/i/nodes/1', docName: '主表', row: 3, account: '新浪体育', content: '任务二' },
      { docUrl: 'https://alidocs.dingtalk.com/i/nodes/1', docName: '主表', row: 4, account: '新浪科技', content: '任务三' },
    ],
    cachedScannedAt: Date.now() - 1000,
  });

  const list = app.elements.get('taskListContainer');
  assert.equal(list.children.length, 3);
  assert.equal(app.elements.get('btnDeleteSelectedTasks').style.display, 'inline-block');
  assert.equal(app.elements.get('btnClearScannedTasks').style.display, 'inline-block');

  // 1. 单条删除第一条任务
  const firstDelBtn = list.querySelectorAll('.task-delete-btn')[0];
  await firstDelBtn.click({ stopPropagation() {} });
  assert.equal(list.children.length, 2);
  assert.equal(app.storage.cachedScannedTasks.length, 2);

  // 2. 勾选第一条并点击“删除已选”
  app.elements.get('taskListContainer').querySelectorAll = (sel) => (
    sel === '.task-item-cb:checked' ? [{ dataset: { taskIndex: '0' } }] : []
  );
  await app.elements.get('btnDeleteSelectedTasks').click();
  assert.equal(list.children.length, 1);
  assert.equal(app.storage.cachedScannedTasks.length, 1);
  assert.equal(app.storage.cachedScannedTasks[0].content, '任务三');

  // 3. 点击“清空”按钮
  await app.elements.get('btnClearScannedTasks').click();
  assert.equal(app.storage.cachedScannedTasks.length, 0);
  assert.equal(app.elements.get('taskCountBadge').textContent, '0 条');
  assert.equal(app.elements.get('btnDeleteSelectedTasks').style.display, 'none');
  assert.equal(app.elements.get('btnClearScannedTasks').style.display, 'none');
});

test('任务解析：@xxx值班老师 仅抽小号时不误加主号，且普通短句不被当成指令吞掉', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '小号甲', '小号乙'],
  });
  const tasks1 = await app.api.parseBatchTaskText('这是测试正文\n@新浪热点值班老师 辛苦2个小号发');
  assert.equal(tasks1.length, 2);
  assert.equal(tasks1.some((t) => t.account === '新浪热点'), false);

  const tasks2 = await app.api.parseBatchTaskText('@小号甲\n第一句内容\n今天产品正式发布！');
  assert.equal(tasks2.length, 1);
  assert.equal(tasks2[0].content, '第一句内容\n今天产品正式发布！');
});

test('任务解析：投票有效选项不足2个或正文为空时，拦截立即执行', async () => {
  const app = await loadPopup();
  let startCalled = 0;
  app.onMessage = async (msg) => {
    if (msg.action === 'START_PIPELINE') startCalled += 1;
    return { ok: true };
  };
  app.api.setParsedTasks([{ account: '小号甲', content: '投票正文', poll: { title: '投票', options: ['只有一项', '   '], days: 30 } }]);
  await app.elements.get('btnParserRunNow').click();
  assert.equal(startCalled, 0);

  app.api.setParsedTasks([{ account: '小号甲', content: '   ', poll: null }]);
  await app.elements.get('btnParserRunNow').click();
  assert.equal(startCalled, 0);
});

test('任务解析：文末含“散列发布/错峰发布”等修饰词的派单指令能正确识别并绑定到上方正文', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '小号1', '小号2', '小号3', '小号4', '小号5'],
  });
  const sample = [
    '就在不久前，我们还惊叹于人形机器人登台扭秧歌。#周跃峰表示智能体时代需要硅基黑土地#（央视网）http://t.cn/AXof4aVp',
    '',
    '\u2005\u2005@新浪热点值班\u2005\u2005辛苦老师大号+5个小号散列发布',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(sample);
  assert.equal(tasks.length, 6);
  assert.ok(tasks.every((t) => t.scatterPublish === true));
  assert.ok(tasks.some((t) => t.account === '新浪热点'));
  assert.equal(tasks.filter((t) => t.account.startsWith('小号')).length, 5);
  assert.equal(tasks[0].content, '就在不久前，我们还惊叹于人形机器人登台扭秧歌。#周跃峰表示智能体时代需要硅基黑土地#（央视网）http://t.cn/AXof4aVp');
});

test('末尾带“大号发布投票+小号原发”的纯派单指令行不会误解析成新浪热点正文任务', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '新浪新闻滚动', '新浪健康派', '硬核大脑'],
  });
  const sample = [
    '@新浪新闻滚动 、@新浪健康派、@硬核大脑',
    '#尹烨称生命不能被浓缩成token#活到100岁，是福气还是折磨？（尹烨）#尹烨谈为什么AI干不掉生命科学# #新浪新闻探索大会#',
    'http://t.cn/AXWWTNPk ',
    '',
    '\u2005@新浪热点值班\u2005辛苦老师 大号发布投票+小号原发   ',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(sample);
  assert.deepEqual(Array.from(tasks, (t) => t.account), ['新浪新闻滚动', '新浪健康派', '硬核大脑']);
  assert.ok(tasks.every((t) => t.content.includes('#尹烨称生命不能被浓缩成token#')));
});

test('末尾带“@新浪热点值班 辛苦转发博文”的纯派单指令行不会误解析成新浪热点正文任务', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '瑞峰财经', '微资讯', '新浪新闻滚动', '新浪健康派', '硬核大脑', '新浪运动'],
  });
  const sample = [
    '转发链接：https://weibo.com/1618051664/Rs7TBEYQY?refer_flag=1001030103_ ',
    '',
    '转发文案：',
    '@新浪热点 @瑞峰财经、@微资讯、@新浪新闻滚动',
    '#尹烨称生命不能被浓缩成token#如果AI能把新药研发缩到几周，人类寿命可能大大增加！#尹烨谈为什么AI干不掉生命科学# #新浪新闻探索大会#',
    '',
    '',
    '@新浪健康派、@硬核大脑、@新浪运动',
    '#尹烨称生命不能被浓缩成token#AI收割了翻译、写作、编程、数学，却在生物学门前倒下。#尹烨谈为什么AI干不掉生命科学# #新浪新闻探索大会#',
    '',
    '\u2005@新浪热点值班\u2005 辛苦转发博文',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(sample);
  assert.deepEqual(
    Array.from(tasks, (t) => t.account),
    ['新浪热点', '瑞峰财经', '微资讯', '新浪新闻滚动', '新浪健康派', '硬核大脑']
  );
  assert.ok(tasks.every((t) => t.repostUrl.includes('Rs7TBEYQY')));
  assert.ok(tasks.every((t) => t.content.includes('#尹烨称生命不能被浓缩成token#')));
});

test('末尾带“辛苦老师仅转发”的纯派单指令不误拆任务且默认跳过已下线账号新浪运动', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', 'BOOM视频', '民生温度计', '手机头条', '瑞峰财经', '微资讯', '新浪健康派', '硬核大脑', '新浪新闻滚动'],
  });
  const sample = [
    '转发链接：https://weibo.com/2028810631/Rs8qEb8YY?refer_flag=1001030103_',
    '',
    '@新浪热点、@BOOM视频、@民生温度计',
    '郝景芳畅想，AI时代人人都可能成为一个小的创业团队。',
    '',
    '@手机头条、@瑞峰财经、@微资讯',
    '郝景芳期待AI算法2.0。',
    '',
    '@新浪健康派、@硬核大脑、@新浪运动、@新浪新闻滚动',
    '郝景芳说最希望参与改变的事。',
    '',
    '\u2005\u2005@新浪热点值班\u2005\u2005辛苦老师仅转发',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(sample);
  assert.deepEqual(
    Array.from(tasks, (t) => t.account),
    ['新浪热点', 'BOOM视频', '民生温度计', '手机头条', '瑞峰财经', '微资讯', '新浪健康派', '硬核大脑', '新浪新闻滚动']
  );
  assert.ok(!tasks.some((t) => t.account === '新浪运动'));
  assert.ok(!tasks.some((t) => t.content === '仅转发'));
});

test('扫描文档返回docTitles时自动同步前端文档卡槽名称', async () => {
  const docTitle = '蒙牛 #祖传的喝奶说法怎么越听越烧心#11月20日18点';
  const app = await loadPopup({
    docPresets: [{ id: 'slot_1', name: '文档 1 (主表)', url: 'https://docs.qq.com/sheet/DSUZrVkNrdFFYb1h5?tab=1qv4tm', linkCol: 'E' }],
  }, {
    SCAN_DOC_TASKS: {
      ok: true,
      docTitles: { slot_1: docTitle },
      tasks: [{ docId: 'slot_1', docName: docTitle, docTitle, docUrl: 'https://docs.qq.com/sheet/DSUZrVkNrdFFYb1h5?tab=1qv4tm', targetSheetId: '1qv4tm', row: 2, targetCell: 'E2', account: '新浪热点', content: '测试文案', imgUrls: [] }],
    },
  });
  await app.elements.get('btnScanTasks').click();
  const slotCard = app.elements.get('docSlotsContainer').children[0];
  assert.equal(app.storage.docPresets[0].name, docTitle);
  assert.ok(slotCard.innerHTML.includes(docTitle));
});

test('任务解析勾选“本次放行重发”后透传allowDuplicateBypass并在执行结束后自动复位', async () => {
  let capturedConfig = null;
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点'],
  }, {
    START_PIPELINE: (msg) => {
      capturedConfig = msg.config;
      return { ok: true, summary: { processed: 1, published: 1 } };
    },
  });
  app.elements.get('taskParserInput').value = '@新浪热点\n测试放行重发正文';
  await app.elements.get('btnParseTasks').click();
  const onceToggle = app.elements.get('parserAllowDuplicateOnceToggle');
  onceToggle.checked = true;
  await app.elements.get('btnParserRunNow').click();
  assert.equal(capturedConfig.allowDuplicateBypass, true);
  assert.equal(onceToggle.checked, false);
});

test('问句末尾紧跟话题标签且下方带A/B/C/D选项时无需勾选优先投票即可自动识别为投票任务', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点'],
  });
  const sample = [
    '你觉得生命难以被AI复刻的主要原因是？#尹烨称生命的验证昂贵不可逆##新浪新闻探索大会#',
    'A. 生命超高维度多模态，系统极度复杂',
    'B. 生命存在动态变化演化',
    'C. 生命验证成本高昂、过程不可逆',
    'D. 环境语境会改变基因表达，变量太多',
    '',
    '\u2005@新浪热点值班\u2005\u2005辛苦老师发布投票',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(sample);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].account, '新浪热点');
  assert.ok(tasks[0].poll);
  assert.equal(tasks[0].poll.title, '你觉得生命难以被AI复刻的主要原因是？');
  assert.deepEqual(Array.from(tasks[0].poll.options), [
    '生命超高维度多模态，系统极度复杂',
    '生命存在动态变化演化',
    '生命验证成本高昂、过程不可逆',
    '环境语境会改变基因表达，变量太多',
  ]);
});

test('大号+全部小号或N个小号解析时自动排除新浪军事', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '新浪军事', '微资讯', '瑞峰财经'],
  });
  const tasksAll = await app.api.parseBatchTaskText('测试正文\n@新浪热点值班 辛苦大号+全部小号');
  assert.deepEqual(Array.from(tasksAll, (t) => t.account), ['新浪热点', '微资讯', '瑞峰财经']);
  assert.ok(!tasksAll.some((t) => t.account === '新浪军事'));

  const tasksExplicit = await app.api.parseBatchTaskText('@新浪军事\n显式指定军事正文');
  assert.deepEqual(Array.from(tasksExplicit, (t) => t.account), ['新浪军事']);
});

test('支持中文数字“四个小号”派单解析并保留完整正文', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '新浪军事', '微资讯', '瑞峰财经', '微天下', '微博热点', '新浪手机'],
  });
  const input = [
    '#郎平说60岁不能叫老人#朱婷中国女排第一次夺冠已经10年了，当郎平和朱婷坐在一起，同时谈起自己的第一个世界冠军：一次是1981年，一次是2015年。#热浪之外#http://t.cn/AXz31juG',
    '',
    '\u2005@新浪热点值班\u2005辛苦老师发四个小号~',
  ].join('\n');
  const tasks = await app.api.parseBatchTaskText(input);
  assert.equal(tasks.length, 4);
  assert.ok(tasks.every((t) => t.account !== '新浪热点' && t.account !== '新浪军事'));
  assert.ok(tasks.every((t) => t.content.includes('#郎平说60岁不能叫老人#') && t.content.includes('http://t.cn/AXz31juG')));
});

test('待发任务清单扫表结果复用任务解析规则自动识别投票并保留写回快照', async () => {
  const pollContent = '你经常去咖啡馆吗？#话题#\nA. 经常去\nB. 偶尔去\nC. 基本不去';
  const normalContent = '普通测试正文\n不含投票选项';
  const app = await loadPopup({
    docPresets: [{ id: 'doc1', name: '测试文档', url: 'https://docs.qq.com/sheet/MOCK', linkCol: 'H' }],
  }, {
    SCAN_DOC_TASKS: {
      ok: true,
      tasks: [
        {
          docId: 'doc1', docName: '测试文档', docUrl: 'https://docs.qq.com/sheet/MOCK',
          targetSheetId: 's1', row: 2, targetCell: 'H2',
          account: '新浪热点', content: pollContent,
          writeSnapshot: { content: pollContent, account: '新浪热点', row: 2 },
        },
        {
          docId: 'doc1', docName: '测试文档', docUrl: 'https://docs.qq.com/sheet/MOCK',
          targetSheetId: 's1', row: 3, targetCell: 'H3',
          account: '微资讯', content: normalContent,
          writeSnapshot: { content: normalContent, account: '微资讯', row: 3 },
        },
      ],
    },
  });

  await app.elements.get('btnScanTasks').emit('click');
  const cards = app.elements.get('taskListContainer').children;
  assert.equal(cards.length, 2);
  assert.ok(cards[0].innerHTML.includes('📊 投票(3项)'));
  assert.ok(!cards[0].innerHTML.includes('A. 经常去'));
  assert.ok(!cards[1].innerHTML.includes('📊 投票'));
  assert.ok(cards[1].innerHTML.includes('普通测试正文'));
  const selected = app.api.getSelectedTasks();
  assert.equal(selected[0].poll.options.length, 3);
  assert.equal(selected[0].writeSnapshot.content, pollContent);
});

test('云文档单元格含软换行符（\\u000b/\\u2028）的投票文案在扫描时也能自动识别为投票任务', async () => {
  const softContent = [
    '#李雪琴说这样式儿的才叫真行#从城市通勤到高速远行，从复杂路况到停车入位，好的智能辅助驾驶，不只是功能丰富，更要自然、易用，能融入每个人的日常节奏。大众行云智行关注人与科技的默契，让新手开得更从容，也让熟练驾驶者多一份安心。大众行云智行智能辅助驾驶，哪项体验最让你心动？',
    '城市通勤：拥堵路段，驾驶更从容',
    '高速出行：长途旅程，驾驶更省心',
    '停车泊车：复杂车位，也能轻松应对',
    '乘坐舒适：智能与底盘配合，旅途更平稳',
  ].join('\u000b');

  const app = await loadPopup({
    docPresets: [{ id: 'doc1', name: '测试文档', url: 'https://docs.qq.com/sheet/MOCK', linkCol: 'H' }],
  }, {
    SCAN_DOC_TASKS: {
      ok: true,
      tasks: [{
        docId: 'doc1', docName: '测试文档', docUrl: 'https://docs.qq.com/sheet/MOCK',
        targetSheetId: 's1', row: 2, targetCell: 'H2',
        account: '新浪出行', content: softContent,
        writeSnapshot: { content: softContent, account: '新浪出行', row: 2 },
      }],
    },
  });

  await app.elements.get('btnScanTasks').emit('click');
  const selected = app.api.getSelectedTasks();
  assert.equal(selected[0].poll?.options?.length, 4);
  assert.equal(selected[0].poll?.options?.[0], '城市通勤：拥堵路段，驾驶更从容');
  assert.equal(selected[0].poll?.options?.[3], '乘坐舒适：智能与底盘配合，旅途更平稳');
});

test('日志面板支持全部/仅异常筛选切换，并从后台持久化errorLogs恢复历史错误', async () => {
  const app = await loadPopup({}, {
    GET_PIPELINE_STATUS: {
      ok: true,
      state: {
        isRunning: false,
        stage: '',
        percentage: 0,
        logs: [
          { detail: '普通日志A', level: 'info', time: '12-02 10:00:01' },
          { detail: '普通日志B', level: 'success', time: '12-02 10:00:02' },
        ],
      },
      errorLogs: [
        { detail: '历史定时报错1', level: 'error', time: '12-01 09:00:00' },
        { detail: '历史定时报错2', level: 'error', time: '12-02 08:30:00' },
      ],
    },
  });

  const btnAll = app.elements.get('btnLogFilterAll');
  const btnErr = app.elements.get('btnLogFilterError');
  const logWindow = app.elements.get('logWindow');

  assert.equal(btnErr.textContent, '仅异常 (2)');
  assert.equal(btnErr.classList.contains('has-errors'), true);
  assert.equal(logWindow.children.length, 2);

  await btnErr.click();
  assert.equal(btnErr.classList.contains('active'), true);
  assert.equal(btnAll.classList.contains('active'), false);
  assert.equal(logWindow.children.length, 2);
  assert.ok(logWindow.children[0].textContent.includes('历史定时报错2'));
  assert.ok(logWindow.children[1].textContent.includes('历史定时报错1'));

  for (const fn of app.messages) {
    fn({ action: 'PIPELINE_LOG', payload: { detail: '新普通日志', level: 'info', time: '12-02 10:05:00' } });
  }
  assert.equal(logWindow.children.length, 2);

  for (const fn of app.messages) {
    fn({ action: 'PIPELINE_LOG', payload: { detail: '新实时报错3', level: 'error', time: '12-02 10:05:05' } });
  }
  assert.equal(btnErr.textContent, '仅异常 (3)');
  assert.equal(logWindow.children.length, 3);
  assert.ok(logWindow.children[0].textContent.includes('新实时报错3'));

  await btnAll.click();
  assert.equal(logWindow.children.length, 4);
  assert.ok(logWindow.children[0].textContent.includes('新实时报错3'));
  assert.ok(logWindow.children[1].textContent.includes('新普通日志'));
});

test('任务解析完成后未发布关闭重开可保留原文与解析结果，清空或真实发布后清除缓存', async () => {
  const mockResponses = {
    GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    START_PIPELINE: { ok: true, summary: { processed: 2, published: 2 } },
  };
  const app1 = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '硬核大脑'],
  }, mockResponses);
  const rawInput = '@新浪热点\n第一条保留测试正文\n\n@硬核大脑\n第二条保留测试正文';
  app1.elements.get('taskParserInput').value = rawInput;
  await app1.elements.get('btnParseTasks').click();

  assert.equal(app1.elements.get('parserCountBadge').textContent, '已解析 2 条任务');
  assert.equal(app1.storage.cachedParsedInput, rawInput);
  assert.equal(app1.storage.cachedParsedTasks.length, 2);
  assert.ok(Number(app1.storage.cachedParsedAt) > 0);

  // 模拟关闭插件后重新打开
  const app2 = await loadPopup(app1.storage, mockResponses);
  assert.equal(app2.elements.get('taskParserInput').value, rawInput);
  assert.equal(app2.elements.get('parserCountBadge').textContent, '已解析 2 条任务');
  assert.equal(app2.elements.get('btnParserRunNow').disabled, false);
  assert.equal(app2.elements.get('btnParserToSchedule').disabled, false);
  assert.equal(app2.elements.get('parsedTasksPreviewContainer').children.length, 2);

  // 安全演练执行不应清掉未真实发布的解析缓存
  app2.elements.get('dryRunToggle').checked = true;
  await app2.elements.get('btnParserRunNow').click();
  assert.equal(app2.storage.cachedParsedTasks.length, 2);

  // 真实发布成功后应清掉持久化解析缓存
  app2.elements.get('dryRunToggle').checked = false;
  await app2.elements.get('btnParserRunNow').click();
  assert.equal(app2.storage.cachedParsedTasks.length, 0);
  assert.equal(app2.storage.cachedParsedInput, '');

  // 重新解析后点清空按钮应同时清空界面与缓存
  app2.elements.get('taskParserInput').value = '@新浪热点\n待清空测试正文';
  await app2.elements.get('btnParseTasks').click();
  assert.equal(app2.storage.cachedParsedTasks.length, 1);
  await app2.elements.get('btnClearParser').click();
  assert.equal(app2.elements.get('parserCountBadge').textContent, '尚未解析');
  assert.equal(app2.elements.get('taskParserInput').value, '');
  assert.equal(app2.storage.cachedParsedTasks.length, 0);
  assert.equal(app2.storage.cachedParsedInput, '');
});

test('浏览器首帧模式按当前Tab轻量加载，不预读无关大缓存且不无条件唤醒话题置顶后台', async () => {
  const scheduledTimers = [];
  const app = await loadPopup(
    {
      lastActivePopupTab: 'parser',
      cachedScannedTasks: [
        { docId: 'd1', docName: '主表', docUrl: 'https://docs.qq.com/sheet/test', row: 2, account: '新浪热点', content: '缓存正文' },
      ],
      cachedScannedAt: Date.now(),
      scheduledTasks: [{ id: 's1', status: 'pending', fireAtTimestamp: Date.now() + 600000, account: '新浪热点', content: '定时正文' }],
      topicPinTasks: [{ id: 'tp1', status: 'pending' }],
    },
    {},
    {
      requestAnimationFrame: (cb) => { queueMicrotask(cb); return 1; },
      setTimeout: (cb, ms) => { scheduledTimers.push({ cb, ms }); return scheduledTimers.length; },
    }
  );

  // 首屏第一把 storage.get 仅读轻量配置，不读取 cachedScannedTasks / scheduledTasks
  assert.ok(app.storageGetCalls.length >= 1);
  assert.equal(app.storageGetCalls[0].includes('cachedScannedTasks'), false);
  assert.equal(app.storageGetCalls[0].includes('scheduledTasks'), false);
  // 首屏不无条件发送 GET_TOPIC_PIN_STATE 唤醒 SW
  assert.equal(app.sent.some((m) => m.action === 'GET_TOPIC_PIN_STATE'), false);
  // 未切到 sync Tab 前不渲染扫描列表
  assert.equal(app.elements.get('taskListContainer').children.length, 0);

  // 触发空闲定时器后，仅轻量直读 topicPinTasks 更新角标，仍不唤醒 GET_TOPIC_PIN_STATE
  for (const t of scheduledTimers) {
    if (t.ms >= 100) t.cb();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.sent.some((m) => m.action === 'GET_TOPIC_PIN_STATE'), false);
  assert.equal(app.elements.get('topicPinBadge').textContent, '1');
  assert.equal(app.elements.get('schedBadge').textContent, 1);

  // 切到 sync Tab 后按需加载 cachedScannedTasks 并渲染
  await app.elements.get('tabNavSync').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.storageGetCalls.some((keys) => keys.includes('cachedScannedTasks')), true);
  assert.equal(app.elements.get('taskListContainer').children.length, 1);
});

test('任务解析支持先上传配图再解析5个账号，并合并下发同一本地图片引用与草稿恢复', async () => {
  class MockFileReader {
    readAsDataURL(file) {
      queueMicrotask(() => {
        this.result = `data:${file.type || 'image/png'};base64,${Buffer.from(file.content || file.name || 'img').toString('base64')}`;
        this.onload?.();
      });
    }
  }
  const app1 = await loadPopup(
    { cachedPlatformAccounts: ['账号A', '账号B', '账号C', '账号D', '账号E'] },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
      START_PIPELINE: { ok: true, summary: { processed: 5, published: 5 } },
      ADD_SCHEDULE_TASKS: { ok: true, res: { added: 5 } },
    },
    { FileReader: MockFileReader }
  );

  // 先上传两张配图
  const sharedInput = app1.elements.get('parserSharedFileInput');
  sharedInput.files = [
    { name: 'pic1.png', type: 'image/png', size: 120, lastModified: 1001, content: 'IMG1' },
    { name: 'pic2.jpg', type: 'image/jpeg', size: 220, lastModified: 1002, content: 'IMG2' },
  ];
  await sharedInput.emit('change');
  await new Promise((resolve) => setImmediate(resolve));

  // 验证图片只存储一份在 localImgAsset:* 中
  const assetKeys1 = Object.keys(app1.storage).filter((k) => k.startsWith('localImgAsset:'));
  assert.equal(assetKeys1.length, 2);
  assert.equal(app1.storage.cachedParsedSharedImages.length, 2);
  assert.match(app1.elements.get('parserImagesHint').textContent, /已上传 2\/9 张/);

  // 粘贴 1 条文案 + 5 个账号进行解析
  app1.elements.get('taskParserInput').value = '@账号A @账号B @账号C @账号D @账号E\n一条带图文案同步发五个号';
  await app1.elements.get('btnParseTasks').click();

  assert.equal(app1.storage.cachedParsedTasks.length, 5);
  const firstUrls = app1.storage.cachedParsedTasks[0].imgUrls;
  assert.equal(firstUrls.length, 2);
  assert.ok(firstUrls.every((u) => u.startsWith('localimg://')));
  for (const t of app1.storage.cachedParsedTasks) {
    assert.deepEqual([...t.imgUrls], [...firstUrls]);
  }
  assert.match(app1.elements.get('parsedTasksPreviewContainer').children[0].innerHTML, />2图</);

  // 模拟关闭重开弹窗后，通用配图与 5 条带图任务完整恢复
  const app2 = await loadPopup(app1.storage, {
    GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    START_PIPELINE: { ok: true, summary: { processed: 5, published: 5 } },
    ADD_SCHEDULE_TASKS: { ok: true, res: { added: 5 } },
  }, { FileReader: MockFileReader });

  assert.equal(app2.elements.get('parsedTasksPreviewContainer').children.length, 5);
  assert.match(app2.elements.get('parserImagesHint').textContent, /已上传 2\/9 张/);

  // 立即批量执行应将 imgUrls 一并传给后台
  app2.elements.get('dryRunToggle').checked = true;
  await app2.elements.get('btnParserRunNow').click();
  const started = app2.sent.find((m) => m.action === 'START_PIPELINE');
  assert.equal(started.config.selectedTasks.length, 5);
  assert.deepEqual([...started.config.selectedTasks[0].imgUrls], [...firstUrls]);
  assert.deepEqual([...started.config.selectedTasks[4].imgUrls], [...firstUrls]);

  // 转入定时队列同样完整携带 imgUrls 并清空解析草稿
  await app2.elements.get('btnParserToSchedule').click();
  await app2.elements.get('btnEnqueueConfirm').click();
  const queued = app2.sent.find((m) => m.action === 'ADD_SCHEDULE_TASKS');
  assert.equal(queued.tasks.length, 5);
  assert.deepEqual([...queued.tasks[0].imgUrls], [...firstUrls]);
  assert.deepEqual([...queued.tasks[4].imgUrls], [...firstUrls]);
  assert.equal(app2.storage.cachedParsedSharedImages.length, 0);
  assert.equal(app2.storage.cachedParsedTasks.length, 0);
});

test('任务解析先解析后补传配图自动同步全部任务，支持清空、上限9张及无云文档定时任务编辑配图', async () => {
  class MockFileReader {
    readAsDataURL(file) {
      queueMicrotask(() => {
        this.result = `data:${file.type || 'image/png'};base64,${Buffer.from(file.name || 'img').toString('base64')}`;
        this.onload?.();
      });
    }
  }
  const app = await loadPopup(
    {
      cachedPlatformAccounts: ['账号1', '账号2'],
      scheduledTasks: [{
        id: 'sched_manual_1',
        docName: '任务解析',
        docUrl: '',
        row: '1',
        targetCell: '-',
        account: '账号1',
        content: '定时带图测试',
        imgUrls: [],
        fireAtTimestamp: Date.now() + 600000,
        status: 'pending',
        dryRun: true,
      }],
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
      UPDATE_SCHEDULE_TASK: { ok: true },
    },
    { FileReader: MockFileReader }
  );

  // 先解析两个账号
  app.elements.get('taskParserInput').value = '@账号1 @账号2\n先文案后补图测试';
  await app.elements.get('btnParseTasks').click();
  assert.equal(app.storage.cachedParsedTasks.length, 2);
  assert.deepEqual([...app.storage.cachedParsedTasks[0].imgUrls], []);

  // 再上传 11 张图，验证 9 张上限截断并自动同步到全部任务
  const files11 = Array.from({ length: 11 }, (_, i) => ({
    name: `batch_${i + 1}.png`,
    type: 'image/png',
    size: 100 + i,
    lastModified: 2000 + i,
  }));
  const sharedInput = app.elements.get('parserSharedFileInput');
  sharedInput.files = files11;
  await sharedInput.emit('change');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(app.storage.cachedParsedSharedImages.length, 9);
  assert.equal(app.storage.cachedParsedTasks[0].imgUrls.length, 9);
  assert.equal(app.storage.cachedParsedTasks[1].imgUrls.length, 9);

  // 清空通用配图后应同步移除所有任务上的通用图
  await app.elements.get('btnParserClearSharedImages').click();
  assert.equal(app.storage.cachedParsedSharedImages.length, 0);
  assert.deepEqual([...app.storage.cachedParsedTasks[0].imgUrls], []);
  assert.deepEqual([...app.storage.cachedParsedTasks[1].imgUrls], []);

  // 测试无云文档定时任务在编辑弹窗中添加配图并保存
  await app.api.openEditScheduleModal('sched_manual_1');
  assert.equal(app.elements.get('editModalImagesGroup').style.display, 'block');
  assert.equal(app.elements.get('btnEditModalAddImages').style.display, 'inline-flex');
  const modalFileInput = app.elements.get('editModalImageFileInput');
  modalFileInput.files = [{ name: 'sched_add.png', type: 'image/png', size: 150, lastModified: 3001 }];
  await modalFileInput.emit('change');
  await new Promise((resolve) => setImmediate(resolve));
  await app.elements.get('btnEditModalSave').click();

  const updateMsg = app.sent.find((m) => m.action === 'UPDATE_SCHEDULE_TASK');
  assert.equal(updateMsg.taskId, 'sched_manual_1');
  assert.equal(updateMsg.updates.imgUrls.length, 1);
  assert.ok(updateMsg.updates.imgUrls[0].startsWith('localimg://'));
});

test('回归：真实浏览器动态FileList清空value后不丢图、切Tab保留通用配图、清空拦截并发、且不产生空src属性', async () => {
  class DelayedMockFileReader {
    readAsDataURL(file) {
      setImmediate(() => {
        this.result = `data:${file.type || 'image/png'};base64,${Buffer.from(file.name || 'img').toString('base64')}`;
        this.onload?.();
      });
    }
  }
  const makeLiveFileInput = (el) => {
    let liveFiles = [];
    Object.defineProperty(el, 'files', {
      get() { return liveFiles; },
      set(val) { liveFiles = Array.isArray(val) ? val : []; },
      configurable: true,
    });
    Object.defineProperty(el, 'value', {
      get() { return ''; },
      set(val) {
        if (val === '') liveFiles = [];
      },
      configurable: true,
    });
  };

  const app = await loadPopup(
    {
      cachedPlatformAccounts: ['账号A', '账号B'],
      scheduledTasks: [{
        id: 'sched_live_1',
        docName: '任务解析',
        docUrl: '',
        row: '1',
        targetCell: '-',
        account: '账号A',
        content: '定时弹窗动态FileList',
        imgUrls: [],
        fireAtTimestamp: Date.now() + 600000,
        status: 'pending',
        dryRun: true,
      }],
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
      UPDATE_SCHEDULE_TASK: { ok: true },
    },
    { FileReader: DelayedMockFileReader }
  );

  // 模拟浏览器中清空 input.value = '' 会立即清空动态 FileList (e.target.files)
  const sharedInput = app.elements.get('parserSharedFileInput');
  const modalInput = app.elements.get('editModalImageFileInput');
  makeLiveFileInput(sharedInput);
  makeLiveFileInput(modalInput);

  // 1. 测试弹窗编辑添加配图在动态 FileList 下正常写入
  await app.api.openEditScheduleModal('sched_live_1');
  modalInput.files = [{ name: 'live_modal.png', type: 'image/png', size: 180, lastModified: 4001 }];
  await modalInput.emit('change');
  await app.elements.get('btnEditModalSave').click();
  const updateMsg = app.sent.find((m) => m.action === 'UPDATE_SCHEDULE_TASK');
  assert.equal(updateMsg.updates.imgUrls.length, 1);

  // 2. 测试异步上传中途点清空，旧的异步保存不会回流污染已清空状态
  sharedInput.files = [{ name: 'race.png', type: 'image/png', size: 190, lastModified: 4002 }];
  const uploadPromise = sharedInput.emit('change');
  await app.elements.get('btnClearParser').click();
  await uploadPromise;
  assert.equal(app.storage.cachedParsedSharedImages.length, 0);

  // 3. 测试未缓存的 localimg:// 重开渲染时不生成 src=""，且切到 parser 页时会完整渲染通用配图
  const seedUrl = updateMsg.updates.imgUrls[0];
  const appReopen = await loadPopup(
    {
      lastActivePopupTab: 'sync',
      cachedParsedSharedImages: [{ url: seedUrl, filename: 'live_modal.png', mime: 'image/png' }],
      cachedParsedTasks: [{ id: 'p1', account: '账号A', content: '正文', imgUrls: [seedUrl] }],
      cachedParsedAt: Date.now(),
      [seedUrl.replace('localimg://', 'localImgAsset:')]: app.storage[seedUrl.replace('localimg://', 'localImgAsset:')],
    },
    { GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } } },
    { requestAnimationFrame: (cb) => { queueMicrotask(cb); return 1; } }
  );
  await appReopen.elements.get('tabNavParser').click();
  await new Promise((resolve) => setImmediate(resolve));
  const thumbsHtml = appReopen.elements.get('parserSharedThumbsList').innerHTML;
  assert.match(thumbsHtml, /data-raw-url="localimg:\/\//);
  assert.equal(/\ssrc=""/.test(thumbsHtml), false);
});

test('任务解析口语化指令免疫（切换3小号发、挑三个小号推一波、小号切3个、行尾接指令等）与正文防误判', async () => {
  const app = await loadPopup({
    cachedPlatformAccounts: ['新浪热点', '新浪军事', 'BOOM视频', '民生温度计', '手机头条', '瑞峰财经', '微资讯'],
  });

  // 1. 用户实测原例：@新浪热点值班 辛苦切换3小号发
  const exactInput = [
    '#吴彦祖从没得到过父亲的肯定#麦迪娜妈妈也是打压式教育#热浪之外# https://video.weibo.com/show?fid=1034:5249223776469005',
    '',
    '\u2005@新浪热点值班\u2005辛苦切换3小号发',
  ].join('\n');
  const exactTasks = await app.api.parseBatchTaskText(exactInput);
  assert.equal(exactTasks.length, 3);
  assert.ok(exactTasks.every((t) => t.account && t.account !== '新浪热点' && t.account !== '新浪军事'));
  assert.ok(exactTasks.every((t) => t.content === '#吴彦祖从没得到过父亲的肯定#麦迪娜妈妈也是打压式教育#热浪之外# https://video.weibo.com/show?fid=1034:5249223776469005'));

  // 2. 口语花式变化：麻烦挑三个小号配图抓紧推一波谢谢~
  const vary1 = await app.api.parseBatchTaskText('一段热搜正文测试\n@新浪热点值班 麻烦挑三个小号配图抓紧推一波谢谢~');
  assert.equal(vary1.length, 3);
  assert.ok(vary1.every((t) => t.account !== '新浪热点' && t.content === '一段热搜正文测试'));

  // 3. 倒装数量：小号切3个发
  const vary2 = await app.api.parseBatchTaskText('另一段正文内容\n@新浪热点值班 小号切3个发');
  assert.equal(vary2.length, 3);
  assert.ok(vary2.every((t) => t.account !== '新浪热点' && t.content === '另一段正文内容'));

  // 4. 无@直接派单：辛苦换3个小号带图发一下
  const vary3 = await app.api.parseBatchTaskText('无at纯口语指令正文\n辛苦换3个小号带图发一下');
  assert.equal(vary3.length, 3);
  assert.ok(vary3.every((t) => t.account !== '新浪热点' && t.content === '无at纯口语指令正文'));

  // 5. 大号+切换2个小号散列推一下
  const vary4 = await app.api.parseBatchTaskText('这是一条测试微博正文内容\n@新浪热点值班 辛苦大号+切换2个小号散列推一下');
  assert.equal(vary4.length, 3);
  assert.ok(vary4.some((t) => t.account === '新浪热点'));
  assert.ok(vary4.every((t) => t.scatterPublish === true && t.content === '这是一条测试微博正文内容'));

  // 6. 视频链接同行尾接指令
  const inlineUrl = await app.api.parseBatchTaskText('#话题# 正文 https://video.weibo.com/show?fid=1034:12345 @新浪热点值班 辛苦切换3小号发');
  assert.equal(inlineUrl.length, 3);
  assert.ok(inlineUrl.every((t) => t.content === '#话题# 正文 https://video.weibo.com/show?fid=1034:12345'));

  // 7. 负向防误判：时间“10点”不被当成10个小号；新闻正文含“大号/小号”或“请”不被吞成指令；“@账号 正文”正常解析
  const timeGuard = await app.api.parseBatchTaskText('定时说明正文\n@新浪热点值班 小号10点发');
  assert.equal(timeGuard.length, 1);

  const newsBody = await app.api.parseBatchTaskText('@BOOM视频\n某网红大号被封后用小号发声引发网友在评论区热议\n请大家注意防范大风降温天气，出门记得添衣。');
  assert.equal(newsBody.length, 1);
  assert.equal(newsBody[0].account, 'BOOM视频');
  assert.equal(newsBody[0].content, '某网红大号被封后用小号发声引发网友在评论区热议\n请大家注意防范大风降温天气，出门记得添衣。');

  const leadingBody = await app.api.parseBatchTaskText('@BOOM视频 今天这场发布会太精彩了大家快来看');
  assert.equal(leadingBody.length, 1);
  assert.equal(leadingBody[0].account, 'BOOM视频');
  assert.equal(leadingBody[0].content, '今天这场发布会太精彩了大家快来看');
});

test('扫表加入定时切到定时页时，不被旧 preloadedScheduleData 覆盖，待触发列表立即可见', async () => {
  const futureTs = Date.now() + 30 * 60 * 1000;
  const futureDate = new Date(futureTs);
  const hh = String(futureDate.getHours()).padStart(2, '0');
  const mm = String(futureDate.getMinutes()).padStart(2, '0');
  const docUrl = 'https://docs.qq.com/sheet/MOCK_SCHED_FAST';

  const app = await loadPopup(
    {
      lastActivePopupTab: 'sync',
      docSlots: [{ id: 'slot_1', url: docUrl, name: '测试文档', enabled: true }],
      scheduledTasks: [],
      schedulePaused: false,
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
      ADD_SCHEDULE_TASKS: (msg) => {
        const added = (msg.tasks || []).map((t) => ({ ...t, status: 'pending' }));
        app.storage.scheduledTasks = added;
        return { ok: true, res: { added: added.length, scheduledTasks: added } };
      },
    },
    { requestAnimationFrame: (cb) => { queueMicrotask(cb); return 1; } }
  );

  // 确保首屏 sync 页已完成 badge 预加载（此时 scheduleDirty=true 且 preloadedScheduleData 为空数组）
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.elements.get('schedQueueCount').textContent, '');

  app.api.setScannedTasks([
    {
      row: 2,
      docUrl,
      docName: '测试文档',
      targetCell: 'F2',
      account: '新浪热点',
      content: '测试立即出现在待触发列表中',
      time: `${hh}:${mm}`,
      imgUrls: [],
    },
  ]);
  app.elements.get('taskListContainer').querySelectorAll = (sel) => (
    sel === '.task-item-cb:checked' ? [{ dataset: { taskIndex: '0' } }] : []
  );

  // 点击加入定时任务 -> 自动切到定时页
  await app.elements.get('btnAddToSchedule').click();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(app.elements.get('schedQueueCount').textContent, '1 条');
  const cards = app.elements.get('schedListContainer').children;
  assert.equal(cards.length, 1);
  assert.match(cards[0].innerHTML, /测试立即出现在待触发列表中/);
});

test('定时管理异常筛选包含已提交缺回执和写回失败任务，不遗漏人工核对项', async () => {
  const app = await loadPopup({
    scheduledTasks: [
      {
        id: 'sched_missing_receipt',
        status: 'done',
        account: '硬核大脑',
        content: '已提交但缺回执的正文',
        submittedWithoutReceipt: true,
        postUrl: '',
        writeBackOk: false,
        writeBackError: '已提交但缺少回执，请人工核对，禁止自动重发',
        fireAtTimestamp: Date.now() - 60000,
      },
      {
        id: 'sched_wb_fail',
        status: 'done',
        account: '新浪热点',
        content: '已发但写回失败的正文',
        postUrl: 'https://weibo.com/2318910945/TestWbFail',
        writeBackOk: false,
        writeBackError: '回写超时',
        fireAtTimestamp: Date.now() - 50000,
      },
      {
        id: 'sched_ok',
        status: 'done',
        account: '瑞峰财经',
        content: '完全成功的正文',
        postUrl: 'https://weibo.com/123456/TestOk',
        writeBackOk: true,
        fireAtTimestamp: Date.now() - 40000,
      },
    ],
  });

  const errorChip = app.schedFilterChips.find((c) => c.dataset.filter === 'error');
  assert.ok(errorChip);
  assert.equal(errorChip.textContent, '异常 (2)');
  await errorChip.click();
  await new Promise((resolve) => setImmediate(resolve));

  const cards = app.elements.get('schedListContainer').children;
  assert.equal(cards.length, 2);
  const allHtml = cards.map((c) => c.innerHTML).join('\n');
  assert.match(allHtml, /硬核大脑/);
  assert.match(allHtml, /新浪热点/);
  assert.doesNotMatch(allHtml, /完全成功的正文/);
});

test('任务解析将「中号」默认视为「小号」，支持「大号+3中号」与「2中号+3小号散列发布」累加', async () => {
  const app = await loadPopup();

  const tasks1 = await app.api.parseBatchTaskText('辛苦大号+3中号\u2005@新浪热点值班\n#测试大号加中号# 这是一条测试正文内容');
  assert.equal(tasks1.length, 4);
  assert.equal(tasks1[0].account, '新浪热点');
  assert.equal(tasks1.every((t) => t.content === '#测试大号加中号# 这是一条测试正文内容'), true);

  const tasks2 = await app.api.parseBatchTaskText('@新浪热点值班\u2005辛苦2中号+3小号散列发布\n#测试中号加小号# 这是散列发布正文内容');
  assert.equal(tasks2.length, 5);
  assert.equal(tasks2.some((t) => t.account === '新浪热点'), false);
  assert.equal(tasks2.every((t) => t.scatterPublish === true), true);
});

test('方案A+C：排队返回正确提示、formatPipelineSummary 显示异步回写计数、异步回写中状态不误判异常', async () => {
  const app = await loadPopup(
    {
      scheduledTasks: [
        {
          id: 'sched_queued_ui',
          account: '新浪热点',
          content: '排队中的文案',
          status: 'pending',
          queuedImmediate: true,
          fireAtTimestamp: Date.now() + 60000,
        },
        {
          id: 'sched_async_wb',
          account: '新浪热点',
          content: '异步回写中文案',
          status: 'done',
          dryRun: false,
          postUrl: 'https://weibo.com/123456/AsyncWb1',
          docUrl: 'https://docs.qq.com/sheet/MOCK',
          targetCell: 'H4',
          writeBackOk: false,
          writeBackPending: true,
          writeBackError: '',
          fireAtTimestamp: Date.now() - 10000,
        },
      ],
    },
    {
      START_PIPELINE: { ok: true, queued: true, queuePosition: 2, queueLength: 2 },
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: true, stage: '发布中', percentage: 40 }, queueLength: 2, asyncWriteBackPending: 1 },
    }
  );

  const summaryText = app.api.formatPipelineSummary({ processed: 2, published: 2, rehearsed: 0, prepared: 0, writtenBack: 0, queuedWriteBacks: 2 });
  assert.match(summaryText, /后台异步回写中 2 条/);

  const errorChip = app.schedFilterChips.find((c) => c.dataset.filter === 'error');
  assert.equal(errorChip.textContent, '异常 (0)');

  const pendingHtml = app.elements.get('schedListContainer').children.map((c) => c.innerHTML).join('\n');
  assert.match(pendingHtml, /排队中\.\.\./);

  const allChip = app.schedFilterChips.find((c) => c.dataset.filter === 'all');
  await allChip.click();
  await new Promise((resolve) => setImmediate(resolve));
  const allHtml = app.elements.get('schedListContainer').children.map((c) => c.innerHTML).join('\n');
  assert.match(allHtml, /排队中\.\.\./);
  assert.match(allHtml, /已发布（回写中\.\.\.）/);
  assert.doesNotMatch(allHtml, /btn-retry-writeback/);

  app.api.setParsedTasks([{ account: '新浪热点', content: '排队测试文案', poll: null }]);
  await app.elements.get('btnParserRunNow').click();
  assert.ok(app.elements.get('logWindow').children.some((node) => node.textContent.includes('已加入排队队列（第 2 位）')));
});

test('内容发布（快捷直发模式）：账号多选/搜索/分组预设、话题闭合校验、立即/散列/转发与定时发布', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      cachedPlatformAccounts: ['新浪热点', '新浪AI', '微资讯', '禁用号'],
      disabledAccounts: ['禁用号'],
      quickPostAccountPresets: [
        { id: 'p1', name: '核心双号', accounts: ['新浪热点', '新浪AI'] },
      ],
      quickPostDraft: {
        accounts: ['新浪热点'],
        content: '#未闭合话题 正文测试',
        repostUrl: 'https://weibo.com/123456/OrigPost1',
        commentOriginal: true,
        imgUrls: [],
      },
    },
    {
      START_PIPELINE: { ok: true, summary: { processed: 2, published: 2, writtenBack: 0, queuedWriteBacks: 0 } },
      ADD_SCHEDULE_TASKS: { ok: true, res: { added: 2 } },
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    }
  );

  // 默认进入快捷直发，支持直接点击一级导航切到任务解析再切回
  await app.elements.get('tabNavQuickPost').click();
  assert.equal(app.elements.get('panelQuickPost').style.display, 'flex');
  await app.elements.get('tabNavParser').click();
  assert.equal(app.elements.get('panelParser').style.display, 'block');
  assert.equal(app.elements.get('panelQuickPost').style.display, 'none');
  await app.elements.get('tabNavQuickPost').click();
  assert.equal(app.elements.get('panelQuickPost').style.display, 'flex');
  assert.equal(app.elements.get('qpSelectedCountBadge').textContent, '已选 1 个');
  assert.equal(app.elements.get('qpTopicWarnBanner').style.display, 'block');
  assert.match(app.elements.get('qpTopicWarnBanner').textContent, /未闭合/);

  // 禁用号不会出现在账号选择网格中
  const gridChips = app.elements.get('qpAccountGrid').children;
  assert.equal(gridChips.some((c) => c.dataset?.acct === '禁用号'), false);
  assert.equal(gridChips.some((c) => c.dataset?.acct === '新浪热点'), true);

  // 点击账号分组预设，一键选中核心双号
  const presetChip = app.elements.get('qpPresetsBar').children[0];
  await presetChip.click();
  assert.equal(app.elements.get('qpSelectedCountBadge').textContent, '已选 2 个');

  // 补齐闭合 # 后告警消失，且 URL 里的 # 不误报
  app.elements.get('qpContentInput').value = '#闭合话题# 正文测试 https://weibo.com/1/abc#frag';
  await app.elements.get('qpContentInput').emit('input');
  assert.equal(app.elements.get('qpTopicWarnBanner').style.display, 'none');

  // 点击散列发布，验证 START_PIPELINE 参数（2 账号 + 转发链 + 同时评论 + 散列）
  await app.elements.get('btnQpScatterSend').click();
  const scatterMsg = app.sent.find((m) => m.action === 'START_PIPELINE');
  assert.ok(scatterMsg);
  assert.equal(scatterMsg.config.dryRun, false);
  assert.equal(scatterMsg.config.selectedTasks.length, 2);
  assert.deepEqual(Array.from(scatterMsg.config.selectedTasks.map((t) => t.account)), ['新浪热点', '新浪AI']);
  assert.equal(scatterMsg.config.selectedTasks[0].scatterPublish, true);
  assert.equal(scatterMsg.config.selectedTasks[0].repostUrl, 'https://weibo.com/123456/OrigPost1');
  assert.equal(scatterMsg.config.selectedTasks[0].commentOriginal, true);
  assert.equal(scatterMsg.config.selectedTasks[0].docName, '快捷发博');
  // 实盘发送成功后清空正文草稿但保留账号勾选
  assert.equal(app.elements.get('qpContentInput').value, '');
  assert.equal(app.elements.get('qpSelectedCountBadge').textContent, '已选 2 个');

  // 定时发布验证
  app.elements.get('qpContentInput').value = '快捷定时正文测试';
  await app.elements.get('btnQpToggleSchedule').click();
  assert.equal(app.elements.get('qpScheduleBox').style.display, 'flex');
  const futureDt = new Date(Date.now() + 30 * 60 * 1000);
  const pad2 = (n) => String(n).padStart(2, '0');
  app.elements.get('qpScheduleDateTime').value = `${futureDt.getFullYear()}-${pad2(futureDt.getMonth() + 1)}-${pad2(futureDt.getDate())}T${pad2(futureDt.getHours())}:${pad2(futureDt.getMinutes())}`;
  await app.elements.get('btnQpConfirmSchedule').click();
  const schedMsg = app.sent.find((m) => m.action === 'ADD_SCHEDULE_TASKS');
  assert.ok(schedMsg);
  assert.equal(schedMsg.tasks.length, 2);
  assert.equal(schedMsg.tasks[0].docName, '快捷发博');
  assert.equal(schedMsg.tasks[0].content, '快捷定时正文测试');
});

test('快捷发博编辑框深度同步：一键粘贴文字+账号前缀、话题高亮强调色、话题词字数与勾选显隐、禁发4话题、舒适阅读', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      cachedPlatformAccounts: ['新浪热点', '新浪AI', '新浪军事'],
    },
    {
      START_PIPELINE: { ok: true, summary: { processed: 1, published: 1, writtenBack: 0, queuedWriteBacks: 0 } },
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    },
    {
      navigator: {
        clipboard: {
          read: async () => [{
            types: ['text/plain'],
            getType: async () => ({ text: async () => '军事：#航空母舰新突破# 现场画面 https://weibo.com/123/abc' }),
          }],
          readText: async () => '军事：#航空母舰新突破# 现场画面 https://weibo.com/123/abc',
          writeText: async () => {},
        },
      },
    }
  );

  await app.elements.get('tabNavQuickPost').click();
  // 1) 一键粘贴：自动识别前缀「军事：」勾选「新浪军事」并填入正文
  await app.elements.get('btnQpPasteClipboard').click();
  assert.equal(app.elements.get('qpSelectedCountBadge').textContent, '已选 1 个');
  assert.equal(app.elements.get('qpContentInput').value, '#航空母舰新突破# 现场画面 https://weibo.com/123/abc');

  // 2) 话题强调色 & 链接高亮层正确渲染
  assert.equal(app.elements.get('qpHighlightWrap').classList.contains('has-content'), true);
  assert.match(app.elements.get('qpContentHighlight').innerHTML, /class="qp-topic-token">#航空母舰新突破#<\/span>/);
  assert.match(app.elements.get('qpContentHighlight').innerHTML, /class="qp-link-token">https:\/\/weibo\.com\/123\/abc<\/span>/);

  // 3) 话题芯片栏展示圆点胶囊与话题词字数（不含 # 为 7 字），文字不再拦截点击，整颗胶囊直接点击取消/恢复
  const topicChips = app.elements.get('qpExtractedTopicsWrap').children;
  assert.equal(topicChips.length, 1);
  const dotSpan = topicChips[0].children.find((el) => el.classList.contains('qp-topic-dot'));
  assert.ok(dotSpan);
  const labelSpan = topicChips[0].children.find((el) => el.classList.contains('qp-topic-label'));
  assert.equal(labelSpan.listeners.has('click'), false);
  const countSpan = topicChips[0].children.find((el) => el.classList.contains('qp-topic-char-count'));
  assert.equal(countSpan.textContent, '7字');
  const topicCb = topicChips[0].children[0];
  topicCb.checked = false;
  await topicCb.emit('change');
  assert.equal(app.elements.get('qpContentInput').value.includes('#航空母舰新突破#'), false);
  const disabledChip = app.elements.get('qpExtractedTopicsWrap').children[0];
  assert.equal(disabledChip.classList.contains('is-disabled'), true);
  disabledChip.children[0].checked = true;
  await disabledChip.children[0].emit('change');
  assert.equal(app.elements.get('qpContentInput').value.includes('#航空母舰新突破#'), true);

  // 4) 绝对禁止发布 4 个话题：实时预警且阻断提交
  app.elements.get('qpContentInput').value = '#一# #二# #三# #四# 正文';
  await app.elements.get('qpContentInput').emit('input');
  assert.equal(app.elements.get('qpTopicWarnBanner').style.display, 'block');
  assert.match(app.elements.get('qpTopicWarnBanner').textContent, /4 个话题/);
  await app.elements.get('btnQpSendNow').click();
  assert.equal(app.sent.some((m) => m.action === 'START_PIPELINE'), false);

  // 5) 长文满 180 字自动开启舒适阅读，短文自动关闭
  app.elements.get('qpContentInput').value = '长'.repeat(185);
  await app.elements.get('qpContentInput').emit('input');
  assert.equal(app.elements.get('qpComfyToggle').checked, true);
  assert.equal(app.elements.get('qpHighlightWrap').classList.contains('comfy-mode'), true);
  app.elements.get('qpContentInput').value = '短文';
  await app.elements.get('qpContentInput').emit('input');
  assert.equal(app.elements.get('qpComfyToggle').checked, false);
});

test('快捷发博粘贴微博完整复制文案时自动通过旁路桥接导入原图并随发博提交', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      cachedPlatformAccounts: ['新浪热点'],
    },
    {
      MATCH_WEIBO_COPY_BRIDGE: {
        ok: true,
        matched: true,
        images: [
          { url: 'localimg://img_wb_1', filename: 'weibo_01.jpg', mime: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,AA==' },
          { url: 'localimg://img_wb_2', filename: 'weibo_02.jpg', mime: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,BB==' },
        ],
      },
      START_PIPELINE: { ok: true, summary: { processed: 1, published: 1, writtenBack: 0, queuedWriteBacks: 0 } },
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    },
    {
      navigator: {
        clipboard: {
          read: async () => [{
            types: ['text/plain'],
            getType: async () => ({ text: async () => '#现场直击# 完整复制过来的图文微博' }),
          }],
          readText: async () => '#现场直击# 完整复制过来的图文微博',
        },
      },
    }
  );

  await app.elements.get('tabNavQuickPost').click();
  await app.elements.get('btnQpSelectAll').click();
  await app.elements.get('btnQpPasteClipboard').click();

  assert.equal(app.sent.some((m) => m.action === 'MATCH_WEIBO_COPY_BRIDGE'), true);
  assert.match(app.elements.get('qpImagesHint').textContent, /2\/9/);

  await app.elements.get('btnQpSendNow').click();
  const postMsg = app.sent.find((m) => m.action === 'START_PIPELINE');
  assert.ok(postMsg);
  assert.deepEqual(Array.from(postMsg.config.selectedTasks[0].imgUrls), ['localimg://img_wb_1', 'localimg://img_wb_2']);
});

test('内容发布智能联动：快捷直发检测到派单指令时展示一键转派单解析，点击后带文带图切入解析视图', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      cachedPlatformAccounts: ['新浪热点', '新浪AI'],
      quickPostDraft: {
        accounts: ['新浪热点'],
        content: '',
        imgUrls: [{ url: 'localimg://img_carry_1', filename: 'carry.png', mime: 'image/png' }],
      },
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    }
  );

  await app.elements.get('tabNavQuickPost').click();
  app.elements.get('qpContentInput').value = '辛苦大号+2中号 @新浪热点值班\n#合并测试# 这是一段派单正文内容';
  await app.elements.get('qpContentInput').emit('input');
  assert.equal(app.elements.get('qpDispatchHintBanner').style.display, 'flex');

  await app.elements.get('btnQpSendToParser').click();
  assert.equal(app.elements.get('panelParser').style.display, 'block');
  assert.equal(app.elements.get('panelQuickPost').style.display, 'none');
  assert.match(app.elements.get('taskParserInput').value, /大号\+2中号/);
  assert.match(app.elements.get('parserImagesHint').textContent, /1\/9/);
});

test('导航栏自定义（3 档：顶栏 / 更多 / 隐藏）：支持折叠进「更多」菜单、点击切换高亮、至少保留1个顶栏护栏及恢复默认', async () => {
  const app = await loadPopup(
    {
      lastActivePopupTab: 'sync',
      navCustomConfig: {
        order: ['hotsearch', 'quickPost', 'parser', 'sync', 'schedule', 'ledger', 'topicPin'],
        more: ['ledger', 'topicPin'],
        hidden: ['sync', 'parser'],
      },
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    }
  );

  // sync 隐藏 → 自动回退到排在第一位的顶栏可见页 hotsearch
  assert.equal(app.elements.get('tabNavSync').style.display, 'none');
  assert.equal(app.elements.get('tabNavParser').style.display, 'none');
  assert.equal(app.elements.get('tabNavLedger').style.display, 'none');
  assert.equal(app.elements.get('tabNavTopicPin').style.display, 'none');
  assert.equal(app.elements.get('tabNavHotsearch').style.display, '');
  assert.equal(app.elements.get('tabNavMore').style.display, '');
  assert.equal(app.elements.get('panelHotsearch').style.display, 'block');
  assert.equal(app.elements.get('navCustomizeCountBadge').textContent, '3 顶栏 · 2 更多 · 2 隐藏');

  // 打开「更多」下拉菜单，包含 2 个折叠项（发博记录 / 话题置顶），点击「发博记录」切换到账本并高亮「更多」标签为「发博记录」
  await app.elements.get('tabNavMore').click();
  assert.equal(app.elements.get('navMorePopover').classList.contains('is-open'), true);
  assert.equal(app.elements.get('navMorePopover').children.length, 2);
  await app.elements.get('navMorePopover').children[0].click();
  assert.equal(app.elements.get('navMorePopover').classList.contains('is-open'), false);
  assert.equal(app.elements.get('panelLedger').style.display, 'block');
  assert.equal(app.elements.get('tabNavMore').classList.contains('active'), true);
  assert.equal(app.elements.get('tabNavMoreLabel').textContent, '发博记录');

  // 切回快捷直发：「更多」文案恢复为「更多」；因隐藏了「任务解析」，派单跳转提示条不再弹出
  await app.elements.get('tabNavQuickPost').click();
  assert.equal(app.elements.get('tabNavMoreLabel').textContent, '更多');
  assert.equal(app.elements.get('panelQuickPost').style.display, 'flex');
  app.elements.get('qpContentInput').value = '辛苦大号+2中号 @新浪热点值班\n#隐藏解析模式测试# 正文';
  await app.elements.get('qpContentInput').emit('input');
  assert.equal(app.elements.get('qpDispatchHintBanner').style.display, 'none');

  // 极端异常配置（企图把全部导航放进「更多」或「隐藏」）→ 顶栏至少保留 1 个常驻导航
  const appGuard = await loadPopup(
    {
      navCustomConfig: {
        order: ['hotsearch', 'quickPost', 'parser', 'sync', 'schedule', 'ledger', 'topicPin'],
        more: ['hotsearch', 'quickPost'],
        hidden: ['parser', 'sync', 'schedule', 'ledger', 'topicPin'],
      },
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    }
  );
  assert.equal(appGuard.elements.get('tabNavHotsearch').style.display, '');
  assert.equal(appGuard.elements.get('tabNavMore').style.display, '');
  assert.equal(appGuard.elements.get('navCustomizeCountBadge').textContent, '1 顶栏 · 1 更多 · 5 隐藏');

  // 点击「恢复默认」：7 项全回顶栏，「更多」按钮自动隐藏
  await app.elements.get('btnResetNavCustom').click();
  assert.equal(app.elements.get('navCustomizeCountBadge').textContent, '7/7 顶栏');
  assert.equal(app.elements.get('tabNavMore').style.display, 'none');
  assert.equal(app.elements.get('tabNavSync').style.display, '');
  assert.equal(app.elements.get('tabNavLedger').style.display, '');
  assert.deepEqual(Array.from(app.storage.navCustomConfig.order), ['sync', 'schedule', 'quickPost', 'parser', 'ledger', 'topicPin', 'hotsearch']);
  assert.deepEqual(Array.from(app.storage.navCustomConfig.more), []);
  assert.deepEqual(Array.from(app.storage.navCustomConfig.hidden), []);
});

test('快捷直发散列发布：收到后台首条成功广播 QUICK_POST_DRAFT_CLEARED 时立即清内容并保留已选账号，且不误清用户已改写的新文案', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      cachedPlatformAccounts: ['新浪热点', '新浪AI'],
      quickPostDraft: {
        accounts: ['新浪热点', '新浪AI'],
        content: '#散列首条清理测试# 第一条散列文案',
        repostUrl: '',
        commentOriginal: false,
        imgUrls: [{ url: 'localimg://img_sc_1', filename: 'sc.png', mime: 'image/png' }],
      },
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    }
  );

  // 广播内容与当前编辑框一致 → 立即清空正文与配图，保留已勾选账号并解锁散列按钮
  app.elements.get('btnQpScatterSend').disabled = true;
  for (const fn of app.messages) {
    fn({
      action: 'QUICK_POST_DRAFT_CLEARED',
      payload: {
        content: '#散列首条清理测试# 第一条散列文案',
        repostUrl: '',
        scatterPublish: true,
      },
    });
  }
  assert.equal(app.elements.get('qpContentInput').value, '');
  assert.equal(app.elements.get('qpSelectedCountBadge').textContent, '已选 2 个');
  assert.equal(app.elements.get('btnQpScatterSend').disabled, false);

  // 用户已开始输入第二条新文案，此时若再收到旧文案的广播不得误清
  app.elements.get('qpContentInput').value = '#第二条新文案# 正在编辑中';
  for (const fn of app.messages) {
    fn({
      action: 'QUICK_POST_DRAFT_CLEARED',
      payload: {
        content: '#散列首条清理测试# 第一条散列文案',
        repostUrl: '',
        scatterPublish: true,
      },
    });
  }
  assert.equal(app.elements.get('qpContentInput').value, '#第二条新文案# 正在编辑中');
});

test('微博页一键直发广播 QUICK_POST_DRAFT_UPDATED：直接覆盖正文配图、保留已选账号与闭合开关并切到快捷直发', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      lastActivePopupTab: 'sync',
      cachedPlatformAccounts: ['民生温度计', '瑞峰财经'],
      quickPostTopicClosure: false,
      quickPostDraft: {
        accounts: ['民生温度计', '瑞峰财经'],
        content: '旧内容',
        repostUrl: '',
        commentOriginal: false,
        imgUrls: [],
      },
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    }
  );

  for (const fn of app.messages) {
    fn({
      action: 'QUICK_POST_DRAFT_UPDATED',
      payload: {
        switchToQuickPost: true,
        draft: {
          accounts: ['民生温度计', '瑞峰财经'],
          content: '#微博直发# 新完整内容',
          repostUrl: '',
          commentOriginal: false,
          imgUrls: [{ url: 'localimg://img_wb_99', filename: 'weibo_01.jpg', mime: 'image/jpeg' }],
        },
        images: [{ url: 'localimg://img_wb_99', filename: 'weibo_01.jpg', mime: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,AA==' }],
      },
    });
  }

  assert.equal(app.elements.get('panelQuickPost').style.display, 'flex');
  assert.equal(app.elements.get('qpContentInput').value, '#微博直发# 新完整内容');
  assert.equal(app.elements.get('qpSelectedCountBadge').textContent, '已选 2 个');
  assert.equal(app.elements.get('qpTopicClosureToggle').checked, false);
  assert.equal(app.elements.get('qpImagesHint').textContent, '已添加 1/9 张配图');
});

test('快捷直发分组与发布顺序：只要包含新浪热点即强制置顶第一位并标记独立首发', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      cachedPlatformAccounts: ['新浪热点', '民生温度计', '瑞峰财经', '美食头条'],
      quickPostAccountPresets: [
        { id: 'old_grp', name: '分组 2', accounts: ['民生温度计', '瑞峰财经', '新浪热点', '美食头条'] },
        { id: 'no_hot', name: '无热点组', accounts: ['瑞峰财经', '民生温度计'] },
      ],
    },
    {
      START_PIPELINE: { ok: true, summary: { processed: 4, published: 4, writtenBack: 0, queuedWriteBacks: 0 } },
      ADD_SCHEDULE_TASKS: { ok: true, res: { added: 4 } },
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    },
    {
      prompt: () => '新建测试组',
    }
  );

  await app.elements.get('tabNavQuickPost').click();

  // 1) 历史旧分组中「新浪热点」在中间，点击后悬停文案与发布任务均自动把「新浪热点」置顶并标记 publishFirstSolo
  const oldPresetChip = app.elements.get('qpPresetsBar').children[0];
  assert.match(oldPresetChip.title, /新浪热点、民生温度计、瑞峰财经、美食头条/);
  await oldPresetChip.click();
  app.elements.get('qpContentInput').value = '#热点优先测试# 立即发布正文';
  await app.elements.get('btnQpSendNow').click();

  const sendMsg = app.sent.find((m) => m.action === 'START_PIPELINE');
  assert.ok(sendMsg);
  assert.deepEqual(
    Array.from(sendMsg.config.selectedTasks.map((t) => t.account)),
    ['新浪热点', '民生温度计', '瑞峰财经', '美食头条']
  );
  assert.equal(sendMsg.config.selectedTasks[0].publishFirstSolo, true);
  assert.equal(sendMsg.config.selectedTasks[1].publishFirstSolo, false);
  assert.equal(sendMsg.config.selectedTasks[2].publishFirstSolo, false);

  // 2) 定时发布同样透传新浪热点第一位 + publishFirstSolo
  app.elements.get('qpContentInput').value = '#热点优先测试# 定时发布正文';
  const futureDt = new Date(Date.now() + 30 * 60 * 1000);
  const pad2 = (n) => String(n).padStart(2, '0');
  app.elements.get('qpScheduleDateTime').value = `${futureDt.getFullYear()}-${pad2(futureDt.getMonth() + 1)}-${pad2(futureDt.getDate())}T${pad2(futureDt.getHours())}:${pad2(futureDt.getMinutes())}`;
  await app.elements.get('btnQpConfirmSchedule').click();
  const schedMsg = app.sent.find((m) => m.action === 'ADD_SCHEDULE_TASKS');
  assert.ok(schedMsg);
  assert.equal(schedMsg.tasks[0].account, '新浪热点');
  assert.equal(schedMsg.tasks[0].publishFirstSolo, true);
  assert.equal(schedMsg.tasks[1].publishFirstSolo, false);

  // 3) 手动先选小号、后选「新浪热点」并保存分组，保存结果自动把「新浪热点」排在第一位
  await app.elements.get('btnQpDeselectAll').click();
  const grid = app.elements.get('qpAccountGrid').children;
  await grid.find((c) => c.dataset?.acct === '美食头条').click();
  await grid.find((c) => c.dataset?.acct === '新浪热点').click();
  await app.elements.get('btnQpSavePreset').click();
  const savedPreset = app.storage.quickPostAccountPresets.find((p) => p.name === '新建测试组');
  assert.deepEqual(Array.from(savedPreset.accounts), ['新浪热点', '美食头条']);

  // 4) 不含「新浪热点」的分组保持原顺序且不标 publishFirstSolo
  const noHotChip = app.elements.get('qpPresetsBar').children.find((c) => c.dataset?.presetId === 'no_hot');
  await noHotChip.click();
  app.elements.get('qpContentInput').value = '#普通分组# 正文';
  await app.elements.get('btnQpSendNow').click();
  const sendMsgs = app.sent.filter((m) => m.action === 'START_PIPELINE');
  const lastSend = sendMsgs[sendMsgs.length - 1];
  assert.deepEqual(Array.from(lastSend.config.selectedTasks.map((t) => t.account)), ['瑞峰财经', '民生温度计']);
  assert.equal(lastSend.config.selectedTasks.every((t) => t.publishFirstSolo === false), true);
});

test('投票微博直发广播 TASK_PARSER_INPUT_UPDATED：直接展示解析好的投票卡片，降级时展开输入框且不覆盖快捷直发草稿', async () => {
  const app = await loadPopup(
    {
      dryRun: false,
      lastActivePopupTab: 'quickPost',
      cachedPlatformAccounts: ['新浪热点', '民生温度计'],
      quickPostDraft: {
        accounts: ['新浪热点'],
        content: '快捷直发保留正文',
        repostUrl: '',
        commentOriginal: false,
        imgUrls: [],
      },
    },
    {
      GET_PIPELINE_STATUS: { ok: true, state: { isRunning: false, stage: '', percentage: 0 } },
    }
  );

  // 1) 已直接解析出投票任务时：切到任务解析、收起原文框并直接渲染出投票卡片
  for (const fn of app.messages) {
    fn({
      action: 'TASK_PARSER_INPUT_UPDATED',
      payload: {
        inputText: 'https://weibo.com/1618051664/VoteBid01',
        parsedTasks: [
          {
            id: 'parsed_clone_1',
            account: '',
            content: '#你支持哪一方# 欢迎参与投票',
            poll: { title: '你支持哪一方？', options: ['支持正方', '支持反方'], days: 30 },
            imgUrls: [],
            docName: '投票克隆',
            row: '1',
            targetCell: '-',
          },
        ],
        images: [],
        switchToParser: true,
        isVote: true,
        pollParsed: true,
        pollTitle: '你支持哪一方？',
        pollOptionCount: 2,
      },
    });
  }

  assert.equal(app.elements.get('panelParser').style.display, 'block');
  assert.equal(app.elements.get('panelQuickPost').style.display, 'none');
  assert.equal(app.elements.get('taskParserInput').value, 'https://weibo.com/1618051664/VoteBid01');
  assert.equal(app.elements.get('taskParserInput').style.display, 'none');
  assert.equal(app.elements.get('btnToggleParserInput').textContent, '展开原文');
  assert.equal(app.elements.get('btnParserRunNow').disabled, false);
  assert.equal(app.elements.get('qpContentInput').value, '快捷直发保留正文');

  // 2) 降级无 parsedTasks 时：展开输入框供手动解析
  for (const fn of app.messages) {
    fn({
      action: 'TASK_PARSER_INPUT_UPDATED',
      payload: {
        inputText: 'https://weibo.com/detail/5188888888888888',
        parsedTasks: [],
        images: [],
        switchToParser: true,
        isVote: true,
        pollParsed: false,
      },
    });
  }
  assert.equal(app.elements.get('taskParserInput').style.display, 'block');
  assert.equal(app.elements.get('btnToggleParserInput').textContent, '收起原文');
  assert.equal(app.elements.get('taskParserInput').value, 'https://weibo.com/detail/5188888888888888');
});















