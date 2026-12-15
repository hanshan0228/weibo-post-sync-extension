const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const swSource = fs.readFileSync(path.join(__dirname, '../background/service_worker.js'), 'utf8');
const receiptStoreSource = fs.readFileSync(path.join(__dirname, '../background/core/receipt_store.js'), 'utf8');

function createEvent() {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    removeListener(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    emit(...args) { listeners.forEach((fn) => fn(...args)); },
  };
}

function createSwHarness(initialStorage = {}, extraCtx = {}) {
  const store = { ...initialStorage };
  const detachedTabs = [];
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          if (!keys) return { ...store };
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) {
            if (k in store) out[k] = store[k];
          }
          return out;
        },
        set: async (patch) => { Object.assign(store, patch); },
        remove: async (keys) => {
          for (const k of (Array.isArray(keys) ? keys : [keys])) delete store[k];
        },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    runtime: {
      onInstalled: createEvent(),
      onStartup: createEvent(),
      onMessage: createEvent(),
      sendMessage: async () => ({}),
      getURL: (p) => `chrome-extension://test/${p}`,
    },
    alarms: {
      get: (_name, cb) => cb && cb({}),
      onAlarm: createEvent(),
      create: async () => {},
      clear: async () => {},
    },
    tabs: {
      onUpdated: createEvent(),
      onRemoved: createEvent(),
      onReplaced: createEvent(),
      query: async () => [],
      get: async (id) => ({ id, url: 'https://docs.qq.com/sheet/MOCK?tab=s1', status: 'complete', active: false }),
      create: async ({ url }) => ({ id: 99, url, status: 'complete', active: false }),
      update: async (id, patch) => ({ id, ...patch, status: 'complete' }),
      reload: async () => {},
      remove: async () => {},
    },
    windows: {
      onRemoved: createEvent(),
      update: async () => ({}),
      remove: async () => {},
    },
    scripting: {
      executeScript: async () => [{ result: null }],
    },
    debugger: {
      onDetach: createEvent(),
      attach: async () => {},
      detach: async (target) => { detachedTabs.push(target.tabId); },
      sendCommand: async () => ({}),
    },
  };
  const ctx = {
    console,
    URL,
    Uint8Array,
    crypto: { randomUUID: () => 'uuid-mock' },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    performance: { now: () => Date.now() },
    chrome,
    ...extraCtx,
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(receiptStoreSource, ctx);
  vm.runInContext(swSource, ctx);
  return { ctx, store, chrome, detachedTabs };
}

test('isVerifiedWeiboPostUrl 拒绝主页与导航路径(/profile /fans /follow /home /u/)，接受合法博文链接', () => {
  const { ctx } = createSwHarness();
  assert.equal(ctx.isVerifiedWeiboPostUrl('https://weibo.com/12345678/Q1a2B3c4D'), true);
  assert.equal(ctx.isVerifiedWeiboPostUrl('https://weibo.com/detail/5001234567890'), true);
  assert.equal(ctx.isVerifiedWeiboPostUrl('https://m.weibo.cn/status/5001234567890'), true);
  assert.equal(ctx.isVerifiedWeiboPostUrl('https://t.cn/A6AbCdEf'), true);

  for (const bad of [
    'https://weibo.com/12345678/profile',
    'https://weibo.com/12345678/fans',
    'https://weibo.com/12345678/follow',
    'https://weibo.com/12345678/home',
    'https://weibo.com/12345678/about',
    'https://weibo.com/u/12345678',
    'https://weibo.com/home',
  ]) {
    assert.equal(ctx.isVerifiedWeiboPostUrl(bad), false, `should reject ${bad}`);
  }
});

test('腾讯文档写前守卫：单元格含非预期纯文本URL时即使超链接命中预期也必须阻断覆盖', async () => {
  let writes = 0;
  const rows = [
    ['账号', '正文', '微博链接'],
    [
      '账号甲',
      '正文甲',
      {
        text: 'https://weibo.com/99999/OTHER\nhttps://weibo.com/10001/A1',
        getCellHyperlinksInfo: () => ({
          hyperlinksInfo: [{ hyperlink: { url: 'https://weibo.com/10001/A1' } }],
        }),
      },
    ],
  ];
  const sheet = {
    getSheetId: () => 's1',
    getIsInitialized: () => true,
    getRowCount: () => rows.length,
    getColCount: () => 3,
    getCellDataAtPosition: (r, c) => rows[r]?.[c] ?? '',
    getSheetName: () => 'Sheet1',
  };
  const app = {
    workbook: { worksheetManager: { sheetList: [sheet] } },
    e2eTools: { getCellEditValue: (_wb, _r, _c, _sid, cell) => (typeof cell === 'object' ? cell.text : cell) },
    behaviorApi: { cellApi: { setSingleValue: async () => { writes += 1; } } },
  };
  const { ctx } = createSwHarness({}, {
    window: { SpreadsheetApp: app },
    setTimeout: (fn) => { fn(); return 0; },
  });
  const savedCell = rows[1][2];
  rows[1][2] = '';
  const snap = ctx.directExtractDocTasks('s1', 'C', '').tasks[0].writeSnapshot;
  rows[1][2] = savedCell;
  const res = await ctx.directWriteCellToDoc('C2', 'https://weibo.com/10001/A1\nhttps://weibo.com/10002/B2', 's1', snap);
  assert.equal(res.ok, false);
  assert.match(res.error, /已有不同内容或链接/);
  assert.equal(writes, 0);
});

test('handleRetryWriteBackInner 截断500条账本时，被挤出的未写回记录迁移至 __unwrittenReceipts__ 不丢失', async () => {
  const evictedUnwritten = {
    id: 'led_evicted_500',
    mode: '真实发布',
    docUrl: 'https://docs.qq.com/sheet/OTHER?tab=s1',
    targetCell: 'E500',
    targetSheetId: 's1',
    postUrl: 'https://weibo.com/10001/EvictedPost',
    writeBackOk: false,
    submittedWithoutReceipt: false,
    fullContent: '被挤出的未写回内容',
  };
  const filler = Array.from({ length: 499 }, (_, idx) => ({
    id: `led_ok_${idx}`,
    mode: '真实发布',
    docUrl: 'https://docs.qq.com/sheet/FILL?tab=s1',
    targetCell: `E${idx + 2}`,
    targetSheetId: 's1',
    postUrl: `https://weibo.com/10001/Ok${idx}`,
    writeBackOk: true,
    fullContent: `ok_${idx}`,
  }));
  const retriedReceipt = {
    id: 'led_retried_old',
    mode: '真实发布',
    docUrl: 'https://docs.qq.com/sheet/MOCK?tab=s1',
    targetCell: 'E12',
    targetSheetId: 's1',
    postUrl: 'https://weibo.com/10001/RetriedPost',
    writeBackOk: false,
    submittedWithoutReceipt: false,
    fullContent: '重写的旧回执',
    writeSnapshot: { sheetId: 's1', row: 12, headerRow: 1, accountCol: 0, contentCol: 1, linkCol: 4, account: 'A', content: '重写的旧回执' },
  };
  const { ctx, store } = createSwHarness({
    publishLedger: [...filler, evictedUnwritten],
    __unwrittenReceipts__: [retriedReceipt],
    scheduledTasks: [],
  });
  vm.runInContext(`
    findOrCreateTab = async () => ({ id: 7, url: 'https://docs.qq.com/sheet/MOCK?tab=s1', status: 'complete' });
    waitForTabLoaded = async () => {};
    writeTencentCellQuietly = async () => ({ ok: true, tabId: 7 });
  `, ctx);

  const res = await ctx.handleRetryWriteBack({
    ledgerId: 'led_retried_old',
    docUrl: retriedReceipt.docUrl,
    targetCell: retriedReceipt.targetCell,
    targetSheetId: 's1',
    postUrl: retriedReceipt.postUrl,
  });
  assert.equal(res.ok, true);
  assert.equal(store.publishLedger.length, 500);
  assert.ok(store.__unwrittenReceipts__.some((x) => x.id === 'led_evicted_500'), '被挤出的未写回记录必须保留在 __unwrittenReceipts__');
  assert.ok(!store.__unwrittenReceipts__.some((x) => x.id === 'led_retried_old'), '写回成功的旧记录应从 __unwrittenReceipts__ 移除');
});

test('autoRetryUnwrittenReceipts 优先采用 publishLedger 最新状态，不被 __unwrittenReceipts__ 脏副本遮蔽', async () => {
  const freshBlocked = {
    id: 'led_blocked_1',
    mode: '真实发布',
    docUrl: 'https://docs.qq.com/sheet/MOCK?tab=s1',
    targetCell: 'E8',
    targetSheetId: 's1',
    postUrl: 'https://weibo.com/10001/Blocked1',
    writeBackOk: false,
    writeBackError: '回写单元格已有不同内容或链接，已阻断覆盖',
    writeSnapshot: { sheetId: 's1', row: 8 },
  };
  const staleCopy = {
    ...freshBlocked,
    writeBackError: '临时网络超时',
  };
  let retryCalled = 0;
  const { ctx } = createSwHarness({
    publishLedger: [freshBlocked],
    __unwrittenReceipts__: [staleCopy],
  });
  vm.runInContext(`
    handleRetryWriteBack = async () => { globalThis.__retryCalled = (globalThis.__retryCalled || 0) + 1; return { ok: true }; };
  `, ctx);
  await ctx.autoRetryUnwrittenReceipts(Date.now());
  retryCalled = ctx.__retryCalled || 0;
  assert.equal(retryCalled, 0, '已有不同内容的永久阻断记录不应被旧副本触发自动重试');
});

test('releaseStuckDingTalkWriteTab 解除钉钉写锁队列死锁并清理 debugger 与托管标签', async () => {
  const { ctx, detachedTabs } = createSwHarness();
  let neverResolve;
  const stuckPromise = ctx.withDingTalkTabWriteLock(88, () => new Promise((resolve) => { neverResolve = resolve; }));
  vm.runInContext(`managedBackgroundDocTabs.set('https://alidocs.dingtalk.com/i/nodes/MOCK', 88);`, ctx);
  ctx.releaseStuckDingTalkWriteTab(88);

  let nextRan = false;
  await ctx.withDingTalkTabWriteLock(88, async () => {
    nextRan = true;
    return 'ok';
  });
  assert.equal(nextRan, true, '释放卡死标签后，后续同 tab 写锁不应被永久阻塞');
  assert.equal(vm.runInContext(`managedBackgroundDocTabs.has('https://alidocs.dingtalk.com/i/nodes/MOCK')`, ctx), false);
  assert.deepEqual(detachedTabs, [88]);
  if (neverResolve) neverResolve();
  await stuckPromise;
});

test('startPipeline: duplicateMappedUrls 不误杀经微博列表合法找回的链接，且括号后缀兄弟账号不互相抢链', async () => {
  const { ctx, store } = createSwHarness({
    publishLedger: [],
    __unwrittenReceipts__: [],
    __publishClaims__: {},
    accountAliases: {
      '主号别名': '科技君(主号)',
      '小号别名': '科技君(小号)',
    },
  });
  const docUrl = 'https://docs.qq.com/sheet/MOCK?tab=s1';
  const tasks = [
    {
      row: 2, docName: '测试表', docUrl, targetSheetId: 's1', targetCell: 'E2',
      account: '主号别名', content: '括号后缀兄弟账号同文案测试',
      writeSnapshot: { sheetId: 's1', row: 2, headerRow: 0, accountCol: 0, contentCol: 1, linkCol: 4, account: '主号别名', content: '括号后缀兄弟账号同文案测试' },
    },
    {
      row: 3, docName: '测试表', docUrl, targetSheetId: 's1', targetCell: 'E3',
      account: '小号别名', content: '括号后缀兄弟账号同文案测试',
      writeSnapshot: { sheetId: 's1', row: 3, headerRow: 0, accountCol: 0, contentCol: 1, linkCol: 4, account: '小号别名', content: '括号后缀兄弟账号同文案测试' },
    },
  ];
  const writes = [];
  ctx.__writes = writes;
  vm.runInContext(`
    findOrCreateTab = async () => ({ id: 10, url: '${docUrl}', status: 'complete' });
    waitForTabLoaded = async () => {};
    verifyCurrentDocumentTasks = async () => ({ ok: true });
    ensureInitialWeiboOpened = async () => true;
    ensureWeiboTab = async () => ({ id: 20, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
    syncAwakeTab = async () => {};
    writeTencentCellQuietly = async (_tabId, cell, link) => { globalThis.__writes.push({ cell, link }); return { ok: true, tabId: 10 }; };
    executeInTabDirect = async (_tabId, fn, args) => {
      if (fn === directCheckWeiboPlatformReady) return { ready: true };
      if (fn === directPostToWeiboPlatform) {
        return {
          ok: true,
          submitted: true,
          postUrl: 'https://weibo.com/10001/SubPost',
          // 模拟误映射：两个账号被粗映射到了同一链接，同时 postEntries 里只有小号的命名条目
          postUrlsByAccount: {
            '科技君(主号)': 'https://weibo.com/10001/SubPost',
            '科技君(小号)': 'https://weibo.com/10001/SubPost',
          },
          postEntries: [
            { nick: '科技君(小号)', normNick: '科技君小号', baseNormNick: '科技君', url: 'https://weibo.com/10001/SubPost' },
          ],
          accountMatched: true,
        };
      }
      if (fn === directRecoverPublishedWeiboUrl) {
        const acct = args[0];
        if (acct === '科技君(主号)') {
          return { ok: true, postUrl: 'https://weibo.com/10001/MainPost', source: '微博列表' };
        }
        return { ok: true, postUrl: 'https://weibo.com/10001/SubPost', source: '微博列表' };
      }
      return { ok: true };
    };
  `, ctx);

  const summary = await ctx.startPipeline({ dryRun: false, silentMode: true, selectedTasks: tasks });
  assert.equal(summary.published, 2);
  assert.equal(summary.writtenBack, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
    { cell: 'E2', link: 'https://weibo.com/10001/MainPost' },
    { cell: 'E3', link: 'https://weibo.com/10001/SubPost' },
  ]);
  assert.equal(store.__unwrittenReceipts__.length, 0);
});

test('startPipeline: 同账号转发不同 repostUrl 配相同短文案不被 12h 账本去重和 15min 锁误拦截', async () => {
  const { ctx } = createSwHarness({
    publishLedger: [],
    __unwrittenReceipts__: [],
    __publishClaims__: {},
  });
  const docUrl = 'https://docs.qq.com/sheet/MOCK?tab=s1';
  const tasks = [
    {
      row: 2, docName: '转发测试', docUrl, targetSheetId: 's1', targetCell: 'E2',
      account: '测试号', content: '转发微博', repostUrl: 'https://weibo.com/10001/OriginA',
      writeSnapshot: { sheetId: 's1', row: 2, headerRow: 1, accountCol: 0, contentCol: 1, linkCol: 4, account: '测试号', content: '转发微博' },
    },
    {
      row: 3, docName: '转发测试', docUrl, targetSheetId: 's1', targetCell: 'E3',
      account: '测试号', content: '转发微博', repostUrl: 'https://weibo.com/10001/OriginB',
      writeSnapshot: { sheetId: 's1', row: 3, headerRow: 1, accountCol: 0, contentCol: 1, linkCol: 4, account: '测试号', content: '转发微博' },
    },
  ];
  let seq = 0;
  vm.runInContext(`
    findOrCreateTab = async () => ({ id: 10, url: '${docUrl}', status: 'complete' });
    waitForTabLoaded = async () => {};
    verifyCurrentDocumentTasks = async () => ({ ok: true });
    ensureInitialWeiboOpened = async () => true;
    ensureWeiboTab = async () => ({ id: 20, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
    syncAwakeTab = async () => {};
    writeTencentCellQuietly = async () => ({ ok: true, tabId: 10 });
    executeInTabDirect = async (_tabId, fn) => {
      if (fn === directCheckWeiboPlatformReady) return { ready: true };
      if (fn === directPostToWeiboPlatform) {
        globalThis.__seq = (globalThis.__seq || 0) + 1;
        return { ok: true, submitted: true, postUrl: 'https://weibo.com/10001/Repost' + globalThis.__seq, accountMatched: true };
      }
      return { ok: true };
    };
  `, ctx);
  const summary = await ctx.startPipeline({ dryRun: false, silentMode: true, selectedTasks: tasks });
  seq = ctx.__seq || 0;
  assert.equal(seq, 2);
  assert.equal(summary.published, 2);
});

test('startPipeline: Dry-run 未取到链接时不落盘真实发布 submittedWithoutReceipt 幽灵记录', async () => {
  const { ctx, store } = createSwHarness({
    publishLedger: [],
    __unwrittenReceipts__: [],
    __publishClaims__: {},
  });
  const docUrl = 'https://docs.qq.com/sheet/MOCK?tab=s1';
  const tasks = [{
    row: 2, docName: '演练表', docUrl, targetSheetId: 's1', targetCell: 'E2',
    account: '演练号', content: '演练测试正文',
  }];
  vm.runInContext(`
    findOrCreateTab = async () => ({ id: 10, url: '${docUrl}', status: 'complete' });
    waitForTabLoaded = async () => {};
    ensureInitialWeiboOpened = async () => true;
    ensureWeiboTab = async () => ({ id: 20, url: 'https://ai-publish-platform.weibo.com/#/post', status: 'complete' });
    syncAwakeTab = async () => {};
    executeInTabDirect = async (_tabId, fn) => {
      if (fn === directCheckWeiboPlatformReady) return { ready: true };
      if (fn === directPostToWeiboPlatform) return { ok: true, dryRun: true, postUrl: '', accountMatched: true };
      return { ok: true };
    };
  `, ctx);
  const summary = await ctx.startPipeline({ dryRun: true, silentMode: true, selectedTasks: tasks });
  assert.equal(summary.rehearsed, 1);
  assert.equal(store.__unwrittenReceipts__.length, 0);
  assert.equal(store.publishLedger.some((x) => x.submittedWithoutReceipt), false);
});
