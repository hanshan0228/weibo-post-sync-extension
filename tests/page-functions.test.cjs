const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'background/service_worker.js'), 'utf8');
const event = () => ({ addListener() {} });
function load(overrides = {}) {
  let clock = 1_000_000;
  class Clock extends Date { static now() { clock += 1000; return clock; } }
  const context = {
    console, URL, Uint8Array, Date: Clock,
    setTimeout: (fn) => { fn(); return 0; },
    window: {}, navigator: {}, crypto: { randomUUID: () => 'mock-id' },
    Event: class {}, KeyboardEvent: class {}, MouseEvent: class {},
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, body: { innerText: '', innerHTML: '' } },
    chrome: {
      storage: { local: { get: (_keys, cb) => { if (cb) cb({}); return Promise.resolve({}); }, set: () => Promise.resolve() } },
      runtime: { onInstalled: event(), onStartup: event(), onMessage: event(), sendMessage: () => Promise.resolve() },
      alarms: { get: (_name, cb) => cb({}), onAlarm: event(), create: () => Promise.resolve(), clear: () => Promise.resolve() },
      tabs: { get: () => Promise.resolve({ id: 1, status: 'complete', url: 'https://docs.qq.com/sheet/mock' }) },
      scripting: { executeScript: () => Promise.resolve([{ result: { ok: true } }]) },
    },
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: path.join(root, 'background/service_worker.js') });
  return context;
}
function spreadsheet(rows, sheetId = 'wanted') {
  const sheet = {
    getSheetId: () => sheetId, getIsInitialized: () => true,
    getRowCount: () => rows.length, getColCount: () => Math.max(...rows.map((r) => r.length)),
    getCellDataAtPosition: (r, c) => rows[r]?.[c] || '', getSheetName: () => 'Mock Sheet',
  };
  return { workbook: { worksheetManager: { sheetList: [sheet] } }, e2eTools: { getCellEditValue: (_wb, _r, _c, _sid, cell) => cell || '' } };
}

function legacyContext(file, document, overrides = {}) {
  let listener;
  const context = {
    console, Date, Event: class {}, KeyboardEvent: class {},
    setTimeout: (fn) => { fn(); return 0; },
    window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' } },
    chrome: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
    document,
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'content_scripts', file), 'utf8'), context,
    { filename: path.join(root, 'content_scripts', file) });
  return (request) => new Promise((resolve) => listener(request, {}, resolve));
}

test('发布按钮不可用时不得占用60秒防重指纹', async () => {
  const c = load({ window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post' }, HTMLTextAreaElement: class { focus() {} dispatchEvent() {} } } });
  const textarea = new c.window.HTMLTextAreaElement();
  const publishBtn = { innerText: '保存并发布', disabled: true, getAttribute: () => null, classList: { contains: () => false }, click() { throw new Error('不可用按钮不应被点击'); } };
  c.document.querySelector = (sel) => String(sel).includes('textarea') ? textarea : null;
  c.document.querySelectorAll = (sel) => {
    const selector = String(sel);
    if (selector.includes('checkbox')) return [{}];
    if (selector.includes('button') || selector.includes('n-button')) return [publishBtn];
    return [];
  };
  c.document.getElementById = () => null;
  c.document.createElement = () => ({ style: {}, remove() {} });
  c.document.body = { appendChild() {} };
  const task = { content: '同一条文案' };
  const first = await c.directPostToWeiboPlatform(task, false);
  const second = await c.directPostToWeiboPlatform(task, false);
  assert.match(first.error, /不可用/);
  assert.match(second.error, /不可用/);
  assert.doesNotMatch(second.error, /60秒|重复提交/);
});

test('转发任务必须写入转发链接并勾选同时评论，缺输入框则不发布', async () => {
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post' },
      HTMLTextAreaElement: class { focus() {} dispatchEvent() {} },
      HTMLInputElement: class { focus() {} dispatchEvent() {} },
    },
  });
  const contentBox = { tagName: 'TEXTAREA', value: '', focus() {}, dispatchEvent() {} };
  const repostBox = { tagName: 'INPUT', value: '', focus() {}, dispatchEvent() {} };
  let commentChecked = false;
  const commentBox = {
    innerText: '同时评论给原微博',
    textContent: '同时评论给原微博',
    classList: { contains: (name) => commentChecked && name === 'n-checkbox--checked' },
    getAttribute: () => null,
    querySelector: () => null,
    closest() { return this; },
    click() { commentChecked = true; },
  };
  c.document.querySelector = (sel) => {
    const selector = String(sel);
    if (selector.includes('转发链接')) return repostBox;
    if (selector.includes('textarea')) return contentBox;
    return null;
  };
  c.document.querySelectorAll = (sel) => {
    const selector = String(sel);
    if (selector.includes('checkbox') || selector.includes('label')) return [commentBox];
    return [];
  };
  c.document.getElementById = () => null;
  c.document.createElement = () => ({ style: {}, remove() {} });
  c.document.body = { appendChild() {} };
  const task = {
    content: '转发评论文案',
    repostUrl: 'https://weibo.com/6723451236/Rr20v8BXT',
    commentOriginal: true,
  };
  const filled = await c.directPostToWeiboPlatform(task, true);
  assert.equal(filled.ok, true);
  assert.equal(filled.dryRun, true);
  assert.equal(repostBox.value, task.repostUrl);
  assert.equal(contentBox.value, task.content);
  assert.equal(commentChecked, true);

  c.document.querySelector = (sel) => String(sel).includes('textarea') && !String(sel).includes('转发链接') ? contentBox : null;
  const blocked = await c.directPostToWeiboPlatform(task, true);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.submitted, false);
  assert.match(blocked.error, /转发链接输入框/);
});

test('切Tab后暴露出其他已勾选账号时会自动取消勾选并通过校验', async () => {
  const c = load({ window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post' }, HTMLTextAreaElement: class { focus() {} dispatchEvent() {} } } });
  let tabSwitched = false;
  let otherChecked = true;
  let targetChecked = false;
  const mkBox = (label, getChecked, toggle) => ({
    innerText: label,
    textContent: label,
    classList: {
      contains: (name) => (name === 'n-checkbox--checked' && getChecked()),
    },
    getAttribute: (attr) => (attr === 'aria-checked' ? String(getChecked()) : null),
    querySelector: () => null,
    closest() { return this; },
    click() { toggle(); },
  });
  const targetNode = mkBox('目标账号', () => targetChecked, () => { targetChecked = !targetChecked; });
  const otherNode = mkBox('手机头条', () => otherChecked, () => { otherChecked = !otherChecked; });
  const dummyBox = mkBox('无关未选账号', () => false, () => {});
  const tabBtn = {
    innerText: '热点',
    textContent: '热点',
    classList: { contains: () => false },
    getAttribute: () => '热点',
    click() { tabSwitched = true; },
  };
  const textarea = new c.window.HTMLTextAreaElement();
  c.document.querySelector = (sel) => String(sel).includes('textarea') ? textarea : null;
  c.document.querySelectorAll = (sel) => {
    const s = String(sel);
    if (s.includes('n-tabs-tab')) return [tabBtn];
    if (!(s.includes('checkbox') || s.includes('label') || s.includes('account_selector'))) return [];
    if (!tabSwitched) {
      return (s.includes('n-checkbox--checked') || s.includes('aria-checked="true"')) ? [] : [dummyBox];
    }
    if (s.includes('n-checkbox--checked') || s.includes('aria-checked="true"')) {
      return [targetNode, otherNode].filter((n) => n.getAttribute('aria-checked') === 'true');
    }
    return [targetNode, otherNode];
  };
  c.document.getElementById = () => null;
  c.document.createElement = () => ({ style: {}, remove() {} });
  c.document.body = { appendChild() {} };
  const res = await c.directPostToWeiboPlatform({ account: '目标账号', content: '测试正文' }, true);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(otherChecked, false);
  assert.equal(targetChecked, true);
});

test('目标账号之外仍有勾选时必须阻断', async () => {
  const c = load({ window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post' }, HTMLTextAreaElement: class { focus() {} dispatchEvent() {} } } });
  const box = (label) => ({
    innerText: label,
    textContent: label,
    classList: { contains: (name) => name === 'n-checkbox--checked' },
    getAttribute: () => null,
    querySelector: () => null,
    closest() { return this; },
    click() {},
  });
  const targetNode = box('目标账号');
  const otherNode = box('其他账号');
  const textarea = new c.window.HTMLTextAreaElement();
  c.document.querySelector = (sel) => String(sel).includes('textarea') ? textarea : null;
  c.document.querySelectorAll = (sel) => {
    const selector = String(sel);
    if (selector.includes('n-tabs') || selector.includes('[role="tab"]')) return [];
    if (selector.includes('checkbox') || selector.includes('label') || selector.includes('account_selector')) return [targetNode, otherNode];
    return [];
  };
  c.document.getElementById = () => null;
  c.document.createElement = () => ({ style: {}, remove() {} });
  c.document.body = { appendChild() {} };
  const result = await c.directPostToWeiboPlatform({ account: '目标账号', content: '正文' }, true);
  assert.equal(result.ok, false);
  assert.equal(result.submitted, false);
  assert.match(result.error, /其他账号/);
  assert.equal(textarea.value || '', '');
});

test('旧发布入口空账号在任何DOM操作前拒绝', async () => {
  let touches = 0;
  const send = legacyContext('weibo_poster.js', {
    querySelector() { touches++; throw new Error('不应访问DOM'); },
    querySelectorAll() { touches++; return []; },
  });
  for (const account of [undefined, '', '   ']) {
    const result = await send({ action: 'POST_WEIBO_TASK', dryRun: true, task: { account, content: 'Mock正文' } });
    assert.equal(result.ok, false);
    assert.match(result.error, /账号/);
  }
  assert.equal(touches, 0);
});

test('旧发布消息排他执行，拒绝并发任务且失败后可重试', async () => {
  let scans = 0;
  const send = legacyContext('weibo_poster.js', {
    querySelectorAll() { scans++; return []; },
    querySelector() { throw new Error('找不到账号时不可填正文'); },
  });
  const request = { action: 'POST_WEIBO_TASK', dryRun: true, task: { account: 'Mock账号', content: 'Mock正文' } };
  const first = send(request);
  const afterFirst = scans;
  const second = await send(request);
  assert.equal(second.ok, false);
  assert.match(second.error, /执行|进行|处理中/);
  // 首任务在异步查找中继续扫描；并发请求应立即拒绝而非启动另一套查找。
  const firstResult = await first;
  assert.match(firstResult.error, /账号/);
  assert.ok(afterFirst > 0);
  const retry = await send(request);
  assert.match(retry.error, /账号/);
  assert.doesNotMatch(retry.error, /正在执行/);
});

test('旧发布入口演练成功后释放排他锁且不点击发布', async () => {
  let checked = false;
  let publishClicks = 0;
  const textarea = { value: '', focus() {}, dispatchEvent() {} };
  const box = {
    innerText: 'Mock账号', querySelector: () => ({ checked }),
    click() { checked = !checked; },
  };
  const publish = { innerText: '保存并发布', disabled: false, getAttribute: () => null, click() { publishClicks++; } };
  const send = legacyContext('weibo_poster.js', {
    querySelector: () => textarea,
    querySelectorAll: (selector) => selector.includes('n-checkbox--checked') ? (checked ? [box] : [])
      : selector.includes('checkbox') ? [box] : selector.includes('button') ? [publish] : [],
    getElementById: () => ({ style: {}, parentNode: null }),
  }, { window: { location: { hostname: 'ai-publish-platform.weibo.com' }, HTMLTextAreaElement: class {} } });
  for (const content of ['Mock第一条', 'Mock第二条']) {
    const result = await send({ action: 'POST_WEIBO_TASK', dryRun: true, task: { account: 'Mock账号', content } });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.data.dryRun, true);
    assert.equal(textarea.value, content);
  }
  assert.equal(publishClicks, 0);
});

for (const scenario of ['跨分类清理成功', '残留账号无法取消', '填正文后重新出现残留']) {
  test(`旧入口跨分类唯一账号校验：${scenario}`, async () => {
    let activeTab = '热点';
    let publishClicks = 0;
    const checked = { Mock目标: false, Mock残留: true };
    const boxes = Object.keys(checked).map((name) => ({
      innerText: name, querySelector: () => ({ checked: checked[name] }),
      click() { if (name !== 'Mock残留' || scenario !== '残留账号无法取消') checked[name] = !checked[name]; },
    }));
    const visible = () => activeTab === '填充' ? [boxes[0]] : activeTab === '军事' ? [boxes[1]] : [];
    const textarea = { value: '', focus() {}, dispatchEvent() {
      if (scenario === '填正文后重新出现残留') checked.Mock残留 = true;
    } };
    const publish = { innerText: '保存并发布', disabled: false, getAttribute: () => null, click() { publishClicks++; } };
    const tabs = ['热点', '垂类', '军事', '填充', '游戏'].map((name) => ({ innerText: name, click() { activeTab = name; } }));
    const send = legacyContext('weibo_poster.js', {
      querySelector: () => textarea,
      querySelectorAll: (selector) => selector.includes('n-tabs-tab') ? tabs
        : selector.includes('n-checkbox--checked') ? visible().filter((box) => checked[box.innerText])
        : selector.includes('checkbox') ? visible() : selector.includes('button') ? [publish] : [],
      getElementById: () => ({ style: {}, parentNode: null }),
    }, { window: { location: { hostname: 'ai-publish-platform.weibo.com' }, HTMLTextAreaElement: class {} } });
    const result = await send({ action: 'POST_WEIBO_TASK', dryRun: true, task: { account: 'Mock目标', content: 'Mock唯一账号正文' } });
    assert.equal(publishClicks, 0);
    if (scenario === '跨分类清理成功') {
      assert.equal(result.ok, true, result.error);
      assert.equal(checked.Mock残留, false);
      assert.equal(checked.Mock目标, true);
    } else {
      assert.equal(result.ok, false);
      assert.match(result.error, /账号|唯一/);
      if (scenario === '残留账号无法取消') assert.equal(textarea.value, '');
    }
  });
}

test('旧内容脚本找不到指定账号时须拒绝并且不填正文', async () => {
  const textarea = { value: '', focus() {}, dispatchEvent() {} };
  const document = { querySelector: () => textarea, querySelectorAll: () => [] };
  const send = legacyContext('weibo_poster.js', document);
  const result = await send({ action: 'POST_WEIBO_TASK', dryRun: true, task: { account: 'Mock不存在账号', content: '测试正文' } });
  assert.equal(result.ok, false);
  assert.match(result.error, /账号/);
  assert.equal(textarea.value, '');
});

test('旧文档脚本不得写入当前焦点的无关输入框', async () => {
  const input = { value: '原值', tagName: 'INPUT', focus() {}, dispatchEvent() {} };
  const send = legacyContext('doc_parser.js', { activeElement: input, querySelector: () => null });
  const result = await send({ action: 'WRITE_CELL_LINK', cellAddr: 'E2', value: 'https://weibo.com/detail/MOCK' });
  assert.equal(result.ok, false);
  assert.equal(input.value, '原值');
});

test('非幂等注入遇到快速 Frame 错误也绝不重放', async () => {
  const c = load();
  let injections = 0;
  c.chrome.scripting.executeScript = async () => { if (++injections === 1) throw new Error('Frame removed'); return [{ result: { ok: true } }]; };
  await assert.rejects(c.executeInTabDirect(1, () => true, [], 'MAIN', '', false), /Frame/);
  assert.equal(injections, 1);
});

test('标签页已关闭时立即失败，不得空等成加载超时', async () => {
  const c = load();
  c.chrome.tabs.get = async () => { throw new Error('No tab with id: 1004325747'); };
  await assert.rejects(c.waitForTabLoaded(1004325747, 15000), /已关闭或不存在/);
});

test('标签页加载超时不得返回 about:blank 为就绪', async () => {
  const c = load();
  c.chrome.tabs.get = async () => ({ id: 1, status: 'complete', url: 'about:blank' });
  await assert.rejects(c.waitForTabLoaded(1, 1000), /加载|就绪|超时/);
});

test('表格运行时没挂上时不得用页面文本猜任务', () => {
  const c = load();
  c.document.querySelectorAll = () => [{ innerText: '08:00\tMock账号\t这不是可靠正文\t\t' }];
  const result = c.directExtractDocTasks('', 'E', '');
  assert.equal(result.ok, false);
  assert.match(result.error, /运行时|阻断/);
  assert.equal(result.tasks, undefined);
});
test('没有正文列表头时不得默认把 C 列当文案', () => {
  const c = load({ window: { SpreadsheetApp: spreadsheet([['时间', '备注', '说明'], ['08:00', '不要发', '普通说明']]) } });
  const result = c.directExtractDocTasks('wanted', 'E', '');
  assert.equal(result.ok, false);
  assert.match(result.error, /正文|文案/);
});
test('文档指定子表不存在必须失败，不得改扫当前表', () => {
  const c = load({ window: { SpreadsheetApp: spreadsheet([['时间', '账号', '正文', '配图', '链接'], ['', 'Mock账号', '内容', '', '']], 'other') } });
  const result = c.directExtractDocTasks('missing', 'E', '');
  assert.equal(result.ok, false);
});

test('腾讯文档沿用合并账号，且素材链接不能抢走微博链接列', () => {
  const rows = [
    ['账号', '正文', '素材链接', '微博链接'],
    ['Mock账号', '第一条', '', ''],
    ['', '第二条', 'https://example.invalid/a.png', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('wanted', 'E', 'Mock账号');
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 2);
  assert.equal(result.tasks[1].account, 'Mock账号');
  assert.equal(result.tasks[0].targetCell, 'D2');
  assert.equal(result.tasks[1].targetCell, 'D3');
});

test('表格运行时缺失时不得盲写公式栏', async () => {
  const formula = { value: '原公式', tagName: 'INPUT', isContentEditable: false, focus() {}, dispatchEvent() {} };
  const nameBox = { value: 'A1', tagName: 'INPUT', focus() {}, dispatchEvent() {} };
  const c = load();
  c.document.querySelector = (selector) => {
    const text = String(selector);
    if (text.includes('bar-label') || text.includes('name-box') || text.includes('position')) return nameBox;
    if (text.includes('formula') || text.includes('alloy-simple')) return formula;
    return null;
  };
  const result = await c.directWriteCellToDoc('E2', 'https://weibo.com/detail/MOCK', null);
  assert.equal(result.ok, false);
  assert.equal(formula.value, '原公式');
  assert.equal(nameBox.value, 'A1');
});

test('文档回写列支持 AA，不得生成乱码地址', () => {
  const header = Array(27).fill(''); header[1] = '账号'; header[2] = '正文';
  const row = Array(27).fill(''); row[1] = 'Mock账号'; row[2] = '内容';
  const c = load({ window: { SpreadsheetApp: spreadsheet([header, row]) } });
  const result = c.directExtractDocTasks('wanted', 'AA', '');
  assert.equal(result.ok, true);
  assert.equal(result.tasks[0].targetCell, 'AA2');
});

test('表头为空白时自动根据已有微博链接推断回写列（如 H 列），不误落回默认 E 列', () => {
  const rows = [
    ['时间', '账号', '文案', '', '备注', '', '', ''],
    ['10:00', '账号A', '已完成文案', '', '', '', '', 'https://weibo.com/123/Done1'],
    ['11:00', '账号B', '待发文案', '', '', '', '', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('wanted', 'E', '');
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].targetCell, 'H3');
});

test('手动指定回写列 forceLinkCol=true 时优先于模糊表头匹配', () => {
  const rows = [
    ['时间', '账号', '文案', '', '原文链接', '', '', ''],
    ['10:00', '账号A', '待发文案', '', '', '', '', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('wanted', 'H', '', false, true);
  assert.equal(result.ok, true);
  assert.equal(result.linkColLetterUsed, 'H');
  assert.equal(result.linkColSource, '手动指定列');
  assert.equal(result.tasks[0].targetCell, 'H2');
});

test('明确表头列（如含链接/回写）优先于已有链接推断，手动指定仅在无明确表头和已有链接时兜底', () => {
  const rows = [
    ['时间', '账号', '文案', '', '回写', '', '', ''],
    ['10:00', '账号A', '已发布文案', '', 'https://weibo.com/123/Done', '', '', ''],
    ['11:00', '账号B', '待发文案', '', '', '', '', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('wanted', 'H', '', false, true);
  assert.equal(result.ok, true);
  assert.equal(result.linkColLetterUsed, 'E');
  assert.equal(result.linkColSource, '表头: 回写');
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].account, '账号B');
  assert.equal(result.tasks[0].targetCell, 'E3');
});

test('G列残留旧微博链接时，表头含“链接”的H列仍优先作为写回列且不漏抓行', () => {
  const rows = [
    ['时间', '账号', '文案', '', '', '', '备注', '微博链接'],
    ['10:00', '新浪热点', '第6行待发文案', '', '', '', 'https://weibo.com/123/OldLink', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('wanted', 'H', '', false, false);
  assert.equal(result.ok, true);
  assert.equal(result.linkColLetterUsed, 'H');
  assert.equal(result.linkColSource, '表头: 微博链接');
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].targetCell, 'H2');
});

test('腾讯文档单元格含循环引用图片对象或工作表浮动图片时仍可完整识别', () => {
  const circularCell = { image: { url: 'https://docimg5.docs.qq.com/image/cell_mock.png' } };
  circularCell.self = circularCell;
  const rows = [
    ['时间', '账号', '文案', '配图', '微博链接'],
    ['10:00', '新浪热点', '带图测试文案', circularCell, ''],
  ];
  const app = spreadsheet(rows);
  app.workbook.worksheetManager.sheetList[0].getImages = () => ([
    { getUrl: () => 'https://docimg5.docs.qq.com/image/float_mock.png', getAnchorCell: () => ({ getRow: () => 1 }) },
  ]);
  const c = load({ window: { SpreadsheetApp: app } });
  const result = c.directExtractDocTasks('wanted', 'E', '', false, false);
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 1);
  assert.deepEqual([...result.tasks[0].imgUrls], [
    'https://docimg5.docs.qq.com/image/cell_mock.png',
    'https://docimg5.docs.qq.com/image/float_mock.png',
  ]);
});

test('腾讯文档单元格 drive:// 图片附件优先匹配页面已加载的带签名 drive.docs.qq.com 原图地址', () => {
  const objKey = 'ec70aa20260541d9b6742454c939484a';
  const signedFull = `https://drive.docs.qq.com/${objKey}?sign=abc&ts=123`;
  const signedThumb = `https://drive.docs.qq.com/${objKey}?sign=def&ts=123&imageMogr2/thumbnail/400x300`;
  const attachCell = {
    getCellHyperlinksInfo: () => ({
      hyperlinksInfo: [{ hyperlink: { url: `drive://${objKey}/1.jpg?size=244896` } }],
    }),
  };
  const rows = [
    ['时间', '账号', '文案', '配图', '微博链接'],
    ['10:00', '新浪热点', '附件图测试文案', attachCell, ''],
  ];
  const app = spreadsheet(rows);
  const c = load({
    window: { SpreadsheetApp: app },
    performance: {
      getEntriesByType: () => [{ name: signedThumb }, { name: signedFull }],
    },
  });
  const result = c.directExtractDocTasks('wanted', 'E', '', false, false);
  assert.equal(result.ok, true);
  assert.deepEqual([...result.tasks[0].imgUrls], [signedFull]);
});

test('腾讯文档 drawingManager egAnchorDmlXdr 浮动图片与 cellExtendedValueGrid 单元格图片可正确按行提取', () => {
  const rows = [
    ['发布时间', '账号名称', '文案', '物料', '链接'],
    ['19:51', '新浪新能源', '带浮动图文案一', '', ''],
    ['19:54', '手机头条', '带浮动图文案二', '', ''],
    ['19:57', 'BOOM视频', '带单元格扩展图文案三', '', ''],
  ];
  const app = spreadsheet(rows, 'BB08J2');
  app.workbook.drawingManager = {
    getDrawingsBySheetId: (sid) => sid === 'BB08J2' ? [
      {
        sheetId: 'BB08J2',
        drawingId: '4519644188',
        drawingType: 2,
        drawing: {
          egAnchorDmlXdr: [{
            oneCellAnchor: {
              from: { col: 3, row: 1 },
              pic: {
                blipFill: {
                  blip: { link: 'https://docimg5.docs.qq.com/image/float_row2.png', embed: 'rId1' },
                },
              },
            },
          }],
        },
      },
      {
        sheetId: 'BB08J2',
        drawingId: '2019170112',
        drawingType: 2,
        drawing: {
          egAnchorDmlXdr: [{
            twoCellAnchor: {
              from: { col: 3, row: 2 },
              to: { col: 3, row: 2 },
              pic: {
                blipFill: {
                  blip: { embed: 'img/p/20261203/float_row3.jpg' },
                },
              },
            },
          }],
        },
      },
      {
        sheetId: 'OTHER_SHEET',
        drawingId: '999',
        drawingType: 2,
        drawing: {
          egAnchorDmlXdr: [{
            oneCellAnchor: {
              from: { col: 3, row: 1 },
              pic: { blipFill: { blip: { link: 'https://docimg5.docs.qq.com/image/wrong_sheet.png' } } },
            },
          }],
        },
      },
    ] : [],
  };
  app.workbook.cellExtendedManager = {
    getCellExtendedValueGrid: (sid) => ({
      get: (r, c) => (sid === 'BB08J2' && r === 3 && c === 3)
        ? { url: 'https://docimg5.docs.qq.com/image/cell_ext_row4.png', width: 400, height: 300 }
        : null,
    }),
  };
  const c = load({ window: { SpreadsheetApp: app, location: { origin: 'https://docs.qq.com' } } });
  const result = c.directExtractDocTasks('BB08J2', 'E', '', false, false);
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 3);
  assert.deepEqual([...result.tasks[0].imgUrls], ['https://docimg5.docs.qq.com/image/float_row2.png']);
  assert.deepEqual([...result.tasks[1].imgUrls], ['tdimg://img/p/20261203/float_row3.jpg']);
  assert.deepEqual([...result.tasks[2].imgUrls], ['https://docimg5.docs.qq.com/image/cell_ext_row4.png']);
});

test('原文链接和视频链接不会压过精确的链接回写列', () => {
  const rows = [
    ['时间', '账号', '文案', '原文链接', '视频链接', '链接'],
    ['10:00', '账号A', '待发文案', 'https://example.com/src', 'https://example.com/vid', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('wanted', 'H', '', false, false);
  assert.equal(result.ok, true);
  assert.equal(result.linkColLetterUsed, 'F');
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].targetCell, 'F2');
});

test('只读文档状态下 directWriteCellToDoc 直接阻断写回并报错', async () => {
  let setCalled = false;
  const app = spreadsheet([['', '账号', '文案', '', '', '', '', ''], ['', '账号A', '正文', '', '', '', '', '']]);
  app.workbook.isReadOnly = () => true;
  app.behaviorApi = { cellApi: { setSingleValue: async () => { setCalled = true; } } };
  const c = load({ window: { SpreadsheetApp: app } });
  const res = await c.directWriteCellToDoc('H2', 'https://weibo.com/123/Abc', 'wanted', {
    sheetId: 'wanted', row: 2, linkCol: 7, contentCol: 2, accountCol: 1, headerRow: 1, content: '正文', account: '账号A', link: '',
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /只读/);
  assert.equal(setCalled, false);
});

test('选中更优表头时，未出现的配图和时间列不可残留旧行坐标', () => {
  const rows = [
    ['发布时间', '', '需求内容', '配图'],
    ['', '账号', '正文', '', '链接'],
    ['不是时间', 'Mock账号', '内容', 'https://example.invalid/old.png', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('wanted', 'E', '');
  assert.equal(result.tasks[0].time, '');
  assert.equal(result.tasks[0].materialCol, '');
});

test('腾讯文档时间列合并单元格向下继承时间区间', () => {
  const rows = [
    ['发布时间', '账号名称', '文案brief', '文案', '素材', '链接', '是否已投粉'],
    ['15:00-15:15', '冲浪新知', '', '文案一', '', '', ''],
    ['', '数码头条', '', '文案二', '', '', ''],
    ['', '满贯人生', '', '文案三', '', '', ''],
  ];
  const c = load({ window: { SpreadsheetApp: spreadsheet(rows) } });
  const result = c.directExtractDocTasks('', 'F', '');
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 3);
  assert.deepEqual(Array.from(result.tasks, (t) => t.time), ['15:00-15:15', '15:00-15:15', '15:00-15:15']);
});

test('无回写编辑器时不得报告成功', async () => {
  const c = load();
  const result = await c.directWriteCellToDoc('E2', 'https://weibo.com/detail/MOCK', null);
  assert.equal(result.ok, false);
});

test('非法单元格地址在任何写动作前拒绝', async () => {
  const c = load();
  for (const cell of ['A0', 'A-2', 'A1junk2', 'A1:B2']) {
    assert.equal((await c.directWriteCellToDoc(cell, 'https://weibo.com/detail/MOCK', null)).ok, false, cell);
  }
});

test('指定不存在的钉钉子表不得改扫其他表', () => {
  const workbook = {
    sheetsMeta: [{ id: 'sheet_copy', title: '运营文案' }],
    content: { sheet_copy: { rows: [
      [0, 0, [[0, { value: '账号' }], [1, { value: '文案' }], [2, { value: '链接' }]]],
      [1, 0, [[0, { value: 'Mock账号' }], [1, { value: '正文' }]]],
    ] } },
  };
  const c = load();
  const res = c.parseDingTalkDocumentPayload(
    { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } },
    { targetSheetId: 'missing' }
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /未找到指定钉钉子表/);
});

test('钉钉账号类型列不能抢发布账号列', () => {
  const workbook = {
    sheetsMeta: [{ id: 's1', title: '运营文案' }],
    content: { s1: { rows: [
      [0, 0, [[0, { value: '账号类型' }], [1, { value: '发布账号' }], [2, { value: '文案' }], [3, { value: '素材链接' }], [4, { value: '微博链接' }]]],
      [1, 0, [[0, { value: '垂类' }], [1, { value: 'Mock账号' }], [2, { value: '正文' }], [3, { value: 'https://example.invalid/a.png' }]]],
    ] } },
  };
  const c = load();
  const res = c.parseDingTalkDocumentPayload(
    { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } },
    { targetSheetId: 's1' }
  );
  assert.equal(res.ok, true);
  assert.equal(res.tasks[0].account, 'Mock账号');
  assert.equal(res.tasks[0].content, '正文');
  assert.equal(res.tasks[0].targetCell, 'E2');
});

test('名称框没聚焦到目标地址时不得提交跳转', () => {
  const c = load();
  assert.equal(c.shouldCommitDingTalkNameBox({ foundInp: true, focused: true, val: 'AG1208' }, 'G209'), false);
  assert.equal(c.shouldCommitDingTalkNameBox({ foundInp: true, focused: false, val: 'G209' }, 'G209'), false);
  assert.equal(c.shouldCommitDingTalkNameBox({ foundInp: false, focused: false, val: '' }, 'G209'), false);
  assert.equal(c.shouldCommitDingTalkNameBox({ foundInp: true, focused: true, val: 'G209' }, 'G209'), true);
});

test('钉钉回读不得拿其他子表或更长文本冒充写回成功', () => {
  const workbook = { content: { other: { rows: [[1, 0, [[2, { value: 'https://weibo.com/999/MockPost' }]]]] } } };
  const c = load();
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  assert.equal(c.readDingTalkCellFromPayload(payload, 'missing', 2, 3), '');
  assert.equal(c.dingTalkCellWriteMatches('备注 https://weibo.com/999/MockPost', 'https://weibo.com/999/MockPost'), false);
  assert.equal(c.dingTalkCellWriteMatches('https://weibo.com/999/MockPost', 'https://weibo.com/999/MockPost'), true);
});

test('指定回写子表缺失时不得写入其他表', async () => {
  const app = spreadsheet([['', '', '', '', '']], 'other');
  let writes = 0;
  app.behaviorApi = { cellApi: { setSingleValue: async () => { writes++; } } };
  const c = load({ window: { SpreadsheetApp: app } });
  assert.equal((await c.directWriteCellToDoc('E1', 'https://weibo.com/detail/MOCK', 'missing')).ok, false);
  assert.equal(writes, 0);
});

test('文档回写验证必须完整相等，不能拿 URL 前缀当成功', async () => {
  const app = spreadsheet([['', '', '', '', 'https://weibo.com/']]);
  app.behaviorApi = { cellApi: { setSingleValue: async () => {} } };
  const c = load({ window: { SpreadsheetApp: app } });
  assert.equal((await c.directWriteCellToDoc('E1', 'https://weibo.com/detail/MOCK', 'wanted')).ok, false);
});

test('演练模式不得点击遗留确认弹窗中的默认按钮', async () => {
  let clicks = 0;
  const confirmButton = { click: () => { clicks++; } };
  const modal = { querySelector: (selector) => selector.includes(', button') ? confirmButton : null };
  const c = load({ window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post' }, dispatchEvent() {} } });
  c.document.querySelectorAll = (selector) => selector === '.n-dialog, .n-modal, [role="dialog"], .n-modal-container' ? [modal] : [];
  await c.directPostToWeiboPlatform({ account: 'Mock账号', content: '测试正文' }, true);
  assert.equal(clicks, 0);
});

test('投票准备单击完成、保留全部选项并把标题作为纯文本显示', async () => {
  let modalOpen = true;
  let doneClicks = 0;
  let textClicks = 0;
  const bannerNodes = [];
  class Input {
    constructor(placeholder, tagName = 'INPUT') { this.placeholder = placeholder; this.tagName = tagName; this.value = ''; }
    focus() {}
    dispatchEvent() {}
    getAttribute(name) { return name === 'placeholder' ? this.placeholder : ''; }
    getBoundingClientRect() { return { width: 100, height: 40 }; }
  }
  const editor = new Input('有什么新鲜事想分享给大家', 'TEXTAREA');
  const title = new Input('填写标题');
  const options = [new Input('选项1'), new Input('选项2')];
  const clickable = (text, onClick) => ({
    tagName: 'BUTTON', innerText: text, children: [],
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    dispatchEvent: (event) => { if (event.type === 'click') onClick(); },
    click: onClick,
  });
  const done = clickable('完成', () => { doneClicks++; modalOpen = false; });
  const textTab = clickable('文字', () => { textClicks++; });
  const modal = {
    innerText: '投票 标题 选项 完成',
    getBoundingClientRect: () => ({ width: 600, height: 500 }),
    querySelector: () => title,
    querySelectorAll: (selector) => selector === 'input, textarea, .n-input__input-el' ? [title, ...options] : [done, textTab],
  };
  const c = load({
    Event: class { constructor(type) { this.type = type; } },
    MouseEvent: class { constructor(type) { this.type = type; } },
    window: {
      location: { href: 'https://weibo.com/' },
      HTMLTextAreaElement: Input, HTMLInputElement: Input,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      dispatchEvent: () => { modalOpen = false; },
    },
  });
  c.document.querySelectorAll = (selector) => {
    if (selector.startsWith('textarea[')) return [editor];
    if (selector.includes('.woo-modal-main')) return modalOpen ? [modal] : [];
    return [];
  };
  c.document.getElementById = () => null;
  c.document.createElement = (tag) => {
    const element = { tagName: tag, style: {}, children: [], replaceChildren() { this.children = []; }, append(...nodes) { this.children.push(...nodes); }, addEventListener() {} };
    bannerNodes.push(element);
    return element;
  };
  c.document.body.appendChild = () => {};
  const maliciousTitle = '<img src=x onerror=alert(1)>';
  const result = await c.directPostPollToWeiboHome({ content: '投票正文', poll: { title: maliciousTitle, options: ['甲', '乙'] } }, true);
  assert.equal(result.ok, true);
  assert.equal(result.preparedOnly, true);
  assert.equal(result.postUrl, '');
  assert.equal(doneClicks, 1);
  assert.equal(textClicks, 1);
  assert.equal(options[0].value, '甲');
  assert.equal(options[1].value, '乙');
  assert.equal(bannerNodes.length, 0);
});

test('回执找回不得把不匹配账号正文的旧剪贴板链接归给当前任务', async () => {
  const c = load({ window: { __clipCaptured: 'https://weibo.com/123456/OLDPOST' } });
  assert.equal((await c.directRecoverPublishedWeiboUrl('Mock账号', '全新的测试正文')).ok, false);
});

test('主发布拒绝的提交前旧链接不得被恢复函数重新接受', async () => {
  const old = 'https://weibo.com/123456/OLDPOST';
  const c = load({window: { __clipCaptured: old, __weiboSyncSubmission: {
    account:'Mock账号',content:'目标正文',submitted:true,startedAt:1000000,previousUrls:[old]
  } }});
  assert.equal((await c.directRecoverPublishedWeiboUrl('Mock账号','目标正文')).ok, false);
});
test('正文前缀匹配的旧列表行不能充当本次发布回执', async () => {
  const row = { innerText:'Mock账号 目标正文加后缀', innerHTML:'', closest:() => null,
    querySelector:() => ({href:'https://weibo.com/123456/OLDPOST'}),
    querySelectorAll:() => [{innerText:'Mock账号'}, {innerText:'目标正文加后缀'}] };
  const c = load({window:{__weiboSyncSubmission:{account:'Mock账号',content:'目标正文',submitted:true,startedAt:1000000}},
    document:{body:{},querySelectorAll:() => [row],addEventListener(){},removeEventListener(){}}});
  assert.equal((await c.directRecoverPublishedWeiboUrl('Mock账号','目标正文')).ok, false);
});
function uploadPageContext(status = 'error', dataMime = 'image/png') {
  class Textarea { focus() {} dispatchEvent() {} }
  const textarea = new Textarea();
  const fileInput = { dispatchEvent() {} };
  const item = {
    className: `n-upload-file-info n-upload-file-info--${status}`,
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
    getAttribute: () => null,
    querySelector: () => null,
  };
  item.classList = { contains: (name) => item.className.split(' ').includes(name) };
  const container = { querySelectorAll: (selector) => selector === '.n-upload-file-info' ? [item] : [] };
  const c = load({
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    File: class { constructor(parts, name, options) { this.parts = parts; this.name = name; this.type = options.type; } },
    DataTransfer: class { constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; } },
    window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post' }, HTMLTextAreaElement: Textarea },
  });
  c.document.querySelector = (selector) => selector.includes('textarea') ? textarea : selector.includes('input[type="file"]') ? fileInput : selector.includes('.n-upload') ? container : null;
  c.document.querySelectorAll = (selector) => selector === '.n-checkbox, input[type="checkbox"]' ? [{}] : [];
  c.document.getElementById = () => null;
  c.document.createElement = () => ({ style: {}, remove() {} });
  c.document.body.appendChild = () => {};
  return { context: c, task: { content: '配图测试正文', imagesData: [{ dataUrl: `data:${dataMime};base64,AQID`, mime: dataMime, filename: 'mock.png' }] } };
}

for (const status of ['error', 'rejected']) {
  test(`上传${status}项目不能算作图片成功`, async () => {
    const { context, task } = uploadPageContext(status);
    const result = await context.directPostToWeiboPlatform(task, true);
    assert.equal(result.ok, false);
    assert.equal(result.submitted, false);
    assert.match(result.error, /配图|图片|上传/);
  });
}

test('图片注入入口拒绝非image MIME数据', async () => {
  const { context, task } = uploadPageContext('finished', 'text/html');
  const result = await context.directPostToWeiboPlatform(task, true);
  assert.equal(result.ok, false);
  assert.equal(result.submitted, false);
});

test('无Content-Type的HTML不得因.png后缀被当成图片', async () => {
  const c = load({
    fetch: async () => ({ ok: true, headers: { get: () => '' }, blob: async () => new Blob(['<html>登录</html>']) }),
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
  });
  assert.equal(await c.fetchImageAsBase64('https://example.invalid/login.png'), null);
});

test('真实PNG字节即使没有Content-Type也能通过', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const c = load({
    fetch: async () => ({ ok: true, headers: { get: () => '' }, blob: async () => new Blob([png]) }),
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
  });
  const item = await c.fetchImageAsBase64('https://example.invalid/photo.png');
  assert.equal(typeof item?.dataUrl, 'string');
  assert.match(item.dataUrl, /^data:image\/png;base64,/);
});

test('文档环境下载拒绝无类型的HTML正文', async () => {
  const c = load({
    fetch: async () => ({ ok: true, headers: { get: () => '' }, arrayBuffer: async () => new TextEncoder().encode('<html>登录</html>').buffer }),
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    Image: class { set src(_value) { this.onerror(); } },
  });
  c.executeInTabDirect = async (_tab, fn, args) => fn(...args);
  const result = await c.downloadImagesViaDocTab(1, 'https://docs.qq.com/sheet/mock', ['https://example.invalid/login.png']);
  assert.equal(result.length, 0);
});

test('后台图片下载拒绝HTTP 200登录HTML', async () => {
  const c = load({
    fetch: async () => ({ ok: true, blob: async () => new Blob(['<html>登录</html>'], { type: 'text/html' }) }),
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
  });
  assert.equal(await c.fetchImageAsBase64('https://example.invalid/login.png'), null);
});

test('文档环境图片下载拒绝非image响应', async () => {
  const c = load({
    fetch: async () => ({ ok: true, headers: { get: () => 'text/html' }, arrayBuffer: async () => new TextEncoder().encode('login').buffer }),
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    Image: class { set src(_value) { this.onerror(); } },
  });
  c.executeInTabDirect = async (_tab, fn, args) => fn(...args);
  const result = await c.downloadImagesViaDocTab(1, 'https://docs.qq.com/sheet/mock', ['https://example.invalid/login.png']);
  assert.equal(result.length, 0);
});

test('即使账号正文相同，发布时间早于本次提交也不能恢复', async () => {
  const row = { innerText:'Mock账号 目标正文', innerHTML:'', closest:() => null,
    querySelector:sel => sel.includes('time') ? {dateTime:'1970-01-01T00:00:00Z',getAttribute:()=>'1970-01-01T00:00:00Z'} : {href:'https://weibo.com/123456/OLDPOST'},
    querySelectorAll:() => [{innerText:'Mock账号'}, {innerText:'目标正文'}], getAttribute:()=>null };
  const c = load({window:{__weiboSyncSubmission:{account:'Mock账号',content:'目标正文',submitted:true,startedAt:1000000}},
    document:{body:{},querySelectorAll:()=>[row],addEventListener(){},removeEventListener(){}}});
  assert.equal((await c.directRecoverPublishedWeiboUrl('Mock账号','目标正文')).ok, false);
});

test('微博列表仅展示分钟精度时间时，同一分钟内的发布记录可正常恢复而上一分钟仍拦截', async () => {
  const baseMin = 960_000;
  const startedAt = baseMin + 35_000;
  const fmt = (ms) => {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const makeRow = (timeText, postUrl) => ({
    innerText: `民生温度计 目标正文 ${timeText}`,
    innerHTML: `<a href="${postUrl}">${postUrl}</a>`,
    closest: () => null,
    querySelector: (sel) => (sel.includes('a[href') ? { href: postUrl } : null),
    querySelectorAll: () => [{ innerText: '民生温度计' }, { innerText: '目标正文' }, { innerText: timeText }],
    getAttribute: () => null,
  });
  const headerCell = { innerText: '发布账号' };
  const cOld = load({
    window: { __weiboSyncSubmission: { account: '民生温度计', content: '目标正文', submitted: true, startedAt } },
    document: {
      body: {},
      querySelectorAll: (sel) => (sel.includes('thead') ? [headerCell] : [makeRow(fmt(baseMin - 60000), 'https://weibo.com/123456/OLDMIN')]),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  assert.equal((await cOld.directRecoverPublishedWeiboUrl('民生温度计', '目标正文')).ok, false);

  const cSame = load({
    window: { __weiboSyncSubmission: { account: '民生温度计', content: '目标正文', submitted: true, startedAt } },
    document: {
      body: {},
      querySelectorAll: (sel) => (sel.includes('thead') ? [headerCell] : [makeRow(fmt(baseMin), 'https://weibo.com/123456/SAMEMIN')]),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const resSame = await cSame.directRecoverPublishedWeiboUrl('民生温度计', '目标正文');
  assert.equal(resSame.ok, true, resSame.error);
  assert.equal(resSame.postUrl, 'https://weibo.com/123456/SAMEMIN');
});

test('跳转到wb-list导致window上下文丢失时，可通过sessionStorage.__weiboSyncSubmission成功恢复回执链接', async () => {
  const row = {
    innerText: 'Mock账号 目标正文',
    innerHTML: '',
    closest: () => null,
    querySelector: (sel) => sel.includes('time')
      ? { getAttribute: () => new Date(1000500).toISOString() }
      : { href: 'https://weibo.com/123456/NEWPOST999' },
    querySelectorAll: () => [{ innerText: 'Mock账号' }, { innerText: '目标正文' }],
    getAttribute: () => null,
  };
  const c = load({
    sessionStorage: {
      getItem: (key) => key === '__weiboSyncSubmission'
        ? JSON.stringify({ account: 'Mock账号', content: '目标正文', submitted: true, startedAt: 1000000, previousUrls: [] })
        : null,
    },
    window: {},
    document: { body: {}, querySelectorAll: (sel) => sel.includes('columnheader') ? [{ innerText: '发布账号' }] : [row], addEventListener() {}, removeEventListener() {} },
  });
  const res = await c.directRecoverPublishedWeiboUrl('Mock账号', '目标正文');
  assert.equal(res.ok, true);
  assert.equal(res.postUrl, 'https://weibo.com/123456/NEWPOST999');
});

test('带配图的微博投票草稿返回manualImagesRequired标志且不向页面插入Banner提示', async () => {
  let modalOpen = true;
  const bannerNodes = [];
  class Input {
    constructor(placeholder, tagName = 'INPUT') { this.placeholder = placeholder; this.tagName = tagName; this.value = ''; }
    focus() {}
    dispatchEvent() {}
    getAttribute(name) { return name === 'placeholder' ? this.placeholder : ''; }
    getBoundingClientRect() { return { width: 100, height: 40 }; }
  }
  const editor = new Input('有什么新鲜事想分享给大家', 'TEXTAREA');
  const title = new Input('填写标题');
  const options = [new Input('选项1'), new Input('选项2')];
  const clickable = (text, onClick) => ({
    tagName: 'BUTTON', innerText: text, children: [],
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    dispatchEvent: (event) => { if (event.type === 'click') onClick(); },
    click: onClick,
  });
  const done = clickable('完成', () => { modalOpen = false; });
  const textTab = clickable('文字', () => {});
  const modal = {
    innerText: '投票 标题 选项 完成',
    getBoundingClientRect: () => ({ width: 600, height: 500 }),
    querySelector: () => title,
    querySelectorAll: (selector) => selector === 'input, textarea, .n-input__input-el' ? [title, ...options] : [done, textTab],
  };
  const c = load({
    Event: class { constructor(type) { this.type = type; } },
    MouseEvent: class { constructor(type) { this.type = type; } },
    window: {
      location: { href: 'https://weibo.com/' },
      HTMLTextAreaElement: Input, HTMLInputElement: Input,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      dispatchEvent: () => { modalOpen = false; },
    },
  });
  c.document.querySelectorAll = (selector) => {
    if (selector.startsWith('textarea[')) return [editor];
    if (selector.includes('.woo-modal-main')) return modalOpen ? [modal] : [];
    return [];
  };
  c.document.getElementById = () => null;
  c.document.createElement = (tag) => {
    const element = { tagName: tag, style: {}, children: [], replaceChildren() { this.children = []; }, append(...nodes) { this.children.push(...nodes); }, addEventListener() {} };
    bannerNodes.push(element);
    return element;
  };
  c.document.body.appendChild = () => {};
  const result = await c.directPostPollToWeiboHome({
    content: '带图投票正文',
    imgUrls: ['https://example.invalid/1.png', 'https://example.invalid/2.png'],
    poll: { title: '选哪个', options: ['甲', '乙'] },
  }, false);
  assert.equal(result.ok, true);
  assert.equal(result.preparedOnly, true);
  assert.equal(result.manualImagesRequired, true);
  assert.equal(result.imageCount, 2);
  assert.equal(bannerNodes.length, 0);
});

test('注入返回空结果时自动采集现场URL，登录跳页给出明确登录提示', async () => {
  const c = load();
  c.chrome.scripting.executeScript = async () => [{ result: null }];
  c.chrome.tabs.get = async () => ({ id: 1, status: 'complete', url: 'https://cas.erp.sina.com.cn/login?service=xyz', title: '统一登录' });
  await assert.rejects(
    c.executeInTabDirect(1, () => null, [], 'MAIN', '', false),
    /发稿中台已自动跳转至登录页.*cas\.erp\.sina\.com\.cn/
  );
});

test('非登录跳页返回空结果时报错包含现场URL与状态诊断', async () => {
  const c = load();
  c.chrome.scripting.executeScript = async () => [{ result: undefined }];
  c.chrome.tabs.get = async () => ({ id: 2, status: 'complete', url: 'https://ai-publish-platform.weibo.com/#/wb-list', title: '微博列表' });
  await assert.rejects(
    c.executeInTabDirect(2, () => null, [], 'MAIN', '', false),
    /页面执行函数返回了空结果.*#\/wb-list.*微博列表/
  );
});

test('预检探针在未挂载时返回ready:false，登录页返回needLogin:true', async () => {
  const c = load({
    window: { location: { href: 'https://cas.erp.sina.com.cn/login' } },
  });
  const loginRes = await c.directCheckWeiboPlatformReady();
  assert.equal(loginRes.ok, false);
  assert.equal(loginRes.needLogin, true);

  const c2 = load({
    window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post' } },
  });
  const notReadyRes = await c2.directCheckWeiboPlatformReady();
  assert.equal(notReadyRes.ok, true);
  assert.equal(notReadyRes.ready, false);
});

test('投票克隆不被3项预览截胡，全局选取最多4项完整选项', async () => {
  const c = load({
    fetch: async () => ({
      ok: true,
      json: async () => ({
        text_raw: '你觉得张康乐这次的造型可以打几分？',
        page_info: {
          cards: [
            {
              title: '你觉得张康乐这次的造型可以打几分？',
              items: [
                { item_title: '10分满分！太惊艳了！' },
                { item_title: '8-9分，帅得很突出' },
                { item_title: '6-7分，中规中矩吧' },
              ],
            },
          ],
          media_info: {
            vote_info: {
              question: '你觉得张康乐这次的造型可以打几分？',
              vote_options: [
                { choice: '10分满分！太惊艳了！' },
                { item: '8-9分，帅得很突出' },
                { desc_raw: '6-7分，中规中矩吧' },
                { vote_title: '5分以下，感觉一般般' },
              ],
            },
          },
        },
      }),
    }),
  });
  const res = await c.directExtractPollFromWeiboPage(['51234567890']);
  assert.equal(res.ok, true);
  assert.equal(res.pollOptions.length, 4);
  assert.deepEqual([...res.pollOptions], [
    '10分满分！太惊艳了！',
    '8-9分，帅得很突出',
    '6-7分，中规中矩吧',
    '5分以下，感觉一般般',
  ]);
});

test('若接口和DOM最多仅拿到3项且存在vote.weibo.com，触发独立投票页穿透核对', async () => {
  const c = load({
    fetch: async () => ({
      ok: true,
      json: async () => ({
        text_raw: '测试投票？ https://vote.weibo.com/h5/index/index?vote_id=123',
        page_info: {
          vote_options: [
            { text: '选项A' },
            { text: '选项B' },
            { text: '选项C' },
          ],
        },
      }),
    }),
  });
  const res = await c.directExtractPollFromWeiboPage(['51234567890']);
  assert.equal(res.ok, false);
  assert.equal(res.needVotePage, true);
  assert.equal(res.voteUrl, 'https://vote.weibo.com/h5/index/index?vote_id=123');
  assert.equal(res.fallbackResult.pollOptions.length, 3);
});

test('微博列表无账号列时不能将相同正文的链接归属到目标账号', async () => {
  const targetContent = '#热知识点#测试正文内容，附带原链 http://t.cn/ORIG999 看看效果';
  const now = new Date(1_002_000);
  const pad = (n) => String(n).padStart(2, '0');
  const pubTimeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const rowText = `${targetContent} http://t.cn/MOCK1234 1 发布成功 未编辑 立即发布 ${pubTimeStr} operator1 7`;
  const headers = [
    { innerText: '微博内容' },
    { innerText: '状态' },
    { innerText: '发布时间' },
    { innerText: '操作人' },
  ];
  const row = {
    innerText: rowText,
    innerHTML: '',
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('td')) {
        return [
          { innerText: `${targetContent} http://t.cn/MOCK1234`, getAttribute: () => null },
          { innerText: '1', getAttribute: () => null },
          { innerText: '发布成功', getAttribute: () => null },
          { innerText: pubTimeStr, getAttribute: () => null },
          { innerText: 'operator1', getAttribute: () => null },
        ];
      }
      return [];
    },
  };
  const startedAt = 1_000_000;
  const c = load({
    window: {
      __weiboSyncSubmission: {
        account: '虚构测试账号',
        content: targetContent,
        submitted: true,
        startedAt,
      },
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('columnheader')) return headers;
        return [row];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directRecoverPublishedWeiboUrl('虚构测试账号', targetContent);
  assert.equal(res.ok, false);
  assert.notEqual(res.postUrl, 'http://t.cn/MOCK1234');
});


test('独立投票页提取函数可完整保留全部4个选项与标题', () => {
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: {
        innerText: [
          '微博投票',
          '1234人参与',
          '你觉得张康乐这次的造型可以打几分？',
          '10分满分！太惊艳了！ 40%',
          '8-9分，帅得很突出 30%',
          '6-7分，中规中矩吧 20%',
          '5分以下，感觉一般般 10%',
          '已结束',
        ].join('\n'),
      },
    },
  });
  const res = c.directExtractVotePageOptions('');
  assert.equal(res.ok, true);
  assert.equal(res.pollTitle, '你觉得张康乐这次的造型可以打几分？');
  assert.deepEqual([...res.pollOptions], [
    '10分满分！太惊艳了！',
    '8-9分，帅得很突出',
    '6-7分，中规中矩吧',
    '5分以下，感觉一般般',
  ]);
});

test('通道B在存在展开按钮与多投票容器时优先选取4项完整DOM容器', async () => {
  let expanded = false;
  const makeEl = (text) => ({ innerText: text, textContent: text });
  const c = load({
    fetch: async () => ({ ok: false }),
    document: {
      querySelector: (sel) => (sel.includes('wbtext') ? makeEl('你觉得张康乐这次的造型可以打几分？') : null),
      querySelectorAll: (sel) => {
        if (!sel.includes('vote')) return [];
        const vc = {
          scrollHeight: 400,
          clientHeight: 200,
          scrollTop: 0,
          scrollIntoView() {},
          querySelector: (q) => (q.includes('title') ? makeEl('你觉得张康乐这次的造型可以打几分？') : null),
          querySelectorAll: (q) => {
            if (q.includes('button, [role="button"], a, span, div')) {
              return [{ innerText: '展开全部', click() { expanded = true; } }];
            }
            const base = [
              makeEl('10分满分！太惊艳了！'),
              makeEl('8-9分，帅得很突出'),
              makeEl('6-7分，中规中矩吧'),
            ];
            return expanded ? [...base, makeEl('5分以下，感觉一般般')] : base;
          },
        };
        return [vc];
      },
    },
  });
  const res = await c.directExtractPollFromWeiboPage(['51234567890']);
  assert.equal(expanded, true);
  assert.equal(res.ok, true);
  assert.equal(res.pollOptions.length, 4);
  assert.deepEqual([...res.pollOptions], [
    '10分满分！太惊艳了！',
    '8-9分，帅得很突出',
    '6-7分，中规中矩吧',
    '5分以下，感觉一般般',
  ]);
});

test('独立投票页提取过滤导航与票数噪音，并优先使用结构化选项节点', () => {
  const cFallback = load({
    document: {
      body: {
        innerText: [
          '首页',
          '发现',
          '@测试博主',
          '关注',
          '微博投票',
          '你更喜欢哪一个？',
          '单选',
          '最多可选1项',
          '选项一',
          '120票',
          '60%',
          '选项二 80票 40%',
          '分享',
          '微博客服',
          '京ICP备12002058号',
        ].join('\n'),
      },
    },
  });
  const resFallback = cFallback.directExtractVotePageOptions('');
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.pollTitle, '你更喜欢哪一个？');
  assert.deepEqual([...resFallback.pollOptions], ['选项一', '选项二']);

  const cStructured = load({
    document: {
      body: { innerText: '首页\n杂乱文本1\n杂乱文本2' },
      querySelector: (sel) => (sel.includes('vote-title') ? { innerText: '结构化标题？' } : null),
      querySelectorAll: (sel) =>
        sel.includes('vote-option')
          ? [{ innerText: '结构化选项A 55%' }, { innerText: '结构化选项B 45票' }]
          : [],
    },
  });
  const resStructured = cStructured.directExtractVotePageOptions('');
  assert.equal(resStructured.ok, true);
  assert.equal(resStructured.pollTitle, '结构化标题？');
  assert.deepEqual([...resStructured.pollOptions], ['结构化选项A', '结构化选项B']);

  const cSectioned = load({
    document: {
      body: {
        innerText: [
          '新浪热点',
          '参与人数',
          '【微互动：你经常去咖啡馆吗？',
          '投票选项(单选)',
          '经常去',
          '偶尔去',
          '基本不去',
        ].join('\n'),
      },
    },
  });
  const resSectioned = cSectioned.directExtractVotePageOptions('【微互动：你经常去咖啡馆吗？');
  assert.equal(resSectioned.ok, true);
  assert.equal(resSectioned.pollTitle, '【微互动：你经常去咖啡馆吗？');
  assert.deepEqual([...resSectioned.pollOptions], ['经常去', '偶尔去', '基本不去']);
});

test('通道B优先保留接口正文且过滤嵌套父节点与UI噪音选项', async () => {
  const childA = { innerText: '真实选项A', textContent: '真实选项A', contains: () => false };
  const childB = { innerText: '真实选项B', textContent: '真实选项B', contains: () => false };
  const parentWrap = {
    innerText: '真实选项A\n45%',
    textContent: '真实选项A\n45%',
    contains: (other) => other === childA,
  };
  const noiseEls = [
    { innerText: '单选', textContent: '单选', contains: () => false },
    { innerText: '45%', textContent: '45%', contains: () => false },
    { innerText: '123票', textContent: '123票', contains: () => false },
    { innerText: '分享', textContent: '分享', contains: () => false },
  ];
  const c = load({
    fetch: async () => ({
      ok: true,
      json: async () => ({
        text_raw: '接口干净正文？ https://t.cn/MOCK',
      }),
    }),
    document: {
      body: { innerHTML: '' },
      querySelector: () => ({ innerText: '杂乱DOM整卡正文', textContent: '杂乱DOM整卡正文' }),
      querySelectorAll: (sel) => {
        if (!sel.includes('vote')) return [];
        return [{
          querySelector: () => null,
          querySelectorAll: (q) => (q.includes('button, [role="button"], a, span, div') ? [] : [parentWrap, childA, childB, ...noiseEls]),
        }];
      },
    },
  });
  const res = await c.directExtractPollFromWeiboPage(['51234567890']);
  assert.equal(res.ok, true);
  assert.equal(res.content, '接口干净正文？');
  assert.deepEqual([...res.pollOptions], ['真实选项A', '真实选项B']);
});

test('投票弹窗存在无placeholder或readonly下拉框时不得冒充选项3，必须点击添加选项并填满全部3项', async () => {
  let modalOpen = true;
  let addClicks = 0;
  let doneClicks = 0;
  class Input {
    constructor(placeholder, tagName = 'INPUT', readOnly = false) {
      this.placeholder = placeholder;
      this.tagName = tagName;
      this.value = '';
      this.readOnly = readOnly;
    }
    focus() {}
    dispatchEvent() {}
    getAttribute(name) {
      if (name === 'placeholder') return this.placeholder;
      if (name === 'readonly') return this.readOnly ? '' : null;
      return '';
    }
    getBoundingClientRect() { return { width: 100, height: 40 }; }
  }
  const editor = new Input('有什么新鲜事想分享给大家', 'TEXTAREA');
  const title = new Input('填写标题');
  const options = [new Input('选项1'), new Input('选项2')];
  const fakeDropdownInput = new Input('', 'INPUT', false);
  const clickable = (text, onClick) => ({
    tagName: 'BUTTON', innerText: text, children: [],
    scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    dispatchEvent: (event) => { if (event.type === 'click') onClick(); },
    click: onClick,
  });
  const addBtn = clickable('添加选项', () => {
    addClicks++;
    options.push(new Input(`选项${options.length + 1}`));
  });
  const doneBtn = clickable('完成', () => { doneClicks++; modalOpen = false; });
  const textTab = clickable('文字', () => {});
  const modal = {
    innerText: '投票 标题 选项 添加选项 完成',
    getBoundingClientRect: () => ({ width: 600, height: 500 }),
    querySelector: () => title,
    querySelectorAll: (selector) => selector.includes('input')
      ? [title, ...options, fakeDropdownInput]
      : [addBtn, doneBtn, textTab],
  };
  const c = load({
    Event: class { constructor(type) { this.type = type; } },
    MouseEvent: class { constructor(type) { this.type = type; } },
    window: {
      location: { href: 'https://weibo.com/' },
      HTMLTextAreaElement: Input, HTMLInputElement: Input,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      dispatchEvent: () => { modalOpen = false; },
    },
  });
  c.document.querySelectorAll = (selector) => {
    if (selector.startsWith('textarea[')) return [editor];
    if (selector.includes('.woo-modal-main')) return modalOpen ? [modal] : [];
    return [];
  };
  c.document.getElementById = () => null;
  const result = await c.directPostPollToWeiboHome({
    content: '平时花钱，你更愿意为哪种东西买单？',
    poll: {
      title: '平时花钱，你更愿意为哪种东西买单？',
      options: ['买潮玩、周边，花小钱买情绪价值', '买大牌、硬通货，贵一点但能用很久', '评论区聊聊'],
    },
  }, false);
  assert.equal(result.ok, true);
  assert.equal(addClicks, 1);
  assert.equal(doneClicks, 1);
  assert.equal(options.length, 3);
  assert.equal(options[2].value, '评论区聊聊');
  assert.equal(fakeDropdownInput.value, '');
});

test('投票弹窗默认将截止时间切换为一个月', async () => {
  let modalOpen = true;
  let multiselectOpened = false;
  let selectedLabel = '一天';
  class Input {
    constructor(placeholder, tagName = 'INPUT') { this.placeholder = placeholder; this.tagName = tagName; this.value = ''; }
    focus() {}
    dispatchEvent() {}
    getAttribute(name) { return name === 'placeholder' ? this.placeholder : ''; }
    getBoundingClientRect() { return { width: 100, height: 40 }; }
  }
  const editor = new Input('有什么新鲜事想分享给大家', 'TEXTAREA');
  const title = new Input('填写标题');
  const options = [new Input('选项1'), new Input('选项2')];
  const clickable = (text, onClick) => ({
    tagName: 'BUTTON', innerText: text, children: [],
    scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    dispatchEvent: (event) => { if (event.type === 'click') onClick(); },
    click: onClick,
  });
  const singleNode = {
    get innerText() { return selectedLabel; },
    getBoundingClientRect: () => ({ width: 80, height: 30 }),
  };
  const multiselectTags = {
    innerText: '一天',
    scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 120, height: 36 }),
    dispatchEvent: (event) => { if (event.type === 'click') multiselectOpened = true; },
  };
  const optOneDay = clickable('一天', () => { selectedLabel = '一天'; });
  const optOneMonth = clickable('一个月', () => { selectedLabel = '一个月'; });
  const doneBtn = clickable('完成', () => { modalOpen = false; });
  const textTab = clickable('文字', () => {});
  const modal = {
    innerText: '投票 标题 选项 完成 截止时间',
    getBoundingClientRect: () => ({ width: 600, height: 500 }),
    querySelector: (sel) => {
      if (sel.includes('填写标题')) return title;
      if (sel.includes('.multiselect__tags')) return multiselectTags;
      if (sel.includes('.multiselect__single')) return singleNode;
      return null;
    },
    querySelectorAll: (selector) => {
      if (selector.includes('multiselect__option')) return multiselectOpened ? [optOneDay, optOneMonth] : [];
      if (selector.includes('input')) return [title, ...options];
      return [doneBtn, textTab];
    },
  };
  const c = load({
    Event: class { constructor(type) { this.type = type; } },
    MouseEvent: class { constructor(type) { this.type = type; } },
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    window: {
      location: { href: 'https://weibo.com/' },
      HTMLTextAreaElement: Input, HTMLInputElement: Input,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      dispatchEvent: () => { modalOpen = false; },
    },
  });
  c.document.querySelector = (sel) => (sel.includes('.multiselect') ? multiselectTags : null);
  c.document.querySelectorAll = (selector) => {
    if (selector.startsWith('textarea[')) return [editor];
    if (selector.includes('.woo-modal-main')) return modalOpen ? [modal] : [];
    if (selector.includes('.multiselect__single')) return [singleNode];
    if (selector.includes('multiselect__option')) return multiselectOpened ? [optOneDay, optOneMonth] : [];
    return [];
  };
  c.document.getElementById = () => null;
  const result = await c.directPostPollToWeiboHome({
    content: '你更喜欢哪种？',
    poll: { title: '你更喜欢哪种？', options: ['甲', '乙'] },
  }, false);
  assert.equal(result.ok, true);
  assert.equal(multiselectOpened, true);
  assert.equal(selectedLabel, '一个月');
  assert.equal(result.deadlineWarning, '');
});

test('下拉浮层挂载在弹窗外层body且触发器仅显示一天文字时，仍可全局定位并切换为一个月', async () => {
  let modalOpen = true;
  let popupOpened = false;
  let selectedLabel = '一天';
  class Input {
    constructor(placeholder, tagName = 'INPUT') { this.placeholder = placeholder; this.tagName = tagName; this.value = ''; }
    focus() {}
    dispatchEvent() {}
    getAttribute(name) { return name === 'placeholder' ? this.placeholder : ''; }
    getBoundingClientRect() { return { width: 100, height: 40 }; }
  }
  const editor = new Input('有什么新鲜事想分享给大家', 'TEXTAREA');
  const title = new Input('填写标题');
  const options = [new Input('选项1'), new Input('选项2')];
  const clickable = (text, onClick) => ({
    tagName: 'SPAN', innerText: text, children: [],
    scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 90, height: 32, left: 10, top: 10 }),
    dispatchEvent: (event) => { if (event.type === 'click') onClick(); },
    click: onClick,
  });
  const dayTrigger = {
    tagName: 'SPAN',
    get innerText() { return selectedLabel; },
    children: [],
    scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 80, height: 30, left: 10, top: 10 }),
    dispatchEvent: (event) => { if (event.type === 'click') popupOpened = true; },
    click() { popupOpened = true; },
  };
  const bodyOptionMonth = clickable('一个月', () => { selectedLabel = '一个月'; });
  const doneBtn = clickable('完成', () => { modalOpen = false; });
  const textTab = clickable('文字', () => {});
  const modal = {
    innerText: '投票 标题 选项 一天 完成',
    getBoundingClientRect: () => ({ width: 600, height: 500 }),
    querySelector: (sel) => (sel.includes('填写标题') ? title : null),
    querySelectorAll: (selector) => {
      if (selector.includes('input')) return [title, ...options];
      if (selector.includes('[role="combobox"]')) return [dayTrigger];
      return [doneBtn, textTab];
    },
  };
  const c = load({
    Event: class { constructor(type) { this.type = type; } },
    MouseEvent: class { constructor(type) { this.type = type; } },
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    window: {
      location: { href: 'https://weibo.com/' },
      HTMLTextAreaElement: Input, HTMLInputElement: Input,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      dispatchEvent: () => { modalOpen = false; },
    },
  });
  c.document.querySelectorAll = (selector) => {
    if (selector.startsWith('textarea[')) return [editor];
    if (selector.includes('.woo-modal-main')) return modalOpen ? [modal] : [];
    if (selector.includes('[role="option"]') || selector.includes('li, div, span')) {
      return popupOpened ? [bodyOptionMonth] : [];
    }
    return [];
  };
  c.document.getElementById = () => null;
  const result = await c.directPostPollToWeiboHome({
    content: '外层浮层测试？',
    poll: { title: '外层浮层测试？', options: ['甲', '乙'] },
  }, false);
  assert.equal(result.ok, true);
  assert.equal(popupOpened, true);
  assert.equal(selectedLabel, '一个月');
  assert.equal(result.deadlineWarning, '');
});

test('微博列表点击获取链接后从weibo-links-dialog按账号精准提取无href链接并关闭弹窗', async () => {
  const targetContent = '在《赛博对话》中，科技博主@潘乱 表示，双十一越来越像春晚。#测试话题#';
  const now = new Date(1_002_000);
  const pad = (n) => String(n).padStart(2, '0');
  const pubTimeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  let dialogOpen = false;
  let dialogClosed = false;
  const headers = [
    { innerText: '标题' },
    { innerText: '微博数量' },
    { innerText: '任务状态' },
    { innerText: '任务创建时间' },
    { innerText: '操作' },
  ];
  const getLinkBtn = {
    innerText: '获取链接',
    dispatchEvent() {},
    click() { dialogOpen = true; },
  };
  const closeBtn = {
    click() { dialogClosed = true; dialogOpen = false; },
  };
  const makeDialogItem = (nick, url) => ({
    querySelector: (sel) => {
      if (sel.includes('nickname')) return { innerText: `${nick}:` };
      if (sel.includes('link')) return { innerText: url, getAttribute: () => null };
      return null;
    },
  });
  const linksDialog = {
    querySelector: (sel) => (sel.includes('close') ? closeBtn : null),
    querySelectorAll: (sel) => (sel.includes('weibo-link-item')
      ? [
          makeDialogItem('虚构账号A', 'https://weibo.com/111111/MOCKA111'),
          makeDialogItem('虚构目标账号', 'https://weibo.com/222222/MOCKTARGET222'),
        ]
      : []),
  };
  const row = {
    innerText: `${targetContent} 2 发布成功 ${pubTimeStr} 获取链接`,
    innerHTML: '',
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('td')) {
        return [
          { innerText: targetContent, getAttribute: () => null },
          { innerText: '2', getAttribute: () => null },
          { innerText: '发布成功', getAttribute: () => null },
          { innerText: pubTimeStr, getAttribute: () => null },
          { innerText: '获取链接', getAttribute: () => null },
        ];
      }
      if (sel.includes('button')) return [getLinkBtn];
      return [];
    },
  };
  const c = load({
    window: {
      __weiboSyncSubmission: {
        account: '虚构目标账号',
        content: targetContent,
        submitted: true,
        startedAt: 1_000_000,
      },
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('columnheader')) return headers;
        if (sel.includes('weibo-links-dialog')) return dialogOpen ? [linksDialog] : [];
        return [row];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directRecoverPublishedWeiboUrl('虚构目标账号', targetContent);
  assert.equal(res.ok, true);
  assert.equal(res.postUrl, 'https://weibo.com/222222/MOCKTARGET222');
  assert.equal(dialogClosed, true);
});

test('微博列表获取链接弹窗内无匹配目标账号时不得误取其他账号链接', async () => {
  const targetContent = '在《赛博对话》中，科技博主@潘乱 表示，双十一越来越像春晚。#测试话题#';
  const now = new Date(1_002_000);
  const pad = (n) => String(n).padStart(2, '0');
  const pubTimeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  let dialogOpen = false;
  const getLinkBtn = {
    innerText: '获取链接',
    dispatchEvent() {},
    click() { dialogOpen = true; },
  };
  const linksDialog = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('weibo-link-item')
      ? [{
          querySelector: (q) => (q.includes('nickname')
            ? { innerText: '无关账号:' }
            : { innerText: 'https://weibo.com/999999/OTHER999', getAttribute: () => null }),
        }]
      : []),
  };
  const row = {
    innerText: `${targetContent} 1 发布成功 ${pubTimeStr} 获取链接`,
    innerHTML: '',
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('td')) {
        return [
          { innerText: targetContent, getAttribute: () => null },
          { innerText: '1', getAttribute: () => null },
          { innerText: '发布成功', getAttribute: () => null },
          { innerText: pubTimeStr, getAttribute: () => null },
        ];
      }
      if (sel.includes('button')) return [getLinkBtn];
      return [];
    },
  };
  const c = load({
    window: {
      __weiboSyncSubmission: {
        account: '虚构目标账号',
        content: targetContent,
        submitted: true,
        startedAt: 1_000_000,
      },
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('columnheader')) return [{ innerText: '标题' }, { innerText: '操作' }];
        if (sel.includes('weibo-links-dialog')) return dialogOpen ? [linksDialog] : [];
        return [row];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directRecoverPublishedWeiboUrl('虚构目标账号', targetContent);
  assert.equal(res.ok, false);
  assert.match(res.error, /状态=发布成功/);
});

test('连续两批群发时上一批账号会被自动取消勾选且不误阻断新批次', async () => {
  const checkedState = { '虚构甲号': true, '虚构乙号': true, '虚构丙号': false };
  const makeBox = (name) => ({
    innerText: name,
    textContent: name,
    get classList() {
      return { contains: (cls) => cls === 'n-checkbox' || (cls === 'n-checkbox--checked' && !!checkedState[name]) };
    },
    getAttribute: (attr) => (attr === 'aria-checked' ? String(!!checkedState[name]) : null),
    closest: () => null,
    querySelector: () => null,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 100, height: 24 }),
    getClientRects: () => [{ width: 100, height: 24 }],
    click() { checkedState[name] = !checkedState[name]; },
  });
  const boxes = Object.keys(checkedState).map(makeBox);
  const textarea = { value: '', focus() {}, dispatchEvent() {} };
  const publishBtn = {
    innerText: '立即发布',
    getAttribute: () => null,
    classList: { contains: () => false },
    closest() { return this; },
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    getClientRects: () => [{ width: 80, height: 32 }],
    click() {},
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      HTMLTextAreaElement: function HTMLTextAreaElement() {},
      HTMLInputElement: function HTMLInputElement() {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      dispatchEvent() {},
    },
    document: {
      title: '发稿中台',
      body: { innerText: '', innerHTML: '', appendChild() {} },
      documentElement: { outerHTML: '' },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {}, innerText: '' }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox--checked') || sel.includes('aria-checked="true"')) {
          return boxes.filter((b) => checkedState[b.innerText]);
        }
        if (sel.includes('.n-checkbox__label') || sel.includes('account_selector_checkbox')) return boxes;
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '虚构丙号', content: '第二批正文' }, true);
  assert.equal(res.ok, true, res.error);
  assert.equal(checkedState['虚构甲号'], false, '上一批账号必须被取消勾选');
  assert.equal(checkedState['虚构乙号'], false, '上一批账号必须被取消勾选');
  assert.equal(checkedState['虚构丙号'], true, '本批目标账号必须被勾选');
});

test('群发回执被平台写进同一行剪贴板时仍能按账号拆分映射', async () => {
  const checkedState = { '虚构甲号': false, '虚构乙号': false };
  const makeBox = (name) => ({
    innerText: name,
    textContent: name,
    get classList() {
      return { contains: (cls) => cls === 'n-checkbox' || (cls === 'n-checkbox--checked' && !!checkedState[name]) };
    },
    getAttribute: (attr) => (attr === 'aria-checked' ? String(!!checkedState[name]) : null),
    closest: () => null,
    querySelector: () => null,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 100, height: 24 }),
    getClientRects: () => [{ width: 100, height: 24 }],
    click() { checkedState[name] = !checkedState[name]; },
  });
  const boxes = Object.keys(checkedState).map(makeBox);
  const textarea = { value: '', focus() {}, dispatchEvent() {} };
  const win = {
    location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
    HTMLTextAreaElement: function HTMLTextAreaElement() {},
    HTMLInputElement: function HTMLInputElement() {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    dispatchEvent() {},
    __clipCaptured: '',
  };
  const publishBtn = {
    innerText: '立即发布',
    getAttribute: () => null,
    classList: { contains: () => false },
    closest() { return this; },
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    getClientRects: () => [{ width: 80, height: 32 }],
    click() {
      win.__clipCaptured = '虚构甲号: https://weibo.com/100001/AAA 虚构乙号: https://weibo.com/100002/BBB';
    },
  };
  const c = load({
    window: win,
    document: {
      title: '发稿中台',
      body: { innerText: '', innerHTML: '', appendChild() {} },
      documentElement: { outerHTML: '' },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {}, innerText: '' }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox--checked') || sel.includes('aria-checked="true"')) {
          return boxes.filter((b) => checkedState[b.innerText]);
        }
        if (sel.includes('.n-checkbox__label') || sel.includes('account_selector_checkbox')) return boxes;
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({
    account: '虚构甲号',
    accounts: ['虚构甲号', '虚构乙号'],
    content: '同一行剪贴板回执正文',
  }, false);

  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrlsByAccount['虚构甲号'], 'https://weibo.com/100001/AAA');
  assert.equal(res.postUrlsByAccount['虚构乙号'], 'https://weibo.com/100002/BBB');
});

test('directPostToWeiboPlatform支持跨Tab一次勾选多账号并精准映射各自博文链接', async () => {
  let activeTab = '热点';
  const checkedState = {
    '虚构主号': false,
    '旧残留号': true,
    '虚构小号A': false,
    '虚构小号B': false,
  };
  const makeCheckbox = (name, tabOwner) => ({
    innerText: name,
    textContent: name,
    get classList() {
      return {
        contains: (cls) => cls === 'n-checkbox' || (cls === 'n-checkbox--checked' && !!checkedState[name]),
      };
    },
    getAttribute: (attr) => (attr === 'aria-checked' ? String(!!checkedState[name]) : null),
    closest: () => null,
    querySelector: () => null,
    scrollIntoView() {},
    getBoundingClientRect: () => (activeTab === tabOwner ? { width: 100, height: 24 } : { width: 0, height: 0 }),
    getClientRects: () => (activeTab === tabOwner ? [{ width: 100, height: 24 }] : []),
    click() {
      checkedState[name] = !checkedState[name];
    },
  });
  const boxes = [
    makeCheckbox('虚构主号', '热点'),
    makeCheckbox('旧残留号', '热点'),
    makeCheckbox('虚构小号A', '填充'),
    makeCheckbox('虚构小号B', '填充'),
  ];
  const makeTab = (tabName) => ({
    innerText: tabName,
    textContent: tabName,
    classList: { contains: () => false },
    getAttribute: (attr) => (attr === 'data-name' ? tabName : null),
    scrollIntoView() {},
    querySelector: () => null,
    click() {
      activeTab = tabName;
    },
  });
  const tabs = [makeTab('热点'), makeTab('填充')];
  const textarea = {
    value: '',
    focus() {},
    dispatchEvent() {},
    getBoundingClientRect: () => ({ width: 300, height: 100 }),
    getClientRects: () => [{ width: 300, height: 100 }],
  };
  let publishedModalVisible = false;
  const publishBtn = {
    innerText: '立即发布',
    disabled: false,
    getAttribute: () => null,
    classList: { contains: () => false },
    closest() { return this; },
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    getClientRects: () => [{ width: 80, height: 32 }],
    click() {
      publishedModalVisible = true;
    },
  };
  const modalItems = [
    {
      querySelector: (sel) => (sel.includes('nickname')
        ? { innerText: '虚构主号:' }
        : { innerText: 'https://weibo.com/111111/MAIN01', getAttribute: () => null }),
    },
    {
      querySelector: (sel) => (sel.includes('nickname')
        ? { innerText: '虚构小号A:' }
        : { innerText: 'https://weibo.com/222222/SUBA02', getAttribute: () => null }),
    },
    {
      querySelector: (sel) => (sel.includes('nickname')
        ? { innerText: '虚构小号B:' }
        : { innerText: 'https://weibo.com/333333/SUBB03', getAttribute: () => null }),
    },
  ];
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      HTMLTextAreaElement: function HTMLTextAreaElement() {},
      HTMLInputElement: function HTMLInputElement() {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      dispatchEvent() {},
    },
    document: {
      title: '发稿中台',
      body: { innerText: '', innerHTML: '' },
      documentElement: { outerHTML: '' },
      querySelector: (sel) => {
        if (sel.includes('textarea')) return textarea;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox--checked') || sel.includes('aria-checked="true"')) {
          return boxes.filter((b) => checkedState[b.innerText] && b.getBoundingClientRect().width > 0);
        }
        if (sel.includes('.n-checkbox__label') || sel.includes('account_selector_checkbox')) {
          return boxes;
        }
        if (sel.includes('.n-tabs-tab')) return tabs;
        if (sel.includes('.publish_model_item') || sel.includes('.weibo-link-item')) {
          return publishedModalVisible ? modalItems : [];
        }
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({
    account: '虚构主号',
    accounts: ['虚构主号', '虚构小号A', '虚构小号B'],
    content: '多账号群发单测正文',
  }, false);

  assert.equal(res.ok, true, res.error);
  assert.equal(checkedState['旧残留号'], false);
  assert.equal(checkedState['虚构主号'], true);
  assert.equal(checkedState['虚构小号A'], true);
  assert.equal(checkedState['虚构小号B'], true);
  assert.equal(res.postUrlsByAccount['虚构主号'], 'https://weibo.com/111111/MAIN01');
  assert.equal(res.postUrlsByAccount['虚构小号A'], 'https://weibo.com/222222/SUBA02');
  assert.equal(res.postUrlsByAccount['虚构小号B'], 'https://weibo.com/333333/SUBB03');
});

test('群发非首账号可凭提交上下文恢复，正文自带旧直链不可充当回执', async () => {
  const content = '正文 https://weibo.com/123456/OLD';
  const old = 'https://weibo.com/123456/OLD';
  const cells = [{ innerText: content, getAttribute: () => null }, { innerText: '虚构小号', getAttribute: () => null }, { innerText: '1970-01-01 00:16:42', getAttribute: () => null }];
  const row = { innerText: content, innerHTML: `<a href="${old}">${old}</a>`, closest: () => null,
    querySelector: (sel) => sel.includes('a[href') ? { href: old } : null,
    querySelectorAll: (sel) => sel.includes('td') ? cells : [] };
  const c = load({ window: { __weiboSyncSubmission: { account: '虚构主号', accounts: ['虚构主号', '虚构小号'], content, submitted: true, startedAt: 1_000_000 } },
    document: { body: {}, addEventListener() {}, removeEventListener() {}, querySelectorAll: (sel) => sel.includes('columnheader') ? [{ innerText: '发布账号' }] : [row] } });
  const result = await c.directRecoverPublishedWeiboUrl('虚构小号', content);
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.error, /缺少本次提交上下文/);
});

test('directPostToWeiboPlatform支持隐藏分类面板及带括号DOM标签的账号兜底勾选', async () => {
  const checkedState = { '瑞峰财经': false, '新浪新能源（垂类）': false };
  const makeAccountNode = (labelText, visible) => {
    const node = {
      innerText: labelText,
      textContent: labelText,
      className: 'account_selector_checkbox n-checkbox',
      classList: {
        contains: (cls) => cls === 'n-checkbox--checked' && !!checkedState[labelText],
      },
      getAttribute: () => null,
      getBoundingClientRect: () => (visible ? { width: 80, height: 24 } : { width: 0, height: 0 }),
      getClientRects: () => (visible ? [{ width: 80, height: 24 }] : []),
      offsetWidth: visible ? 80 : 0,
      offsetHeight: visible ? 24 : 0,
      scrollIntoView() {},
      click() {
        checkedState[labelText] = !checkedState[labelText];
      },
      closest(sel) {
        return sel.includes('.n-checkbox') ? node : null;
      },
      querySelector(sel) {
        if (sel.includes('input[type="checkbox"]')) {
          return {
            get checked() { return !!checkedState[labelText]; },
            click() { checkedState[labelText] = !checkedState[labelText]; },
          };
        }
        return null;
      },
    };
    return node;
  };

  const visibleAcct = makeAccountNode('瑞峰财经', true);
  const hiddenAcct = makeAccountNode('新浪新能源（垂类）', false);
  const textarea = {
    value: '',
    focus() {},
    dispatchEvent() {},
    getBoundingClientRect: () => ({ width: 200, height: 80 }),
    getClientRects: () => [{ width: 200, height: 80 }],
  };
  const modeRadio = {
    innerText: '立即发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) {
          return [visibleAcct, hiddenAcct];
        }
        if (sel.includes('.n-radio')) return [modeRadio];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({
    account: '瑞峰财经',
    accounts: ['瑞峰财经', '新浪新能源'],
    content: '隐藏分类兜底测试正文',
  }, true);

  assert.equal(res.ok, true, res.error);
  assert.equal(checkedState['瑞峰财经'], true);
  assert.equal(checkedState['新浪新能源（垂类）'], true);
});

test('directPostToWeiboPlatform遇到延迟关闭的二次确认弹窗时只点击一次确认按钮不重复发博', async () => {
  let confirmClicks = 0;
  let pollTicks = 0;
  const vis = () => ({ width: 100, height: 24 });
  const emptyRect = () => ({ width: 0, height: 0 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const modeRadio = {
    innerText: '立即发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  const acctBox = {
    innerText: '新浪热点',
    textContent: '新浪热点',
    classList: { contains: () => false },
    getAttribute: () => 'false',
    closest: () => null,
    querySelector: () => ({ checked: true }),
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const confirmBtn = {
    innerText: '确认发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    click() { confirmClicks++; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const confirmModal = {
    innerText: '确定立即发布该微博吗？',
    querySelectorAll: (sel) => (sel.includes('button') ? [confirmBtn] : []),
    getBoundingClientRect: () => (pollTicks < 4 ? vis() : emptyRect()),
    getClientRects: () => (pollTicks < 4 ? [vis()] : []),
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('.publish_model') && sel.includes('n-dialog')) {
          pollTicks++;
          return pollTicks < 4 ? [confirmModal] : [];
        }
        if (sel.includes('.publish_model_item') || sel.includes('.weibo-link-item')) {
          return pollTicks >= 4 ? [{
            querySelector: (s) => (s.includes('nickname') ? { innerText: '新浪热点' } : { href: 'https://weibo.com/2318910945/ONCE01' }),
          }] : [];
        }
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '新浪热点', content: '确认弹窗防连点正文' }, false);
  assert.equal(res.ok, true, res.error);
  assert.equal(confirmClicks, 1);
});

test('directPostToWeiboPlatform 顿号多账号同发，斜杠备选账号（瑞峰财经/新浪出行）默认只勾选第一个账号', async () => {
  const vis = () => ({ width: 80, height: 24 });
  const makeCheckbox = (name) => {
    const cb = {
      checked: false,
      classList: { contains: () => false },
      innerText: name,
      textContent: name,
      offsetParent: {},
      getBoundingClientRect: vis,
      getClientRects: () => [vis()],
      querySelector: (s) => (s.includes('input') ? cb : null),
      closest: () => cb,
      scrollIntoView() {},
      click() { cb.checked = !cb.checked; },
      dispatchEvent() {},
    };
    return cb;
  };
  const acct1 = makeCheckbox('瑞峰财经');
  const acct2 = makeCheckbox('新浪出行');
  const textarea = {
    value: '',
    offsetParent: {},
    getBoundingClientRect: () => ({ width: 200, height: 80 }),
    getClientRects: () => [{ width: 200, height: 80 }],
    focus() {},
    dispatchEvent() {},
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    offsetParent: {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() {},
  };
  const modeRadio = {
    innerText: '定时同步',
    classList: { contains: () => false },
    offsetParent: {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };

  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('--checked') || sel.includes('aria-checked="true"')) return [acct1, acct2].filter((x) => x.checked);
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acct1, acct2];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('.publish_model_item') || sel.includes('.weibo-link-item')) {
          return [
            { querySelector: (s) => (s.includes('nickname') ? { innerText: '瑞峰财经' } : { href: 'https://weibo.com/111111/SLASH1' }) },
            { querySelector: (s) => (s.includes('nickname') ? { innerText: '新浪出行' } : { href: 'https://weibo.com/222222/SLASH2' }) },
          ];
        }
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  // 1) 斜杠备选默认只勾选第一个账号
  const resSlash = await c.directPostToWeiboPlatform({ account: '瑞峰财经/新浪出行', content: '斜杠备选演练/发博正文' }, false);
  assert.equal(resSlash.ok, true, resSlash.error);
  assert.equal(acct1.checked, true);
  assert.equal(acct2.checked, false);
  assert.equal(resSlash.postUrlsByAccount['瑞峰财经'], 'https://weibo.com/111111/SLASH1');

  // 2) 顿号仍支持多账号同时勾选
  acct1.checked = false;
  acct2.checked = false;
  const resMulti = await c.directPostToWeiboPlatform({ account: '瑞峰财经、新浪出行', content: '顿号多账号发博正文' }, false);
  assert.equal(resMulti.ok, true, resMulti.error);
  assert.equal(acct1.checked, true);
  assert.equal(acct2.checked, true);
  assert.equal(resMulti.postUrlsByAccount['瑞峰财经'], 'https://weibo.com/111111/SLASH1');
  assert.equal(resMulti.postUrlsByAccount['新浪出行'], 'https://weibo.com/222222/SLASH2');
});

test('directWriteCellToDoc 支持多行微博链接写回同一单元格并拆分为多段超链接', async () => {
  let storedVal = '';
  let capturedPayload = null;
  const multiVal = 'https://weibo.com/111111/A1\nhttps://weibo.com/222222/B2';
  const sheet = {
    getSheetId: () => '3r8plo',
    getIsInitialized: () => true,
    getCellDataAtPosition: (r, col) => {
      if (r === 13 && col === 0) return { v: '瑞峰财经/新浪出行' };
      if (r === 13 && col === 1) return { v: '同格多链正文' };
      if (r === 13 && col === 7) return { v: storedVal };
      return null;
    },
  };
  const c = load({
    window: {
      SpreadsheetApp: {
        workbook: { worksheetManager: { sheetList: [sheet] } },
        e2eTools: { getCellEditValue: (_wb, _r, _col, _sid, cell) => cell?.v || '' },
        behaviorApi: {
          cellApi: {
            setSingleValue: async (payload) => {
              capturedPayload = payload;
              storedVal = payload.text;
              return { ok: true };
            },
          },
        },
      },
    },
  });

  const snap = { sheetId: '3r8plo', row: 14, headerRow: 1, accountCol: 0, contentCol: 1, linkCol: 7, account: '瑞峰财经/新浪出行', content: '同格多链正文', link: '' };
  const res = await c.directWriteCellToDoc('H14', multiVal, '3r8plo', snap);
  assert.equal(res.ok, true, res.error);
  assert.equal(capturedPayload.text, multiVal);
  assert.equal(capturedPayload.richString.r.length, 2);
  assert.equal(capturedPayload.richString.r[0].hyperlink.url, 'https://weibo.com/111111/A1');
  assert.equal(capturedPayload.richString.r[1].hyperlink.url, 'https://weibo.com/222222/B2');
});

test('directExtractDocTasks 与 parseDingTalkDocumentPayload 兼容表格时间函数与显示值', () => {
  const rows = [
    ['时间', '账号', '正文', '微博链接'],
    ['14:00', '新浪出行', '第2行普通时间', ''],
    [{ formattedValue: '14:05', formula: '=A2+TIME(0,5,0)', v: '=A2+TIME(0,5,0)' }, '新浪出行', '第3行带显示值的公式', ''],
    [{ v: '=A3+TIME(0,5,0)' }, '新浪出行', '第4行纯公式链式求值', ''],
    [{ v: 0.6041666666666666, formula: '=A4+TIME(0,20,0)' }, '新浪出行', '第5行序列号结果', ''],
    [{ v: '=DATE(2026,11,30)+TIME(15,0,0)' }, '新浪出行', '第6行日期时间函数', ''],
  ];
  const sheet = {
    getSheetId: () => 't1',
    getIsInitialized: () => true,
    getRowCount: () => rows.length,
    getColCount: () => 4,
    getCellDataAtPosition: (r, col) => rows[r]?.[col] ?? null,
  };
  const c = load({
    window: {
      SpreadsheetApp: {
        workbook: { worksheetManager: { sheetList: [sheet] } },
        e2eTools: {
          getCellEditValue: (_wb, _r, _col, _sid, cell) => {
            if (cell == null) return '';
            if (typeof cell === 'object') return cell.formula || String(cell.v ?? '');
            return String(cell);
          },
        },
      },
    },
  });

  const tencentRes = c.directExtractDocTasks('t1', 'D', '');
  assert.equal(tencentRes.ok, true, tencentRes.error);
  assert.deepEqual(
    [...tencentRes.tasks.map((t) => t.time)],
    ['14:00', '14:05', '14:10', '14:30', '2026-11-30 15:00']
  );

  const dingPayload = {
    data: {
      documentContent: {
        checkpoint: {
          content: JSON.stringify({
            sheetsMeta: [{ id: 's1', title: '排期表' }],
            content: {
              s1: {
                rows: [
                  [0, 0, [[0, { value: '时间' }], [1, { value: '账号' }], [2, { value: '正文' }], [3, { value: '微博链接' }]]],
                  [1, 0, [[0, { value: '10:00' }], [1, { value: '新浪出行' }], [2, { value: '钉钉1' }]]],
                  [2, 0, [[0, { value: '=A2+TIME(0,5,0)', displayValue: '10:05' }], [1, { value: '新浪出行' }], [2, { value: '钉钉2' }]]],
                  [3, 0, [[0, { value: '=A3+TIME(0,5,0)' }], [1, { value: '新浪出行' }], [2, { value: '钉钉3' }]]],
                ],
              },
            },
          }),
        },
      },
    },
  };
  const dingRes = c.parseDingTalkDocumentPayload(dingPayload, { teamFilter: '' });
  assert.equal(dingRes.ok, true, dingRes.error);
  assert.deepEqual(
    [...dingRes.tasks.map((t) => t.time)],
    ['10:00', '10:05', '10:10:00']
  );
});

test('directRecoverPublishedWeiboUrl 支持 localStorage 兜底与无年份/换行时间格式', async () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const noYearTime = `${pad(now.getMonth() + 1)}-${pad(now.getDate())}\n${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const row = {
    innerText: `瑞峰财经 目标正文 ${noYearTime}`,
    innerHTML: '<a href="https://weibo.com/123456/RECOVERED888">查看</a>',
    closest: () => null,
    querySelector: (sel) => (sel.includes('a[href') ? { href: 'https://weibo.com/123456/RECOVERED888' } : null),
    querySelectorAll: () => [{ innerText: '瑞峰财经' }, { innerText: '目标正文' }, { innerText: noYearTime }],
    getAttribute: () => null,
  };
  const c = load({
    Date,
    localStorage: {
      getItem: (key) => key === '__weiboSyncSubmission'
        ? JSON.stringify({ account: '瑞峰财经', content: '目标正文', submitted: true, startedAt: Date.now() - 5000, previousUrls: [] })
        : null,
    },
    window: {},
    document: {
      body: {},
      querySelectorAll: (sel) => (sel.includes('columnheader') ? [{ innerText: '发布账号' }] : [row]),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directRecoverPublishedWeiboUrl('瑞峰财经', '目标正文');
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/123456/RECOVERED888');
});

test('directPostToWeiboPlatform 支持多账号分批渲染与带括号重复条目映射，directRecoverPublishedWeiboUrl 支持群发多账号单元格与纯文本链接弹窗', async () => {
  const vis = () => ({ width: 100, height: 24 });
  const checkedState = { '新浪出行': false, '新浪健康派': false };
  const makeBox = (label) => ({
    innerText: label,
    textContent: label,
    classList: { contains: () => checkedState[label] },
    getAttribute: () => String(checkedState[label]),
    closest() { return this; },
    querySelector: () => ({ checked: checkedState[label] }),
    scrollIntoView() {},
    click() { checkedState[label] = !checkedState[label]; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  });
  const boxes = [makeBox('新浪出行'), makeBox('新浪健康派')];
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const modeRadio = {
    innerText: '立即发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  let polls = 0;
  let published = false;
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() { published = true; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const modalBox = {
    get innerText() {
      return polls >= 2
        ? '发布成功\n新浪出行: https://weibo.com/111111/A1\n新浪健康派(主号): https://weibo.com/222222/B2'
        : '发布成功\n新浪出行: https://weibo.com/111111/A1';
    },
    querySelectorAll: () => [],
    getBoundingClientRect: () => (published ? vis() : { width: 0, height: 0 }),
    getClientRects: () => (published ? [vis()] : []),
  };
  const cPost = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return boxes;
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('.publish_model') && sel.includes('n-dialog') && !sel.includes('item') && !sel.includes('button') && !sel.includes('link')) {
          if (published) polls++;
          return published ? [modalBox] : [];
        }
        if (sel.includes('.publish_model_item') || sel.includes('.weibo-link-item')) {
          return published ? [{
            querySelector: (s) => (s.includes('nickname') ? { innerText: '新浪出行' } : { href: 'https://weibo.com/111111/A1' }),
          }] : [];
        }
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const postRes = await cPost.directPostToWeiboPlatform({
    account: '新浪出行',
    accounts: ['新浪出行', '新浪健康派'],
    content: '渐进弹窗正文',
  }, false);
  assert.equal(postRes.ok, true, postRes.error);
  assert.equal(postRes.postUrlsByAccount['新浪出行'], 'https://weibo.com/111111/A1');
  assert.equal(postRes.postUrlsByAccount['新浪健康派'], 'https://weibo.com/222222/B2');

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const timeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  let dlgOpen = false;
  const getLinkBtn = { innerText: '获取链接', click() { dlgOpen = true; } };
  const row = {
    innerText: `新浪出行、新浪健康派（主号） 渐进弹窗正文 ${timeStr}`,
    innerHTML: '',
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('button')) return [getLinkBtn];
      return [{ innerText: '新浪出行、新浪健康派（主号）' }, { innerText: '渐进弹窗正文' }, { innerText: timeStr }];
    },
  };
  const textDialog = {
    innerText: '新浪出行: https://weibo.com/111111/A1\n新浪健康派(主号): https://weibo.com/222222/B2',
    querySelectorAll: () => [],
    querySelector: () => ({ click() { dlgOpen = false; } }),
  };
  const cRec = load({
    Date,
    window: {
      __weiboSyncSubmission: {
        account: '新浪出行',
        accounts: ['新浪出行', '新浪健康派'],
        content: '渐进弹窗正文',
        submitted: true,
        startedAt: Date.now() - 5000,
        previousUrls: [],
      },
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('columnheader')) return [{ innerText: '发布账号' }];
        if (sel.includes('weibo-links-dialog')) return dlgOpen ? [textDialog] : [];
        return [row];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const recRes = await cRec.directRecoverPublishedWeiboUrl('新浪健康派', '渐进弹窗正文');
  assert.equal(recRes.ok, true, recRes.error);
  assert.equal(recRes.postUrl, 'https://weibo.com/222222/B2');
  assert.equal(dlgOpen, false);
});

test('directRecoverPublishedWeiboUrl 忽略正文里的历史日期并容忍同源服务端时钟偏移及分体tbody', async () => {
  const targetContent = '#云深处有大咖#活动回顾 11-28 10:00 开启，今天精彩继续';
  const pad = (n) => String(n).padStart(2, '0');
  // 模拟本地时间比微博服务端快 120 秒：startedAt 比服务端时间晚，若不校准会被判为历史旧博
  const skewMs = -120_000;
  const localNow = Date.now();
  const serverNow = localNow + skewMs;
  const srvDate = new Date(serverNow);
  const srvTimeStr = `${srvDate.getFullYear()}-${pad(srvDate.getMonth() + 1)}-${pad(srvDate.getDate())} ${pad(srvDate.getHours())}:${pad(srvDate.getMinutes())}:${pad(srvDate.getSeconds())}`;

  let dialogOpen = false;
  const getLinkBtn = {
    innerText: '获取链接',
    dispatchEvent() {},
    click() { dialogOpen = true; },
  };
  const linksDialog = {
    querySelector: () => ({ click() { dialogOpen = false; } }),
    querySelectorAll: (sel) => (sel.includes('weibo-link-item')
      ? [{
          querySelector: (q) => q.includes('nickname')
            ? { innerText: '硬核大脑' }
            : { innerText: 'https://weibo.com/777777/SKEWFIXED9', getAttribute: () => null },
        }]
      : []),
  };

  let leftTbody;
  let rightTbody;
  const leftRow = {
    innerText: targetContent,
    innerHTML: '',
    closest: (s) => (s === 'tbody' ? leftTbody : null),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('td') ? [{ innerText: targetContent, getAttribute: () => null }] : []),
    getAttribute: () => null,
  };
  const rightRow = {
    innerText: `1 发布成功 ${srvTimeStr} 获取链接`,
    innerHTML: '',
    closest: (s) => (s === 'tbody' ? rightTbody : null),
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('td')) {
        return [
          { innerText: '1', getAttribute: () => null },
          { innerText: '发布成功', getAttribute: () => null },
          { innerText: srvTimeStr, getAttribute: () => null },
          { innerText: '获取链接', getAttribute: () => null },
        ];
      }
      if (sel.includes('button')) return [getLinkBtn];
      return [];
    },
    getAttribute: () => null,
  };
  leftTbody = { querySelectorAll: () => [leftRow] };
  rightTbody = { querySelectorAll: () => [rightRow] };

  const c = load({
    Date,
    location: { origin: 'https://ai-publish-platform.weibo.com' },
    fetch: async () => ({
      headers: { get: (k) => (String(k).toLowerCase() === 'date' ? new Date(serverNow).toUTCString() : null) },
    }),
    window: {
      __weiboSyncSubmission: {
        account: '硬核大脑',
        content: targetContent,
        submitted: true,
        startedAt: localNow - 10_000,
        previousUrls: [],
      },
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('columnheader')) {
          return [
            { innerText: '标题' },
            { innerText: '微博数量' },
            { innerText: '任务状态' },
            { innerText: '任务创建时间' },
            { innerText: '操作' },
          ];
        }
        if (sel === 'tbody') return [leftTbody, rightTbody];
        if (sel.includes('weibo-links-dialog')) return dialogOpen ? [linksDialog] : [];
        return [leftRow, rightRow];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directRecoverPublishedWeiboUrl('硬核大脑', targetContent);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/777777/SKEWFIXED9');
});

test('directRecoverPublishedWeiboUrl 支持 4+1 固定操作列分体表且不被页面隐藏空弹窗阻断点击获取链接', async () => {
  const targetContent = '#四加一固定列#测试正文';
  const nowMs = Date.now();
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  const timeStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  let dialogOpen = false;
  let clickCount = 0;
  const getLinkBtn = {
    innerText: '获取链接',
    dispatchEvent() {},
    click() { clickCount++; dialogOpen = true; },
  };
  const hiddenModal = {
    innerText: '',
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const linksDialog = {
    querySelector: () => ({ click() { dialogOpen = false; } }),
    querySelectorAll: (sel) => (sel.includes('weibo-link-item')
      ? [{
          querySelector: (q) => q.includes('nickname')
            ? { innerText: '硬核大脑' }
            : { innerText: 'https://weibo.com/888888/SPLIT4PLUS1', getAttribute: () => null },
        }]
      : []),
  };

  let mainTbody;
  let actionTbody;
  const mainRow = {
    innerText: `${targetContent} 1 发布成功 ${timeStr}`,
    innerHTML: '',
    closest: (s) => (s === 'tbody' ? mainTbody : null),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('td')
      ? [
          { innerText: targetContent, getAttribute: () => null },
          { innerText: '1', getAttribute: () => null },
          { innerText: '发布成功', getAttribute: () => null },
          { innerText: timeStr, getAttribute: () => null },
        ]
      : []),
    getAttribute: () => null,
  };
  const actionRow = {
    innerText: '获取链接',
    innerHTML: '',
    closest: (s) => (s === 'tbody' ? actionTbody : null),
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('td')) return [{ innerText: '获取链接', getAttribute: () => null }];
      if (sel.includes('button')) return [getLinkBtn];
      return [];
    },
    getAttribute: () => null,
  };
  mainTbody = { querySelectorAll: () => [mainRow] };
  actionTbody = { querySelectorAll: () => [actionRow] };

  const c = load({
    Date,
    window: {
      __weiboSyncSubmission: {
        account: '硬核大脑',
        content: targetContent,
        submitted: true,
        startedAt: nowMs - 2000,
        previousUrls: [],
      },
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('columnheader')) {
          return [
            { innerText: '标题' },
            { innerText: '微博数量' },
            { innerText: '任务状态' },
            { innerText: '任务创建时间' },
            { innerText: '操作' },
          ];
        }
        if (sel === 'tbody') return [mainTbody, actionTbody];
        if (sel.includes('weibo-links-dialog')) return dialogOpen ? [hiddenModal, linksDialog] : [hiddenModal];
        return [mainRow, actionRow];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directRecoverPublishedWeiboUrl('硬核大脑', targetContent);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/888888/SPLIT4PLUS1');
  assert.equal(clickCount, 1);
});

test('directRecoverPublishedWeiboUrl 支持弹窗内表格制表符/状态干扰及 input 只读链接框', async () => {
  const targetContent = '#弹窗表格提取#测试';
  const nowMs = Date.now();
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  const timeStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  let dialogOpen = false;
  const getLinkBtn = {
    innerText: '获取链接',
    dispatchEvent() {},
    click() { dialogOpen = true; },
  };
  const linksDialog = {
    innerText: '1\t新浪热点\t发布成功\thttps://weibo.com/111222/SINA1\t复制链接\n2\t锐视频RAYVIDEO\t发布成功\thttps://weibo.com/333444/RAY2\t复制链接',
    querySelector: () => ({ click() { dialogOpen = false; } }),
    querySelectorAll: (sel) => (sel.includes('tr')
      ? [{
          innerText: '锐视频RAYVIDEO\t发布成功',
          querySelector: (q) => (q.includes('input') ? { value: 'https://weibo.com/333444/RAY2', getAttribute: () => null } : null),
          querySelectorAll: () => [{ innerText: '2' }, { innerText: '锐视频RAYVIDEO' }, { innerText: '发布成功' }],
        }]
      : []),
  };
  const row = {
    innerText: `${targetContent} 2 发布成功 ${timeStr} 获取链接`,
    innerHTML: '',
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('td')) {
        return [
          { innerText: targetContent, getAttribute: () => null },
          { innerText: '2', getAttribute: () => null },
          { innerText: '发布成功', getAttribute: () => null },
          { innerText: timeStr, getAttribute: () => null },
        ];
      }
      if (sel.includes('button')) return [getLinkBtn];
      return [];
    },
    getAttribute: () => null,
  };
  const c = load({
    Date,
    window: {
      __weiboSyncSubmission: {
        account: '锐视频RAYVIDEO',
        accounts: ['新浪热点', '锐视频RAYVIDEO'],
        content: targetContent,
        submitted: true,
        startedAt: nowMs - 2000,
        previousUrls: [],
      },
    },
    document: {
      body: {},
      querySelectorAll: (sel) => {
        if (sel.includes('columnheader')) return [{ innerText: '标题' }, { innerText: '操作' }];
        if (sel.includes('weibo-links-dialog')) return dialogOpen ? [linksDialog] : [];
        return [row];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directRecoverPublishedWeiboUrl('锐视频RAYVIDEO', targetContent);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/333444/RAY2');
});

test('directCopyPublishPageResult 在弹窗发布中超过40轮仍继续等待并支持确认弹窗与复制全部链接', async () => {
  let confirmed = false;
  let polls = 0;
  const visRect = () => ({ width: 200, height: 120 });
  const confirmBtn = {
    innerText: '确认发布',
    click() { confirmed = true; },
  };
  const copyBtn = {
    innerText: '复制全部链接',
    closest: () => null,
    dispatchEvent() {},
    click() {
      c.window.__clipCaptured = '锐视频RAYVIDEO: https://weibo.com/111/COPYA\nBOOM视频: https://weibo.com/222/COPYB';
    },
  };
  const dlg = {
    get innerText() {
      if (!confirmed) return '确认发布该微博？';
      polls++;
      return polls < 45 ? '正在发布，请稍候...' : '发布成功 复制全部链接';
    },
    getBoundingClientRect: visRect,
    querySelectorAll: (sel) => {
      if (!confirmed && sel.includes('button')) return [confirmBtn];
      return [];
    },
  };
  const c = load({
    navigator: {},
    document: {
      documentElement: { outerHTML: '<div>保存并发布 weibo_editor</div>' },
      body: { innerHTML: '<div>保存并发布 weibo_editor post_footer_btn</div>' },
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes('n-dialog') && !sel.includes('button') && !sel.includes('link')) return [dlg];
        if (confirmed && polls >= 45 && sel.includes('button')) return [copyBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directCopyPublishPageResult();
  assert.equal(confirmed, true);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/111/COPYA');
  assert.equal(res.postEntries.length, 2);
});

test('directPostToWeiboPlatform 开启 scatterPublish 时点击发布后直接返回散列已提交，不等待回执链接', async () => {
  const vis = () => ({ width: 100, height: 24 });
  const acctChecked = { '新浪热点': false };
  const box = {
    innerText: '新浪热点',
    textContent: '新浪热点',
    classList: { contains: () => acctChecked['新浪热点'] },
    getAttribute: () => String(acctChecked['新浪热点']),
    closest() { return this; },
    querySelector: () => ({ checked: acctChecked['新浪热点'] }),
    scrollIntoView() {},
    click() { acctChecked['新浪热点'] = !acctChecked['新浪热点']; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  let modeClicked = false;
  let scatterClicked = false;
  const scatterRadio = {
    innerText: '散列发布',
    classList: { contains: () => modeClicked },
    getAttribute: () => String(modeClicked),
    closest: () => null,
    querySelector: () => null,
    click() { modeClicked = true; },
  };
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() { scatterClicked = true; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [box];
        if (sel.includes('.n-radio')) return [scatterRadio];
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '新浪热点', content: '散列测试正文', scatterPublish: true }, false);
  assert.equal(modeClicked, true);
  assert.equal(scatterClicked, true);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.submitted, true);
  assert.equal(res.scatterPublish, true);
  assert.equal(res.skipLinkExtraction, true);
  assert.equal(res.postUrl, '');
});

test('directPostToWeiboPlatform 检测到隐藏/残留非目标已选账号时阻断提交且不点击发布', async () => {
  const vis = () => ({ width: 100, height: 24 });
  const zero = () => ({ width: 0, height: 0 });
  let targetChecked = false;
  let publishClicked = false;
  const targetBox = {
    innerText: '苹果君',
    textContent: '苹果君',
    classList: { contains: (cls) => cls === 'account_selector_checkbox' || (cls === 'n-checkbox--checked' && targetChecked) },
    getAttribute: (k) => (k === 'aria-checked' ? String(targetChecked) : null),
    closest() { return this; },
    querySelector: (sel) => (sel.includes('label') ? { innerText: '苹果君' } : { checked: targetChecked }),
    scrollIntoView() {},
    click() { targetChecked = !targetChecked; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const residualBox = {
    innerText: '新浪热点\n已绑定',
    textContent: '新浪热点\n已绑定',
    classList: { contains: (cls) => cls === 'account_selector_checkbox' || cls === 'n-checkbox--checked' },
    getAttribute: (k) => (k === 'aria-checked' ? 'true' : null),
    closest() { return this; },
    querySelector: (sel) => (sel.includes('label') ? { innerText: '新浪热点\n已绑定' } : { checked: true }),
    scrollIntoView() {},
    click() {},
    getBoundingClientRect: zero,
    getClientRects: () => [],
  };
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() { publishClicked = true; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: (node) => (node === residualBox
        ? { display: 'none', visibility: 'hidden', opacity: '0' }
        : { display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox--checked') || sel.includes('aria-checked="true"')) return [residualBox, ...(targetChecked ? [targetBox] : [])];
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [targetBox, residualBox];
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '苹果君', content: '防残留串号测试' }, false);
  assert.equal(publishClicked, false);
  assert.equal(res.ok, false);
  assert.equal(res.submitted, false);
  assert.match(res.error, /残留已选账号.*新浪热点/);
});

test('directExtractDocTasks 存在配图列时跳过链接列右侧备注列与非图片相对路径', () => {
  const c = load({
    window: {
      SpreadsheetApp: spreadsheet([
        ['时间', '账号', '文案', '配图', '链接', '相关说明'],
        ['14:03', '硬核大脑', '第6行测试正文', '', '', '素材包 https://drive.docs.qq.com/0123456789abcdef/pack'],
      ]),
    },
  });
  const res = c.directExtractDocTasks('', '', '', false, false);
  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 1);
  assert.deepEqual([...res.tasks[0].imgUrls], []);
});

test('散列发布遇到嵌套确认弹窗时同一确认按钮仅点击一次，不触发二次提交', async () => {
  let scatterModalOpen = false;
  let publishClickCount = 0;
  let confirmClickCount = 0;
  const makeClassList = (names = []) => ({
    contains: (name) => names.includes(name),
    add() {},
    remove() {},
  });
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post' },
      HTMLTextAreaElement: class { focus() {} dispatchEvent() {} },
    },
  });
  const textarea = { tagName: 'TEXTAREA', value: '', focus() {}, dispatchEvent() {} };
  const scatterRadio = {
    innerText: '散列发布',
    classList: makeClassList(['n-radio']),
    getAttribute: () => null,
    closest: () => null,
    querySelector: () => null,
    click() {},
    getBoundingClientRect: () => ({ width: 80, height: 28 }),
    offsetParent: {},
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: makeClassList(['n-button']),
    getAttribute: () => null,
    scrollIntoView() {},
    click() {
      publishClickCount += 1;
      scatterModalOpen = true;
    },
    getBoundingClientRect: () => ({ width: 100, height: 32 }),
    offsetParent: {},
  };
  const confirmBtn = {
    innerText: '确认',
    disabled: false,
    classList: makeClassList(['n-button']),
    getAttribute: () => null,
    click() {
      confirmClickCount += 1;
    },
    getBoundingClientRect: () => ({ width: 64, height: 28 }),
    offsetParent: {},
  };
  const innerDialogAction = {
    innerText: '取消 确认',
    classList: makeClassList(['n-dialog__action']),
    contains: (el) => el === confirmBtn,
    querySelectorAll: (sel) => (String(sel).includes('button') ? [confirmBtn] : []),
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    offsetParent: {},
  };
  const outerDialog = {
    innerText: '提示 确认按散列发布提交这6条吗？ 取消 确认',
    classList: makeClassList(['n-dialog']),
    contains: (el) => el === innerDialogAction || el === confirmBtn,
    querySelectorAll: (sel) => (String(sel).includes('button') ? [confirmBtn] : []),
    getBoundingClientRect: () => ({ width: 420, height: 180 }),
    offsetParent: {},
  };

  c.document = {
    querySelector: (sel) => (String(sel).includes('textarea') ? textarea : null),
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('.n-radio')) return [scatterRadio];
      if (s.includes('.n-dialog') && scatterModalOpen) return [outerDialog, innerDialogAction];
      if (s.includes('button') || s.includes('n-button')) return [publishBtn];
      return [];
    },
    getElementById: () => null,
    createElement: () => ({ style: {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    body: { innerText: '', innerHTML: '', appendChild() {} },
  };

  const res = await c.directPostToWeiboPlatform(
    { content: '散列防重测试文案', scatterPublish: true },
    false
  );
  assert.equal(res.ok, true);
  assert.equal(res.scatterPublish, true);
  assert.equal(publishClickCount, 1);
  assert.equal(confirmClickCount, 1);
});

test('散列发布不得误点 .n-dialog.craw 内层子节点，且同一弹窗按钮重建与文案变化时不二次点击', async () => {
  let scatterModalOpen = false;
  let confirmClicks = 0;
  let crawConfirmClicks = 0;
  let modalRenderVersion = 0;
  const makeClassList = (names = []) => ({
    contains: (name) => names.includes(name),
    add() {},
    remove() {},
  });
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post' },
      HTMLTextAreaElement: class { focus() {} dispatchEvent() {} },
    },
  });
  const textarea = { tagName: 'TEXTAREA', value: '', focus() {}, dispatchEvent() {} };
  const scatterRadio = {
    innerText: '散列发布',
    classList: makeClassList(['n-radio']),
    getAttribute: () => null,
    closest: () => null,
    querySelector: () => null,
    click() {},
    getBoundingClientRect: () => ({ width: 80, height: 28 }),
    offsetParent: {},
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: makeClassList(['n-button']),
    getAttribute: () => null,
    scrollIntoView() {},
    click() {
      scatterModalOpen = true;
    },
    getBoundingClientRect: () => ({ width: 100, height: 32 }),
    offsetParent: {},
  };
  const crawConfirmBtn = {
    innerText: '确定',
    disabled: false,
    classList: makeClassList(['n-button']),
    getAttribute: () => null,
    click() {
      crawConfirmClicks += 1;
    },
    getBoundingClientRect: () => ({ width: 64, height: 28 }),
    offsetParent: {},
  };
  const crawAction = {
    innerText: '取消 确定',
    classList: makeClassList(['n-dialog__action']),
    closest: (sel) => (String(sel).includes('.craw') ? crawDlg : null),
    contains: (el) => el === crawConfirmBtn,
    querySelectorAll: (sel) => (String(sel).includes('button') ? [crawConfirmBtn] : []),
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    offsetParent: {},
  };
  const crawDlg = {
    innerText: '抓取微博 取消 确定',
    classList: makeClassList(['n-dialog', 'craw']),
    closest: (sel) => (String(sel).includes('.craw') ? crawDlg : null),
    contains: (el) => el === crawAction || el === crawConfirmBtn,
    querySelector: () => null,
    querySelectorAll: (sel) => (String(sel).includes('button') ? [crawConfirmBtn] : []),
    getBoundingClientRect: () => ({ width: 420, height: 180 }),
    offsetParent: {},
  };
  const makeFreshConfirmBtn = () => ({
    innerText: '确 认',
    disabled: false,
    classList: makeClassList(['n-button']),
    getAttribute: () => null,
    click() {
      confirmClicks += 1;
      modalRenderVersion += 1;
    },
    getBoundingClientRect: () => ({ width: 64, height: 28 }),
    offsetParent: {},
  });
  const confirmDialog = {
    get innerText() {
      return `提示 确认按散列发布提交吗？(${modalRenderVersion}s) 取消 确 认`;
    },
    classList: makeClassList(['n-dialog']),
    closest: () => null,
    contains: () => false,
    // 每次轮询模拟 Vue 重建了全新的按钮 DOM 实例
    querySelectorAll: (sel) => (String(sel).includes('button') ? [makeFreshConfirmBtn()] : []),
    getBoundingClientRect: () => ({ width: 420, height: 180 }),
    offsetParent: {},
  };

  c.document = {
    querySelector: (sel) => {
      const s = String(sel);
      if (s.includes('textarea')) return textarea;
      if (s === '.n-dialog.craw') return crawDlg;
      return null;
    },
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes('.n-radio')) return [scatterRadio];
      if (s.includes('.n-dialog') && scatterModalOpen) return [crawDlg, crawAction, confirmDialog];
      if (s.includes('button') || s.includes('n-button')) return [publishBtn];
      return [];
    },
    getElementById: () => null,
    createElement: () => ({ style: {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    body: { innerText: '', innerHTML: '', appendChild() {} },
  };

  const res = await c.directPostToWeiboPlatform(
    { content: '散列防泄漏与防重绘测试文案', scatterPublish: true },
    false
  );
  assert.equal(res.ok, true);
  assert.equal(crawConfirmClicks, 0);
  assert.equal(confirmClicks, 1);
});

test('超过60字确认弹窗跨 directCopyPublishPageResult 交接时签名一致，不重复点击', async () => {
  let confirmClicks = 0;
  const longModalText = '这是一段超过六十个字符的微博发稿中台二次风险确认提示文案用于验证跨函数交接时前后签名截断长度完全一致绝不会因为截断差异导致重复点击确认提交按钮 取消 确认发布';
  const expectedSig = `${longModalText.replace(/\s+/g, ' ').trim().slice(0, 80)}::确认发布`;
  const confirmBtn = {
    innerText: '确认发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    click() {
      confirmClicks += 1;
    },
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
  };
  const dlg = {
    innerText: longModalText,
    classList: { contains: () => false },
    closest: () => null,
    contains: (el) => el === confirmBtn,
    querySelectorAll: (sel) => (String(sel).includes('button') ? [confirmBtn] : []),
    getBoundingClientRect: () => ({ width: 420, height: 180 }),
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post' },
      __weiboSyncSubmission: { clickedConfirmSigs: [expectedSig], previousUrls: [] },
      __clipCaptured: '',
    },
  });
  c.document = {
    querySelector: () => null,
    querySelectorAll: (sel) => (String(sel).includes('.n-dialog') ? [dlg] : []),
    addEventListener() {},
    removeEventListener() {},
    body: { innerText: '', innerHTML: '' },
  };
  const res = await c.directCopyPublishPageResult();
  assert.equal(res.ok, false);
  assert.equal(confirmClicks, 0);
});

test('directPostToWeiboPlatform 遇到敏感词风险等级确认弹窗（点击【确认】继续发送）时自动点击一次确认并取回链接', async () => {
  let confirmClicks = 0;
  let cancelClicks = 0;
  let confirmed = false;
  const vis = () => ({ width: 100, height: 24 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const modeRadio = {
    innerText: '立即发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  const acctBox = {
    innerText: '新浪军事',
    textContent: '新浪军事',
    classList: { contains: () => false },
    getAttribute: () => 'false',
    closest: () => null,
    querySelector: () => ({ checked: true }),
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const cancelBtn = {
    innerText: '取消',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    click() { cancelClicks += 1; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const confirmBtn = {
    innerText: '确认',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    click() {
      confirmClicks += 1;
      confirmed = true;
    },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const riskModal = {
    innerText: '提示 风险等级：高；敏感词：高质量发展/新质生产力； 点击【确认】继续发送，点击【取消】返回修改 取消 确认',
    classList: { contains: () => false },
    closest: () => null,
    contains: (el) => el === cancelBtn || el === confirmBtn,
    querySelectorAll: (sel) => (sel.includes('button') ? [cancelBtn, confirmBtn] : []),
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('.publish_model') && sel.includes('n-dialog')) {
          return confirmed ? [] : [riskModal];
        }
        if (sel.includes('.publish_model_item') || sel.includes('.weibo-link-item')) {
          return confirmed ? [{
            querySelector: (s) => (s.includes('nickname') ? { innerText: '新浪军事' } : { href: 'https://weibo.com/1496814565/RISK01' }),
          }] : [];
        }
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '新浪军事', content: '高质量发展与新质生产力相关正文' }, false);
  assert.equal(confirmClicks, 1);
  assert.equal(cancelClicks, 0);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/1496814565/RISK01');
});

test('directPostToWeiboPlatform 遇到纯拦截失败弹窗（无继续发送选项或禁止继续）时绝不误点确定', async () => {
  let okClicks = 0;
  const vis = () => ({ width: 100, height: 24 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const modeRadio = {
    innerText: '立即发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  const acctBox = {
    innerText: '新浪军事',
    textContent: '新浪军事',
    classList: { contains: () => false },
    getAttribute: () => 'false',
    closest: () => null,
    querySelector: () => ({ checked: true }),
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const okBtn = {
    innerText: '确定',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    click() { okClicks += 1; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const blockModal = {
    innerText: '发布失败：内容包含违规敏感词，已拦截无法继续发送 确定',
    classList: { contains: () => false },
    closest: () => null,
    contains: (el) => el === okBtn,
    querySelectorAll: (sel) => (sel.includes('button') ? [okBtn] : []),
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('.publish_model') && sel.includes('n-dialog')) return [blockModal];
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '新浪军事', content: '违规拦截测试正文' }, false);
  assert.equal(okClicks, 0);
  assert.equal(res.ok, false);
});

test('散列发布遇到敏感词风险等级确认弹窗（点击【确认】继续发送）时自动点击一次确认并完成提交', async () => {
  let confirmClicks = 0;
  let confirmed = false;
  const vis = () => ({ width: 100, height: 24 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const modeRadio = {
    innerText: '散列发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  const acctBox = {
    innerText: '新浪军事',
    textContent: '新浪军事',
    classList: { contains: () => false },
    getAttribute: () => 'false',
    closest: () => null,
    querySelector: () => ({ checked: true }),
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const confirmBtn = {
    innerText: '确认',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    click() {
      confirmClicks += 1;
      confirmed = true;
    },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const riskModal = {
    innerText: '提示 风险等级：高；敏感词：高质量发展/新质生产力； 点击【确认】继续发送，点击【取消】返回修改 取消 确认',
    classList: { contains: () => false },
    closest: () => null,
    contains: (el) => el === confirmBtn,
    querySelectorAll: (sel) => (sel.includes('button') ? [confirmBtn] : []),
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('.n-dialog') && !sel.includes('.publish_model')) {
          return confirmed ? [] : [riskModal];
        }
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '新浪军事', content: '散列风险确认正文', scatterPublish: true }, false);
  assert.equal(confirmClicks, 1);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.scatterPublish, true);
});

test('directCopyPublishPageResult 遇到敏感词风险确认弹窗（点击【确认】继续发送）时点击一次确认并提取后续链接', async () => {
  let confirmClicks = 0;
  let confirmed = false;
  const vis = () => ({ width: 100, height: 24 });
  const confirmBtn = {
    innerText: '确认',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    click() {
      confirmClicks += 1;
      confirmed = true;
    },
    getBoundingClientRect: vis,
  };
  const riskDlg = {
    innerText: '提示 风险等级：高；敏感词：高质量发展/新质生产力； 点击【确认】继续发送，点击【取消】返回修改 取消 确认',
    classList: { contains: () => false },
    closest: () => null,
    contains: (el) => el === confirmBtn,
    querySelectorAll: (sel) => (String(sel).includes('button') ? [confirmBtn] : []),
    getBoundingClientRect: vis,
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post' },
      __weiboSyncSubmission: { clickedConfirmSigs: [], previousUrls: [] },
      __clipCaptured: '',
    },
  });
  c.document = {
    querySelector: (sel) => (confirmed && String(sel) === '.publish_model' ? {} : null),
    querySelectorAll: (sel) => {
      if (confirmed && String(sel).includes('.publish_model_link')) {
        return [{
          closest: (s) => (String(s).includes('.publish_model') ? {} : null),
          getAttribute: (attr) => (attr === 'href' ? 'https://weibo.com/1496814565/COPYRISK01' : null),
          textContent: 'https://weibo.com/1496814565/COPYRISK01',
        }];
      }
      if (confirmed && String(sel).includes('.publish_model_item')) {
        return [{
          querySelector: (s) => (String(s).includes('nickname') ? { innerText: '新浪军事' } : { href: 'https://weibo.com/1496814565/COPYRISK01', getAttribute: () => 'https://weibo.com/1496814565/COPYRISK01', textContent: 'https://weibo.com/1496814565/COPYRISK01' }),
        }];
      }
      if (!confirmed && String(sel).includes('.n-dialog')) return [riskDlg];
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
    body: { innerText: '', innerHTML: '' },
  };

  const res = await c.directCopyPublishPageResult();
  assert.equal(confirmClicks, 1);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/1496814565/COPYRISK01');
});

test('directPostToWeiboPlatform 后台定时器节流时按真实耗时上限及时退出轮询并记录阶段标记，避免拖到120秒硬超时', async () => {
  let fakeMs = 0;
  const vis = () => ({ width: 100, height: 24 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const modeRadio = {
    innerText: '立即发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  const acctBox = {
    innerText: '新浪军事',
    textContent: '新浪军事',
    classList: { contains: () => false },
    getAttribute: () => 'false',
    closest: () => null,
    querySelector: () => ({ checked: true }),
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const c = load({
    performance: { now: () => fakeMs },
    setTimeout: (fn) => {
      fakeMs += 1000;
      fn();
      return 0;
    },
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });

  const res = await c.directPostToWeiboPlatform({ account: '新浪军事', content: '后台节流耗时上限测试', __submitToken: 'tok_throttle_1' }, false);
  assert.equal(res.ok, false);
  assert.equal(res.submitted, true);
  assert.ok(fakeMs < 60000, `应在60秒内安全退出而非拖满70-120秒: fakeMs=${fakeMs}`);
  assert.equal(c.window.__weiboSyncPostStage.stage, 'poll_result');
  assert.equal(c.window.__weiboSyncPostStage.submitToken, 'tok_throttle_1');
});

test('directCopyPublishPageResult 生成带括号昵称的 baseNormNick，并在后台节流时按 performance.now() 安全退出', async () => {
  const vis = () => ({ width: 100, height: 24 });
  const itemNode = {
    querySelector: (s) => (String(s).includes('nickname')
      ? { innerText: '新浪军事（军事）' }
      : { href: 'https://weibo.com/1496814565/PAREN01', getAttribute: () => 'https://weibo.com/1496814565/PAREN01', textContent: 'https://weibo.com/1496814565/PAREN01' }),
  };
  const c1 = load({
    window: { location: { href: 'https://ai-publish-platform.weibo.com/#/post' }, __weiboSyncSubmission: { previousUrls: [] }, __clipCaptured: '' },
    document: {
      documentElement: { outerHTML: '<div class="publish_model"><div class="publish_model_item"><div class="publish_model_link">https://weibo.com/1496814565/PAREN01</div></div></div>' },
      querySelector: () => null,
      querySelectorAll: (sel) => (String(sel).includes('.publish_model_item') ? [itemNode] : []),
      addEventListener() {},
      removeEventListener() {},
      body: { innerText: '', innerHTML: '' },
    },
  });
  const okRes = await c1.directCopyPublishPageResult();
  assert.equal(okRes.ok, true);
  assert.equal(okRes.postEntries[0].baseNormNick, '新浪军事');

  let fakeMs = 0;
  const c2 = load({
    performance: { now: () => fakeMs },
    setTimeout: (fn) => { fakeMs += 1000; fn(); return 0; },
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      __weiboSyncSubmission: { previousUrls: [] },
      __clipCaptured: '',
    },
    document: {
      documentElement: { outerHTML: '<div></div>' },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      body: { innerText: '', innerHTML: '' },
    },
  });
  const timeoutRes = await c2.directCopyPublishPageResult();
  assert.equal(timeoutRes.ok, false);
  assert.ok(fakeMs <= 31000, `directCopyPublishPageResult 应在 28-30 秒耗时上限内退出，实际 fakeMs=${fakeMs}`);
});

test('directRecoverPublishedWeiboUrl 在后台节流时按 performance.now() 上限退出，不拖满45秒超时', async () => {
  let fakeMs = 0;
  const c = load({
    performance: { now: () => fakeMs },
    setTimeout: (fn) => { fakeMs += 2500; fn(); return 0; },
    fetch: async () => ({ headers: { get: () => null } }),
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/wb-list', origin: 'https://ai-publish-platform.weibo.com' },
      __weiboSyncSubmission: { account: '新浪军事', content: '列表耗时上限测试', startedAt: 1000, submitted: true, previousUrls: [] },
      __clipCaptured: '',
    },
    document: {
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      body: { innerText: '', innerHTML: '' },
    },
  });
  const res = await c.directRecoverPublishedWeiboUrl('新浪军事', '列表耗时上限测试');
  assert.equal(res.ok, false);
  assert.ok(fakeMs <= 31000, `directRecoverPublishedWeiboUrl 应在 28-30 秒耗时上限内退出，实际 fakeMs=${fakeMs}`);
});

test('directPostToWeiboPlatform 等待期间检测到取消标记时立即安全退出，且总耗时超95秒时退出结果轮询', async () => {
  const cCancel = load({
    setTimeout: (fn) => {
      cCancel.window.__weiboSyncCancelledJobs = { job_stop_wait: true };
      fn();
      return 0;
    },
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      __weiboSyncCancelledJobs: {},
    },
    document: {
      body: { innerText: '', innerHTML: '' },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  });
  const cancelRes = await cCancel.directPostToWeiboPlatform({ account: '新浪军事', content: '取消测试', __syncJobId: 'job_stop_wait' }, false);
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.submitted, false);
  assert.match(cancelRes.error, /已停止/);

  let fakeMs = 0;
  const vis = () => ({ width: 100, height: 24 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  const modeRadio = {
    innerText: '立即发布',
    classList: { contains: (cls) => cls === 'n-radio--checked' },
    getAttribute: () => 'true',
    closest: () => null,
    querySelector: () => null,
  };
  const acctBox = {
    innerText: '新浪军事',
    textContent: '新浪军事',
    classList: { contains: () => false },
    getAttribute: () => 'false',
    closest: () => null,
    querySelector: () => ({ checked: true }),
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: () => null,
    scrollIntoView() {},
    click() { fakeMs = 96000; },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
  };
  const cCap = load({
    performance: { now: () => fakeMs },
    setTimeout: (fn) => { fakeMs += 1000; fn(); return 0; },
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
    },
    document: {
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const capRes = await cCap.directPostToWeiboPlatform({ account: '新浪军事', content: '总耗时上限测试' }, false);
  assert.equal(capRes.ok, false);
  assert.equal(capRes.submitted, true);
  assert.equal(fakeMs, 110000, '总耗时超过110秒时应在结果轮询达到总耗时上限后立即退出');
});

test('directPostToWeiboPlatform 支持唯一英文后缀兜底（时刻→时刻TIMEVIDEO、对焦→对焦Focus），且拒绝歧义前缀（新浪）', async () => {
  const vis = () => ({ width: 100, height: 24 });
  const makeBox = (label) => {
    let checked = false;
    const box = {
      innerText: label,
      textContent: label,
      classList: { contains: (cls) => cls === 'n-checkbox--checked' && checked },
      getAttribute: (attr) => (attr === 'aria-checked' ? String(checked) : null),
      closest: () => null,
      querySelector: (sel) => (sel.includes('label') ? { innerText: label, textContent: label } : { checked }),
      scrollIntoView() {},
      dispatchEvent() {},
      click() { checked = !checked; },
      getBoundingClientRect: vis,
      getClientRects: () => [vis()],
      isChecked: () => checked,
    };
    return box;
  };
  const runCase = async (targetAccount, labels, linkAccount) => {
    const boxes = labels.map(makeBox);
    let published = false;
    const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
    const modeRadio = {
      innerText: '立即发布',
      classList: { contains: (cls) => cls === 'n-radio--checked' },
      getAttribute: () => 'true',
      closest: () => null,
      querySelector: () => null,
    };
    const publishBtn = {
      innerText: '保存并发布',
      disabled: false,
      classList: { contains: () => false },
      getAttribute: () => null,
      closest: () => null,
      scrollIntoView() {},
      click() { published = true; },
      getBoundingClientRect: vis,
      getClientRects: () => [vis()],
    };
    const c = load({
      window: {
        location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
        HTMLTextAreaElement: { prototype: {} },
        HTMLInputElement: { prototype: {} },
      },
      document: {
        body: { innerText: '', innerHTML: '', appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ style: {}, remove() {} }),
        querySelector: (sel) => {
          if (sel.includes('textarea')) return textarea;
          if (published && sel === '.publish_model') return {};
          return null;
        },
        querySelectorAll: (sel) => {
          if (sel.includes('.n-checkbox--checked') || sel.includes('aria-checked="true"')) return boxes.filter((b) => b.isChecked());
          if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return boxes;
          if (sel.includes('.n-radio')) return [modeRadio];
          if (published && sel.includes('.publish_model_item')) {
            return [{
              querySelector: (s) => (s.includes('nickname')
                ? { innerText: linkAccount }
                : { href: 'https://weibo.com/1496814565/SUFFIX01', getAttribute: () => 'https://weibo.com/1496814565/SUFFIX01', textContent: 'https://weibo.com/1496814565/SUFFIX01' }),
            }];
          }
          if (sel.includes('button')) return [publishBtn];
          return [];
        },
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const res = await c.directPostToWeiboPlatform({ account: targetAccount, content: '英文后缀兜底测试正文' }, false);
    return { res, boxes };
  };

  const r1 = await runCase('时刻', ['新浪热点', '时刻TIMEVIDEO', '对焦Focus'], '时刻TIMEVIDEO');
  assert.equal(r1.res.ok, true, r1.res.error);
  assert.equal(r1.res.postUrl, 'https://weibo.com/1496814565/SUFFIX01');
  assert.equal(r1.boxes[1].isChecked(), true);

  const r2 = await runCase('对焦', ['新浪热点', '时刻TIMEVIDEO', '对焦Focus'], '对焦Focus');
  assert.equal(r2.res.ok, true, r2.res.error);
  assert.equal(r2.res.postUrl, 'https://weibo.com/1496814565/SUFFIX01');
  assert.equal(r2.boxes[2].isChecked(), true);

  const r3 = await runCase('新浪', ['新浪热点', '新浪AI'], '新浪AI');
  assert.equal(r3.res.ok, false);
  assert.equal(r3.res.submitted, false);
  assert.match(String(r3.res.error || ''), /未在发稿中台各分类下找到目标账号 \[新浪\]/);
});

test('directCopyPublishPageResult 忽略隐藏的 n-base-loading 节点，停留在编辑页时第6轮即早退而非卡满35秒', async () => {
  const hiddenLoading = {
    className: 'n-base-loading',
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  let fakeMs = 0;
  const c = load({
    navigator: {},
    performance: { now: () => fakeMs },
    setTimeout: (fn, ms) => { fakeMs += Number(ms) || 0; fn(); return 1; },
    document: {
      documentElement: { outerHTML: '<div>保存并发布 weibo_editor post_footer_btn</div>' },
      body: { innerHTML: '<div>保存并发布 weibo_editor post_footer_btn</div>' },
      querySelector: (sel) => (sel.includes('n-base-loading') ? hiddenLoading : null),
      querySelectorAll: (sel) => (sel.includes('n-base-loading') ? [hiddenLoading] : []),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directCopyPublishPageResult();
  assert.equal(res.ok, false);
  assert.match(String(res.error || ''), /停在编辑页/);
  assert.ok(fakeMs < 6000, `隐藏 loading 不应拖慢早退，实际 fakeMs=${fakeMs}`);
});

test('directPostToWeiboPlatform 捕获回执链接后在关闭结果弹窗前即持久化 __weiboSyncLastResult', async () => {
  const vis = () => ({ width: 100, height: 24 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis };
  let published = false;
  let storedBeforeClose = '';
  const storageMap = new Map();
  const mockStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };
  const closeBtn = {
    classList: { contains: (cls) => cls === 'n-dialog__close' },
    innerText: '关闭',
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    click() {
      storedBeforeClose = storageMap.get('__weiboSyncLastResult') || '';
    },
  };
  const resultModal = {
    className: 'n-dialog publish_model',
    innerText: '发布成功 复制链接',
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    querySelectorAll: (sel) => (sel.includes('n-dialog__close') ? [closeBtn] : []),
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    getAttribute: () => null,
    click() { published = true; },
  };
  const modeRadio = {
    innerText: '普通发博',
    classList: { contains: () => true },
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    click() {},
  };
  let checked = false;
  const acctBox = {
    innerText: '对焦Focus',
    classList: { contains: (cls) => cls === 'account_selector_checkbox' || (checked && cls === 'n-checkbox--checked') },
    getAttribute: (k) => (k === 'aria-checked' ? String(checked) : null),
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    scrollIntoView() {},
    closest: () => acctBox,
    querySelector: (s) => (s.includes('label') ? { innerText: '对焦Focus', getBoundingClientRect: vis, getClientRects: () => [vis()] } : { checked }),
    dispatchEvent() {},
    click() { checked = !checked; },
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
      dispatchEvent() {},
    },
    sessionStorage: mockStorage,
    localStorage: mockStorage,
    document: {
      title: '发博 - 微博内容运营平台',
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : (published && sel === '.publish_model' ? resultModal : null)),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox--checked') || sel.includes('aria-checked="true"')) return checked ? [acctBox] : [];
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [modeRadio];
        if (published && sel.includes('.publish_model_item')) {
          return [{
            querySelector: (s) => (s.includes('nickname')
              ? { innerText: '对焦Focus' }
              : { href: 'https://weibo.com/7007048546/5381506060780487', getAttribute: () => 'https://weibo.com/7007048546/5381506060780487', textContent: 'https://weibo.com/7007048546/5381506060780487' }),
          }];
        }
        if (published && sel.includes('.n-dialog') && !sel.includes('button') && !sel.includes('a[href]')) return [resultModal];
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directPostToWeiboPlatform({ account: '对焦Focus', content: '持久化回执测试', __submitToken: 'tok_persist_1' }, false);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.postUrl, 'https://weibo.com/7007048546/5381506060780487');
  assert.ok(storedBeforeClose, '关闭弹窗前应已持久化 __weiboSyncLastResult');
  const parsed = JSON.parse(storedBeforeClose);
  assert.equal(parsed.submitToken, 'tok_persist_1');
  assert.equal(parsed.postUrl, 'https://weibo.com/7007048546/5381506060780487');
});

test('散列发布遇到延迟弹出的 AI 敏感词风险确认弹窗（按钮 loading 超过 2.1s 后弹出）时，继续等待并自动点确认', async () => {
  const vis = () => ({ width: 100, height: 24 });
  const textarea = { value: '', focus() {}, dispatchEvent() {}, getBoundingClientRect: vis, getClientRects: () => [vis()] };
  let published = false;
  let pollTicks = 0;
  let confirmed = false;
  let loadingActive = false;
  const confirmBtn = {
    innerText: '确认',
    disabled: false,
    classList: { contains: () => false },
    getAttribute: () => null,
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    click() {
      confirmed = true;
      loadingActive = false;
    },
  };
  const aiRiskDialog = {
    className: 'n-dialog',
    innerText: '提示 风险等级：高；敏感词：抑郁/小习；AI判定：一号首长相关/负面情感；微博文案含有敏感词【小习】 点击【确认】继续发送，点击【取消】返回修改 取消 确认',
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    querySelectorAll: (sel) => (sel.includes('button') ? [confirmBtn] : []),
  };
  const publishBtn = {
    innerText: '保存并发布',
    disabled: false,
    classList: { contains: (cls) => loadingActive && cls === 'n-button--loading' },
    getAttribute: () => null,
    scrollIntoView() {},
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    click() {
      published = true;
      loadingActive = true;
    },
  };
  const scatterRadio = {
    innerText: '散列发布',
    classList: { contains: () => true },
    getAttribute: () => 'true',
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    click() {},
  };
  let checked = false;
  const acctBox = {
    innerText: '微资讯',
    classList: { contains: (cls) => cls === 'account_selector_checkbox' || (checked && cls === 'n-checkbox--checked') },
    getAttribute: (k) => (k === 'aria-checked' ? String(checked) : null),
    getBoundingClientRect: vis,
    getClientRects: () => [vis()],
    scrollIntoView() {},
    closest: () => acctBox,
    querySelector: (s) => (s.includes('label') ? { innerText: '微资讯', getBoundingClientRect: vis, getClientRects: () => [vis()] } : { checked }),
    dispatchEvent() {},
    click() { checked = !checked; },
  };
  const c = load({
    window: {
      location: { href: 'https://ai-publish-platform.weibo.com/#/post', hostname: 'ai-publish-platform.weibo.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
      dispatchEvent() {},
    },
    document: {
      title: '发博 - 微博内容运营平台',
      body: { innerText: '', innerHTML: '', appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, remove() {} }),
      querySelector: (sel) => (sel.includes('textarea') ? textarea : null),
      querySelectorAll: (sel) => {
        if (sel.includes('.n-checkbox--checked') || sel.includes('aria-checked="true"')) return checked ? [acctBox] : [];
        if (sel.includes('.n-checkbox__label') || sel.includes('.account_selector_checkbox')) return [acctBox];
        if (sel.includes('.n-radio')) return [scatterRadio];
        if (published && sel.includes('.n-dialog') && !sel.includes('button')) {
          pollTicks += 1;
          // 模拟前 8 轮还在跑 AI 风险检测接口（>2.1s），第 9 轮才弹出敏感词确认框
          if (pollTicks >= 9 && !confirmed) return [aiRiskDialog];
          return [];
        }
        if (sel.includes('n-button--loading')) return loadingActive ? [publishBtn] : [];
        if (sel.includes('button')) return [publishBtn];
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const res = await c.directPostToWeiboPlatform({ account: '微资讯', content: '延迟AI风险弹窗散列测试', scatterPublish: true }, false);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.scatterPublish, true);
  assert.equal(confirmed, true, '延迟弹出的 AI 敏感词确认弹窗应被自动点击确认');
});










