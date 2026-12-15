const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const swSource = fs.readFileSync(path.join(ROOT, 'background', 'service_worker.js'), 'utf8');
const hsSource = fs.readFileSync(path.join(ROOT, 'background', 'hotsearch_writer.js'), 'utf8');
const tpSource = fs.readFileSync(path.join(ROOT, 'background', 'topic_pinner.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(ROOT, 'popup', 'popup.js'), 'utf8');
const popupCssSource = fs.readFileSync(path.join(ROOT, 'popup', 'popup.css'), 'utf8');

function loadSwHarness(initial = {}) {
  const data = { ...initial };
  const listeners = [];
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const arr = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of arr) if (k in data) out[k] = structuredClone(data[k]);
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) data[k] = structuredClone(v);
        },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      sendMessage: async () => ({ ok: true }),
      getURL: (p) => `chrome-extension://mock/${p}`,
    },
    alarms: {
      onAlarm: { addListener: () => {} },
      create: async () => {},
      clear: async () => {},
      getAll: async () => [],
    },
    tabs: {
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      query: async () => [],
      get: async (id) => ({ id, status: 'complete', url: 'https://ai-publish-platform.weibo.com/#/post' }),
      create: async (opts) => ({ id: 101, status: 'complete', url: opts?.url || '' }),
      update: async (id, opts) => ({ id, status: 'complete', url: opts?.url || '' }),
      remove: async () => {},
    },
    windows: {
      create: async () => ({ id: 1, tabs: [{ id: 101 }] }),
      update: async () => ({}),
      remove: async () => {},
    },
    scripting: { executeScript: async () => [{ result: { ok: true } }] },
    declarativeNetRequest: { updateDynamicRules: async () => {} },
    cookies: { getAll: async () => [] },
    debugger: { attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
    offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {} },
  };
  const ctx = vm.createContext({
    chrome,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Date,
    Math,
    JSON,
    Promise,
    Set,
    Map,
    RegExp,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    performance: { now: () => Date.now() },
    importScripts: () => {},
    fetch: async () => { throw new Error('Network disabled'); },
  });
  vm.runInContext(swSource, ctx);
  return {
    ctx,
    data,
    run: (code) => vm.runInContext(code, ctx),
    send: (action, extra = {}) => new Promise((resolve) => {
      for (const fn of listeners) {
        const ret = fn({ action, ...extra }, {}, resolve);
        if (ret === true) return;
      }
      resolve(null);
    }),
  };
}

function loadHotsearchHarness(initial = {}) {
  const data = { ...initial };
  let closeCalls = 0;
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const arr = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of arr) if (k in data) out[k] = structuredClone(data[k]);
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) data[k] = structuredClone(v);
        },
      },
    },
    runtime: {
      sendMessage: async (msg) => {
        if (msg?.action === 'OFFSCREEN_PING') return { ok: true };
        if (msg?.action === 'OFFSCREEN_STATUS') return { stage: 'infer', stageMs: 100 };
        if (msg?.action === 'OFFSCREEN_RUN_LOCAL_OCR') {
          return new Promise(() => {}); // 模拟永久卡死
        }
        return { ok: true };
      },
      getURL: (p) => `chrome-extension://mock/${p}`,
    },
    offscreen: {
      hasDocument: async () => true,
      createDocument: async () => {},
      closeDocument: async () => { closeCalls += 1; },
    },
  };
  const ctx = vm.createContext({
    chrome,
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Math,
    JSON,
    Promise,
    Set,
    Map,
    RegExp,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
  });
  vm.runInContext(hsSource, ctx);
  return { ctx, data, getCloseCalls: () => closeCalls, run: (code) => vm.runInContext(code, ctx) };
}

function loadTopicPinnerHarness(initial = {}) {
  const data = { ...initial };
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const arr = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of arr) if (k in data) out[k] = structuredClone(data[k]);
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) data[k] = structuredClone(v);
        },
      },
    },
    runtime: {
      sendMessage: async () => ({ ok: true }),
      getURL: (p) => `chrome-extension://mock/${p}`,
    },
    alarms: { create: async () => {}, clear: async () => {}, getAll: async () => [] },
    tabs: { query: async () => [], get: async () => null, create: async () => ({ id: 1 }), remove: async () => {} },
  };
  const ctx = vm.createContext({
    chrome,
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Math,
    JSON,
    Promise,
    Set,
    Map,
    RegExp,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
  });
  vm.runInContext(tpSource, ctx);
  return { ctx, data, run: (code) => vm.runInContext(code, ctx) };
}

test('dingTalkCellWriteMatches 归一化 Windows \\r\\n 换行符，多账号写回校验不误报失败', () => {
  const h = loadSwHarness();
  const matched = h.run(`dingTalkCellWriteMatches("https://weibo.com/1/A\\r\\nhttps://weibo.com/2/B", "https://weibo.com/1/A\\nhttps://weibo.com/2/B")`);
  assert.equal(matched, true);
});

test('CLEAR_LOGS(error) 在串行队列内清空 errorLogsCache，防止在途写入复活旧异常', async () => {
  const h = loadSwHarness({ errorLogs: [{ timestamp: Date.now(), detail: '旧错误', level: 'error' }] });
  await h.run(`stateReady`);
  h.run(`persistErrorLogEntry({ timestamp: Date.now(), detail: '并发错误', level: 'error' })`);
  await h.send('CLEAR_LOGS', { scope: 'error' });
  await h.run(`errorLogMutationQueue`);
  assert.deepEqual(h.data.errorLogs, []);
  assert.equal(h.run(`errorLogsCache.length`), 0);
});

test('saveHotsearchConfig 局部更新时深度合并，不覆盖用户自定义 LLM 配置', async () => {
  const h = loadHotsearchHarness({
    hotsearchConfig: {
      ocrMode: 'local_only',
      docUrl: 'https://docs.qq.com/sheet/CUSTOM',
      primary: {
        name: '我的自定义模型',
        apiBase: 'https://my-proxy.example.com/v1',
        apiKey: 'sk-custom-key-123',
        model: 'gpt-4o-mini',
      },
    },
  });
  const saved = await h.run(`saveHotsearchConfig({ ocrMode: 'cloud_only' })`);
  assert.equal(saved.ocrMode, 'cloud_only');
  assert.equal(saved.docUrl, 'https://docs.qq.com/sheet/CUSTOM');
  assert.equal(saved.primary.apiKey, 'sk-custom-key-123');
  assert.equal(saved.primary.model, 'gpt-4o-mini');
});

test('normalizeOpenAiApiBase 剥离末尾 /chat/completions 与 /models 防止拼出重复路径', () => {
  const h = loadHotsearchHarness();
  assert.equal(h.run(`normalizeOpenAiApiBase("https://api.example.com/v1/chat/completions/")`), 'https://api.example.com/v1');
  assert.equal(h.run(`normalizeOpenAiApiBase("https://api.example.com/v1/models")`), 'https://api.example.com/v1');
});

test('findMatchingHotsearchTopicRow 拒绝极短截断话题误匹配无关行', () => {
  const h = loadHotsearchHarness();
  const rows = [
    { row: 2, topic: '#...#' },
    { row: 3, topic: '#中...#' },
  ];
  const hit = h.run(`findMatchingHotsearchTopicRow(${JSON.stringify(rows)}, "#中国航天发射任务圆满成功...#")`);
  assert.equal(hit, null);
});

test('runLocalOcrInOffscreen 超时后关闭卡死的 offscreen 文档，避免队列永久阻塞', async () => {
  const h = loadHotsearchHarness();
  await assert.rejects(
    h.run(`runLocalOcrInOffscreen("data:image/png;base64,AAAA", 30)`),
    /本地 OCR 识别超时/
  );
  assert.equal(h.getCloseCalls(), 1);
});

test('parseWeiboPostUrl 支持 m.weibo.cn/{uid}/{mid} 格式链接', () => {
  const h = loadTopicPinnerHarness();
  const parsed = h.run(`parseWeiboPostUrl("https://m.weibo.cn/2318910945/Q1abc2def")`);
  assert.equal(parsed.uid, '2318910945');
  assert.equal(parsed.mblogid, 'Q1abc2def');
});

test('isInScheduleWindow 跨午夜时段午夜后按前一天工作日判断，且支持 start===end', () => {
  const h = loadTopicPinnerHarness();
  // 周六 02:00 (JS day=6 -> weekday=5)，前一天是周五 (weekday=4)
  const sat0200 = new Date(2026, 11, 5, 2, 0, 0); // 2026-12-05 是周六
  const inWindow = h.run(`isInScheduleWindow({ weekdays: [0,1,2,3,4], start: "22:00", end: "06:00" }, new Date(${sat0200.getTime()}))`);
  assert.equal(inWindow, true);
  // 周一 02:00，前一天是周日 (weekday=6)，不在 [0..4] 内
  const mon0200 = new Date(2026, 11, 7, 2, 0, 0); // 2026-12-07 是周一
  const notInWindow = h.run(`isInScheduleWindow({ weekdays: [0,1,2,3,4], start: "22:00", end: "06:00" }, new Date(${mon0200.getTime()}))`);
  assert.equal(notInWindow, false);
  // start === end 视为全天允许
  const allDay = h.run(`isInScheduleWindow({ weekdays: [5], start: "00:00", end: "00:00" }, new Date(${sat0200.getTime()}))`);
  assert.equal(allDay, true);
});

test('saveTopicPinTasks 超 100 条时优先保留所有活跃任务，不截断 pending/waiting_review', async () => {
  const h = loadTopicPinnerHarness();
  const doneTasks = Array.from({ length: 100 }, (_, i) => ({ id: `done_${i}`, status: 'done' }));
  const activeTail = [
    { id: 'pending_tail', status: 'pending' },
    { id: 'waiting_tail', status: 'waiting_review' },
  ];
  const saved = await h.run(`saveTopicPinTasks(${JSON.stringify([...doneTasks, ...activeTail])})`);
  assert.equal(saved.length, 100);
  assert.ok(saved.some((t) => t.id === 'pending_tail'));
  assert.ok(saved.some((t) => t.id === 'waiting_tail'));
});

test('popup.js EXPORT_CONFIG_KEYS 与 persistScannedTasksCache 包含全部关键字段', () => {
  assert.match(popupSource, /"docPresets"[\s\S]*"customAccounts"[\s\S]*"stripKeywords"/);
  const persistBlock = popupSource.slice(
    popupSource.indexOf('function persistScannedTasksCache()'),
    popupSource.indexOf('function removeScannedTasksByIds(')
  );
  for (const field of ['docId:', 'writeSnapshot:', 'poll:', 'repostUrl:', 'commentOriginal:']) {
    assert.ok(persistBlock.includes(field), `persistScannedTasksCache 缺少字段 ${field}`);
  }
});

test('腾讯文档 directWriteCellToDoc 在运行时未就绪时返回 runtimePending 而非被 targetSheetId 提前阻断', async () => {
  const h = loadSwHarness();
  const res = await h.run(`(async () => {
    globalThis.window = { SpreadsheetApp: null };
    return await directWriteCellToDoc('H2', 'https://weibo.com/12345/Mock', 'sheet_1', { sheetId: 'sheet_1', row0: 1, linkCol: 7 });
  })()`);
  assert.equal(res.ok, false);
  assert.equal(res.runtimePending, true);
});

test('钉钉 validateDingTalkWriteSnapshot 允许已清空的 { value: null } 单元格', () => {
  const h = loadSwHarness();
  const workbook = {
    content: {
      sheet1: {
        name: '工作表1',
        rows: [
          [0, {}, [[0, { value: '账号' }], [1, { value: '博文内容' }], [7, { value: '链接' }]]],
          [1, {}, [[0, { value: '新浪热点' }], [1, { value: '测试正文内容' }], [7, { value: null }]]],
        ],
      },
    },
  };
  const payload = {
    data: {
      documentContent: {
        checkpoint: { content: JSON.stringify(workbook) },
      },
    },
  };
  const res = h.run(`validateDingTalkWriteSnapshot(${JSON.stringify(payload)}, 'sheet1', '工作表1', { rowNum: 2, colNum: 8, normAddr: 'H2' }, 'https://weibo.com/12345/Mock', { account: '新浪热点', content: '测试正文内容' })`);
  assert.equal(Boolean(res?.idempotent), false);
});

test('directCopyPublishPageResult 拒绝用户主页链接与 previousUrls 中的旧链接', async () => {
  const h = loadSwHarness();
  const res = await h.run(`(async () => {
    const oldUrl = 'https://weibo.com/12345/OLDPOST';
    globalThis.window = {
      __weiboSyncSubmission: { previousUrls: [oldUrl] },
      __clipCaptured: 'https://weibo.com/u/12345678',
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    globalThis.document = {
      documentElement: { outerHTML: '<div class="publish_model"><div class="publish_model_item"><div class="publish_model_link">' + oldUrl + '</div></div></div>' },
      body: { innerHTML: '保存并发布 weibo_editor post_footer_btn' },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    globalThis.navigator = {};
    // 快速缩短等待：将 setTimeout 改为 0ms
    const origST = globalThis.setTimeout;
    globalThis.setTimeout = (fn) => origST(fn, 0);
    try {
      return await directCopyPublishPageResult();
    } finally {
      globalThis.setTimeout = origST;
    }
  })()`);
  assert.equal(res.ok, false);
});

test('maybeEnqueueAutoPinForPublishedPost 尊重 isVote、忽略 t.cn 短链且对同一 postUrl 去重', async () => {
  const h = loadTopicPinnerHarness({
    topicPinConfig: { autoPinOnPublish: true, skipVotes: true },
    topicPinTasks: [],
  });
  // 1. 投票贴应被 skipVotes 跳过
  const voteRes = await h.run(`maybeEnqueueAutoPinForPublishedPost({ postUrl: 'https://weibo.com/12345/VOTE1', content: '#测试话题# 投票贴', account: '新浪热点', isVote: true })`);
  assert.equal(voteRes.status, 'skipped');
  // 2. t.cn 短链直接返回 null，不抛域名异常
  const tcnRes = await h.run(`maybeEnqueueAutoPinForPublishedPost({ postUrl: 'https://t.cn/A6Mock', content: '#测试话题# 短链', account: '新浪热点', isVote: false })`);
  assert.equal(tcnRes, null);
  // 3. 同一 postUrl 重复入队只保留 1 条
  h.run(`processTopicPinQueue = async () => {};`);
  const first = await h.run(`maybeEnqueueAutoPinForPublishedPost({ postUrl: 'https://weibo.com/12345/POST1', content: '#测试话题# 正文', account: '新浪热点', isVote: false })`);
  const second = await h.run(`maybeEnqueueAutoPinForPublishedPost({ postUrl: 'https://weibo.com/12345/POST1', content: '#测试话题# 正文', account: '新浪热点', isVote: false })`);
  assert.equal(first.id, second.id);
  const autoTasks = h.data.topicPinTasks.filter((t) => t.postUrl === 'https://weibo.com/12345/POST1');
  assert.equal(autoTasks.length, 1);
});

test('evaluateSpreadsheetTimeFormula 同一单元格重复引用（如 HOUR(B2)/MINUTE(B2)）不返回 NaN', () => {
  const h = loadSwHarness();
  const serial = h.run(`evaluateSpreadsheetTimeFormula("=TIME(HOUR(B2),MINUTE(B2)+10,0)", (r, c) => (r === 2 && c === 1 ? "14:20" : ""), new Set(["3:1"]))`);
  assert.ok(Number.isFinite(serial), '重复引用 B2 应正常计算出时间序列');
  assert.equal(Math.round(serial * 1440), 14 * 60 + 30);
});

test('钉钉 parseDingTalkDocumentPayload 生成 writeSnapshot 并提取 asl 超链接图片', () => {
  const h = loadSwHarness();
  const workbook = {
    content: {
      sheet1: {
        name: '运营文案',
        rows: [
          [0, {}, [[0, { value: '账号' }], [1, { value: '文案' }], [2, { value: '配图' }], [3, { value: '链接' }]]],
          [1, {}, [
            [0, { value: '新浪热点' }],
            [1, { value: '钉钉测试文案内容' }],
            [2, { value: { type: 'asl', data: [['a', { value: 'https://img.example.com/a.jpg' }, 'https://img.example.com/a.jpg']] } }],
            [3, { value: '' }],
          ]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } };
  const parsed = h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)}, {})`);
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.tasks[0].writeSnapshot.sheetId, 'sheet1');
  assert.equal(parsed.tasks[0].writeSnapshot.content, '钉钉测试文案内容');
  assert.deepEqual([...parsed.tasks[0].imgUrls], ['https://img.example.com/a.jpg']);
});

test('改期超 12 小时的失败任务会清空旧 firingAt/resolvedAt，避免被下分钟心跳误删', async () => {
  const now = Date.now();
  const oldTs = now - 14 * 60 * 60 * 1000;
  const futureTs = now + 2 * 60 * 60 * 1000;
  const h = loadSwHarness({
    scheduledTasks: [{
      id: 'sched_old_err',
      status: 'error',
      account: '新浪热点',
      content: '旧失败任务',
      fireAtTimestamp: oldTs,
      firingAt: oldTs,
      resolvedAt: oldTs,
    }],
  });
  await h.run(`handleUpdateScheduleTask('sched_old_err', { fireAtTimestamp: ${futureTs}, fireAtTime: '未来' })`);
  const removed = await h.run(`cleanupExpiredDoneSchedules(${now})`);
  assert.equal(removed, 0);
  assert.equal(h.data.scheduledTasks.length, 1);
  assert.equal(h.data.scheduledTasks[0].status, 'pending');
});

test('CLEAR_PUBLISH_LEDGER 保留同单元格已写回的兄弟账号，防止多账号补写覆写原链', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_A', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/1/A', writeBackOk: true },
      { id: 'led_B', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false },
    ],
    __unwrittenReceipts__: [],
  });
  await h.send('CLEAR_PUBLISH_LEDGER');
  assert.equal(h.data.publishLedger.length, 0);
  const keptIds = h.data.__unwrittenReceipts__.map((x) => x.id);
  assert.ok(keptIds.includes('led_A'), '同单元格已写回兄弟账号应被保留');
  assert.ok(keptIds.includes('led_B'), '待核对账号应被保留');
});

test('hotsearch normalizeHotsearchTopic 支持全角＃/拒绝空##，normalizeHotsearchHost 折叠多处中文空格', () => {
  const h = loadHotsearchHarness();
  assert.equal(h.run(`normalizeHotsearchTopic("＃春节档票房＃")`), '#春节档票房#');
  assert.throws(() => h.run(`normalizeHotsearchTopic("##")`), /话题词为空/);
  assert.equal(h.run(`normalizeHotsearchHost("新 浪 热 点")`), '新浪热点');
});

test('单任务安全演练模式不被全局实盘 globalDryRun 覆盖（定时扫描与立即发布）', async () => {
  const now = Date.now();
  const h = loadSwHarness({
    dryRun: false,
    scheduledTasks: [{
      id: 'sched_dry_only',
      status: 'pending',
      account: '新浪热点',
      content: '仅演练任务',
      dryRun: true,
      fireAtTimestamp: now - 1000,
    }],
  });
  let capturedCfg = null;
  h.run(`startPipeline = async (cfg) => { globalThis.__capturedCfg = cfg; return { dryRun: true }; };`);
  await h.run(`handleBatchFireSchedule(['sched_dry_only'])`);
  await new Promise((r) => setTimeout(r, 30));
  capturedCfg = h.run(`globalThis.__capturedCfg`);
  assert.equal(capturedCfg.useTaskDryRun, true);
  assert.equal(capturedCfg.selectedTasks[0].dryRun, true);
});

test('多账号单格任务存在待核对兄弟时，心跳自动补写跳过残缺单链', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_ok', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/1/A', writeBackOk: false, submittedWithoutReceipt: false, writeSnapshot: { row: 5 } },
      { id: 'led_pend', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: '', writeBackOk: false, submittedWithoutReceipt: true, writeSnapshot: { row: 5 } },
    ],
    __unwrittenReceipts__: [],
  });
  let called = 0;
  h.run(`handleRetryWriteBack = async () => { globalThis.__wbCalls = (globalThis.__wbCalls || 0) + 1; return { ok: true }; };`);
  const retried = await h.run(`autoRetryUnwrittenReceipts(${Date.now()})`);
  called = h.run(`globalThis.__wbCalls || 0`);
  assert.equal(retried, 0);
  assert.equal(called, 0);
});

test('定时队列暂停状态下仍自动恢复 MV3 休眠残留的孤立 firing 任务', async () => {
  const h = loadSwHarness({
    schedulePaused: true,
    scheduledTasks: [{
      id: 'sched_orphan_firing',
      status: 'firing',
      firingAt: Date.now() - 1000,
      account: '新浪热点',
      content: '中断任务',
    }],
  });
  await h.run(`sweepAndRunDueSchedules('heartbeat')`);
  assert.equal(h.data.scheduledTasks[0].status, 'error');
  assert.match(h.data.scheduledTasks[0].error, /中断/);
});

test('任务解析来源（无云文档）待核对记录人工补录链接直接保存成功并解除阻断', async () => {
  const h = loadSwHarness({
    publishLedger: [{
      id: 'led_parser_1',
      scheduleId: 'sched_p1',
      mode: '真实发布',
      docUrl: '',
      targetCell: '-',
      postUrl: '',
      submittedWithoutReceipt: true,
      writeBackOk: false,
    }],
    __unwrittenReceipts__: [{
      id: 'led_parser_1',
      scheduleId: 'sched_p1',
      mode: '真实发布',
      docUrl: '',
      targetCell: '-',
      postUrl: '',
      submittedWithoutReceipt: true,
      writeBackOk: false,
    }],
    scheduledTasks: [{
      id: 'sched_p1',
      status: 'done',
      docUrl: '',
      targetCell: '-',
      postUrl: '',
      submittedWithoutReceipt: true,
      writeBackOk: false,
    }],
  });
  const res = await h.run(`handleManualReceiptWriteBack({ ledgerId: 'led_parser_1', postUrl: 'https://weibo.com/123456/AbCdEf' })`);
  assert.equal(res.ok, true);
  assert.equal(res.skippedWriteBack, true);
  assert.equal(h.data.publishLedger[0].submittedWithoutReceipt, false);
  assert.equal(h.data.publishLedger[0].postUrl, 'https://weibo.com/123456/AbCdEf');
  assert.equal(h.data.scheduledTasks[0].writeBackOk, true);
});

test('handleBatchCancelSchedule 不会误删系统保留闹钟', async () => {
  const h = loadSwHarness({ scheduledTasks: [] });
  const cleared = [];
  h.ctx.chrome.alarms.clear = async (name) => { cleared.push(name); };
  await h.run(`handleBatchCancelSchedule(['__schedule_heartbeat__', 'topicMonitorTick', 'wb_maintenance_cleanup'])`);
  assert.deepEqual(cleared, []);
});

test('evaluateSpreadsheetTimeFormula 遇到跨表引用时返回 NaN 而不误读当前表', () => {
  const h = loadSwHarness();
  const res = h.run(`evaluateSpreadsheetTimeFormula('=Sheet2!A2+TIME(0,30,0)', () => '10:00')`);
  assert.equal(Number.isNaN(res), true);
});

test('hotsearch 更换新 docUrl 时不继承作者默认 sheetId，支持 extractJsonFromModelOutput 剔除 think 与文字审阅模式', async () => {
  const h = loadHotsearchHarness();
  const saved = await h.run(`saveHotsearchConfig({ docUrl: 'https://docs.qq.com/sheet/NEWDOC123' })`);
  assert.equal(saved.docUrl, 'https://docs.qq.com/sheet/NEWDOC123');
  assert.equal(saved.sheetId, '');

  const parsedJson = h.run(`extractJsonFromModelOutput('<think>先思考一下 {a:1}</think>结果：{"topic":"#测试#","has_rising":false,"has_hotsearch":true}')`);
  assert.equal(parsedJson.topic, '#测试#');

  const reviewRes = await h.run(`processHotsearchTextTask({ text: '#测试热搜# 实时上升', autoWrite: false })`);
  assert.equal(reviewRes.ok, true);
  assert.equal(reviewRes.review, true);
  assert.equal(reviewRes.record.status, 'review');
});

test('hotsearch OFFSCREEN_STATUS 主线程卡死无响应时，本地 OCR 超时仍可在独立超时后自愈关闭', async () => {
  const h = loadHotsearchHarness();
  h.ctx.chrome.runtime.sendMessage = async (msg) => {
    if (msg?.action === 'OFFSCREEN_PING') return { ok: true };
    if (msg?.action === 'OFFSCREEN_STATUS') return new Promise(() => {}); // 模拟主线程 WASM 卡死，状态查询永不返回
    if (msg?.action === 'OFFSCREEN_RUN_LOCAL_OCR') return new Promise(() => {});
    return { ok: true };
  };
  await assert.rejects(
    h.run(`runLocalOcrInOffscreen('data:image/png;base64,AA==', 50)`),
    /本地 OCR 识别超时.*状态查询超时/
  );
  assert.equal(h.getCloseCalls(), 1);
});

test('topic_pinner auto_monitor 按 postUrl 去重，避免旧微博反复入队', async () => {
  const h = loadTopicPinnerHarness();
  h.run(`processTopicPinQueue = async () => {};`);
  const first = await h.run(`enqueueTopicPinTask({ mode: 'auto_monitor', postUrl: 'https://weibo.com/1/Abc', text: '#测试#', hashtags: ['测试'] })`);
  const second = await h.run(`enqueueTopicPinTask({ mode: 'auto_monitor', postUrl: 'https://weibo.com/1/Abc', text: '#测试#', hashtags: ['测试'] })`);
  assert.equal(first.id, second.id);
  assert.equal(h.data.topicPinTasks.length, 1);
});

test('钉钉 dingTalkCellWriteMatches 解包 RFC-4180 多行引号，且支持多账号单格增量 URL 子集判定', () => {
  const h = loadSwHarness();
  const matched = h.run(`dingTalkCellWriteMatches('"https://weibo.com/1/A\\nhttps://weibo.com/2/B"', 'https://weibo.com/1/A\\nhttps://weibo.com/2/B')`);
  assert.equal(matched, true);
  const subset = h.run(`isDingTalkIncrementalUrlSubset('https://weibo.com/1/A', 'https://weibo.com/1/A\\nhttps://weibo.com/2/B')`);
  assert.equal(subset, true);
  const nonUrlSubset = h.run(`isDingTalkIncrementalUrlSubset('人工备注', 'https://weibo.com/1/A\\nhttps://weibo.com/2/B')`);
  assert.equal(nonUrlSubset, false);
});

test('钉钉 extractDingTalkAslText 块级节点保留换行，且不把普通网页链接误判为配图', () => {
  const h = loadSwHarness();
  const parsed = h.run(`extractDingTalkAslText([
    ['p', {}, '第一段正文'],
    ['p', {}, ['a', { url: 'https://news.example.com/article/1' }, '第二段外链']]
  ])`);
  assert.equal(parsed.text, '第一段正文\n第二段外链');
  assert.deepEqual([...parsed.images], []);
  assert.deepEqual([...parsed.links], ['https://news.example.com/article/1']);
});

test('钉钉 validateDingTalkWriteSnapshot 放行带样式空单元格与多账号单格增量补写', () => {
  const h = loadSwHarness();
  const wbStyledEmpty = {
    sheetsMeta: [{ id: 's1', title: 'Sheet1' }],
    content: {
      s1: {
        rows: [
          [0, {}, [[0, { value: '账号' }], [1, { value: '正文' }], [2, { value: '链接' }]]],
          [1, {}, [[0, { value: '新浪热点/新浪新闻' }], [1, { value: '测试正文内容' }], [2, { style: { fontSize: 11 } }]]],
        ],
      },
    },
  };
  const payload1 = { data: { documentContent: { checkpoint: { content: JSON.stringify(wbStyledEmpty) } } } };
  const res1 = h.run(`validateDingTalkWriteSnapshot(${JSON.stringify(payload1)}, 's1', { rowNum: 2, colNum: 3, normAddr: 'C2' }, { sheetId: 's1', row: 2, account: '新浪热点/新浪新闻', content: '测试正文内容' }, 'https://weibo.com/1/A\\nhttps://weibo.com/2/B', 'Sheet1')`);
  assert.equal(res1.ok, true);

  const wbPartial = structuredClone(wbStyledEmpty);
  wbPartial.content.s1.rows[1][2][2] = [2, { value: 'https://weibo.com/1/A' }];
  const payload2 = { data: { documentContent: { checkpoint: { content: JSON.stringify(wbPartial) } } } };
  const res2 = h.run(`validateDingTalkWriteSnapshot(${JSON.stringify(payload2)}, 's1', { rowNum: 2, colNum: 3, normAddr: 'C2' }, { sheetId: 's1', row: 2, account: '新浪热点/新浪新闻', content: '测试正文内容' }, 'https://weibo.com/1/A\\nhttps://weibo.com/2/B', 'Sheet1')`);
  assert.equal(res2.ok, true);
  assert.equal(res2.incremental, true);
});

test('handleRetryWriteBack 不跨文案聚合旧链，且补写成功后将 error 状态排程修正为 done', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_old_day', scheduleId: 'sched_old', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H2', postUrl: 'https://weibo.com/1/OLD', fullContent: '昨天旧文案', writeBackOk: true },
      { id: 'led_today', scheduleId: 'sched_today', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H2', postUrl: 'https://weibo.com/1/NEW', fullContent: '今天新文案', writeBackOk: false },
    ],
    __unwrittenReceipts__: [],
    scheduledTasks: [
      { id: 'sched_today', status: 'error', error: '超时残留错误', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H2', postUrl: 'https://weibo.com/1/NEW', writeBackOk: false },
    ],
  });
  h.run(`findOrCreateTab = async () => ({ id: 1 }); waitForTabLoaded = async () => {}; writeTencentCellQuietly = async (_tab, _cell, val) => { globalThis.__writtenVal = val; return { ok: true }; };`);
  const res = await h.run(`handleRetryWriteBack({ ledgerId: 'led_today', scheduleId: 'sched_today', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H2', postUrl: 'https://weibo.com/1/NEW' })`);
  assert.equal(res.ok, true);
  assert.equal(h.run(`globalThis.__writtenVal`), 'https://weibo.com/1/NEW');
  assert.equal(h.data.scheduledTasks[0].status, 'done');
  assert.equal(h.data.scheduledTasks[0].error, '');
  assert.equal(h.data.scheduledTasks[0].writeBackOk, true);
});

test('handleResolvePendingSubmission 解除最后一个待核对兄弟时清空过期 writeBackError', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_a', scheduleId: 'sched_m', mode: '真实发布', postUrl: 'https://weibo.com/1/A', submittedWithoutReceipt: false, writeBackOk: false },
      { id: 'led_b', scheduleId: 'sched_m', mode: '真实发布', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false },
    ],
    __unwrittenReceipts__: [
      { id: 'led_b', scheduleId: 'sched_m', mode: '真实发布', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false },
    ],
    scheduledTasks: [
      { id: 'sched_m', status: 'done', postUrl: 'https://weibo.com/1/A', submittedWithoutReceipt: true, writeBackOk: false, writeBackError: '已提交但缺少回执，请人工核对，禁止自动重发' },
    ],
  });
  const res = await h.run(`handleResolvePendingSubmission({ ledgerId: 'led_b' })`);
  assert.equal(res.ok, true);
  assert.equal(h.data.scheduledTasks[0].submittedWithoutReceipt, false);
  assert.equal(h.data.scheduledTasks[0].writeBackError, '');
});

test('normalizeDingTalkTime 不把正整数 10/1030 错转为 00:00:00，同时保留 0 和小数时间序列号', () => {
  const h = loadSwHarness();
  assert.equal(h.run(`normalizeDingTalkTime(0)`), '00:00:00');
  assert.equal(h.run(`normalizeDingTalkTime(0.5)`), '12:00:00');
  assert.equal(h.run(`normalizeDingTalkTime(1.5)`), '12:00:00');
  assert.equal(h.run(`normalizeDingTalkTime(10)`), '10');
  assert.equal(h.run(`normalizeDingTalkTime('1030')`), '1030');
});

test('核心模块 ReceiptStore 统一聚合全插件待处理中心并正确流转排程状态', () => {
  const ReceiptStore = require(path.join(ROOT, 'background', 'core', 'receipt_store.js'));
  const summary = ReceiptStore.summarizePendingActionCenter({
    scheduledTasks: [
      { id: 's1', status: 'error' },
      { id: 's2', status: 'done' },
    ],
    publishLedger: [
      { id: 'l1', mode: '真实发布', submittedWithoutReceipt: true, postUrl: '' },
      { id: 'l2', mode: '真实发布', submittedWithoutReceipt: false, postUrl: 'https://weibo.com/1/A', writeBackOk: false, docUrl: 'https://docs.qq.com/sheet/M', targetCell: 'H2' },
    ],
    unwrittenReceipts: [
      { id: 'l1', mode: '真实发布', submittedWithoutReceipt: true, postUrl: '' }, // 与 ledger 同 id 应去重
    ],
    topicPinTasks: [
      { id: 'tp1', status: 'error' },
      { id: 'tp2', status: 'timeout' },
      { id: 'tp3', status: 'done' },
    ],
  });
  assert.equal(summary.missingReceiptCount, 1);
  assert.equal(summary.writeBackFailCount, 1);
  assert.equal(summary.scheduleErrorCount, 1);
  assert.equal(summary.topicPinErrorCount, 2);
  assert.equal(summary.totalPending, 5);

  const fixed = ReceiptStore.reconcileScheduledTaskReceipt(
    { id: 's1', status: 'error', error: '旧报错', targetCell: 'H2' },
    { writeBackOk: true, hasPendingSibling: false, nextTargetCell: 'H3' }
  );
  assert.equal(fixed.status, 'done');
  assert.equal(fixed.error, '');
  assert.equal(fixed.targetCell, 'H3');
  assert.equal(fixed.writeBackOk, true);
});

test('核心模块 DiagnosticsKit 严格脱敏 API Key 与大数据，并识别扫描任务风险', () => {
  const DiagnosticsKit = require(path.join(ROOT, 'background', 'core', 'diagnostics.js'));
  const bundle = DiagnosticsKit.buildDiagnosticBundle({
    manifestVersion: '1.0.45',
    state: { isRunning: false, stage: '准备就绪', logs: [{ msg: 'ok' }] },
    storage: {
      hotsearchConfig: {
        primary: { apiKey: 'AIzaSySecretKey1234567890', model: 'gemini' },
        fallback: { apiKey: 'sk-ws-supersecret-token-9999', model: 'qwen' },
      },
      topicPinConfig: { hostApply: { imageDataUrl: 'data:image/png;base64,' + 'A'.repeat(300) } },
    },
  });
  const serialized = JSON.stringify(bundle);
  assert.equal(serialized.includes('AIzaSySecretKey1234567890'), false);
  assert.equal(serialized.includes('sk-ws-supersecret-token-9999'), false);
  assert.match(bundle.settings.hotsearchConfig.primary.apiKey, /\*\*\*/);
  assert.match(bundle.settings.topicPinConfig.hostApply.imageDataUrl, /data:image omitted/);

  const risks = DiagnosticsKit.analyzeScannedTaskRisks(
    { account: '新浪热点/新浪新闻', content: '正'.repeat(2100), imgUrls: Array(11).fill('https://a.com/1.jpg'), scheduleTime: '=A1+1' },
    { col: 'H', source: '已有链接推断' }
  );
  const codes = risks.map((r) => r.code);
  assert.ok(codes.includes('multi_account'));
  assert.ok(codes.includes('inferred_link_col'));
  assert.ok(codes.includes('long_content'));
  assert.ok(codes.includes('img_overflow'));
  assert.ok(codes.includes('raw_formula_time'));
});

test('离线 OCR 空闲超时后自动调用 chrome.offscreen.closeDocument 释放 WASM 内存', async () => {
  const h = loadHotsearchHarness();
  h.ctx.chrome.runtime.sendMessage = async (msg) => {
    if (msg?.action === 'OFFSCREEN_PING') return { ok: true };
    if (msg?.action === 'OFFSCREEN_RUN_LOCAL_OCR') return { ok: true, lines: [{ text: '#测试#' }] };
    return { ok: true };
  };
  h.run(`LOCAL_OCR_IDLE_CLOSE_MS = 30;`);
  const lines = await h.run(`runLocalOcrInOffscreen('data:image/png;base64,AA==', 2000)`);
  assert.equal(lines.length, 1);
  assert.equal(h.getCloseCalls(), 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.getCloseCalls(), 1);
});

test('service_worker 响应 GET_PENDING_ACTION_CENTER 与 EXPORT_DIAGNOSTIC_BUNDLE 消息', async () => {
  const ReceiptStore = require(path.join(ROOT, 'background', 'core', 'receipt_store.js'));
  const DiagnosticsKit = require(path.join(ROOT, 'background', 'core', 'diagnostics.js'));
  const h = loadSwHarness({
    scheduledTasks: [{ id: 's1', status: 'error' }],
    hotsearchConfig: { primary: { apiKey: 'AIzaSyTestSecret999999' } },
  });
  h.ctx.ReceiptStore = ReceiptStore;
  h.ctx.DiagnosticsKit = DiagnosticsKit;
  const centerRes = await h.send('GET_PENDING_ACTION_CENTER');
  assert.equal(centerRes.ok, true);
  assert.equal(centerRes.summary.scheduleErrorCount, 1);
  const diagRes = await h.send('EXPORT_DIAGNOSTIC_BUNDLE');
  assert.equal(diagRes.ok, true);
  assert.equal(JSON.stringify(diagRes.bundle).includes('AIzaSyTestSecret999999'), false);
});

test('散列发布被平台拦截时必须判定失败，不得翻转成虚假成功', async () => {
  const h = loadSwHarness({ scheduledTasks: [], publishLedger: [], __unwrittenReceipts__: [] });
  h.run(`
    ensureWeiboTab = async () => ({ id: 101, url: 'https://ai-publish-platform.weibo.com/#/post' });
    ensureInitialWeiboOpened = async () => false;
    directCheckWeiboPlatformReady = () => ({ ready: true });
    executeInTabDirect = async (_tabId, fn) => {
      if (fn && fn.name === 'directCheckWeiboPlatformReady') return { ready: true };
      return { ok: false, submitted: true, scatterPublish: true, error: '散列发布被平台拦截: 内容含敏感词' };
    };
  `);
  await assert.rejects(
    h.run(`startPipeline({
      dryRun: false,
      silentMode: true,
      docs: [],
      selectedTasks: [{ docName: '任务解析', row: '1', targetCell: '-', account: '新浪热点', content: '散列测试正文', scatterPublish: true }],
    })`),
    /散列发布被平台拦截/
  );
  assert.equal(h.data.publishLedger.some((x) => x.mode === '散列发布'), false);
});

test('handleRetryWriteBackInner 忽略演练 scheduledTasks 的 mock_dryrun 链接及跨排程同格历史', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_real', scheduleId: 'sched_real', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/1/REAL', fullContent: '测试文案', writeBackOk: false },
    ],
    __unwrittenReceipts__: [],
    scheduledTasks: [
      { id: 'sched_dry', status: 'done', dryRun: true, docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/detail/mock_dryrun_123456', content: '测试文案' },
      { id: 'sched_old_other', status: 'done', dryRun: false, docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/1/OTHERDAY', content: '测试文案' },
      { id: 'sched_real', status: 'done', dryRun: false, docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/1/REAL', content: '测试文案', writeBackOk: false },
    ],
  });
  h.run(`findOrCreateTab = async () => ({ id: 1 }); waitForTabLoaded = async () => {}; writeTencentCellQuietly = async (_tab, _cell, val) => { globalThis.__writtenCellVal = val; return { ok: true }; };`);
  const res = await h.run(`handleRetryWriteBack({ ledgerId: 'led_real', scheduleId: 'sched_real', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/1/REAL' })`);
  assert.equal(res.ok, true);
  assert.equal(h.run(`globalThis.__writtenCellVal`), 'https://weibo.com/1/REAL');
});

test('钉钉 resolveDingTalkTime 支持公式整午夜跨日(1.0 -> 00:00:00)，且腾讯不把整数误转为 00:00', async () => {
  const h = loadSwHarness();
  assert.equal(h.run(`normalizeDingTalkTime(1, true)`), '00:00:00');
  assert.equal(h.run(`normalizeDingTalkTime(10, false)`), '10');
  const wb = {
    content: {
      s1: {
        name: 'Sheet1',
        rows: [
          [0, {}, [[0, { value: '账号' }], [1, { value: '正文' }], [2, { value: '时间' }], [3, { value: '链接' }]]],
          [1, {}, [[0, { value: '新浪热点' }], [1, { value: '午夜前' }], [2, { value: '23:30' }], [3, { value: '' }]]],
          [2, {}, [[0, { value: '新浪热点' }], [1, { value: '整午夜' }], [2, { value: '=C2+TIME(0,30,0)' }], [3, { value: '' }]]],
        ],
      },
    },
  };
  const payload = { data: { documentContent: { checkpoint: { content: JSON.stringify(wb) } } } };
  const parsed = h.run(`parseDingTalkDocumentPayload(${JSON.stringify(payload)}, {})`);
  assert.equal(parsed.tasks[1].time, '00:00:00');

  // 腾讯原始单元格正整数 10 不转为 00:00
  const sheet = {
    getSheetId: () => 's1',
    getSheetName: () => 'Sheet1',
    getIsInitialized: () => true,
    getRowCount: () => 2,
    getColCount: () => 4,
    getCellDataAtPosition: (r, c) => {
      const grid = [
        ['账号', '正文', '时间', '链接'],
        ['新浪热点', '正整数测试', '10', ''],
      ];
      return grid[r]?.[c] !== undefined ? { text: grid[r][c] } : null;
    },
  };
  h.run(`
    globalThis.window = {
      SpreadsheetApp: {
        workbook: { worksheetManager: { sheetList: [] } },
        e2eTools: { getCellEditValue: (_wb, _r, _c, _sid, cell) => cell ? cell.text : '' },
      },
    };
  `);
  h.ctx.window.SpreadsheetApp.workbook.worksheetManager.sheetList = [sheet];
  const tRes = h.run(`directExtractDocTasks('s1', 'D', '')`);
  delete h.ctx.window;
  assert.equal(tRes.ok, true, tRes.error);
  assert.equal(tRes.tasks[0].time, '10');
});

test('handleResolvePendingSubmission 在其余兄弟已写回时同步将 scheduledTask.writeBackOk 置为 true', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_a', scheduleId: 'sched_m2', mode: '真实发布', postUrl: 'https://weibo.com/1/A', submittedWithoutReceipt: false, writeBackOk: true },
      { id: 'led_b', scheduleId: 'sched_m2', mode: '真实发布', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false },
    ],
    __unwrittenReceipts__: [
      { id: 'led_b', scheduleId: 'sched_m2', mode: '真实发布', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false },
    ],
    scheduledTasks: [
      { id: 'sched_m2', status: 'error', error: '部分待核对', postUrl: 'https://weibo.com/1/A', submittedWithoutReceipt: true, writeBackOk: false },
    ],
  });
  const res = await h.run(`handleResolvePendingSubmission({ ledgerId: 'led_b' })`);
  assert.equal(res.ok, true);
  assert.equal(h.data.scheduledTasks[0].writeBackOk, true);
  assert.equal(h.data.scheduledTasks[0].status, 'done');
  assert.equal(h.data.scheduledTasks[0].error, '');
});

test('autoRetryUnwrittenReceipts 仅拦截同源兄弟待核对，不被同格不同文案历史记录阻塞', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_old_pend', scheduleId: 'sched_old', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: '', fullContent: '旧日文案', submittedWithoutReceipt: true, writeBackOk: false },
      { id: 'led_new_wb', scheduleId: 'sched_new', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: 'https://weibo.com/1/NEW', fullContent: '今日新文案', submittedWithoutReceipt: false, writeBackOk: false, writeSnapshot: { row: 5 } },
    ],
    __unwrittenReceipts__: [],
  });
  h.run(`handleRetryWriteBack = async (p) => { globalThis.__retriedId = p.ledgerId; return { ok: true }; };`);
  const retried = await h.run(`autoRetryUnwrittenReceipts(${Date.now()})`);
  assert.equal(retried, 1);
  assert.equal(h.run(`globalThis.__retriedId`), 'led_new_wb');
});

test('RETRY_ALL_ERROR_TOPIC_PIN_TASKS 同时重试 error 与 timeout 任务', async () => {
  const h = loadSwHarness({
    topicPinTasks: [
      { id: 'tp_err', status: 'error', topics: [{ hashtag: 'A', status: 'error' }] },
      { id: 'tp_to', status: 'timeout', topics: [{ hashtag: 'B', status: 'timeout' }] },
      { id: 'tp_done', status: 'done', topics: [{ hashtag: 'C', status: 'pinned' }] },
    ],
  });
  h.run(`
    getTopicPinConfig = async () => ({ maxWaitSec: 600 });
    withTopicPinMutation = async (fn) => fn();
    getTopicPinTasks = async () => (await chrome.storage.local.get(['topicPinTasks'])).topicPinTasks || [];
    saveTopicPinTasks = async (next) => { await chrome.storage.local.set({ topicPinTasks: next }); };
    processTopicPinQueue = async () => {};
  `);
  const res = await h.send('RETRY_ALL_ERROR_TOPIC_PIN_TASKS');
  assert.equal(res.ok, true);
  assert.equal(res.retriedCount, 2);
  assert.equal(h.data.topicPinTasks.find((t) => t.id === 'tp_err').status, 'pending');
  assert.equal(h.data.topicPinTasks.find((t) => t.id === 'tp_to').status, 'pending');
  assert.equal(h.data.topicPinTasks.find((t) => t.id === 'tp_done').status, 'done');
});

test('DiagnosticsKit.analyzeScannedTaskRisks 识别 task.time 公式未求值', () => {
  const DiagnosticsKit = require(path.join(ROOT, 'background', 'core', 'diagnostics.js'));
  const risks = DiagnosticsKit.analyzeScannedTaskRisks({
    account: '新浪热点',
    content: '正文',
    time: '=NOW()+1/24',
  });
  assert.ok(risks.some((r) => r.code === 'raw_formula_time'));
});

test('persistErrorLogEntry 与 CLEAR_LOGS 并发不复活已清空的旧异常日志', async () => {
  const now = Date.now();
  const h = loadSwHarness({ errorLogs: [{ timestamp: now - 10000, detail: '旧日志', level: 'error' }] });
  await h.run(`stateReady`);
  h.run(`persistErrorLogEntry({ timestamp: ${now - 5000}, detail: '日志A', level: 'error' })`);
  await h.send('CLEAR_LOGS', { scope: 'error' });
  h.run(`persistErrorLogEntry({ timestamp: ${now}, detail: '日志B', level: 'error' })`);
  await h.run(`errorLogMutationQueue`);
  assert.deepEqual(h.data.errorLogs.map((e) => e.detail), ['日志B']);
});

test('hotsearch saveHotsearchConfig 忽略 null/undefined 键不覆盖用户 LLM 配置，多代码块 JSON 正常解析，且注册空闲释放闹钟', async () => {
  const createdAlarms = [];
  const clearedAlarms = [];
  const h = loadHotsearchHarness({
    hotsearchConfig: {
      ocrMode: 'cloud_only',
      docUrl: 'https://docs.qq.com/sheet/USERCUSTOM',
      sheetId: 'tab1',
      primary: { name: 'Custom', apiBase: 'https://my.api/v1', apiKey: 'sk-keep-me', model: 'my-model' },
    },
  });
  h.ctx.chrome.alarms = {
    create: async (name, info) => { createdAlarms.push({ name, info }); },
    clear: async (name) => { clearedAlarms.push(name); },
  };
  const saved = await h.run(`saveHotsearchConfig({ primary: { apiKey: undefined, model: null, name: 'Custom2' } })`);
  assert.equal(saved.primary.apiKey, 'sk-keep-me');
  assert.equal(saved.primary.model, 'my-model');
  assert.equal(saved.primary.name, 'Custom2');

  const multiFence = h.run(`extractJsonFromModelOutput('分析如下：\\n\`\`\`text\\n说明\\n\`\`\`\\n\`\`\`json\\n{"topic":"#多代码块#","has_rising":true,"has_hotsearch":false}\\n\`\`\`')`);
  assert.equal(multiFence.topic, '#多代码块#');

  h.run(`scheduleLocalOcrIdleClose()`);
  assert.ok(createdAlarms.some((a) => a.name === 'hotsearchOcrIdleClose'));
  h.run(`cancelLocalOcrIdleClose()`);
  assert.ok(clearedAlarms.includes('hotsearchOcrIdleClose'));
});

test('topic_pinner 修复：applypre 不误判 applied、忽略非 POST/非 apply GET、跨模式去重并保留 config 字段', async () => {
  const h = loadTopicPinnerHarness({
    topicPinConfig: {
      autoMonitorEnabled: true,
      monitorStartedAt: 123456789,
      hostApply: { category: '社会', region: '全国', imageDataUrl: 'data:image/png;base64,CUSTOM', imageName: 'custom.png' },
    },
  });
  // 1. classifyClaimSubmitOutcome 忽略 GET / unrelated URL 的 { ok: 1 }
  const ignoredGet = h.run(`classifyClaimSubmitOutcome({
    url: 'https://m.s.weibo.com/claim/info',
    network: [
      { url: '/ajax/user/info', method: 'GET', json: { ok: 1, code: '100000' } },
      { url: '/ajax_claim/other', method: 'POST', json: { ok: 1 } },
    ],
  })`);
  assert.equal(ignoredGet.done, false);

  // 2. applyForHostViaHttp 对非对象 applypre 不返回 applied
  h.ctx.weiboFetch = async () => ({ ok: true, json: { code: '100000', msg: 'ok', data: null } });
  const preRes = await h.run(`applyForHostViaHttp('测试', { hostAccountName: '新浪热点' })`);
  assert.equal(preRes.status, 'fallback_needed');

  // 3. enqueueTopicPinTask 跨 auto_publish / auto_monitor 去重且仍更新 topicPinLastPostId
  h.run(`processTopicPinQueue = async () => {};`);
  const t1 = await h.run(`enqueueTopicPinTask({ mode: 'auto_publish', postUrl: 'https://weibo.com/1/X1', text: '#测试#', hashtags: ['测试'] })`);
  const t2 = await h.run(`enqueueTopicPinTask({ mode: 'auto_monitor', postUrl: 'https://weibo.com/1/X1', text: '#测试#', hashtags: ['测试'], monitorPostId: 'mid_X1' })`);
  assert.equal(t1.id, t2.id);
  assert.equal(h.data.topicPinLastPostId, 'mid_X1');

  // 4. saveTopicPinConfig 局部更新保留自定义头像与 monitorStartedAt
  const savedCfg = await h.run(`saveTopicPinConfig({ autoMonitorEnabled: true, pollIntervalSec: 90 })`);
  assert.equal(savedCfg.hostApply.imageDataUrl, 'data:image/png;base64,CUSTOM');
  assert.equal(savedCfg.monitorStartedAt, 123456789);

  // 5. parseWeiboPostUrl 支持 weibo.com/status/<mid> 并拒绝 /profile
  assert.equal(h.run(`parseWeiboPostUrl('https://weibo.com/status/5123456789').mid`), '5123456789');
  assert.throws(() => h.run(`parseWeiboPostUrl('https://weibo.com/1618051664/profile')`), /无法从链接解析/);
});

test('popup 修复：data-boot-tab 清理不依赖 localStorage、文本域类名与 select 宽度修复、公式时间字段与多链接空格分隔', () => {
  assert.match(popupSource, /removeAttribute\?\.\("data-boot-tab"\);\s*\n\s*try\s*\{/);
  assert.match(popupSource, /class="ui-textarea parsed-content-input"/);
  assert.match(popupSource, /taskItem\.time \|\| taskItem\.scheduleTime/);
  assert.match(popupSource, /failedUrls\.join\(" "\)/);
  assert.doesNotMatch(popupCssSource, /\.ui-select\s*\{[^}]*max-width:\s*145px/);
});

test('CLEAR_PENDING_RECEIPTS 一键清空待核对与待补写记录，跳过在途任务、释放锁并保留普通已完成记录', async () => {
  const h = loadSwHarness({
    publishLedger: [
      { id: 'led_done', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H2', postUrl: 'https://weibo.com/1/DONE', writeBackOk: true, fullContent: '已完成正文', resolvedAccount: '新浪热点' },
      { id: 'led_pend', scheduleId: 'sched_pend', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H3', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false, fullContent: '待核对正文', resolvedAccount: '新浪热点' },
      { id: 'led_wb_fail', scheduleId: 'sched_wb', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H4', postUrl: 'https://weibo.com/1/WB', submittedWithoutReceipt: false, writeBackOk: false, writeBackError: '回写超时', fullContent: '补写失败正文', resolvedAccount: '新浪热点' },
      { id: 'led_active', scheduleId: 'sched_act', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false, fullContent: '发布中正文', resolvedAccount: '新浪热点' },
    ],
    __unwrittenReceipts__: [
      { id: 'led_pend', scheduleId: 'sched_pend', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H3', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false, fullContent: '待核对正文', resolvedAccount: '新浪热点' },
      { id: 'led_wb_fail', scheduleId: 'sched_wb', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H4', postUrl: 'https://weibo.com/1/WB', submittedWithoutReceipt: false, writeBackOk: false, writeBackError: '回写超时', fullContent: '补写失败正文', resolvedAccount: '新浪热点' },
      { id: 'led_active', scheduleId: 'sched_act', mode: '真实发布', docUrl: 'https://docs.qq.com/sheet/M', targetSheetId: 's1', targetCell: 'H5', postUrl: '', submittedWithoutReceipt: true, writeBackOk: false, fullContent: '发布中正文', resolvedAccount: '新浪热点' },
    ],
    scheduledTasks: [
      { id: 'sched_pend', status: 'done', submittedWithoutReceipt: true, postUrl: '', writeBackOk: false, writeBackError: '待确认' },
      { id: 'sched_wb', status: 'done', submittedWithoutReceipt: false, postUrl: 'https://weibo.com/1/WB', writeBackOk: false, writeBackError: '回写超时' },
      { id: 'sched_act', status: 'firing', submittedWithoutReceipt: true, postUrl: '', writeBackOk: false },
    ],
    __publishClaims__: {
      'post::新浪热点::待核对正文': { ts: Date.now(), expiresAt: Date.now() + 600000 },
      'post::新浪热点::发布中正文': { ts: Date.now(), expiresAt: Date.now() + 600000 },
    },
  });
  h.run(`activePendingSubmissionIds.add('led_active');`);
  const res = await h.send('CLEAR_PENDING_RECEIPTS');
  assert.equal(res.ok, true);
  assert.equal(res.cleared, 2);
  assert.equal(res.skippedActive, 1);
  assert.deepEqual(h.data.publishLedger.map((x) => x.id), ['led_done', 'led_active']);
  assert.deepEqual(h.data.__unwrittenReceipts__.map((x) => x.id), ['led_active']);
  assert.equal(h.data.scheduledTasks.find((t) => t.id === 'sched_pend').status, 'error');
  assert.equal(h.data.scheduledTasks.find((t) => t.id === 'sched_pend').submittedWithoutReceipt, false);
  assert.equal(h.data.scheduledTasks.find((t) => t.id === 'sched_wb').writeBackError, '');
  assert.equal(h.data.scheduledTasks.find((t) => t.id === 'sched_act').submittedWithoutReceipt, true);
  assert.equal(Boolean(h.data.__publishClaims__['post::新浪热点::待核对正文']), false);
  assert.equal(Boolean(h.data.__publishClaims__['post::新浪热点::发布中正文']), true);
});

test('popup.html 与 popup.js 接入 btnClearPendingLedger 一键清空待处理入口', () => {
  const popupHtmlSource = fs.readFileSync(path.join(ROOT, 'popup', 'popup.html'), 'utf8');
  assert.match(popupHtmlSource, /id="btnClearPendingLedger"/);
  assert.match(popupSource, /btnClearPendingLedger/);
  assert.match(popupSource, /CLEAR_PENDING_RECEIPTS/);
});

test('sendCdpCtrlA 携带 commands:[selectAll]，且钉钉名称框导航清空脏串并兜底直接赋值', async () => {
  const h = loadSwHarness();
  const cdpCalls = [];
  h.ctx.chrome.debugger.sendCommand = async (_target, method, params) => {
    cdpCalls.push({ method, params });
    return {};
  };
  await h.run(`sendCdpCtrlA(99)`);
  const keyDown = cdpCalls.find((c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyDown');
  assert.deepEqual(Array.from(keyDown?.params?.commands || []), ['selectAll']);
  assert.match(swSource, /ensureDingTalkNameBoxInput\(tabId,\s*""\s*,\s*\{\s*selectAll:\s*true,\s*clear:\s*true\s*\}\)/);
  assert.match(swSource, /if\s*\(!shouldCommitDingTalkNameBox\(inpAfter,\s*coords\.normAddr\)\)\s*\{\s*inpAfter\s*=\s*await ensureDingTalkNameBoxInput\(tabId,\s*coords\.normAddr\)/);
});

test('autoRetryUnwrittenReceipts 连续失败达到上限后停止后台重复自动补写，避免循环弹调试横幅', async () => {
  const h = loadSwHarness({
    publishLedger: [
      {
        id: 'led_dt_fail',
        mode: '真实发布',
        docUrl: 'https://alidocs.dingtalk.com/i/nodes/ABC',
        targetSheetId: 's1',
        targetCell: 'G56',
        postUrl: 'https://weibo.com/1/FAIL',
        submittedWithoutReceipt: false,
        writeBackOk: false,
        writeBackError: '名称框定位失败',
        writeSnapshot: { row: 56, account: '测试号', content: '正文' },
      },
    ],
  });
  let retryCalls = 0;
  h.run(`handleRetryWriteBack = async () => { globalThis.__retryCalls = (globalThis.__retryCalls || 0) + 1; return { ok: false, error: 'still fail' }; };`);
  const t0 = Date.now();
  await h.run(`autoRetryUnwrittenReceipts(${t0})`);
  await h.run(`autoRetryUnwrittenReceipts(${t0 + 11 * 60 * 1000})`);
  await h.run(`autoRetryUnwrittenReceipts(${t0 + 25 * 60 * 1000})`);
  retryCalls = h.run(`globalThis.__retryCalls || 0`);
  assert.equal(retryCalls, 2);
});

test('getOrCreateBackgroundDingTalkWriteTab 在用户正浏览钉钉文档时启用专属后台页并复用，不打断前台视图', async () => {
  const h = loadSwHarness();
  let createdCount = 0;
  h.ctx.chrome.tabs.create = async (opts) => {
    createdCount += 1;
    return { id: 900 + createdCount, url: opts.url, active: false, status: 'complete', discarded: false };
  };
  h.ctx.chrome.tabs.get = async (id) => ({ id, url: 'https://alidocs.dingtalk.com/i/nodes/TEST', active: false, status: 'complete', discarded: false });
  h.run(`waitForTabLoaded = async (id) => ({ id, url: 'https://alidocs.dingtalk.com/i/nodes/TEST', active: false, status: 'complete' });`);
  const tab1 = await h.run(`getOrCreateBackgroundDingTalkWriteTab('https://alidocs.dingtalk.com/i/nodes/TEST', { id: 50, active: true })`);
  const tab2 = await h.run(`getOrCreateBackgroundDingTalkWriteTab('https://alidocs.dingtalk.com/i/nodes/TEST', { id: 50, active: true })`);
  const bgDirect = await h.run(`getOrCreateBackgroundDingTalkWriteTab('https://alidocs.dingtalk.com/i/nodes/TEST', { id: 51, active: false })`);
  assert.equal(tab1.id, 901);
  assert.equal(tab2.id, 901);
  assert.equal(createdCount, 1);
  assert.equal(bgDirect.id, 51);
});
