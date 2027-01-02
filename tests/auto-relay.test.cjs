const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const swSource = fs.readFileSync(path.join(__dirname, '../background/service_worker.js'), 'utf8');
const obsSource = fs.readFileSync(path.join(__dirname, '../content_scripts/weibo_post_observer.js'), 'utf8');

const event = () => ({ addListener() {} });

function setupSw(initialStore = {}) {
  const store = { ...initialStore };
  const c = {
    console,
    URL,
    Uint8Array,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    crypto: { randomUUID: () => 'mock-uuid' },
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            if (!keys) return { ...store };
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) out[k] = store[k];
            return out;
          },
          set: async (patch) => { Object.assign(store, patch); },
          remove: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            for (const k of arr) delete store[k];
          },
        },
      },
      runtime: {
        onInstalled: event(),
        onStartup: event(),
        onMessage: event(),
        sendMessage: async () => {},
        getManifest: () => ({ version: '1.0.46' }),
      },
      alarms: { get: (_n, cb) => cb({}), onAlarm: event(), create: async () => {}, clear: async () => {} },
    },
  };
  vm.createContext(c);
  vm.runInContext(swSource, c);
  return { c, store };
}

test('normalizeAutoRelayConfig 与 resolveAutoRelayPresets 严格剔除源账号「新浪热点」及停用账号', () => {
  const { c } = setupSw();
  const cfg = c.normalizeAutoRelayConfig({ enabled: true, mode: 'invalid', delaySec: 99 });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.sourceAccount, '新浪热点');
  assert.equal(cfg.mode, 'countdown');
  assert.equal(cfg.delaySec, 60);

  const presets = c.resolveAutoRelayPresets(
    [
      { id: 'p1', name: '热点主组', accounts: ['新浪热点', '微资讯', '新浪民生', '停用号'] },
      { id: 'p2', name: '仅源号组', accounts: ['新浪热点'] },
    ],
    ['停用号'],
    '新浪热点'
  );
  assert.equal(presets.length, 1);
  assert.equal(presets[0].name, '热点主组');
  assert.deepEqual([...presets[0].accounts], ['微资讯', '新浪民生']);
});

test('handleAutoRelayDetected 过滤关闭状态/非源账号/转发/非公开/投票/非新浪热点主持话题/重复mid，并支持倒计时确认、换分组执行与防重复点击', async () => {
  const { c } = setupSw({
    autoRelayConfig: { enabled: false, sourceAccount: '新浪热点', presetId: 'p1', mode: 'countdown', delaySec: 8 },
    quickPostAccountPresets: [
      { id: 'p1', name: '默认散列组', accounts: ['新浪热点', '微资讯', '新浪民生'] },
      { id: 'p2', name: '备用组', accounts: ['新浪热点', '对焦Focus'] },
    ],
    disabledAccounts: [],
    silentMode: true,
  });

  // 1. 关闭状态直接忽略
  const rDisabled = await c.handleAutoRelayDetected({ bid: 'B1', mid: '5001', author: '新浪热点', visibleType: 0 });
  assert.equal(rDisabled.ignored, true);
  assert.equal(rDisabled.reason, 'disabled');

  // 开启自动散列
  await c.chrome.storage.local.set({
    autoRelayConfig: { enabled: true, sourceAccount: '新浪热点', presetId: 'p1', mode: 'countdown', delaySec: 8 },
  });

  // 2. 其他账号/转发博/非公开博(payload级)忽略
  const rOther = await c.handleAutoRelayDetected({ bid: 'B2', mid: '5002', author: '其他账号', visibleType: 0 });
  assert.equal(rOther.ignored, true);
  assert.equal(rOther.reason, 'other_author');

  const rRetweet = await c.handleAutoRelayDetected({ bid: 'B3', mid: '5003', author: '新浪热点', isRetweet: true, visibleType: 0 });
  assert.equal(rRetweet.ignored, true);
  assert.equal(rRetweet.reason, 'retweet');

  let fetchCalledForPrivate = false;
  c.fetchWeiboStatusForCopyBridge = async () => {
    fetchCalledForPrivate = true;
    return null;
  };
  const rPrivatePayload = await c.handleAutoRelayDetected({ bid: 'B3P', mid: '50031', author: '新浪热点', visibleType: 1 });
  assert.equal(rPrivatePayload.ignored, true);
  assert.equal(rPrivatePayload.reason, 'non_public');
  assert.equal(fetchCalledForPrivate, false);

  // 2b. apiData 级非公开博（好友圈/粉丝可见/分组可见/可见性未知）均严格拦截
  for (const [idx, vis] of [
    { visibleType: 2, visibleListId: 0 },
    { visibleType: 6, visibleListId: 0 },
    { visibleType: 0, visibleListId: 888 },
    { visibleType: null, visibleListId: 0 },
  ].entries()) {
    c.fetchWeiboStatusForCopyBridge = async () => ({
      textRaw: '#仅非公开测试# 正文',
      imageUrls: [],
      isVideo: false,
      isVote: false,
      author: '新浪热点',
      isRetweet: false,
      visibleType: vis.visibleType,
      visibleListId: vis.visibleListId,
    });
    const rNonPub = await c.handleAutoRelayDetected({ bid: `BNP${idx}`, mid: `5010${idx}`, author: '新浪热点' });
    assert.equal(rNonPub.ignored, true);
    assert.equal(rNonPub.reason, 'non_public');
  }

  // 3. 投票博忽略
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#测试投票# https://vote.weibo.com/h5/index/index?vote_id=1',
    imageUrls: [],
    isVideo: false,
    isVote: true,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const rVote = await c.handleAutoRelayDetected({ bid: 'B4', mid: '5004', author: '新浪热点', visibleType: 0 });
  assert.equal(rVote.ignored, true);
  assert.equal(rVote.reason, 'vote');

  // 3b. 无话题博忽略
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '一条没有带井号话题的普通公开原创微博',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const rNoTopic = await c.handleAutoRelayDetected({ bid: 'BNT', mid: '50041', author: '新浪热点', visibleType: 0 });
  assert.equal(rNoTopic.ignored, true);
  assert.equal(rNoTopic.reason, 'no_topic');

  // 3c. 话题主持人非「新浪热点」（其他账号/未登录/manage_url_not_found_in_html）均直接拦截；暂无主持人则进入延迟复核队列
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#别人主持的话题# 公开原创内容',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  for (const [idx, mockInspect] of [
    { hostStatus: 'other', hasOtherHost: true },
    { loginRequired: true },
    { needTabFallback: true, reason: 'manage_url_not_found_in_html' },
  ].entries()) {
    c.inspectTopicViaHttp = async () => mockInspect;
    const rHostBad = await c.handleAutoRelayDetected({ bid: `BHB${idx}`, mid: `5020${idx}`, author: '新浪热点', visibleType: 0 });
    assert.equal(rHostBad.ignored, true);
    assert.equal(rHostBad.reason, 'topic_host_mismatch');
  }

  // 4. 正常「新浪热点」公开原创博且话题主持人为新浪热点（含多话题第二话题命中 host_self_without_manage_href）-> 进倒计时提示，剔除新浪热点自身
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#其他媒体话题# #广东多人持长棍深夜飙车# 警方通报详情',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const checkedTopics = [];
  c.inspectTopicViaHttp = async (tag, hostName) => {
    checkedTopics.push(`${tag}@${hostName}`);
    if (tag === '广东多人持长棍深夜飙车') {
      return { needTabFallback: true, reason: 'host_self_without_manage_href' };
    }
    return { hostStatus: 'other', hasOtherHost: true };
  };
  const dispatched = [];
  c.startPipeline = async (cfg) => {
    dispatched.push(cfg);
    return { published: cfg.selectedTasks.length };
  };

  const rOk = await c.handleAutoRelayDetected({ bid: 'B5', mid: '5005', author: '新浪热点', visibleType: 0 });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.shouldPrompt, true);
  assert.equal(rOk.presetName, '默认散列组');
  assert.equal(rOk.accountCount, 2);
  assert.equal(rOk.presets.length, 2);
  assert.deepEqual(checkedTopics, ['其他媒体话题@新浪热点', '广东多人持长棍深夜飙车@新浪热点']);

  // 5. 同 mid 重复触发应被持久化去重拦截
  const rDup = await c.handleAutoRelayDetected({ bid: 'B5', mid: '5005', author: '新浪热点', visibleType: 0 });
  assert.equal(rDup.ignored, true);
  assert.equal(rDup.reason, 'duplicate');

  // 6. 执行时换分组到 p2，必须原子消费且发出散列任务（不含新浪热点）
  const rExec = await c.handleAutoRelayExecute(rOk.relayId, 'p2');
  assert.equal(rExec.ok, true);
  assert.equal(rExec.queued, false);
  assert.equal(rExec.presetName, '备用组');
  assert.equal(rExec.accountCount, 1);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].selectedTasks.length, 1);
  assert.equal(dispatched[0].selectedTasks[0].account, '对焦Focus');
  assert.equal(dispatched[0].selectedTasks[0].scatterPublish, true);
  assert.equal(dispatched[0].selectedTasks[0].dryRun, false);

  // 7. 同一 relayId 二次点击必须拒绝，绝不重发
  const rExecAgain = await c.handleAutoRelayExecute(rOk.relayId, 'p2');
  assert.equal(rExecAgain.ok, false);
});

test('handleAutoRelayDetected 在 instant 模式下直接触发散列，流水线忙碌时自动排入 FIFO 队列', async () => {
  const { c } = setupSw({
    autoRelayConfig: { enabled: true, sourceAccount: '新浪热点', presetId: 'p1', mode: 'instant', delaySec: 8 },
    quickPostAccountPresets: [
      { id: 'p1', name: '热点散列组', accounts: ['新浪热点', '微资讯', '新浪民生'] },
    ],
  });
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#即时自动散列测试#',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  c.inspectTopicViaHttp = async () => ({ hostStatus: 'self', loginRequired: false });
  // 模拟流水线正在执行中
  vm.runInContext('state.isRunning = true;', c);
  const res = await c.handleAutoRelayDetected({ bid: 'B9', mid: '5009', author: '新浪热点', visibleType: 0 });
  assert.equal(res.ok, true);
  assert.equal(res.firedImmediately, true);
  assert.equal(res.queued, true);
  assert.equal(res.accountCount, 2);
  const qLen = vm.runInContext('pipelineQueue.length', c);
  assert.equal(qLen, 1);
});

test('weibo_post_observer.js 仅旁路捕获 POST /ajax/statuses/update 成功发博并提取 visibleType，忽略转发与非发博请求', async () => {
  const posted = [];
  let updateCall = 0;
  const win = {
    location: { origin: 'https://weibo.com' },
    postMessage: (msg, origin) => posted.push({ msg, origin }),
    fetch: async (url) => ({
      ok: true,
      clone() {
        return {
          json: async () => {
            if (!String(url).includes('update')) {
              return { ok: 1, data: { mblogid: 'RtRepost', idstr: '5399999999999998', user: { screen_name: '新浪热点' } } };
            }
            updateCall += 1;
            if (updateCall === 1) {
              return { ok: 1, data: { mblogid: 'RtTest99', idstr: '5399999999999999', text_raw: '#测试#', visible: { type: 0, list_id: 0 }, user: { screen_name: '新浪热点' } } };
            }
            // 第二次响应省略 visible，验证从请求体 visible=1 回退提取
            return { ok: 1, data: { mblogid: 'RtPriv100', idstr: '5399999999999997', text_raw: '#私密测试#', user: { screen_name: '新浪热点' } } };
          },
        };
      },
    }),
  };
  win.window = win;
  const ctx = { window: win, Date, Map, String, Boolean, JSON, URLSearchParams };
  vm.createContext(ctx);
  vm.runInContext(obsSource, ctx);

  await win.fetch('/ajax/statuses/repost', { method: 'POST' });
  await win.fetch('/ajax/statuses/update', { method: 'GET' });
  await win.fetch('/ajax/statuses/update', { method: 'POST', body: 'content=%23测试%23&visible=0' });
  await win.fetch('/ajax/statuses/update', { method: 'POST', body: 'content=%23私密测试%23&visible=1' });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(posted.length, 2);
  assert.equal(posted[0].origin, 'https://weibo.com');
  assert.equal(posted[0].msg.source, 'wb-sync-post-observer');
  assert.equal(posted[0].msg.type, 'WEIBO_POST_CREATED');
  assert.equal(posted[0].msg.payload.bid, 'RtTest99');
  assert.equal(posted[0].msg.payload.author, '新浪热点');
  assert.equal(posted[0].msg.payload.visibleType, 0);
  assert.equal(posted[0].msg.payload.visibleListId, 0);
  assert.equal(posted[1].msg.payload.bid, 'RtPriv100');
  assert.equal(posted[1].msg.payload.visibleType, 1);
});

test('文档/定时/商业热搜/重复话题词自动跳过（含已发账本 fullContent、待确认队列、24h已自动散列与24h取消记住），且不误伤安全演练与普通热搜历史', async () => {
  const { c, store } = setupSw({
    autoRelayConfig: { enabled: true, sourceAccount: '新浪热点', presetId: 'p1', mode: 'countdown', delaySec: 8 },
    quickPostAccountPresets: [
      { id: 'p1', name: '默认散列组', accounts: ['新浪热点', '微资讯', '新浪民生'] },
    ],
    scheduledTasks: [
      { id: 's1', content: '#定时商业话题# 正文', status: 'pending' },
      { id: 's2', content: '旧正文', localOverrides: { content: '#前端改写定时话题# 新正文' }, status: 'pending' },
    ],
    cachedScannedTasks: [
      { row: 12, content: '#云文档扫描商业话题# 活动详情' },
    ],
    cachedParsedTasks: [
      { content: '#任务解析商业话题# 品牌发布' },
    ],
    publishLedger: [
      { id: 'l1', docUrl: 'https://docs.qq.com/sheet/abc', fullContent: '#文档已发商业话题# 详情', mode: '真实发布', dryRun: false },
      { id: 'l2', fullContent: '#近期快捷直发过的话题# 详情', mode: '散列发布', dryRun: false },
      { id: 'l3', fullContent: '#仅安全演练话题# 详情', mode: '安全演练', dryRun: true }, // 演练不得误拦截
    ],
    hotsearchHistory: [
      { id: 'h1', topic: '#联通元景数字员工您的工作搭子#', topicType: '商业' },
      { id: 'h2', topic: '#普通社会热搜#', topicType: '热点' }, // 普通热搜历史不得误拦截
    ],
  });

  let hostCheckCalls = 0;
  c.inspectTopicViaHttp = async () => {
    hostCheckCalls += 1;
    return { hostStatus: 'self', loginRequired: false };
  };
  c.startPipeline = async (cfg) => ({ published: cfg.selectedTasks.length });

  // 1. 命中 5 类文档/定时/商业热搜真源 + 近期已发账本 -> 0ms 本地跳过，连 s.weibo.com 都不查
  const blockedCases = [
    ['定时商业话题', 'doc_topic', '定时管理'],
    ['前端改写定时话题', 'doc_topic', '定时管理'],
    ['云文档扫描商业话题', 'doc_topic', '云文档扫描缓存'],
    ['任务解析商业话题', 'doc_topic', '任务解析缓存'],
    ['文档已发商业话题', 'duplicate_topic', '文档/定时已发记录'],
    ['联通元景数字员工您的工作搭子', 'doc_topic', '热搜商业记录'],
    ['近期快捷直发过的话题', 'duplicate_topic', '近期已发账本'],
  ];
  for (const [idx, [topic, expectedReason, expectedSrc]] of blockedCases.entries()) {
    c.fetchWeiboStatusForCopyBridge = async () => ({
      textRaw: `#${topic}# 公开原创正文`,
      imageUrls: [],
      isVideo: false,
      isVote: false,
      author: '新浪热点',
      isRetweet: false,
      visibleType: 0,
      visibleListId: 0,
    });
    const res = await c.handleAutoRelayDetected({ bid: `BD${idx}`, mid: `600${idx}`, author: '新浪热点', visibleType: 0 });
    assert.equal(res.ignored, true);
    assert.equal(res.reason, expectedReason);
    assert.equal(res.source, expectedSrc);
  }
  assert.equal(hostCheckCalls, 0);

  // 2. 安全演练账本 & 普通热点热搜历史 -> 绝不误拦截
  for (const [idx, topic] of ['仅安全演练话题', '普通社会热搜'].entries()) {
    c.fetchWeiboStatusForCopyBridge = async () => ({
      textRaw: `#${topic}# 最新进展`,
      imageUrls: [],
      isVideo: false,
      isVote: false,
      author: '新浪热点',
      isRetweet: false,
      visibleType: 0,
      visibleListId: 0,
    });
    const res = await c.handleAutoRelayDetected({ bid: `BN${idx}`, mid: `610${idx}`, author: '新浪热点', visibleType: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.shouldPrompt, true);
  }
  assert.equal(hostCheckCalls, 2);

  // 3. 待确认队列中的同话题防重 + 执行后24h内同话题防重
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#同话题防重复测试# 第一条首发',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const pendingFirst = await c.handleAutoRelayDetected({ bid: 'BS1', mid: '6301', author: '新浪热点', visibleType: 0 });
  assert.equal(pendingFirst.shouldPrompt, true);

  // 待确认尚未点发送时，同话题第二条立刻被拦截
  const whilePending = await c.handleAutoRelayDetected({ bid: 'BS2', mid: '6302', author: '新浪热点', visibleType: 0 });
  assert.equal(whilePending.ignored, true);
  assert.equal(whilePending.reason, 'duplicate_topic');
  assert.equal(whilePending.source, '待确认自动散列队列');

  // 执行第一条后，记录进 24h 已自动散列话题，同话题第三条直接跳过
  const execFirst = await c.handleAutoRelayExecute(pendingFirst.relayId, 'p1');
  assert.equal(execFirst.ok, true);
  const afterSent = await c.handleAutoRelayDetected({ bid: 'BS3', mid: '6303', author: '新浪热点', visibleType: 0 });
  assert.equal(afterSent.ignored, true);
  assert.equal(afterSent.reason, 'duplicate_topic');
  assert.equal(afterSent.source, '24h内已自动散列');

  // 4. 取消后记住该话题（24h内同话题新博文自动跳过）
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#临时商业活动# 第一条',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const firstPrompt = await c.handleAutoRelayDetected({ bid: 'BM1', mid: '6201', author: '新浪热点', visibleType: 0 });
  assert.equal(firstPrompt.shouldPrompt, true);
  const cancelRes = await c.handleAutoRelayCancel(firstPrompt.relayId);
  assert.equal(cancelRes.ok, true);
  assert.deepEqual([...cancelRes.mutedTopics], ['临时商业活动']);

  const beforeCalls = hostCheckCalls;
  const secondSameTopic = await c.handleAutoRelayDetected({ bid: 'BM2', mid: '6202', author: '新浪热点', visibleType: 0 });
  assert.equal(secondSameTopic.ignored, true);
  assert.equal(secondSameTopic.reason, 'muted_topic');
  assert.equal(hostCheckCalls, beforeCalls);

  // 5. 超过 24 小时后自动失效，允许再次触发
  store.__autoRelayMutedTopics__ = [
    { key: '临时商业活动', topic: '临时商业活动', mutedAt: Date.now() - 25 * 60 * 60 * 1000 },
  ];
  const afterExpire = await c.handleAutoRelayDetected({ bid: 'BM3', mid: '6203', author: '新浪热点', visibleType: 0 });
  assert.equal(afterExpire.ok, true);
  assert.equal(afterExpire.shouldPrompt, true);
});

test('多话题自动散列排重：有新话题词即放行、全部话题24h内发过才拦截、账本超24h失效、快捷发博row>0不误归文档、商业/待发定时仍一票否决', async () => {
  const now = Date.now();
  const { c, store } = setupSw({
    autoRelayConfig: { enabled: true, sourceAccount: '新浪热点', presetId: 'p1', mode: 'countdown', delaySec: 8 },
    quickPostAccountPresets: [
      { id: 'p1', name: '默认散列组', accounts: ['新浪热点', '微资讯', '新浪民生'] },
    ],
    scheduledTasks: [
      { id: 'sp1', content: '#待发商业排期词# 商业正文', status: 'pending' },
      { id: 'sd1', content: '#已完成旧定时话题# 旧正文', status: 'done' },
    ],
    publishLedger: [
      // 模拟快捷直发/散列写入（row: 1 但 docUrl 为空）
      { id: 'lq1', docUrl: '', row: 1, fullContent: '#南大碎尸案# 此前快捷发过', mode: '散列发布', dryRun: false, timestamp: now - 2 * 60 * 60 * 1000 },
      // 超过 24 小时的历史已发记录
      { id: 'lold', docUrl: '', row: 1, fullContent: '#前天发过的旧话题# 旧闻', mode: '真实发布', dryRun: false, timestamp: now - 26 * 60 * 60 * 1000 },
      // 24h 内已发文档记录
      { id: 'ldoc', docUrl: 'https://docs.qq.com/sheet/xyz', row: 5, fullContent: '#已完成旧定时话题# 旧正文', mode: '真实发布', dryRun: false, timestamp: now - 3 * 60 * 60 * 1000 },
    ],
    hotsearchHistory: [
      { id: 'hb1', topic: '#商业品牌主词#', topicType: '商业' },
    ],
  });

  c.inspectTopicViaHttp = async () => ({ hostStatus: 'self', loginRequired: false });
  c.startPipeline = async (cfg) => ({ published: cfg.selectedTasks.length });

  // 1. 博文含新话题 + 第三话题带 24h 内发过的 #南大碎尸案# -> 有新话题词，必须放行
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#新进展主话题# #次级新话题# #南大碎尸案# 最新消息',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const rWithNew = await c.handleAutoRelayDetected({ bid: 'MN1', mid: '9101', author: '新浪热点', visibleType: 0, now });
  assert.equal(rWithNew.ok, true);
  assert.equal(rWithNew.shouldPrompt, true);

  // 执行散列后，所有 3 个话题都应写入 __autoRelaySentTopics__
  const execMulti = await c.handleAutoRelayExecute(rWithNew.relayId, 'p1');
  assert.equal(execMulti.ok, true);
  const sentKeys = (store.__autoRelaySentTopics__ || []).map((e) => e.topic);
  assert.ok(sentKeys.includes('新进展主话题'));
  assert.ok(sentKeys.includes('次级新话题'));
  assert.ok(sentKeys.includes('南大碎尸案'));

  // 2. 再次发布完全重复的多话题（即便拆开命中不同24h来源：已自动散列 + 文档已发记录）-> 0 个新话题，必须拦截
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#次级新话题# #已完成旧定时话题# 完全重复组合',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const rAllDup = await c.handleAutoRelayDetected({ bid: 'MN2', mid: '9102', author: '新浪热点', visibleType: 0, now });
  assert.equal(rAllDup.ignored, true);
  assert.equal(rAllDup.reason, 'duplicate_topic');
  assert.equal(rAllDup.source, '24h内已自动散列/文档/定时已发记录');

  // 3. 单独发布 #南大碎尸案#（来自 row:1 但 docUrl 为空的快捷发博）-> 准确归类为 24h内已自动散列/近期已发账本，不再误标文档/定时
  store.__autoRelaySentTopics__ = [];
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#南大碎尸案# 单话题重复',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const rQuickDup = await c.handleAutoRelayDetected({ bid: 'MN3', mid: '9103', author: '新浪热点', visibleType: 0, now });
  assert.equal(rQuickDup.ignored, true);
  assert.equal(rQuickDup.reason, 'duplicate_topic');
  assert.equal(rQuickDup.source, '近期已发账本');

  // 4. 超过 24 小时的历史账本记录不再拦截
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#前天发过的旧话题# 隔天新动态',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  const rExpired = await c.handleAutoRelayDetected({ bid: 'MN4', mid: '9104', author: '新浪热点', visibleType: 0, now });
  assert.equal(rExpired.ok, true);
  assert.equal(rExpired.shouldPrompt, true);

  // 5. 商业热搜词 / 待发定时任务 即使拼了全新副话题，仍严格一票否决（ANY）
  for (const [idx, [textRaw, expectedSrc]] of [
    ['#全新副话题1# #商业品牌主词# 推广', '热搜商业记录'],
    ['#全新副话题2# #待发商业排期词# 活动', '定时管理'],
  ].entries()) {
    c.fetchWeiboStatusForCopyBridge = async () => ({
      textRaw,
      imageUrls: [],
      isVideo: false,
      isVote: false,
      author: '新浪热点',
      isRetweet: false,
      visibleType: 0,
      visibleListId: 0,
    });
    const rStrict = await c.handleAutoRelayDetected({ bid: `MS${idx}`, mid: `920${idx}`, author: '新浪热点', visibleType: 0, now });
    assert.equal(rStrict.ignored, true);
    assert.equal(rStrict.reason, 'doc_topic');
    assert.equal(rStrict.source, expectedSrc);
  }
});

test('暂无主持人且无其他账号发博（独家首发）直接放行，已有其他账号带精确话题发博则拦截，且自动忽略微博搜索补位的不相干旧博', async () => {
  const { c } = setupSw({
    autoRelayConfig: { enabled: true, sourceAccount: '新浪热点', presetId: 'p1', mode: 'countdown', delaySec: 8 },
    quickPostAccountPresets: [
      { id: 'p1', name: '默认散列组', accounts: ['新浪热点', '微资讯', '新浪民生'] },
    ],
  });

  // 1. 测试 extractExactTopicOtherAuthorsFromMobileCards：忽略搜索补位的不相干旧话题，只认精确 #话题# 的非源账号
  const mixedCards = [
    { mblog: { text: '【#男子称高空作业时安全绳遭恶意破坏#】首发', user: { screen_name: '新浪热点' } } },
    { mblog: { text: '#工人高空作业安全绳疑被割断# 2022年旧闻补位', user: { screen_name: 'Hello海洲' } } },
  ];
  assert.deepEqual(
    [...c.extractExactTopicOtherAuthorsFromMobileCards(mixedCards, '男子称高空作业时安全绳遭恶意破坏', '新浪热点')],
    []
  );

  const otherCards = [
    ...mixedCards,
    { card_group: [{ mblog: { text: '#男子称高空作业时安全绳遭恶意破坏# 其他媒体已发', user: { screen_name: '澎湃新闻' } } }] },
  ];
  assert.deepEqual(
    [...c.extractExactTopicOtherAuthorsFromMobileCards(otherCards, '男子称高空作业时安全绳遭恶意破坏', '新浪热点')],
    ['澎湃新闻']
  );

  // 2. 暂无主持人 + 实时/综合均无其他账号发过精确话题 -> 独家首发直接放行，不等待！
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#男子称高空作业时安全绳遭恶意破坏# 12月31日河南周口 http://t.cn/AX8Kt60v',
    imageUrls: [],
    isVideo: true,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  c.inspectTopicViaHttp = async () => ({ hostStatus: 'none', canApply: true });
  c.inspectTopicHostViaMobileJson = async () => ({
    hostStatus: 'none',
    hostName: '',
    otherAuthors: [],
    otherAuthorsChecked: true,
  });

  const rExclusive = await c.handleAutoRelayDetected({ bid: 'RyvEx1', mid: '7001', author: '新浪热点', visibleType: 0 });
  assert.equal(rExclusive.ok, true);
  assert.equal(rExclusive.shouldPrompt, true);
  assert.equal(rExclusive.presetName, '默认散列组');
  assert.equal(rExclusive.accountCount, 2);

  // 3. 暂无主持人 + 已有其他账号发过精确话题 -> 直接跳过拦截
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#别人先发的无主持话题# 跟发正文',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  c.inspectTopicHostViaMobileJson = async () => ({
    hostStatus: 'none',
    hostName: '',
    otherAuthors: ['澎湃新闻'],
    otherAuthorsChecked: true,
  });

  const rCrowded = await c.handleAutoRelayDetected({ bid: 'RyvCr1', mid: '7002', author: '新浪热点', visibleType: 0 });
  assert.equal(rCrowded.ignored, true);
  assert.equal(rCrowded.reason, 'topic_host_mismatch');
  assert.match(rCrowded.detail, /澎湃新闻/);

  // 4. 暂无主持人但无法核对其他账号（otherAuthorsChecked=false）-> fail-closed 拦截
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#无法核实是否独家话题# 正文',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  c.inspectTopicHostViaMobileJson = async () => ({
    hostStatus: 'none',
    hostName: '',
    otherAuthors: [],
    otherAuthorsChecked: false,
  });
  const rUnchecked = await c.handleAutoRelayDetected({ bid: 'RyvUn1', mid: '7003', author: '新浪热点', visibleType: 0 });
  assert.equal(rUnchecked.ignored, true);
  assert.equal(rUnchecked.reason, 'topic_host_mismatch');
});

test('notifyCriticalDesktopAlert 仅对核心异常发桌面通知并遵守5分钟同类冷却', () => {
  const { c } = setupSw();
  const created = [];
  c.chrome.notifications = {
    create: async (id, opts) => { created.push({ id, opts }); },
  };
  c.chrome.runtime.getURL = (p) => `chrome-extension://mock/${p}`;

  const t0 = 1_700_000_000_000;
  // 普通错误不弹窗
  assert.equal(c.notifyCriticalDesktopAlert('某次轻微解析警告', t0), false);
  // 登录态失效立即弹窗
  assert.equal(c.notifyCriticalDesktopAlert('发稿中台登录态失效，请重新登录', t0), true);
  assert.equal(created.length, 1);
  assert.equal(created[0].opts.title, '微博助手 · 登录态失效');
  // 5分钟内同类重复错误被冷却抑制
  assert.equal(c.notifyCriticalDesktopAlert('发稿中台登录态失效，请重新登录', t0 + 60_000), false);
  assert.equal(created.length, 1);
  // 不同类别（定时失败）可独立提醒
  assert.equal(c.notifyCriticalDesktopAlert('定时任务执行失败: 网络超时', t0 + 60_000), true);
  assert.equal(created.length, 2);
  assert.equal(created[1].opts.title, '微博助手 · 定时发布异常');
  // 超过5分钟冷却后允许再次提醒
  assert.equal(c.notifyCriticalDesktopAlert('发稿中台登录态失效，请重新登录', t0 + 6 * 60_000), true);
  assert.equal(created.length, 3);
});

test('handlePrepareCardScatterRelay 为微博卡片原地散列准备8秒可取消任务，拒绝投票博且取消时不误屏蔽话题', async () => {
  const { c, store } = setupSw({
    quickPostAccountPresets: [
      { id: 'p1', name: '热点矩阵组', accounts: ['新浪热点', '微资讯', '新浪民生'] },
    ],
    disabledAccounts: ['新浪民生'],
    silentMode: true,
  });

  // 投票博拦截
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#投票测试# https://vote.weibo.com/h5/index/index?vote_id=1',
    imageUrls: [],
    isVideo: false,
    isVote: true,
  });
  const rVote = await c.handlePrepareCardScatterRelay({ bid: 'BV1', presetId: 'p1' });
  assert.equal(rVote.ok, false);
  assert.match(rVote.error, /投票/);

  // 正常卡片 -> 准备 8s 可取消倒计时任务（保留手动选组内所有未停用账号）
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#原地散列测试# 完整正文内容',
    imageUrls: [],
    isVideo: false,
    isVote: false,
  });
  const rOk = await c.handlePrepareCardScatterRelay({ bid: 'BC1', presetId: 'p1' });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.shouldPrompt, true);
  assert.equal(rOk.mode, 'countdown');
  assert.equal(rOk.delaySec, 8);
  assert.equal(rOk.accountCount, 2);

  // 手动卡片散列点击取消时，不把话题写入24h静音列表
  const cancelRes = await c.handleAutoRelayCancel(rOk.relayId);
  assert.equal(cancelRes.ok, true);
  assert.deepEqual([...cancelRes.mutedTopics], []);
  assert.equal(store.__autoRelayMutedTopics__, undefined);

  // 遵循快捷直发「0秒立即散列」模式设置（即使未勾选自动散列，点击卡片散列也直接触发不弹倒计时窗）
  store.autoRelayConfig = { enabled: false, mode: 'instant', delaySec: 8 };
  const dispatched = [];
  c.dispatchAutoRelayScatter = async (opts) => {
    dispatched.push(opts);
    return { ok: true, queued: false };
  };
  const rInstant = await c.handlePrepareCardScatterRelay({ bid: 'BC2', presetId: 'p1' });
  assert.equal(rInstant.ok, true);
  assert.equal(rInstant.firedImmediately, true);
  assert.equal(rInstant.shouldPrompt, undefined);
  assert.equal(rInstant.mode, 'instant');
  assert.equal(dispatched.length, 1);
  assert.deepEqual([...dispatched[0].accounts], ['新浪热点', '微资讯']);
  // 选中分组散列后自动持久化为卡片默认散列分组
  assert.equal(store.__cardScatterDefaultPresetId__, 'p1');
});

test('runPreSchedulePlatformLoginCheck 仅在20分钟内有待发定时时预检登录态，401触发桌面预警，网络异常不误报，新Token自动解除预警', async () => {
  const now = 1_700_000_000_000;
  const { c, store } = setupSw({
    scheduledTasks: [
      { id: 'st1', status: 'pending', dryRun: false, account: '新浪热点', fireAtTimestamp: now + 60 * 60 * 1000 },
    ],
    __platformAuthTokenCache__: { token: 'tok_old', updatedAt: now - 10_000 },
  });
  const createdNotifs = [];
  c.chrome.notifications = { create: async (id, opts) => { createdNotifs.push({ id, opts }); } };
  c.chrome.runtime.getURL = (p) => `chrome-extension://mock/${p}`;
  c.chrome.tabs = { ...(c.chrome.tabs || {}), query: async () => [] };

  let fetchCount = 0;
  let mockResp = { ok: true, status: 200, text: async () => JSON.stringify({ code: 401, data: {}, msg: '未登录' }) };
  c.fetch = async () => { fetchCount += 1; return mockResp; };

  // 1. 距下次定时还有 60 分钟 -> 直接跳过，0 网络请求
  const rFar = await c.runPreSchedulePlatformLoginCheck({ now });
  assert.equal(rFar.skipped, true);
  assert.equal(rFar.reason, 'no_upcoming');
  assert.equal(fetchCount, 0);

  // 2. 10 分钟后有待发定时，但接口返回 HTTP 500 网络异常 -> 判 unknown，绝不误报
  store.scheduledTasks = [
    { id: 'st2', status: 'pending', dryRun: false, account: '新浪热点', fireAtTimestamp: now + 10 * 60 * 1000 },
  ];
  mockResp = { ok: false, status: 500, text: async () => 'server error' };
  const rNetErr = await c.runPreSchedulePlatformLoginCheck({ now });
  assert.equal(rNetErr.status, 'unknown');
  assert.equal(fetchCount, 1);
  assert.equal(createdNotifs.length, 0);

  // 3. 接口明确返回 code: 401 未登录 -> 落盘 expired 并弹出桌面通知
  mockResp = { ok: true, status: 200, text: async () => JSON.stringify({ code: 401, data: {}, msg: '未登录' }) };
  const rExpired = await c.runPreSchedulePlatformLoginCheck({ now: now + 1000 });
  assert.equal(rExpired.status, 'expired');
  assert.equal(store.__platformLoginPrecheckState__?.status, 'expired');
  assert.equal(createdNotifs.length, 1);
  assert.equal(createdNotifs[0].opts.title, '微博助手 · 登录态失效');
  assert.match(createdNotifs[0].opts.message, /新浪热点/);

  // 4. 5 分钟冷却内不重复发请求
  const rCool = await c.runPreSchedulePlatformLoginCheck({ now: now + 60_000 });
  assert.equal(rCool.skipped, true);
  assert.equal(rCool.reason, 'cooldown');
  assert.equal(fetchCount, 2);

  // 5. 用户重新登录中台同步新 token -> 立即自动解除 expired 预警状态
  await c.handleSyncPlatformAuthToken({ token: 'tok_new_valid' });
  assert.equal(store.__platformAuthTokenCache__?.token, 'tok_new_valid');
  assert.equal(store.__platformLoginPrecheckState__?.status, 'ok');
});

test('自动散列生效时段(含跨午夜)与自定义倒计时秒数(3~60s)控制生效', async () => {
  const { c, store } = setupSw({
    autoRelayConfig: {
      enabled: true,
      sourceAccount: '新浪热点',
      presetId: 'p1',
      mode: 'countdown',
      delaySec: 45,
      timeWindowEnabled: true,
      startTime: '08:00',
      endTime: '23:00',
    },
    quickPostAccountPresets: [
      { id: 'p1', name: '分组5', accounts: ['新浪热点', '微资讯'] },
    ],
  });
  c.fetchWeiboStatusForCopyBridge = async () => ({
    textRaw: '#时段测试话题# 正文内容',
    imageUrls: [],
    isVideo: false,
    isVote: false,
    author: '新浪热点',
    isRetweet: false,
    visibleType: 0,
    visibleListId: 0,
  });
  c.inspectTopicHostViaMobileJson = async () => ({ hostStatus: 'self', hostName: '新浪热点' });

  // 1. 凌晨 03:30 不在 08:00-23:00 内 -> 自动跳过
  const tsNight = new Date(2027, 0, 1, 3, 30, 0).getTime();
  const rOut = await c.handleAutoRelayDetected({ bid: 'TW1', mid: '9101', author: '新浪热点', visibleType: 0, now: tsNight });
  assert.equal(rOut.ignored, true);
  assert.equal(rOut.reason, 'outside_time_window');

  // 2. 白天 10:15 在时段内 -> 正常放行且透传自定义 45 秒倒计时
  const tsDay = new Date(2027, 0, 1, 10, 15, 0).getTime();
  const rIn = await c.handleAutoRelayDetected({ bid: 'TW2', mid: '9102', author: '新浪热点', visibleType: 0, now: tsDay });
  assert.equal(rIn.ok, true);
  assert.equal(rIn.shouldPrompt, true);
  assert.equal(rIn.delaySec, 45);

  // 3. 跨午夜时段 22:00-02:00：01:30 放行，12:00 拦截
  const crossCfg = c.normalizeAutoRelayConfig({ timeWindowEnabled: true, startTime: '22:00', endTime: '02:00', delaySec: 99 });
  assert.equal(crossCfg.delaySec, 60); // 上限 60s
  assert.equal(c.isWithinAutoRelayTimeWindow(crossCfg, new Date(2027, 0, 1, 1, 30, 0).getTime()), true);
  assert.equal(c.isWithinAutoRelayTimeWindow(crossCfg, new Date(2027, 0, 1, 12, 0, 0).getTime()), false);
});

test('fetchWeiboStatusForCopyBridge 解码微博接口返回的 &#39; 等 HTML 实体，防止 #39; 错配并破坏后续话题词', async () => {
  const { c } = setupSw({});
  c.getWeiboXsrfTokenSafe = async () => '';
  c.fetch = async (url) => {
    if (String(url).includes('/ajax/statuses/longtext')) {
      return {
        ok: true,
        json: async () => ({
          ok: 1,
          data: {
            longTextContent:
              '争执过程中，司机还称“I&#39;m the boss on the bus.” &amp; &quot;Go!&quot; #挪威司机拒载中国游客撂话我说了算#',
          },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        ok: 1,
        mblogid: 'NorBus1',
        isLongText: true,
        text_raw: '争执过程中，司机还称“I&#39;m the boss...”',
        user: { screen_name: '新浪热点' },
        visible: { type: 0, list_id: 0 },
      }),
    };
  };

  const data = await c.fetchWeiboStatusForCopyBridge('NorBus1');
  assert.ok(data);
  assert.equal(
    data.textRaw,
    '争执过程中，司机还称“I\'m the boss on the bus.” & "Go!" #挪威司机拒载中国游客撂话我说了算#'
  );
  assert.equal(data.textRaw.includes('&#39;'), false);
  const tags = [...c.extractAutoRelayHashtags(data.textRaw)];
  assert.deepEqual(tags, ['挪威司机拒载中国游客撂话我说了算']);

  // 顺带验证双转义 &amp;#39; 与十六进制 &#x27;
  assert.equal(c.decodeWeiboHtmlEntities('I&amp;#39;m &#x27;ok&#x27; &lt;a&gt;'), "I'm 'ok' <a>");

  // 2. inline longText.longTextContent 与截断 text_raw 并存时优先完整长文，且 <br/> 保留换行
  c.fetch = async () => ({
    ok: true,
    json: async () => ({
      ok: 1,
      mblogid: 'NorBus2',
      isLongText: true,
      text_raw: '截断140字预览...',
      longText: {
        longTextContent: '第一段“I&#39;m here”<br/>第二段详情 #完整长文不截断#',
      },
      user: { screen_name: '新浪热点' },
      visible: { type: 0, list_id: 0 },
    }),
  });
  const longInline = await c.fetchWeiboStatusForCopyBridge('NorBus2');
  assert.equal(longInline.textRaw, '第一段“I\'m here”\n第二段详情 #完整长文不截断#');

  // 3. 正文含其他网页 t.cn 短链时仍精准补拼视频短链，不重复拼同一视频短链
  assert.equal(
    c.appendVideoShortUrlIfMissing('详情见 http://t.cn/NEWS999 #测试#', 'http://t.cn/VID123'),
    '详情见 http://t.cn/NEWS999 #测试# http://t.cn/VID123'
  );
  assert.equal(
    c.appendVideoShortUrlIfMissing('正文 https://t.cn/VID123 #测试#', 'http://t.cn/VID123'),
    '正文 https://t.cn/VID123 #测试#'
  );

  // 4. 移动端卡片提取其他作者精确话题时先解码 &#39;，不误拆真实话题
  const entityCards = [
    {
      mblog: {
        text: 'He said I&#39;m fine #实体解码话题测试#',
        user: { screen_name: '其他媒体' },
      },
    },
  ];
  assert.deepEqual(
    [...c.extractExactTopicOtherAuthorsFromMobileCards(entityCards, '实体解码话题测试', '新浪热点')],
    ['其他媒体']
  );
});
