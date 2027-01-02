const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function setupGlobals(fetchImpl) {
  global.chrome = {
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
      },
    },
  };
  if (fetchImpl) {
    global.fetch = fetchImpl;
  }
}

setupGlobals();

const hw = require(path.join(__dirname, "..", "background", "hotsearch_writer.js"));

test("默认配置默认启用仅本地离线 OCR，并预填模型与目标腾讯文档", () => {
  const cfg = hw.normalizeHotsearchConfig();
  assert.equal(cfg.ocrMode, "local_only");
  assert.equal(cfg.primary.name, "Google Gemini 官方");
  assert.equal(cfg.primary.model, "gemini-3.6-flash");
  assert.ok(cfg.primary.apiKey.startsWith("AIza"));
  assert.equal(cfg.fallback.enabled, true);
  assert.equal(cfg.fallback.model, "qwen3-vl-plus");
  assert.equal(cfg.docUrl, "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y");
  assert.equal(cfg.sheetId, "bvt6zy");
});

test("支持自定义模型与表格配置覆盖默认值", () => {
  const cfg = hw.normalizeHotsearchConfig({
    docUrl: "https://docs.qq.com/sheet/CUSTOM123?tab=xyz999",
    sheetId: "xyz999",
    primary: {
      name: "自定义中转",
      apiBase: "https://example.com/v1/",
      apiKey: "sk-custom-123",
      model: "gpt-4o",
    },
    fallback: {
      enabled: false,
      name: "备用",
      apiBase: "",
      apiKey: "",
      model: "",
    },
  });
  assert.equal(cfg.primary.apiBase, "https://example.com/v1");
  assert.equal(cfg.primary.apiKey, "sk-custom-123");
  assert.equal(cfg.primary.model, "gpt-4o");
  assert.equal(cfg.fallback.enabled, false);
  assert.equal(cfg.sheetId, "xyz999");
});

test("buildHotsearchRow 规则层正确映射实时上升、垂直榜单与主持人通知", () => {
  const fixedDate = new Date("2026-11-20T12:00:00+08:00");

  const rising = hw.buildHotsearchRow(
    { topic: "测试话题", host: "新浪热点", board_type: null, has_rising: true, has_hotsearch: false },
    { business: false, now: fixedDate }
  );
  assert.deepEqual(rising.row, ["11月20日", "#测试话题#", "新浪热点", "", "", "", "", "热点", "实时"]);

  const board = hw.buildHotsearchRow(
    { topic: "#电影首映#", host: "", board_type: "文娱TOP30", has_rising: false, has_hotsearch: true },
    { business: true, now: fixedDate }
  );
  assert.deepEqual(board.row, ["11月20日", "#电影首映#", "", "文娱", "", "", "", "商业", "热搜"]);

  const notice = hw.buildHotsearchRow(
    { notice: true, notice_topic: "#通知话题#", notice_host: "新浪新闻" },
    { business: false, now: fixedDate }
  );
  assert.deepEqual(notice.row, ["11月20日", "#通知话题#", "新浪新闻", "主榜", "", "", "", "热点", "热搜"]);

  assert.throws(
    () => hw.buildHotsearchRow({ topic: "#冲突#", board_type: "体育", has_rising: true, has_hotsearch: false }),
    /冲突/
  );
  assert.throws(
    () => hw.buildHotsearchRow({ topic: "#无标签#", board_type: null, has_rising: false, has_hotsearch: false }),
    /跳过/
  );
});

test("parseHotsearchText 正确解析主持人通知与普通话题文本", () => {
  const fixedDate = new Date("2026-11-20T12:00:00+08:00");
  const res = hw.parseHotsearchText(
    "亲爱的@新浪热点，您主持的#周末好去处#已经成功登上微博热搜！",
    { business: false, now: fixedDate }
  );
  assert.deepEqual(res.row, ["11月20日", "#周末好去处#", "新浪热点", "主榜", "", "", "", "热点", "热搜"]);

  const res2 = hw.parseHotsearchText("#城市漫步# 实时上升", { business: true, now: fixedDate });
  assert.deepEqual(res2.row, ["11月20日", "#城市漫步#", "", "", "", "", "", "商业", "实时"]);
});

test("recognizeHotsearchImage 主模型失败时自动切换兜底模型", async () => {
  const calls = [];
  setupGlobals(async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, model: body.model });
    if (body.model === "gemini-3.6-flash") {
      return { ok: false, status: 503, text: async () => "upstream unavailable" };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: '```json\n{"topic":"#兜底成功#","board_type":"社会","host":"新浪热点","has_rising":false,"has_hotsearch":true,"notice":false}\n```',
              },
            },
          ],
        }),
    };
  });

  const result = await hw.recognizeHotsearchImage("data:image/jpeg;base64,AAAA", {
    ocrMode: "cloud_only",
    primary: {
      name: "Google Gemini 官方",
      apiBase: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "mock-primary-key",
      model: "gemini-3.6-flash",
    },
    fallback: {
      enabled: true,
      name: "阿里云百炼 DashScope",
      apiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKey: "mock-fallback-key",
      model: "qwen3-vl-plus",
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, "gemini-3.6-flash");
  assert.equal(calls[1].model, "qwen3-vl-plus");
  assert.equal(result.usedFallback, true);
  assert.equal(result.raw.topic, "#兜底成功#");
});

test("directWriteHotsearchRowToDoc 支持新增空行、同话题更新及只读保护", async () => {
  const cells = new Map([
    ["0:0", "日期"],
    ["0:1", "话题词"],
    ["1:0", "11月19日"],
    ["1:1", "#这是一个很长的完整话题截断测试...#"],
    ["1:4", "第3名"],
  ]);

  const refStyle = { sz: 11, ff: "微软雅黑" };
  const richPayloads = [];
  let dropCol7Once = true;

  const mockSheet = {
    getSheetId: () => "lqs80s",
    getSheetName: () => "2026",
    getRowCount: () => 20,
    getIsInitialized: () => true,
    isReadOnly: () => false,
    getCellDataAtPosition: (r, c) => {
      const v = cells.get(`${r}:${c}`);
      if (v === undefined) return null;
      return r === 1 && c === 1 ? { text: v, richString: { r: [{ rPr: refStyle, t: v, type: 1 }] } } : { text: v };
    },
  };

  global.window = {
    SpreadsheetApp: {
      workbook: {
        isReadOnly: () => false,
        worksheetManager: { sheetList: [mockSheet] },
      },
      e2eTools: {
        getCellEditValue: (_wb, _r, _c, _sid, cell) => (cell ? cell.text : ""),
      },
      behaviorApi: {
        cellApi: {
          setSingleValue: async (payload) => {
            richPayloads.push(payload);
            if (payload.rowIndex === 2 && payload.colIndex === 7 && dropCol7Once) {
              dropCol7Once = false;
              return { ok: true };
            }
            cells.set(`${payload.rowIndex}:${payload.colIndex}`, payload.text);
            return { ok: true };
          },
        },
      },
    },
  };

  // 1. 新增行写入第 3 行（索引 2）：第 8 列首次丢弃应自动重试成功；B列继承 rPr，下拉列不注入 richString
  const addRes = await hw.directWriteHotsearchRowToDoc("lqs80s", [
    "11月20日", "#全新热搜#", "新浪热点", "社会", "", "", "", "商业", "热搜",
  ]);
  assert.equal(addRes.ok, true);
  assert.equal(addRes.isUpdate, false);
  assert.equal(addRes.row, 3);
  assert.equal(cells.get("2:1"), "#全新热搜#");
  assert.equal(cells.get("2:7"), "商业");
  assert.equal(cells.get("2:8"), "热搜");
  const col1Payload = richPayloads.find((p) => p.rowIndex === 2 && p.colIndex === 1);
  const col7Payload = richPayloads.find((p) => p.rowIndex === 2 && p.colIndex === 7);
  assert.deepEqual(col1Payload.richString.r[0].rPr, refStyle);
  assert.equal(col7Payload.richString, undefined);

  // 2. 截断话题被完整话题更新到第 2 行（索引 1），并保留第 5 列（E列）人工数据
  const updRes = await hw.directWriteHotsearchRowToDoc("lqs80s", [
    "11月20日", "#这是一个很长的完整话题截断测试完整版#", "新浪热点", "文娱", "", "", "", "热点", "热搜",
  ]);
  assert.equal(updRes.ok, true);
  assert.equal(updRes.isUpdate, true);
  assert.equal(updRes.row, 2);
  assert.equal(cells.get("1:1"), "#这是一个很长的完整话题截断测试完整版#");
  assert.equal(cells.get("1:4"), "第3名");

  // 2b. 二次更新若新截图缺失主持人(C列)或榜单类型(D列)，保留原非空单元格不清空
  const partialUpdRes = await hw.directWriteHotsearchRowToDoc("lqs80s", [
    "11月20日", "#这是一个很长的完整话题截断测试完整版#", "", "", "", "", "", "热点", "实时",
  ]);
  assert.equal(partialUpdRes.ok, true);
  assert.equal(partialUpdRes.isUpdate, true);
  assert.equal(partialUpdRes.row, 2);
  assert.equal(cells.get("1:2"), "新浪热点");
  assert.equal(cells.get("1:3"), "文娱");
  assert.equal(cells.get("1:8"), "实时");

  // 3. 只读状态阻断写入
  mockSheet.isReadOnly = () => true;
  const roRes = await hw.directWriteHotsearchRowToDoc("lqs80s", [
    "11月20日", "#只读测试#", "", "", "", "", "", "热点", "热搜",
  ]);
  assert.equal(roRes.ok, false);
  assert.match(roRes.error, /只读/);

  delete global.window;
});

test("parseHotsearchOcrLines 正确解析热搜详情页、实时上升页与主持人通知截图", () => {
  const detailParsed = hw.parseHotsearchOcrLines([
    { text: "#李雪琴夸大众行云智行真行#", frame: { top: 20, left: 40 } },
    { text: "主持人：新浪出行", frame: { top: 80, left: 40 } },
    { text: "社会TOP18", frame: { top: 120, left: 40 } },
  ]);
  assert.equal(detailParsed.topic, "#李雪琴夸大众行云智行真行#");
  assert.equal(detailParsed.host, "新浪出行");
  assert.equal(detailParsed.board_type, "社会");
  assert.equal(detailParsed.has_hotsearch, true);
  assert.equal(detailParsed.has_rising, false);

  const mainAndVerticalParsed = hw.parseHotsearchOcrLines([
    { text: "#大众电动全家桶# 热搜", frame: { top: 20, left: 40 } },
    { text: "主持人：新浪热点|8家媒体发布", frame: { top: 60, left: 40 } },
    { text: "热搜榜第20位 科技榜第6位 事件|2026广州车展", frame: { top: 120, left: 40 } },
  ]);
  assert.equal(mainAndVerticalParsed.topic, "#大众电动全家桶#");
  assert.equal(mainAndVerticalParsed.host, "新浪热点");
  assert.equal(mainAndVerticalParsed.board_type, "主榜");
  assert.equal(mainAndVerticalParsed.has_hotsearch, true);

  // 同行事件标签含小数点（如 "社会TOP 1 > 事件|甘肃会宁5.8级地震"）不得把整行误判为带句号的正文
  const decimalBadgeParsed = hw.parseHotsearchOcrLines([
    { text: "#甘肃红十字会已报警#", frame: { top: 20, left: 40 } },
    { text: "#甘肃红十字会已报警# 甲热搜", frame: { top: 60, left: 40 } },
    { text: "阅读量892.6万 讨论量1029", frame: { top: 90, left: 40 } },
    { text: "主持人：新浪热点 | 24家媒体发布", frame: { top: 115, left: 40 } },
    { text: "社会TOP 1 > 事件|甘肃会宁5.8级地震", frame: { top: 145, left: 40 } },
  ]);
  assert.equal(decimalBadgeParsed.topic, "#甘肃红十字会已报警#");
  assert.equal(decimalBadgeParsed.host, "新浪热点");
  assert.equal(decimalBadgeParsed.board_type, "社会");
  assert.equal(decimalBadgeParsed.has_hotsearch, true);

  // 独立胶囊带 > 且数字 1 误识为 I 时仍能识别「社会」
  const topMisreadParsed = hw.parseHotsearchOcrLines([
    { text: "#测试社会榜#", frame: { top: 20, left: 40 } },
    { text: "主持人：新浪热点", frame: { top: 60, left: 40 } },
    { text: "社会TOP I >", frame: { top: 100, left: 40 } },
  ]);
  assert.equal(topMisreadParsed.board_type, "社会");

  const risingParsed = hw.parseHotsearchOcrLines([
    { text: "#实时上升测试话题#", frame: { top: 20, left: 40 } },
    { text: "实时上升", frame: { top: 60, left: 40 } },
    { text: "主持人：新浪热点", frame: { top: 100, left: 40 } },
  ]);
  assert.equal(risingParsed.has_rising, true);
  assert.equal(risingParsed.board_type, null);
  assert.equal(risingParsed.host, "新浪热点");

  const noticeParsed = hw.parseHotsearchOcrLines([
    { text: "亲爱的@新浪热点，您主持的#通知热搜话题#已经成功登上微博热搜！", frame: { top: 30, left: 20 } },
  ]);
  assert.equal(noticeParsed.notice, true);
  assert.equal(noticeParsed.notice_topic, "#通知热搜话题#");
  assert.equal(noticeParsed.notice_host, "新浪热点");
});

test("recognizeHotsearchImage 在 local_first 模式下本地识别成功时不调用任何云端 API", async () => {
  let fetchCalled = 0;
  setupGlobals(async () => {
    fetchCalled++;
    return { ok: true, status: 200, text: async () => "{}" };
  });
  global.chrome.offscreen = {
    createDocument: async () => {},
    hasDocument: async () => true,
  };
  global.chrome.runtime = {
    getURL: (p) => `chrome-extension://mock/${p}`,
    sendMessage: async (msg) => {
      if (msg.action === "OFFSCREEN_PING") {
        return { ok: true };
      }
      if (msg.action === "OFFSCREEN_RUN_LOCAL_OCR") {
        return {
          ok: true,
          lines: [
            { text: "#本地零成本热搜#", frame: { top: 10, left: 10 } },
            { text: "主持人：新浪热点", frame: { top: 50, left: 10 } },
            { text: "文娱榜第12位", frame: { top: 90, left: 10 } },
          ],
        };
      }
      return null;
    },
  };

  const result = await hw.recognizeHotsearchImage("data:image/jpeg;base64,AAAA", {
    ocrMode: "local_first",
  });
  assert.equal(fetchCalled, 0);
  assert.equal(result.model, "PP-OCRv4(本地免费)");
  assert.equal(result.usedFallback, false);
  assert.equal(result.raw.topic, "#本地零成本热搜#");
  assert.equal(result.raw.board_type, "文娱");
});

test("parseHotsearchOcrLines 支持折行话题、折行通知、扩展垂直榜单与 T0P 容错", () => {
  // 1. 顶部搜索框截断 + 下方两行折行完整话题 + 扩展垂直榜（财经）
  const wrappedDetail = hw.parseHotsearchOcrLines([
    { text: "#这是一个很长的微博热搜话题词测试..", frame: { top: 20, left: 40 } },
    { text: "#这是一个很长的微博热搜", frame: { top: 80, left: 20 } },
    { text: "话题词测试完整标题#", frame: { top: 110, left: 20 } },
    { text: "热搜 财经榜第8位", frame: { top: 150, left: 20 } },
    { text: "主持人：新浪财经", frame: { top: 190, left: 20 } },
  ]);
  assert.equal(wrappedDetail.topic, "#这是一个很长的微博热搜话题词测试完整标题#");
  assert.equal(wrappedDetail.board_type, "财经");
  assert.equal(wrappedDetail.host, "新浪财经");
  assert.equal(wrappedDetail.has_hotsearch, true);

  // 2. 折行主持人通知（话题与“热搜”均跨行断开）
  const wrappedNotice = hw.parseHotsearchOcrLines([
    { text: "亲爱的@新浪热点，您主持的#周末", frame: { top: 30, left: 20 } },
    { text: "一起去露营#已经成功登上微博热", frame: { top: 60, left: 20 } },
    { text: "搜！快去管理话题吧。", frame: { top: 90, left: 20 } },
  ]);
  assert.equal(wrappedNotice.notice, true);
  assert.equal(wrappedNotice.notice_topic, "#周末一起去露营#");
  assert.equal(wrappedNotice.notice_host, "新浪热点");

  // 3. T0P 误识容错 + 仅左 # 截断兜底 + 导航栏“实时”不误判实时上升
  const fallbackTopic = hw.parseHotsearchOcrLines([
    { text: "#单边井号截断测试", frame: { top: 20, left: 40 } },
    { text: "社会T0P18", frame: { top: 80, left: 20 } },
    { text: "综合 实时 热门", frame: { top: 120, left: 20 } },
  ]);
  assert.equal(fallbackTopic.topic, "#单边井号截断测试#");
  assert.equal(fallbackTopic.board_type, "社会");
  assert.equal(fallbackTopic.has_rising, false);
  assert.equal(fallbackTopic.has_hotsearch, true);
});

test("默认配置 (local_only) 下即使本地 OCR 失败也绝不调用外部云端 API", async () => {
  let fetchCalled = 0;
  setupGlobals(async () => {
    fetchCalled++;
    return { ok: true, status: 200, text: async () => "{}" };
  });
  delete global.chrome.offscreen;
  await assert.rejects(
    () => hw.recognizeHotsearchImage("data:image/jpeg;base64,AAAA"),
    /Offscreen/
  );
  assert.equal(fetchCalled, 0);
});

test("writeHotsearchRowToDoc 优先无痕写入不挂调试器，软失败按需挂载重试、硬阻断不重试", async () => {
  const prevTabs = global.chrome.tabs;
  let awakeCalls = 0;
  let releaseCalls = 0;
  let execCalls = 0;
  let mode = "ok";

  global.chrome.tabs = { remove: async () => {} };
  global.findOrCreateTab = async (_m, _u, _a, onCreate) => {
    const tab = { id: 55 };
    if (onCreate) onCreate(tab);
    return tab;
  };
  global.waitForTabLoaded = async () => {};
  global.holdBackgroundTabAwake = async () => {
    awakeCalls += 1;
    return true;
  };
  global.releaseBackgroundTab = async () => {
    releaseCalls += 1;
  };
  global.executeInTabDirect = async () => {
    execCalls += 1;
    if (mode === "ok") return { ok: true, row: 2 };
    if (mode === "retry_ok") {
      if (execCalls === 1) return { ok: false, error: "第 2 行部分列未写入成功" };
      return { ok: true, row: 2 };
    }
    return { ok: false, error: "当前腾讯文档处于只读/无编辑权限状态，已阻断写入" };
  };

  try {
    const res1 = await hw.writeHotsearchRowToDoc("https://docs.qq.com/sheet/MOCK", "s1", ["12月2日", "#测试#"]);
    assert.equal(res1.ok, true);
    assert.equal(awakeCalls, 0);
    assert.equal(releaseCalls, 0);
    assert.equal(execCalls, 1);

    execCalls = 0;
    mode = "retry_ok";
    const res2 = await hw.writeHotsearchRowToDoc("https://docs.qq.com/sheet/MOCK", "s1", ["12月2日", "#测试2#"]);
    assert.equal(res2.ok, true);
    assert.equal(awakeCalls, 1);
    assert.equal(releaseCalls, 1);
    assert.equal(execCalls, 2);

    awakeCalls = 0;
    releaseCalls = 0;
    execCalls = 0;
    mode = "readonly";
    await assert.rejects(
      () => hw.writeHotsearchRowToDoc("https://docs.qq.com/sheet/MOCK", "s1", ["12月2日", "#只读#"]),
      /只读/
    );
    assert.equal(awakeCalls, 0);
    assert.equal(releaseCalls, 0);
    assert.equal(execCalls, 1);
  } finally {
    global.chrome.tabs = prevTabs;
    delete global.findOrCreateTab;
    delete global.waitForTabLoaded;
    delete global.holdBackgroundTabAwake;
    delete global.releaseBackgroundTab;
    delete global.executeInTabDirect;
  }
});

test("writeHotsearchRowToDoc 遇到 Frame with ID 0 was removed 时恢复并完成写入", async () => {
  const prevTabs = global.chrome.tabs;
  let execCalls = 0;
  let waitCalls = 0;

  global.chrome.tabs = {
    get: async (id) => ({ id, url: "https://docs.qq.com/sheet/MOCK", status: "complete", discarded: false }),
    remove: async () => {},
  };
  global.findOrCreateTab = async (_m, _u, _a, onCreate) => {
    const tab = { id: 56, url: "https://docs.qq.com/sheet/MOCK", status: "complete" };
    if (onCreate) onCreate(tab);
    return tab;
  };
  global.waitForTabLoaded = async () => { waitCalls += 1; };
  global.holdBackgroundTabAwake = async () => false;
  global.releaseBackgroundTab = async () => {};
  global.executeInTabDirect = async () => {
    execCalls += 1;
    if (execCalls === 1) throw new Error("executeScript 注入异常: Frame with ID 0 was removed.");
    return { ok: true, row: 2 };
  };

  try {
    const res = await hw.writeHotsearchRowToDoc("https://docs.qq.com/sheet/MOCK", "s1", ["12月2日", "#Frame恢复#"]);
    assert.equal(res.ok, true);
    assert.equal(res.row, 2);
    assert.equal(execCalls, 2);
    assert.ok(waitCalls >= 2);
  } finally {
    global.chrome.tabs = prevTabs;
    delete global.findOrCreateTab;
    delete global.waitForTabLoaded;
    delete global.holdBackgroundTabAwake;
    delete global.releaseBackgroundTab;
    delete global.executeInTabDirect;
  }
});

test("parseHotsearchOcrLines 与 buildHotsearchRow 自动清洗媒体数误识后缀、拼接空格拆分并兜底新浪热点", () => {
  const fixedDate = new Date("2026-12-02T12:00:00+08:00");

  // 1. "|" 被 OCR 误识为 "一" 导致出现 "新浪热点一1家媒体发布"
  const mediaNoise = hw.parseHotsearchOcrLines([
    { text: "#杨毅转发篮协声明#", frame: { top: 20, left: 40 } },
    { text: "主持人：新浪热点一1家媒体发布", frame: { top: 60, left: 40 } },
    { text: "体育TOP12", frame: { top: 100, left: 40 } },
  ]);
  assert.equal(mediaNoise.host, "新浪热点");
  assert.equal(hw.buildHotsearchRow(mediaNoise, { now: fixedDate }).row[2], "新浪热点");

  // 2. 同行空格或分框拆分 "新浪" + "体育"
  const splitBoxes = hw.parseHotsearchOcrLines([
    { text: "#王楚钦说在场上非常兴奋#", frame: { top: 20, left: 40 } },
    { text: "主持人：新浪", frame: { top: 60, left: 40 } },
    { text: "体育", frame: { top: 62, left: 140 } },
    { text: "体育榜第5位", frame: { top: 100, left: 40 } },
  ]);
  assert.equal(splitBoxes.host, "新浪体育");

  // 3. 仅识别出 "新浪" 时按默认规则兜底为 "新浪热点"
  const truncatedHost = hw.parseHotsearchOcrLines([
    { text: "#王楚钦说在场上非常兴奋#", frame: { top: 20, left: 40 } },
    { text: "主持人：新浪", frame: { top: 60, left: 40 } },
    { text: "体育榜第5位", frame: { top: 100, left: 40 } },
  ]);
  assert.equal(truncatedHost.host, "新浪热点");
  assert.equal(hw.buildHotsearchRow({ topic: "#测试#", host: "新浪 热点", has_hotsearch: true }, { now: fixedDate }).row[2], "新浪热点");

  // 4. 头像内 "新浪" 二字与右侧 "新浪热点/新浪体育" 拼接成 "新浪新浪热点" 时自动去重
  const avatarDupHost = hw.parseHotsearchOcrLines([
    { text: "#王楚钦说在场上非常兴奋#", frame: { top: 20, left: 40 } },
    { text: "主持人：新浪 新浪热点", frame: { top: 60, left: 40 } },
    { text: "体育TOP5", frame: { top: 100, left: 40 } },
  ]);
  assert.equal(avatarDupHost.host, "新浪热点");

  const avatarDupSeparateBoxes = hw.parseHotsearchOcrLines([
    { text: "#测试分开头像#", frame: { top: 20, left: 40 } },
    { text: "主持人：", frame: { top: 60, left: 20 } },
    { text: "新浪", frame: { top: 60, left: 80 } },
    { text: "新浪体育", frame: { top: 60, left: 130 } },
    { text: "体育TOP5", frame: { top: 100, left: 40 } },
  ]);
  assert.equal(avatarDupSeparateBoxes.host, "新浪体育");
});

test("parseHotsearchOcrLines 防止正文子话题与实时上升/热搜词误伤，并准确提取通知宿主与导航栏不误判", () => {
  // 1. 顶部主话题漏右 # 且正文里含 #副话题# 与 "热度实时上升，大家快看" 时，不被正文抢占
  const postNoise = hw.parseHotsearchOcrLines([
    { text: "#顶部主话题漏右井号", frame: { top: 20, left: 30 } },
    { text: "主持人：新浪热点", frame: { top: 60, left: 30 } },
    { text: "体育 第9位", frame: { top: 90, left: 30 } },
    { text: "综合", frame: { top: 130, left: 20 } },
    { text: "实时", frame: { top: 130, left: 80 } },
    { text: "热门", frame: { top: 130, left: 140 } },
    { text: "娱乐", frame: { top: 130, left: 200 } },
    { text: "网友发文：今天热度实时上升，太精彩了！#微博体育#", frame: { top: 200, left: 30 } },
  ]);
  assert.equal(postNoise.topic, "#顶部主话题漏右井号#");
  assert.equal(postNoise.board_type, "体育");
  assert.equal(postNoise.has_rising, false);
  assert.equal(postNoise.has_hotsearch, true);

  // 2. 导航栏里出现独立 "娱乐" 不应被误抓成榜单；普通正文提 "没上热搜" 也不误判已上热搜
  const nonHotsearch = hw.parseHotsearchOcrLines([
    { text: "#普通讨论话题#", frame: { top: 20, left: 30 } },
    { text: "综合", frame: { top: 80, left: 20 } },
    { text: "实时", frame: { top: 80, left: 80 } },
    { text: "娱乐", frame: { top: 80, left: 140 } },
    { text: "这话题怎么还没上热搜？", frame: { top: 140, left: 30 } },
  ]);
  assert.equal(nonHotsearch.board_type, null);
  assert.equal(nonHotsearch.has_hotsearch, false);

  // 3. 通知截图上方存在无关 @路人 时，优先匹配 "亲爱的@xxx，您主持的"
  const noticeWithExtraAt = hw.parseHotsearchOcrLines([
    { text: "上条消息 @无关账号 谢谢", frame: { top: 10, left: 20 } },
    { text: "亲爱的@新浪热点，您主持的#真正通知话题#已经成功登上微博热搜！", frame: { top: 60, left: 20 } },
  ]);
  assert.equal(noticeWithExtraAt.notice, true);
  assert.equal(noticeWithExtraAt.notice_host, "新浪热点");
  assert.equal(noticeWithExtraAt.notice_topic, "#真正通知话题#");

  const noticeTextRow = hw.parseHotsearchText(
    "前面@无关路人 回复\n亲爱的@新浪体育，您主持的#文字通知话题#已经成功登上微博热搜！"
  );
  assert.equal(noticeTextRow.row[2], "新浪体育");

  // 4. "主持人" 之后若紧跟带闭合 #子话题# 的导语/博文行（无 "综合/热门" 标签行），仍优先取 "主持人" 之前的单边左 # 主话题
  const preHostLeftHash = hw.parseHotsearchOcrLines([
    { text: "#王楚钦说在场上非常兴奋", frame: { top: 20, left: 30 } },
    { text: "主持人：新浪热点", frame: { top: 60, left: 30 } },
    { text: "体育TOP5", frame: { top: 90, left: 30 } },
    { text: "导语：网友热议 #王楚钦# 赛场表现", frame: { top: 130, left: 30 } },
  ]);
  assert.equal(preHostLeftHash.topic, "#王楚钦说在场上非常兴奋#");
  assert.equal(preHostLeftHash.board_type, "体育");

  // 5. 通用重复前缀/整串重复（如 微博微博体育 / 新浪热点新浪热点）、加V图标噪点、间隔 "主 持 人" 及搜索框截断择优
  const extraNoise = hw.parseHotsearchOcrLines([
    { text: "#这是一个很长的话题...#", frame: { top: 10, left: 30 } },
    { text: "#这是一个很长的话题完整版#", frame: { top: 45, left: 30 } },
    { text: "主 持 人：V", frame: { top: 80, left: 30 } },
    { text: "微博微博体育 已认领", frame: { top: 82, left: 130 } },
    { text: "体育TOP3", frame: { top: 120, left: 30 } },
  ]);
  assert.equal(extraNoise.topic, "#这是一个很长的话题完整版#");
  assert.equal(extraNoise.host, "微博体育");
  assert.equal(
    hw.buildHotsearchRow({ topic: "#测试#", host: "新浪热点新浪热点>", has_hotsearch: true }).row[2],
    "新浪热点"
  );

  // 6. 同行文本框 top 抖动数像素时，按水平行聚类后再从左到右排序，不打乱 "主持人：" 与右侧账号顺序
  const jitterRowParsed = hw.parseHotsearchOcrLines([
    { text: "#同行坐标抖动测试#", frame: { top: 15, left: 30, height: 26 } },
    { text: "| 1家媒体发布", frame: { top: 56, left: 260, height: 18 } },
    { text: "新浪热点", frame: { top: 57, left: 165, height: 22 } },
    { text: "新浪", frame: { top: 58, left: 130, height: 22 } },
    { text: "主持人：", frame: { top: 60, left: 30, height: 22 } },
    { text: "体育TOP8", frame: { top: 96, left: 30, height: 20 } },
  ]);
  assert.equal(jitterRowParsed.topic, "#同行坐标抖动测试#");
  assert.equal(jitterRowParsed.host, "新浪热点");
  assert.equal(jitterRowParsed.board_type, "体育");

  // 7. 通知截图支持全角 ＠ 主持人提取
  const fullwidthAtNotice = hw.parseHotsearchOcrLines([
    { text: "亲爱的＠新浪体育，您主持的#全角艾特通知#已经成功登上微博热搜！", frame: { top: 40, left: 20 } },
  ]);
  assert.equal(fullwidthAtNotice.notice, true);
  assert.equal(fullwidthAtNotice.notice_host, "新浪体育");
});

test("directWriteHotsearchRowToDoc 在后台标签页跳过模拟粘贴并兼容多日期格式", async () => {
  const cells = new Map([
    ["0:0", "日期"],
    ["0:1", "话题词"],
  ]);
  let pasteDispatched = 0;
  const mockSheet = {
    getSheetId: () => "lqs80s",
    getSheetName: () => "2026",
    getRowCount: () => 20,
    getIsInitialized: () => true,
    isReadOnly: () => false,
    getCellDataAtPosition: (r, c) => {
      const v = cells.get(`${r}:${c}`);
      return v === undefined ? null : { text: v };
    },
  };
  const prevWindow = global.window;
  const prevDocument = global.document;
  global.document = {
    hidden: true,
    visibilityState: "hidden",
    querySelector: () => ({ focus: () => {}, dispatchEvent: () => { pasteDispatched += 1; } }),
  };
  global.window = {
    SpreadsheetApp: {
      workbook: {
        isReadOnly: () => false,
        worksheetManager: { sheetList: [mockSheet], getActiveWorksheet: () => mockSheet },
      },
      e2eTools: {
        getCellEditValue: (_wb, _r, _c, _sid, cell) => (cell ? cell.text : ""),
      },
      behaviorApi: {
        cellApi: {
          setSingleValue: async (payload) => {
            // 模拟腾讯文档把 "12月9日" 转成带时间后缀的日期格式
            const val = payload.colIndex === 0 ? "2026-12-09 0:00:00" : payload.text;
            cells.set(`${payload.rowIndex}:${payload.colIndex}`, val);
            return { ok: true };
          },
        },
      },
    },
  };

  try {
    const start = Date.now();
    const res = await hw.directWriteHotsearchRowToDoc(
      "lqs80s",
      ["12月9日", "#后台极速写入#", "新浪热点", "主榜", "", "", "", "热点", "热搜"],
      { keepTabOpen: true }
    );
    const elapsed = Date.now() - start;
    assert.equal(res.ok, true);
    assert.equal(res.provider, "setSingleValue");
    assert.equal(pasteDispatched, 0);
    assert.ok(elapsed < 1000, `后台直写耗时过长: ${elapsed}ms`);
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("writeHotsearchRowToDoc 批量写入时复用同一临时标签页，避免每行重复开关腾讯文档", async () => {
  const prevTabs = global.chrome.tabs;
  let createCalls = 0;
  let removeCalls = 0;
  let execCalls = 0;

  global.chrome.tabs = {
    get: async (id) => ({ id, url: "https://docs.qq.com/sheet/MOCK", status: "complete", discarded: false }),
    remove: async () => { removeCalls += 1; },
  };
  global.findOrCreateTab = async (_m, _u, _a, onCreate) => {
    createCalls += 1;
    const tab = { id: 88, url: "https://docs.qq.com/sheet/MOCK", status: "complete" };
    if (onCreate) onCreate(tab);
    return tab;
  };
  global.waitForTabLoaded = async () => ({ id: 88, url: "https://docs.qq.com/sheet/MOCK", status: "complete" });
  global.holdBackgroundTabAwake = async () => false;
  global.releaseBackgroundTab = async () => {};
  global.executeInTabDirect = async () => {
    execCalls += 1;
    return { ok: true, row: execCalls + 1 };
  };

  const batchSession = { tabId: null, isTemp: false, baseUrl: "" };
  try {
    const r1 = await hw.writeHotsearchRowToDoc("https://docs.qq.com/sheet/MOCK", "s1", ["12月9日", "#批量1#"], { batchSession });
    const r2 = await hw.writeHotsearchRowToDoc("https://docs.qq.com/sheet/MOCK", "s1", ["12月9日", "#批量2#"], { batchSession });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(createCalls, 1);
    assert.equal(removeCalls, 0);
    assert.equal(execCalls, 2);
    assert.equal(batchSession.tabId, 88);
    assert.equal(batchSession.isTemp, true);
  } finally {
    global.chrome.tabs = prevTabs;
    delete global.findOrCreateTab;
    delete global.waitForTabLoaded;
    delete global.holdBackgroundTabAwake;
    delete global.releaseBackgroundTab;
    delete global.executeInTabDirect;
  }
});

test("parseHotsearchOcrLines 搜索框右侧渐隐截断且末尾误识时，自动用正文置顶折行完整闭合话题补全", () => {
  const parsed = hw.parseHotsearchOcrLines([
    { text: "11:15 83", frame: { left: 75, top: 44, width: 768, height: 42 } },
    { text: "#杀害华人女工男子被捕时带色性", frame: { left: 152, top: 151, width: 511, height: 31 } },
    { text: "#杀害华人女工男子被捕.. 印热搜", frame: { left: 251, top: 280, width: 630, height: 39 } },
    { text: "阅读量61.2万讨论量87", frame: { left: 252, top: 361, width: 343, height: 30 } },
    { text: "主持人：新浪热点|1家媒体发布", frame: { left: 252, top: 418, width: 451, height: 30 } },
    { text: "社会T0P42> 事件一法拉盛华人女工被捅约77刀身亡", frame: { left: 53, top: 495, width: 728, height: 30 } },
    { text: "综合 智搜 实时 视频 图片 关注十", frame: { left: 43, top: 579, width: 856, height: 43 } },
    { text: "【#遇害华人女工遭嫌犯强制猥亵#】#杀害华人女工", frame: { left: 35, top: 853, width: 859, height: 33 } },
    { text: "男子被捕时带色情物品#中国公民梁杰财在美国纽约", frame: { left: 34, top: 909, width: 859, height: 33 } },
  ]);
  assert.equal(parsed.topic, "#杀害华人女工男子被捕时带色情物品#");
  assert.equal(parsed.host, "新浪热点");
  assert.equal(parsed.board_type, "社会");
  assert.equal(parsed.has_hotsearch, true);
  assert.equal(parsed.has_rising, false);

  // 无垂直榜单角标时，大标题右侧 "[🔥热搜]" 被 PP-OCRv4 误识为 "印热搜" 也应判定为已上热搜
  const iconBadgeOnly = hw.parseHotsearchOcrLines([
    { text: "#纯热搜角标测试# 印热搜", frame: { left: 40, top: 60, width: 500, height: 36 } },
    { text: "主持人：新浪热点", frame: { left: 40, top: 120, width: 300, height: 28 } },
  ]);
  assert.equal(iconBadgeOnly.topic, "#纯热搜角标测试#");
  assert.equal(iconBadgeOnly.has_hotsearch, true);
  assert.equal(iconBadgeOnly.has_rising, false);
});

test("directWriteHotsearchRowToDoc 在目标行缺失下拉 dataValidation 时自动补齐并携带 extendedType=1 与清理陈旧 extendedValue", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;

  const makeDv = (options) => ({
    type: 4,
    withColor: true,
    selectConfig: options,
    clone() {
      return makeDv(options.map((o) => ({ ...o })));
    },
  });

  const dvMap = {
    2: makeDv([{ id: "2064566856", text: "新浪热点", textColor: "#000000E0", bgColor: "#D6E5FF" }]),
    3: makeDv([{ id: "5275604317", text: "社会", textColor: "#000000E0", bgColor: "#D6F1FF" }]),
    7: makeDv([{ id: "6247421256", text: "热点", textColor: "#FFFFFF", bgColor: "#DE3C36" }]),
    8: makeDv([
      { id: "5566268737", text: "热搜", textColor: "#000000E0", bgColor: "#f88825" },
      { id: "6967611515", text: "实时", textColor: "#000000E0", bgColor: "#00a3f5" },
    ]),
  };

  // 行 1 (row0=1) 拥有完整下拉 dataValidation；行 2 (row0=2) 缺失 dataValidation 且已写入纯文本 + 残留 c3 extendedValue
  const grid = new Map([
    ["0:0", { text: "日期" }],
    ["0:1", { text: "话题" }],
    ["1:0", { text: "12月10日" }],
    ["1:1", { text: "#已有完整胶囊行#" }],
    ["1:2", { text: "新浪热点", dataValidation: dvMap[2], extendedValue: '[["2064566856","新浪热点","#000000E0","#D6E5FF"]]', getExtendedType: () => 1 }],
    ["1:3", { text: "社会", dataValidation: dvMap[3], extendedValue: '[["5275604317","社会","#000000E0","#D6F1FF"]]', getExtendedType: () => 1 }],
    ["1:7", { text: "热点", dataValidation: dvMap[7], extendedValue: '[["6247421256","热点","#FFFFFF","#DE3C36"]]', getExtendedType: () => 1 }],
    ["1:8", { text: "热搜", dataValidation: dvMap[8], extendedValue: '[["5566268737","热搜","#000000E0","#f88825"]]', getExtendedType: () => 1 }],
    // 行 2：无 dataValidation（模拟 5602 行纯文本现象）
    ["2:0", { text: "12月10日" }],
    ["2:1", { text: "#待修复胶囊话题#" }],
    ["2:2", { text: "新浪热点", getExtendedType: () => undefined }],
    ["2:3", { text: "", extendedValue: '[["5275604317","社会","#000000E0","#D6F1FF"]]', getExtendedType: () => undefined }],
    ["2:7", { text: "热点", getExtendedType: () => undefined }],
    ["2:8", { text: "实时", getExtendedType: () => undefined }],
  ]);

  const dvCalls = [];
  const valuePayloads = [];

  class FakeGridRange {
    constructor(opts) {
      Object.assign(this, opts);
    }
  }

  const sheet = {
    getSheetId: () => "lqs80s",
    getSheetName: () => "热搜+实时",
    getIsInitialized: () => true,
    getRowCount: () => 20,
    getCellDataAtPosition: (r, c) => grid.get(`${r}:${c}`) || null,
  };

  global.document = { hidden: true, visibilityState: "hidden" };
  global.window = {
    SpreadsheetApp: {
      workbook: {
        isReadOnly: () => false,
        worksheetManager: { sheetList: [sheet] },
      },
      e2eTools: {
        GridRange: FakeGridRange,
        getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
      },
      behaviorApi: {
        dataValidationApi: {
          setDataValidation: async (opts) => {
            dvCalls.push(opts);
            const r = opts.ranges[0].startRowIndex;
            const c = opts.ranges[0].startColIndex;
            const cur = grid.get(`${r}:${c}`) || { text: "" };
            cur.dataValidation = opts.dataValidation;
            grid.set(`${r}:${c}`, cur);
          },
        },
        cellApi: {
          setSingleValue: async (payload) => {
            valuePayloads.push(payload);
            const key = `${payload.rowIndex}:${payload.colIndex}`;
            const cur = grid.get(key) || {};
            cur.text = payload.userEnterValue;
            if (payload.extendedValue !== undefined) cur.extendedValue = payload.extendedValue;
            if (payload.extendedType !== undefined) {
              const extT = payload.extendedType;
              cur.getExtendedType = () => extT;
            }
            grid.set(key, cur);
            return { ok: true };
          },
        },
      },
    },
  };

  try {
    // 1. 更新已有行 2（已有纯文本 "新浪热点"/"热点"/"实时"），应补齐 4 个下拉列的 dataValidation 并重新带 extendedType=1 写入
    const resRepair = await hw.directWriteHotsearchRowToDoc("lqs80s", [
      "12月10日",
      "#待修复胶囊话题#",
      "新浪热点",
      "",
      "",
      "",
      "",
      "热点",
      "实时",
    ]);
    assert.equal(resRepair.ok, true);
    assert.equal(resRepair.row, 3);
    assert.deepEqual(dvCalls.map((d) => d.ranges[0].startColIndex), [2, 3, 7, 8]);
    const c2Payload = valuePayloads.find((p) => p.rowIndex === 2 && p.colIndex === 2);
    const c7Payload = valuePayloads.find((p) => p.rowIndex === 2 && p.colIndex === 7);
    const c8Payload = valuePayloads.find((p) => p.rowIndex === 2 && p.colIndex === 8);
    assert.equal(c2Payload?.extendedType, 1);
    assert.ok(c2Payload?.extendedValue?.includes("2064566856"));
    assert.equal(c7Payload?.extendedType, 1);
    assert.ok(c7Payload?.extendedValue?.includes("6247421256"));
    assert.equal(c8Payload?.extendedType, 1);
    assert.ok(c8Payload?.extendedValue?.includes("6967611515"));

    // 2. 新增行 3（行 3 完全空白且无 dataValidation），应自动补齐 dataValidation 且清理 c3 若有残留
    dvCalls.length = 0;
    valuePayloads.length = 0;
    grid.set("3:3", { text: "", extendedValue: '[["5275604317","社会","#000000E0","#D6F1FF"]]' });
    const resNew = await hw.directWriteHotsearchRowToDoc("lqs80s", [
      "12月10日",
      "#新增实时上升话题#",
      "新浪热点",
      "",
      "",
      "",
      "",
      "热点",
      "实时",
    ]);
    assert.equal(resNew.ok, true);
    assert.equal(resNew.row, 4);
    assert.deepEqual(dvCalls.map((d) => d.ranges[0].startColIndex), [2, 3, 7, 8]);
    const newC3 = valuePayloads.find((p) => p.rowIndex === 3 && p.colIndex === 3);
    assert.equal(newC3?.extendedValue, "");
    const newC8 = valuePayloads.find((p) => p.rowIndex === 3 && p.colIndex === 8);
    assert.equal(newC8?.extendedType, 1);
    assert.ok(newC8?.extendedValue?.includes("6967611515"));
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("directWriteHotsearchRowToDoc 新增行始终追加到表尾（不被中间空行劫持）", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;

  // 行 1 有数据，行 2 为中间空行，行 3 有数据
  const grid = new Map([
    ["0:0", { text: "日期" }],
    ["0:1", { text: "话题" }],
    ["1:0", { text: "12月9日" }],
    ["1:1", { text: "#历史话题#" }],
    ["3:0", { text: "12月10日" }],
    ["3:1", { text: "#已上热搜话题#" }],
    ["3:2", { text: "新浪热点" }],
    ["3:3", { text: "社会" }],
    ["3:7", { text: "热点" }],
    ["3:8", { text: "热搜" }],
  ]);

  const sheet = {
    getSheetId: () => "lqs80s",
    getSheetName: () => "热搜+实时",
    getIsInitialized: () => true,
    getRowCount: () => 20,
    getCellDataAtPosition: (r, c) => grid.get(`${r}:${c}`) || null,
  };

  global.document = { hidden: true, visibilityState: "hidden" };
  global.window = {
    SpreadsheetApp: {
      workbook: {
        isReadOnly: () => false,
        worksheetManager: { sheetList: [sheet] },
      },
      e2eTools: {
        getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
      },
      behaviorApi: {
        cellApi: {
          setSingleValue: async (payload) => {
            grid.set(`${payload.rowIndex}:${payload.colIndex}`, { text: payload.userEnterValue });
            return { ok: true };
          },
        },
      },
    },
  };

  try {
    // 新增话题应写到第 5 行（row0=4），不能写进中间空行第 3 行（row0=2）
    const resAppend = await hw.directWriteHotsearchRowToDoc("lqs80s", [
      "12月10日",
      "#新热搜话题#",
      "新浪热点",
      "主榜",
      "",
      "",
      "",
      "热点",
      "热搜",
    ]);
    assert.equal(resAppend.ok, true);
    assert.equal(resAppend.row, 5);
    assert.equal(grid.get("2:1"), undefined);
    assert.equal(grid.get("4:1")?.text, "#新热搜话题#");
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("isFastCropResultComplete 仅在核心字段全部齐备时放行上半区极速结果，缺任意项必回退全图", () => {
  assert.equal(hw.isFastCropResultComplete({ topic: "#测试#", host: "新浪热点", board_type: "社会" }), true);
  assert.equal(hw.isFastCropResultComplete({ topic: "#测试#", host: "新浪热点", has_rising: true }), true);
  assert.equal(hw.isFastCropResultComplete({ notice: true, notice_topic: "#通知#", notice_host: "新浪热点" }), true);
  // 缺任意关键字段必须返回 false 触发全图回退
  assert.equal(hw.isFastCropResultComplete({ topic: "#测试#", host: "新浪热点", board_type: null, has_rising: false }), false);
  assert.equal(hw.isFastCropResultComplete({ topic: "#测试#", host: null, board_type: "社会" }), false);
  assert.equal(hw.isFastCropResultComplete({ topic: null, host: "新浪热点", board_type: "社会" }), false);
});

test("parseHotsearchOcrLines 用正文闭合话题自动补全头部缺字与纠正搜索框单字误识", () => {
  // 1. 头部大标题省略号被误识成 # 导致缺尾字（#吴宜泽保底奖金增至13200英#），由正文置顶折行补全为 英镑#
  const truncatedClosed = hw.parseHotsearchOcrLines([
    { text: "#吴宜泽保底奖金增至13200英# 热搜", frame: { left: 215, top: 256, width: 652, height: 32 } },
    { text: "阅读量15.9万讨论量149", frame: { left: 218, top: 335, width: 348, height: 24 } },
    { text: "主持人：新浪热点|1家媒体发布", frame: { left: 216, top: 379, width: 396, height: 26 } },
    { text: "体育TOP46> 赛事|2026斯诺克苏格兰公开赛", frame: { left: 46, top: 444, width: 540, height: 27 } },
    { text: "综合 智搜 实时 视频 图片 关注 热门+", frame: { left: 35, top: 516, width: 849, height: 37 } },
    { text: "#吴宜泽锁定年终世界第一##吴宜泽保底奖金增至13200", frame: { left: 28, top: 743, width: 841, height: 29 } },
    { text: "英镑#【世界第一之争暂时落幕！】", frame: { left: 27, top: 788, width: 836, height: 29 } },
  ]);
  assert.equal(truncatedClosed.topic, "#吴宜泽保底奖金增至13200英镑#");
  assert.equal(truncatedClosed.board_type, "体育");
  assert.equal(truncatedClosed.host, "新浪热点");

  // 2. 顶部搜索框小字将 "镑" 误识为 "榜"（#吴宜泽保底奖金增至13200英榜#），由正文大字蓝字自动纠偏
  const singleCharMisread = hw.parseHotsearchOcrLines([
    { text: "#吴宜泽保底奖金增至13200英榜#", frame: { left: 129, top: 149, width: 478, height: 26 } },
    { text: "#吴宜泽保底奖金增至13200英 热搜", frame: { left: 215, top: 256, width: 652, height: 32 } },
    { text: "阅读量15.9万讨论量149", frame: { left: 218, top: 335, width: 348, height: 24 } },
    { text: "主持人：新浪热点|1家媒体发布", frame: { left: 216, top: 379, width: 396, height: 26 } },
    { text: "体育TOP46> 赛事|2026斯诺克苏格兰公开赛", frame: { left: 46, top: 444, width: 540, height: 27 } },
    { text: "综合 智搜 实时 视频 图片 关注 热门+", frame: { left: 35, top: 516, width: 849, height: 37 } },
    { text: "#吴宜泽锁定年终世界第一##吴宜泽保底奖金增至13200", frame: { left: 28, top: 743, width: 841, height: 29 } },
    { text: "英镑#【世界第一之争暂时落幕！】", frame: { left: 27, top: 788, width: 836, height: 29 } },
  ]);
  assert.equal(singleCharMisread.topic, "#吴宜泽保底奖金增至13200英镑#");
});

test("数据详情页不把「话题分类 社会」误判为榜单，强制回退全图并精准识别「科技榜最高位置」", () => {
  const top52Lines = [
    { text: "数据详情", frame: { left: 382, top: 122, width: 161, height: 41 } },
    { text: "#Grok4.9发布时间曝光#", frame: { left: 155, top: 277, width: 472, height: 36 } },
    { text: "数据总览 全部 24小时 30天", frame: { left: 55, top: 412, width: 782, height: 42 } },
    { text: "主持人 点 新浪热点 热搜创作者影响力榜>", frame: { left: 54, top: 743, width: 787, height: 38 } },
    { text: "话题分类社会", frame: { left: 56, top: 992, width: 217, height: 34 } },
  ];
  const fastParsed = hw.parseHotsearchOcrLines(top52Lines);
  assert.equal(fastParsed.board_type, null);
  assert.equal(fastParsed.is_data_detail, true);
  assert.equal(hw.isFastCropResultComplete(fastParsed), false);

  const fullLines = [
    ...top52Lines,
    { text: "热搜记录 ?热搜规则", frame: { left: 55, top: 1129, width: 824, height: 38 } },
    { text: "科技榜最高位置 在榜时长", frame: { left: 145, top: 1252, width: 590, height: 37 } },
    { text: "第 37 位 18分钟", frame: { left: 182, top: 1316, width: 557, height: 62 } },
  ];
  const fullParsed = hw.parseHotsearchOcrLines(fullLines);
  assert.equal(fullParsed.topic, "#Grok4.9发布时间曝光#");
  assert.equal(fullParsed.host, "新浪热点");
  assert.equal(fullParsed.board_type, "科技");
  assert.equal(fullParsed.has_hotsearch, true);
});

test("detectSuspectTopicOcr 精准捕捉 CTC 吞字与低置信单字，不误报清晰话题及非话题低置信行", () => {
  // 1. 吞字场景（如 飙 被吞为 blank=0.514）
  const swallowed = hw.detectSuspectTopicOcr([
    { text: "#广东多人持长棍深夜车#", score: 0.985, minCharScore: 0.96, minInnerBlankScore: 0.514, suspectDrops: 1 },
    { text: "主持人 新浪热点", score: 0.99, minCharScore: 0.98, minInnerBlankScore: 0.999, suspectDrops: 0 },
  ], "#广东多人持长棍深夜车#");
  assert.ok(swallowed, "应检出 CTC 吞字异常");
  assert.match(swallowed.reason, /疑似吞字/);

  // 2. 错字低置信场景（如 飙 错认成 钢，minCharScore=0.365）
  const misread = hw.detectSuspectTopicOcr([
    { text: "#广东多人持长棍深夜钢车#", score: 0.94, minCharScore: 0.365, minInnerBlankScore: 0.997, suspectDrops: 0 },
  ], "#广东多人持长棍深夜钢车#");
  assert.ok(misread, "应检出单字低置信异常");
  assert.match(misread.reason, /单字低置信/);

  // 3. 清晰话题行 + 无关雷达图低置信行 -> 不误报
  const clean = hw.detectSuspectTopicOcr([
    { text: "#如何看待美顺与长生价值观争议#", score: 0.99, minCharScore: 0.893, minInnerBlankScore: 0.999, suspectDrops: 0 },
    { text: "领域关注度超过99%同类", score: 0.72, minCharScore: 0.31, minInnerBlankScore: 0.42, suspectDrops: 2 },
  ], "#如何看待美顺与长生价值观争议#");
  assert.equal(clean, null);

  // 4. 顶部搜索框低置信但正文存在清晰完整话题 -> 不误报
  const crossVerified = hw.detectSuspectTopicOcr([
    { text: "#广东多人持长棍深夜飙车#", score: 0.88, minCharScore: 0.52, minInnerBlankScore: 0.95, suspectDrops: 0 },
    { text: "#广东多人持长棍深夜飙车# 警方通报", score: 0.99, minCharScore: 0.95, minInnerBlankScore: 0.995, suspectDrops: 0 },
  ], "#广东多人持长棍深夜飙车#");
  assert.equal(crossVerified, null);
});

test("recognizeHotsearchImage 在 local_first 模式下遇疑似漏字自动调云端复核，云端失败时降级保留本地结果并告警", async () => {
  const suspectLines = [
    { text: "数据详情", frame: { left: 360, top: 130, width: 180, height: 40 }, minCharScore: 0.99, minInnerBlankScore: 0.999, suspectDrops: 0 },
    { text: "#广东多人持长棍深夜车#", frame: { left: 130, top: 240, width: 490, height: 40 }, minCharScore: 0.96, minInnerBlankScore: 0.514, suspectDrops: 1 },
    { text: "主持人 新浪热点", frame: { left: 50, top: 660, width: 320, height: 40 }, minCharScore: 0.99, minInnerBlankScore: 0.999, suspectDrops: 0 },
    { text: "热搜记录", frame: { left: 50, top: 1010, width: 180, height: 40 }, minCharScore: 0.99, minInnerBlankScore: 0.999, suspectDrops: 0 },
    { text: "社会榜最高位置 第19位", frame: { left: 120, top: 1120, width: 280, height: 40 }, minCharScore: 0.99, minInnerBlankScore: 0.999, suspectDrops: 0 },
  ];
  const prevChrome = global.chrome;
  const prevFetch = global.fetch;
  try {
    global.chrome = {
      offscreen: {
        createDocument: async () => {},
        hasDocument: async () => true,
        closeDocument: async () => {},
      },
      runtime: {
        getURL: (p) => `chrome-extension://mock/${p}`,
        getContexts: async () => [{ contextType: "OFFSCREEN_DOCUMENT", documentUrl: "chrome-extension://mock/offscreen/ocr_offscreen.html" }],
        sendMessage: async (msg) => {
          if (msg?.action === "OFFSCREEN_RUN_LOCAL_OCR") {
            return { ok: true, lines: suspectLines };
          }
          return { ok: true, ready: true };
        },
        lastError: null,
      },
    };
    let fetchCalled = 0;
    const cloudPayload = JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        topic: "#广东多人持长棍深夜飙车#",
        board_type: "社会",
        host: "新浪热点",
        has_rising: false,
        has_hotsearch: true,
        notice: false,
      }) } }],
    });
    global.fetch = async () => {
      fetchCalled += 1;
      return {
        ok: true,
        status: 200,
        text: async () => cloudPayload,
        json: async () => JSON.parse(cloudPayload),
      };
    };

    // 1. local_first: 自动触发云端复核，补全 飙 字
    const resCloud = await hw.recognizeHotsearchImage("data:image/jpeg;base64,AA==", {
      ocrMode: "local_first",
      primary: { name: "测试视觉", apiBase: "https://mock.local/v1", apiKey: "k", model: "qwen3-vl-plus" },
      fallback: { enabled: false },
    });
    assert.equal(fetchCalled, 1);
    assert.equal(resCloud.raw.topic, "#广东多人持长棍深夜飙车#");
    assert.equal(resCloud.usedFallback, true);
    assert.equal(resCloud.suspectWarning, undefined);

    // 2. local_first 且云端不可用: 优雅降级保留本地结果并带 suspectWarning
    global.fetch = async () => ({ ok: false, status: 500, text: async () => "server err" });
    const resDegraded = await hw.recognizeHotsearchImage("data:image/jpeg;base64,AA==", {
      ocrMode: "local_first",
      primary: { name: "测试视觉", apiBase: "https://mock.local/v1", apiKey: "k", model: "qwen3-vl-plus" },
      fallback: { enabled: false },
    });
    assert.equal(resDegraded.raw.topic, "#广东多人持长棍深夜车#");
    assert.match(String(resDegraded.suspectWarning || ""), /疑似吞字/);

    // 3. local_only: 不调用云端，离线完成并标记 suspectWarning
    fetchCalled = 0;
    global.fetch = async () => { fetchCalled += 1; throw new Error("should not call cloud"); };
    const resLocalOnly = await hw.recognizeHotsearchImage("data:image/jpeg;base64,AA==", {
      ocrMode: "local_only",
    });
    assert.equal(fetchCalled, 0);
    assert.equal(resLocalOnly.raw.topic, "#广东多人持长棍深夜车#");
    assert.match(String(resLocalOnly.suspectWarning || ""), /疑似吞字/);
  } finally {
    if (prevChrome === undefined) delete global.chrome;
    else global.chrome = prevChrome;
    if (prevFetch === undefined) delete global.fetch;
    else global.fetch = prevFetch;
  }
});

test("directWriteHotsearchRowToDoc 在 preserveExistingCommercial 与 preventBoardDowngrade 开启时保护人工「商业」列且不降级主榜", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;
  try {
    const grid = new Map([
      ["0:0", { text: "日期" }],
      ["0:1", { text: "话题" }],
      ["1:0", { text: "1月1日" }],
      ["1:1", { text: "#商业热搜测试#" }],
      ["1:2", { text: "新浪热点" }],
      ["1:3", { text: "" }],
      ["1:7", { text: "商业" }],
      ["1:8", { text: "实时" }],
      ["2:0", { text: "1月1日" }],
      ["2:1", { text: "#主榜防降级#" }],
      ["2:2", { text: "新浪热点" }],
      ["2:3", { text: "主榜" }],
      ["2:7", { text: "热点" }],
      ["2:8", { text: "热搜" }],
    ]);
    const writtenCols = [];
    const sheet = {
      getSheetId: () => "lqs80s",
      getSheetName: () => "热搜表",
      getIsInitialized: () => true,
      getRowCount: () => 20,
      getCellDataAtPosition: (r, c) => grid.get(`${r}:${c}`) || null,
    };
    global.document = { hidden: true, visibilityState: "hidden" };
    global.window = {
      SpreadsheetApp: {
        workbook: {
          isReadOnly: () => false,
          worksheetManager: { sheetList: [sheet] },
        },
        e2eTools: {
          getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
        },
        behaviorApi: {
          cellApi: {
            setSingleValue: async (payload) => {
              writtenCols.push({ r: payload.rowIndex, c: payload.colIndex, v: payload.userEnterValue });
              const key = `${payload.rowIndex}:${payload.colIndex}`;
              const cur = grid.get(key) || {};
              cur.text = payload.userEnterValue;
              grid.set(key, cur);
            },
          },
        },
      },
    };

    // 1. 商业行从 实时 升级到 主榜，必须保留 H 列「商业」不被覆盖成「热点」
    const res1 = await hw.directWriteHotsearchRowToDoc(
      "lqs80s",
      ["1月1日", "#商业热搜测试#", "新浪热点", "主榜", "", "", "", "热点", "热搜"],
      { preserveExistingCommercial: true, preventBoardDowngrade: true }
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.isUpdate, true);
    assert.equal(grid.get("1:3").text, "主榜");
    assert.equal(grid.get("1:7").text, "商业");
    assert.equal(grid.get("1:8").text, "热搜");
    assert.equal(writtenCols.some((w) => w.r === 1 && w.c === 7), false);

    // 2. 已是主榜的行收到 实时上升 数据时，直接跳过不降级
    const beforeWrites = writtenCols.length;
    const res2 = await hw.directWriteHotsearchRowToDoc(
      "lqs80s",
      ["1月1日", "#主榜防降级#", "新浪热点", "", "", "", "", "热点", "实时"],
      { preserveExistingCommercial: true, preventBoardDowngrade: true }
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.skippedDowngrade, true);
    assert.equal(writtenCols.length, beforeWrites);
    assert.equal(grid.get("2:3").text, "主榜");
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("runHotsearchAutoBoardWatchOnce 抓取主榜与实时上升，模糊匹配本地话题并校验新浪热点主持，支持待确认入队与实时升级主榜", async () => {
  const prevChrome = global.chrome;
  const prevFetch = global.fetch;
  const prevHostFn = global.inspectTopicHostViaMobileJsonInPinner;
  try {
    const store = {
      hotsearchConfig: hw.normalizeHotsearchConfig({
        autoBoardWatch: { enabled: true, mode: "review", intervalMin: 4, hostAccountName: "新浪热点" },
      }),
      topicPinTasks: [
        { createdAt: Date.now(), topics: [{ hashtag: "一年办7000场的篮球赛，靠摊派维持" }] },
        { createdAt: Date.now(), topics: [{ hashtag: "其他账号主持的热搜" }] },
      ],
      hotsearchHistory: [],
    };
    const boardNotifs = [];
    global.chrome = {
      storage: {
        local: {
          get: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) out[k] = store[k];
            return out;
          },
          set: async (patch) => { Object.assign(store, patch); },
        },
      },
      notifications: {
        create: async (id, opts) => { boardNotifs.push({ id, opts }); },
      },
      runtime: { sendMessage: async () => {}, getURL: (p) => `chrome-extension://mock/${p}` },
    };
    let boardRound = 1;
    global.fetch = async (url) => {
      const u = String(url || "");
      if (u.includes("mymblog")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: 1,
            data: {
              list: [
                { created_at: new Date().toUTCString(), text_raw: "【#蔡磊已经近两年没有尝过饭菜的味道#】正文" },
              ],
            },
          }),
        };
      }
      if (u.includes("ajax_topic/detail")) {
        if (u.includes(encodeURIComponent("蔡磊已经近两年没有尝过饭菜的味道"))) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              code: "100000",
              data: {
                baseClaimList: { cur_claim_info: { screen_name: "新浪热点" } },
                sub_ranks_beta: [],
                baseData: {
                  m_rank_pos_duration: {
                    data: [{ cate: "social_board", cate_desc: "社会榜", top_pos: 19, duration_minute: 83 }],
                  },
                },
              },
            }),
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: "100000", data: { baseData: { m_rank_pos_duration: { data: [] } } } }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: 1,
          data: {
            cards: boardRound === 1
              ? [
                  {
                    title: "实时上升热点",
                    card_group: [
                      { desc: "一年办7000场的篮球赛靠摊派维持" },
                      { desc: "其他账号主持的热搜" },
                      { desc: "未发过的无关热搜" },
                    ],
                  },
                ]
              : [
                  {
                    title: "实时热点，每分钟更新一次",
                    card_group: [
                      { desc: "一年办7000场的篮球赛靠摊派维持" },
                    ],
                  },
                ],
          },
        }),
      };
    };
    global.inspectTopicHostViaMobileJsonInPinner = async (word) => (
      word.includes("篮球赛") ? { hostStatus: "self", hostName: "新浪热点" } : { hostStatus: "other", hostName: "某媒体" }
    );

    // 1. 第1轮：实时上升命中（篮球赛）+ 官方热搜记录命中已下榜社会榜（蔡磊），后台模式聚合弹 1 条桌面通知
    const r1 = await hw.runHotsearchAutoBoardWatchOnce({ manual: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.matched, 2);
    assert.equal(r1.reviewed, 2);
    assert.equal(boardNotifs.length, 1);
    assert.match(boardNotifs[0].opts.title, /热搜上榜/);
    assert.match(boardNotifs[0].opts.message, /共新增 2 条上榜/);
    assert.equal(store.hotsearchHistory.length, 2);
    const caiLeiItem = store.hotsearchHistory.find((h) => h.topic.includes("蔡磊"));
    assert.ok(caiLeiItem);
    assert.equal(caiLeiItem.boardType, "社会");
    assert.equal(caiLeiItem.listType, "热搜");
    const ballItem = store.hotsearchHistory.find((h) => h.topic.includes("篮球赛"));
    assert.ok(ballItem);
    assert.equal(ballItem.listType, "实时");

    // 2. 同级别再扫一次：不重复生成待确认卡片
    const rDup = await hw.runHotsearchAutoBoardWatchOnce({ manual: false });
    assert.equal(rDup.matched, 0);
    assert.equal(store.hotsearchHistory.length, 2);

    // 3. 第2轮篮球赛冲上主榜：允许从 实时 升级到 主榜
    boardRound = 2;
    const rUp = await hw.runHotsearchAutoBoardWatchOnce({ manual: false });
    assert.equal(rUp.ok, true);
    assert.equal(rUp.matched, 1);
    assert.equal(rUp.reviewed, 1);
    assert.equal(store.hotsearchHistory[0].boardType, "主榜");
    assert.equal(store.hotsearchHistory[0].listType, "热搜");
  } finally {
    if (prevChrome === undefined) delete global.chrome;
    else global.chrome = prevChrome;
    if (prevFetch === undefined) delete global.fetch;
    else global.fetch = prevFetch;
    if (prevHostFn === undefined) delete global.inspectTopicHostViaMobileJsonInPinner;
    else global.inspectTopicHostViaMobileJsonInPinner = prevHostFn;
  }
});

test("directWriteHotsearchRowToDoc 处理腾讯文档数字 requestKey 拒绝：瞬时拒绝自动重试成功，断连/保护态返回 needReload 与明确列诊断", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;
  try {
    const grid = new Map([
      ["0:0", { text: "日期" }],
      ["0:1", { text: "话题词" }],
    ]);
    let col3Attempts = 0;
    let shutDownActive = false;
    const sheet = {
      getSheetId: () => "bvt6zy",
      getSheetName: () => "2027",
      getIsInitialized: () => true,
      getRowCount: () => 50,
      getCellDataAtPosition: (r, c) => grid.get(`${r}:${c}`) || null,
    };
    const fakeBehavior = {
      _uu: {
        getAppEditable: () => true,
        canEditDocument: () => true,
        statusChecker: { _cMo: () => false },
        shutDownStatus: { status: { get activate() { return shutDownActive; }, canEdit: false } },
      },
      _BSg: [{ canExecute: () => true }],
    };
    global.document = { hidden: true, visibilityState: "hidden" };
    global.window = {
      SpreadsheetApp: {
        workbook: {
          isReadOnly: () => false,
          worksheetManager: { sheetList: [sheet] },
        },
        e2eTools: {
          getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
        },
        behaviorApi: {
          cellApi: {
            behavior: fakeBehavior,
            setSingleValue: async (payload) => {
              if (payload.colIndex === 3) {
                col3Attempts += 1;
                if (col3Attempts === 1) {
                  throw 8062314170;
                }
                if (shutDownActive) {
                  throw 8062314171;
                }
              }
              const key = `${payload.rowIndex}:${payload.colIndex}`;
              const cur = grid.get(key) || {};
              cur.text = payload.userEnterValue;
              grid.set(key, cur);
            },
          },
        },
      },
    };

    // 1. 第 1 次 D 列抛出数字 requestKey=8062314170，自动重试后成功落盘
    const res1 = await hw.directWriteHotsearchRowToDoc(
      "bvt6zy",
      ["1月1日", "#AI攻击蔓延至个人信用卡#", "新浪热点", "科技", "", "", "", "热点", "热搜"],
      { preserveExistingCommercial: true, preventBoardDowngrade: true }
    );
    assert.equal(res1.ok, true);
    assert.equal(col3Attempts, 2);
    assert.equal(grid.get("1:3").text, "科技");
    assert.deepEqual(res1.finalRow[3], "科技");

    // 2. 文档进入 shutDown 保护态时，直接返回 needReload=true 和可读中文诊断而非裸数字
    shutDownActive = true;
    const res2 = await hw.directWriteHotsearchRowToDoc(
      "bvt6zy",
      ["1月1日", "#第二个话题#", "新浪热点", "社会", "", "", "", "热点", "热搜"]
    );
    assert.equal(res2.ok, false);
    assert.equal(res2.needReload, true);
    assert.match(res2.error, /连接已断开|保护态/);
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("directWriteHotsearchRowToDoc 自动继承上方参照行的单元格全边框（按参照行最右列 A~J 补齐，已有边框行不重复写入）", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;
  try {
    const blackBorder = {
      bottom: { style: 2, color: { rgb: "FF000000", clone: () => ({ rgb: "FF000000", cloned: true }) } },
      top: { style: 2, color: { rgb: "FF000000" } },
      left: { style: 2, color: { rgb: "FF000000" } },
      right: { style: 2, color: { rgb: "FF000000" } },
    };
    const grid = new Map([
      ["0:0", { text: "日期" }],
      ["0:1", { text: "话题词" }],
    ]);
    // 第 2 行（row0=1）A~J（0..9）带黑框，第 3 行（row0=2）无边框，模拟 2027 表末尾现状
    for (let c = 0; c <= 9; c++) {
      grid.set(`1:${c}`, {
        text: c === 0 ? "1月1日" : c === 1 ? "#旧话题#" : "",
        style: { border: blackBorder },
      });
    }
    grid.set("2:0", { text: "1月1日" });
    grid.set("2:1", { text: "#无边框已写行#" });

    const borderCalls = [];
    const sheet = {
      getSheetId: () => "bvt6zy",
      getSheetName: () => "2027",
      getIsInitialized: () => true,
      getRowCount: () => 50,
      getColCount: () => 20,
      getCellDataAtPosition: (r, c) => grid.get(`${r}:${c}`) || null,
    };
    class FakeGridRange {
      constructor(opts) {
        Object.assign(this, opts);
      }
    }
    global.document = { hidden: true, visibilityState: "hidden" };
    global.window = {
      SpreadsheetApp: {
        workbook: {
          isReadOnly: () => false,
          worksheetManager: { sheetList: [sheet] },
        },
        e2eTools: {
          GridRange: FakeGridRange,
          getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
        },
        behaviorApi: {
          cellApi: {
            setSingleValue: async (payload) => {
              const key = `${payload.rowIndex}:${payload.colIndex}`;
              const cur = grid.get(key) || {};
              cur.text = payload.userEnterValue;
              grid.set(key, cur);
            },
            setBorder: async (opts) => {
              borderCalls.push(opts);
            },
          },
        },
      },
    };

    // 1. 新增第 4 行（row0=3）：向上越过无边框第 3 行找到第 2 行，补齐 A~J（0..9）黑色全边框
    const res1 = await hw.directWriteHotsearchRowToDoc(
      "bvt6zy",
      ["1月1日", "#新上榜热搜#", "新浪热点", "科技", "", "", "", "热点", "热搜"]
    );
    assert.equal(res1.ok, true);
    assert.equal(borderCalls.length, 1);
    assert.equal(borderCalls[0].category, "all");
    assert.equal(borderCalls[0].props.style, 2);
    assert.equal(borderCalls[0].props.color.rgb, "FF000000");
    assert.equal(borderCalls[0].props.color.cloned, true);
    assert.equal(borderCalls[0].gridRanges[0].startRowIndex, 3);
    assert.equal(borderCalls[0].gridRanges[0].endRowIndex, 3);
    assert.equal(borderCalls[0].gridRanges[0].startColIndex, 0);
    assert.equal(borderCalls[0].gridRanges[0].endColIndex, 9);

    // 2. 更新已有边框的第 2 行（row0=1）：不重复调用 setBorder
    const res2 = await hw.directWriteHotsearchRowToDoc(
      "bvt6zy",
      ["1月1日", "#旧话题#", "新浪热点", "主榜", "", "", "", "热点", "热搜"]
    );
    assert.equal(res2.ok, true);
    assert.equal(borderCalls.length, 1);
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("runHotsearchAutoBoardWatchOnce 自动直写模式单条写入失败不中断其余话题，并保留成功条目的去重记录", async () => {
  const prevChrome = global.chrome;
  const prevFetch = global.fetch;
  const prevHostFn = global.inspectTopicHostViaMobileJsonInPinner;
  const prevFindOrCreate = global.findOrCreateTab;
  const prevWaitLoaded = global.waitForTabLoaded;
  const prevExecDirect = global.executeInTabDirect;
  const prevHoldAwake = global.holdBackgroundTabAwake;
  const prevReleaseAwake = global.releaseBackgroundTab;
  try {
    const store = {
      hotsearchConfig: hw.normalizeHotsearchConfig({
        docUrl: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y",
        sheetId: "bvt6zy",
        autoBoardWatch: { enabled: true, mode: "auto", intervalMin: 4, hostAccountName: "新浪热点" },
      }),
      topicPinTasks: [
        { createdAt: Date.now(), topics: [{ hashtag: "失败话题测试" }, { hashtag: "成功话题测试" }] },
      ],
      hotsearchHistory: [],
    };
    global.chrome = {
      storage: {
        local: {
          get: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) out[k] = store[k];
            return out;
          },
          set: async (patch) => { Object.assign(store, patch); },
        },
      },
      tabs: {
        query: async () => [],
        get: async (id) => ({ id, url: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y?tab=bvt6zy", active: false }),
        reload: async () => {},
        remove: async () => {},
      },
      runtime: { sendMessage: async () => {} },
    };
    global.fetch = async (url) => {
      const u = String(url || "");
      if (u.includes("mymblog")) {
        return { ok: true, status: 200, json: async () => ({ ok: 1, data: { list: [] } }) };
      }
      if (u.includes("ajax_topic/detail")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: "100000", data: { baseData: { m_rank_pos_duration: { data: [] } } } }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: 1,
          data: {
            cards: [
              {
                title: "实时热点，每分钟更新一次",
                card_group: [
                  { desc: "失败话题测试" },
                  { desc: "成功话题测试" },
                ],
              },
            ],
          },
        }),
      };
    };
    global.inspectTopicHostViaMobileJsonInPinner = async () => ({ hostStatus: "self", hostName: "新浪热点" });
    let openTabCalls = 0;
    global.findOrCreateTab = async (_base, _url, _active, onCreated) => {
      openTabCalls += 1;
      if (onCreated) onCreated();
      return { id: 901, url: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y?tab=bvt6zy", active: false };
    };
    global.waitForTabLoaded = async (id) => ({ id, url: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y?tab=bvt6zy", active: false });
    global.holdBackgroundTabAwake = async () => false;
    global.releaseBackgroundTab = async () => {};
    global.executeInTabDirect = async (_tabId, _fn, args) => {
      const rowData = args[1];
      if (String(rowData[1]).includes("失败话题测试")) {
        return { ok: false, error: "当前腾讯文档处于只读/无编辑权限状态，已阻断写入" };
      }
      return { ok: true, row: 14, isUpdate: false, topic: rowData[1], sheetName: "2027", finalRow: rowData };
    };

    const res = await hw.runHotsearchAutoBoardWatchOnce({ manual: true });
    assert.equal(res.ok, true);
    assert.equal(res.matched, 2);
    assert.equal(res.written, 1);
    assert.equal(res.failed, 1);
    // 复用同一 batchSession，仅打开一次临时腾讯文档页
    assert.equal(openTabCalls, 1);
    assert.equal(store.hotsearchHistory.length, 2);
    assert.ok(store.hotsearchHistory.some((h) => h.status === "written" && h.topic === "#成功话题测试#"));
    assert.ok(store.hotsearchHistory.some((h) => h.status === "error" && h.topic === "#失败话题测试#"));
    // 去重表只记录成功的条目，失败条目保留下次重试机会
    const today = hw.formatHotsearchToday();
    const seen = store.__hotsearchAutoBoardSeen__?.[today] || {};
    assert.equal(seen["成功话题测试"], "main");
    assert.equal(seen["失败话题测试"], undefined);

    // 手动点「立即抓榜」忽略本地去重：已删行重新补写，仍在表中未变化的行静默跳过不刷历史
    let manualCalls = 0;
    global.executeInTabDirect = async (_tabId, _fn, args) => {
      manualCalls += 1;
      const rowData = args[1];
      if (String(rowData[1]).includes("成功话题测试")) {
        return { ok: true, row: 14, isUpdate: true, unchanged: true, topic: rowData[1], sheetName: "2027", finalRow: rowData };
      }
      return { ok: true, row: 15, isUpdate: false, topic: rowData[1], sheetName: "2027", finalRow: rowData };
    };
    const resManual = await hw.runHotsearchAutoBoardWatchOnce({ manual: true });
    assert.equal(resManual.ok, true);
    assert.equal(resManual.matched, 2);
    assert.equal(resManual.written, 1);
    assert.equal(resManual.skippedExisting, 1);
    assert.equal(manualCalls, 2);

    // 定时自动抓榜（manual=false）仍严格遵守去重表，不重复触发
    manualCalls = 0;
    const resAuto = await hw.runHotsearchAutoBoardWatchOnce({ manual: false });
    assert.equal(resAuto.matched, 0);
    assert.equal(manualCalls, 0);
  } finally {
    if (prevChrome === undefined) delete global.chrome;
    else global.chrome = prevChrome;
    if (prevFetch === undefined) delete global.fetch;
    else global.fetch = prevFetch;
    if (prevHostFn === undefined) delete global.inspectTopicHostViaMobileJsonInPinner;
    else global.inspectTopicHostViaMobileJsonInPinner = prevHostFn;
    if (prevFindOrCreate === undefined) delete global.findOrCreateTab;
    else global.findOrCreateTab = prevFindOrCreate;
    if (prevWaitLoaded === undefined) delete global.waitForTabLoaded;
    else global.waitForTabLoaded = prevWaitLoaded;
    if (prevExecDirect === undefined) delete global.executeInTabDirect;
    else global.executeInTabDirect = prevExecDirect;
    if (prevHoldAwake === undefined) delete global.holdBackgroundTabAwake;
    else global.holdBackgroundTabAwake = prevHoldAwake;
    if (prevReleaseAwake === undefined) delete global.releaseBackgroundTab;
    else global.releaseBackgroundTab = prevReleaseAwake;
  }
});

test("collectLocalHotsearchCandidateTopics 按时间倒序优先最新话题，且手动模式支持主榜历史与翻页避免挤掉当天上榜话题", async () => {
  const prevChrome = global.chrome;
  const prevFetch = global.fetch;
  try {
    const now = Date.now();
    // 制造 20 条 24 小时前的旧 publishLedger 记录，验证不会挤掉当天更新的话题
    const oldLedger = Array.from({ length: 20 }, (_, i) => ({
      timestamp: now - (30 + i) * 60 * 60 * 1000,
      fullContent: `#昨天旧话题${i + 1}# 正文`,
    }));
    const store = {
      publishLedger: oldLedger,
      hotsearchHistory: [
        { createdAt: now - 30 * 60 * 1000, topic: "#蔡磊已经近两年没有尝过饭菜的味道#", boardType: "社会", listType: "热搜" },
        { createdAt: now - 20 * 60 * 1000, topic: "#已删主榜补录测试#", boardType: "主榜", listType: "热搜" },
      ],
      topicPinConfig: { monitorUid: "2318910945" },
    };
    global.chrome = {
      storage: {
        local: {
          get: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) out[k] = store[k];
            return out;
          },
        },
      },
    };
    let maxPageFetched = 0;
    global.fetch = async (url) => {
      const m = String(url).match(/page=(\d+)/);
      const pg = m ? Number(m[1]) : 1;
      if (pg > maxPageFetched) maxPageFetched = pg;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: 1,
          data: {
            list: Array.from({ length: 16 }, (_, idx) => ({
              created_at: new Date(now - (pg * 100 + idx) * 60 * 1000).toUTCString(),
              text_raw: pg === 2 && idx === 0 ? "#第二页新博话题# 正文" : `#主页博${pg}_${idx}# 正文`,
            })),
          },
        }),
      };
    };

    const manualMap = await hw.collectLocalHotsearchCandidateTopics(now, { manual: true });
    const keys = Array.from(manualMap.values());
    assert.equal(maxPageFetched, 3);
    // 当天最新的两条（主榜历史 + 蔡磊社会榜）必须排在最前 2 位，不被 20 条旧账本挤到 15 名之后
    assert.equal(keys[0], "已删主榜补录测试");
    assert.equal(keys[1], "蔡磊已经近两年没有尝过饭菜的味道");
    assert.ok(keys.includes("第二页新博话题"));
  } finally {
    if (prevChrome === undefined) delete global.chrome;
    else global.chrome = prevChrome;
    if (prevFetch === undefined) delete global.fetch;
    else global.fetch = prevFetch;
  }
});

test("directWriteHotsearchRowToDoc 单列模式(onlyColIndex=7)仅改写 H 列商业/热点，不触碰其他列且查无此行时阻断", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;
  try {
    const grid = new Map([
      ["0:0", { text: "日期" }],
      ["0:1", { text: "话题词" }],
      ["1:0", { text: "1月1日" }],
      ["1:1", { text: "#一键改商业测试#" }],
      ["1:2", { text: "新浪热点" }],
      ["1:3", { text: "主榜" }],
      ["1:4", { text: "第3位" }],
      ["1:7", { text: "热点" }],
      ["1:8", { text: "热搜" }],
    ]);
    const writtenCols = [];
    const sheet = {
      getSheetId: () => "bvt6zy",
      getSheetName: () => "2027",
      getIsInitialized: () => true,
      getRowCount: () => 20,
      getCellDataAtPosition: (r, c) => grid.get(`${r}:${c}`) || null,
    };
    global.document = { hidden: true, visibilityState: "hidden" };
    global.window = {
      SpreadsheetApp: {
        workbook: {
          isReadOnly: () => false,
          worksheetManager: { sheetList: [sheet] },
        },
        e2eTools: {
          getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
        },
        behaviorApi: {
          cellApi: {
            setSingleValue: async (payload) => {
              writtenCols.push({ r: payload.rowIndex, c: payload.colIndex, v: payload.userEnterValue });
              const key = `${payload.rowIndex}:${payload.colIndex}`;
              const cur = grid.get(key) || {};
              cur.text = payload.userEnterValue;
              grid.set(key, cur);
            },
          },
        },
      },
    };

    // 传入旧的 D="" / I="实时"，但因 onlyColIndex=7，绝不降级 D/I 或覆盖人工 E 列，只改 H 列为 商业
    const res1 = await hw.directWriteHotsearchRowToDoc(
      "bvt6zy",
      ["1月1日", "#一键改商业测试#", "新浪热点", "", "", "", "", "商业", "实时"],
      { onlyColIndex: 7 }
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.row, 2);
    assert.deepEqual(writtenCols, [{ r: 1, c: 7, v: "商业" }]);
    assert.equal(grid.get("1:3").text, "主榜");
    assert.equal(grid.get("1:4").text, "第3位");
    assert.equal(grid.get("1:7").text, "商业");
    assert.equal(grid.get("1:8").text, "热搜");

    // 表格中不存在该话题时直接报错阻断，不新增半空行
    const resMissing = await hw.directWriteHotsearchRowToDoc(
      "bvt6zy",
      ["1月1日", "#不存在的话题#", "新浪热点", "", "", "", "", "商业", "热搜"],
      { onlyColIndex: 7 }
    );
    assert.equal(resMissing.ok, false);
    assert.match(resMissing.error, /未找到该话题行/);
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("toggleHotsearchRecordTopicTypeTask 原位更新热搜历史卡片的 topicType 且透传 onlyColIndex=7", async () => {
  const prevChrome = global.chrome;
  const prevFindOrCreate = global.findOrCreateTab;
  const prevWaitLoaded = global.waitForTabLoaded;
  const prevExecDirect = global.executeInTabDirect;
  try {
    const store = {
      hotsearchConfig: hw.normalizeHotsearchConfig({
        docUrl: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y",
        sheetId: "bvt6zy",
      }),
      hotsearchHistory: [
        { id: "h_top", status: "written", rowNum: 15, topic: "#顶部话题#", topicType: "热点", row: ["1月1日", "#顶部话题#", "新浪热点", "主榜", "", "", "", "热点", "热搜"] },
        { id: "h_mid", status: "written", rowNum: 14, topic: "#中间商业话题#", topicType: "热点", host: "新浪热点", boardType: "社会", listType: "热搜", row: ["1月1日", "#中间商业话题#", "新浪热点", "社会", "", "", "", "热点", "热搜"] },
      ],
    };
    global.chrome = {
      storage: {
        local: {
          get: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) out[k] = store[k];
            return out;
          },
          set: async (patch) => { Object.assign(store, patch); },
        },
      },
      tabs: { query: async () => [], get: async (id) => ({ id, active: false }), remove: async () => {} },
      runtime: { sendMessage: async () => {} },
    };
    global.findOrCreateTab = async (_b, _u, _a, onCreated) => { if (onCreated) onCreated(); return { id: 910, url: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y?tab=bvt6zy", active: false }; };
    global.waitForTabLoaded = async (id) => ({ id, url: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y?tab=bvt6zy", active: false });
    let capturedOpts = null;
    global.executeInTabDirect = async (_tabId, _fn, args) => {
      capturedOpts = args[2];
      return { ok: true, row: 14, isUpdate: true, topic: args[1][1], sheetName: "2027", finalRow: args[1] };
    };

    const res = await hw.toggleHotsearchRecordTopicTypeTask({ id: "h_mid", topicType: "商业" });
    assert.equal(res.ok, true);
    assert.equal(capturedOpts?.onlyColIndex, 7);
    assert.equal(res.record.topicType, "商业");
    assert.equal(res.record.row[7], "商业");
    // 保持卡片在历史列表中的原有顺序（仍在第 2 位，不突兀跳顶）
    assert.equal(store.hotsearchHistory[0].id, "h_top");
    assert.equal(store.hotsearchHistory[1].id, "h_mid");
    assert.equal(store.hotsearchHistory[1].topicType, "商业");
  } finally {
    if (prevChrome === undefined) delete global.chrome;
    else global.chrome = prevChrome;
    if (prevFindOrCreate === undefined) delete global.findOrCreateTab;
    else global.findOrCreateTab = prevFindOrCreate;
    if (prevWaitLoaded === undefined) delete global.waitForTabLoaded;
    else global.waitForTabLoaded = prevWaitLoaded;
    if (prevExecDirect === undefined) delete global.executeInTabDirect;
    else global.executeInTabDirect = prevExecDirect;
  }
});

test("updateHotsearchRecordFieldsTask 支持原位修改话题词/主持人/清空榜单/策划/热议并仅写变更列，不覆盖E/F/G列", async () => {
  const prevChrome = global.chrome;
  const prevWindow = global.window;
  const prevDocument = global.document;
  const prevFindOrCreate = global.findOrCreateTab;
  const prevWaitLoaded = global.waitForTabLoaded;
  const prevExecDirect = global.executeInTabDirect;
  try {
    const grid = new Map([
      ["0:0", { text: "日期" }],
      ["0:1", { text: "话题词" }],
      ["1:0", { text: "1月1日" }],
      ["1:1", { text: "#原漏字话题#" }],
      ["1:2", { text: "新浪热点" }],
      ["1:3", { text: "社会" }],
      ["1:4", { text: "第5位" }],
      ["1:7", { text: "热点" }],
      ["1:8", { text: "热搜" }],
    ]);
    const writtenCols = [];
    const sheet = {
      getSheetId: () => "bvt6zy",
      getSheetName: () => "2027",
      getIsInitialized: () => true,
      getRowCount: () => 20,
      getCellDataAtPosition: (r, c) => grid.get(`${r}:${c}`) || null,
    };
    global.document = { hidden: true, visibilityState: "hidden" };
    global.window = {
      SpreadsheetApp: {
        workbook: { isReadOnly: () => false, worksheetManager: { sheetList: [sheet] } },
        e2eTools: { getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "" },
        behaviorApi: {
          cellApi: {
            setSingleValue: async (payload) => {
              writtenCols.push({ r: payload.rowIndex, c: payload.colIndex, v: payload.userEnterValue });
              const key = `${payload.rowIndex}:${payload.colIndex}`;
              const cur = grid.get(key) || {};
              cur.text = payload.userEnterValue;
              grid.set(key, cur);
            },
          },
        },
      },
    };
    const store = {
      hotsearchConfig: hw.normalizeHotsearchConfig({
        docUrl: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y",
        sheetId: "bvt6zy",
      }),
      hotsearchHistory: [
        {
          id: "h_edit_1",
          status: "written",
          rowNum: 2,
          topic: "#原漏字话题#",
          host: "新浪热点",
          boardType: "社会",
          topicType: "热点",
          listType: "热搜",
          row: ["1月1日", "#原漏字话题#", "新浪热点", "社会", "", "", "", "热点", "热搜"],
        },
      ],
    };
    global.chrome = {
      storage: {
        local: {
          get: async (keys) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) out[k] = store[k];
            return out;
          },
          set: async (patch) => { Object.assign(store, patch); },
        },
      },
      tabs: { query: async () => [], get: async (id) => ({ id, active: false }), remove: async () => {} },
      runtime: { sendMessage: async () => {} },
    };
    global.findOrCreateTab = async (_b, _u, _a, onCreated) => { if (onCreated) onCreated(); return { id: 920, url: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y?tab=bvt6zy", active: false }; };
    global.waitForTabLoaded = async (id) => ({ id, url: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y?tab=bvt6zy", active: false });
    global.executeInTabDirect = async (_tabId, fn, args) => fn(...args);

    const res = await hw.updateHotsearchRecordFieldsTask({
      id: "h_edit_1",
      topic: "#修正完整话题#",
      host: "新浪热点",
      boardType: "",
      topicType: "策划",
      listType: "热议",
    });
    assert.equal(res.ok, true);
    assert.equal(res.record.rowNum, 2);
    // 仅写实际变更的 B(1)/D(3)/H(7)/I(8)，未变更的 C(2) 和人工填写的 E(4) 均不受影响
    assert.deepEqual(writtenCols, [
      { r: 1, c: 1, v: "#修正完整话题#" },
      { r: 1, c: 3, v: "" },
      { r: 1, c: 7, v: "策划" },
      { r: 1, c: 8, v: "热议" },
    ]);
    assert.equal(grid.get("1:4").text, "第5位");
    assert.equal(store.hotsearchHistory[0].topic, "#修正完整话题#");
    assert.equal(store.hotsearchHistory[0].boardType, "");
    assert.equal(store.hotsearchHistory[0].topicType, "策划");
    assert.equal(store.hotsearchHistory[0].listType, "热议");
  } finally {
    if (prevChrome === undefined) delete global.chrome;
    else global.chrome = prevChrome;
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
    if (prevFindOrCreate === undefined) delete global.findOrCreateTab;
    else global.findOrCreateTab = prevFindOrCreate;
    if (prevWaitLoaded === undefined) delete global.waitForTabLoaded;
    else global.waitForTabLoaded = prevWaitLoaded;
    if (prevExecDirect === undefined) delete global.executeInTabDirect;
    else global.executeInTabDirect = prevExecDirect;
  }
});

test("parseTopicDetailHotsearchData 识别 baseInfo.band_info 里的实时上升状态，且普通无榜话题(band_info=[])不误判", () => {
  const risingParsed = hw.parseTopicDetailHotsearchData({
    baseClaimList: { cur_claim_info: { screen_name: "新浪热点" } },
    baseData: { m_rank_pos_duration: { data: [] } },
    baseInfo: {
      band_info: {
        hot_plus_band: { text: "热搜实时上升热点第86位", ori: { onband: 1, pos: 86 } },
        real_time_plus_band: { text: "实时上升", ori: { onband: 1, pos: 14 } },
      },
    },
  }, "新浪热点");
  assert.equal(risingParsed.hasHotsearchRecord, true);
  assert.equal(risingParsed.hostMatched, true);
  assert.equal(risingParsed.tier, "realtime");
  assert.equal(risingParsed.boardType, "");
  assert.equal(risingParsed.listType, "实时");
  assert.equal(risingParsed.topPos, 14);

  const plainParsed = hw.parseTopicDetailHotsearchData({
    baseClaimList: { cur_claim_info: { screen_name: "新浪热点" } },
    baseData: { m_rank_pos_duration: { data: [] } },
    baseInfo: { band_info: [] },
  }, "新浪热点");
  assert.equal(plainParsed.hasHotsearchRecord, false);

  // 兼容 ever_been_in_realtime_hot === "1" 及 baseInfo.claim_info / hot_source_user_info 主持人字段兜底
  const everParsed = hw.parseTopicDetailHotsearchData({
    baseClaimList: {},
    hot_source_user_info: { screen_name: "新浪热点" },
    baseData: { m_rank_pos_duration: { data: [] } },
    baseInfo: {
      claim_info: { screen_name: "新浪热点" },
      band_info: {
        hot_plus_band: { text: "", ori: { onband: 0, pos: 0, ever_been_in_realtime_hot: "1" } },
      },
    },
  }, "新浪热点");
  assert.equal(everParsed.hasHotsearchRecord, true);
  assert.equal(everParsed.hostMatched, true);
  assert.equal(everParsed.tier, "realtime");
  assert.equal(everParsed.listType, "实时");
});

test("isFuzzySimilarHotsearchStem 兜底微博改词差 1~2 字匹配，且不误匹配无关话题", () => {
  const s1 = hw.normalizeHotsearchFuzzyStem("美提醒公民切勿前往中东7国");
  const s2 = hw.normalizeHotsearchFuzzyStem("美国提醒公民切勿前往中东7国");
  const s3 = hw.normalizeHotsearchFuzzyStem("今日天气预报晴转多云");
  assert.equal(hw.isFuzzySimilarHotsearchStem(s1, s2), true);
  assert.equal(hw.isFuzzySimilarHotsearchStem(s1, s3), false);
});

test("collectLocalHotsearchCandidateTopics 提取转发博携带的话题且定时模式自动翻 2 页", async () => {
  const prevChrome = global.chrome;
  const prevFetch = global.fetch;
  try {
    const now = Date.now();
    global.chrome = {
      storage: {
        local: {
          get: async () => ({ topicPinConfig: { monitorUid: "2318910945" } }),
        },
      },
    };
    let pagesFetched = 0;
    global.fetch = async (url) => {
      pagesFetched += 1;
      const isPg1 = String(url).includes("page=1");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: 1,
          data: {
            list: isPg1
              ? [
                  {
                    created_at: new Date(now - 5 * 60 * 1000).toUTCString(),
                    text_raw: "转发微博",
                    retweeted_status: { text_raw: "【#转发带出的主持话题#】详情" },
                  },
                  ...Array.from({ length: 15 }, (_, i) => ({
                    created_at: new Date(now - (10 + i) * 60 * 1000).toUTCString(),
                    text_raw: `#普通博${i}#`,
                  })),
                ]
              : [
                  {
                    created_at: new Date(now - 120 * 60 * 1000).toUTCString(),
                    text_raw: "#定时模式第二页兜底话题#",
                  },
                ],
          },
        }),
      };
    };
    const autoMap = await hw.collectLocalHotsearchCandidateTopics(now, { manual: false });
    const vals = Array.from(autoMap.values());
    assert.equal(pagesFetched, 2);
    assert.ok(vals.includes("转发带出的主持话题"));
    assert.ok(vals.includes("定时模式第二页兜底话题"));
  } finally {
    if (prevChrome === undefined) delete global.chrome;
    else global.chrome = prevChrome;
    if (prevFetch === undefined) delete global.fetch;
    else global.fetch = prevFetch;
  }
});

test("directWriteHotsearchRowToDoc 按榜单类型自动插入当天对应分组，升榜/改榜自动原生搬行且保护人工列、历史日期与合并单元格", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;

  function makeMockRowSheet(initialRows, mergeList = []) {
    // rows: array of 10-col arrays (row0=0 is header)
    const rows = initialRows.map((r) => Array.from({ length: 10 }, (_, c) => ({ text: String(r[c] ?? "") })));
    const insertCalls = [];
    const moveCalls = [];

    class FakeGridRange {
      constructor(opts) { Object.assign(this, opts); }
    }
    class FakeDimensionRange {
      constructor(sheetId, startIndex, endIndex, dimensionType) {
        this.sheetId = sheetId;
        this.startIndex = startIndex;
        this.endIndex = endIndex;
        this.dimensionType = dimensionType;
      }
    }

    const sheet = {
      getSheetId: () => "bvt6zy",
      getSheetName: () => "2027",
      getIsInitialized: () => true,
      getRowCount: () => Math.max(rows.length + 10, 50),
      getColCount: () => 12,
      mergeManager: { mergeList },
      getCellDataAtPosition: (r, c) => (rows[r] && rows[r][c] ? rows[r][c] : null),
    };

    const app = {
      workbook: {
        isReadOnly: () => false,
        worksheetManager: { sheetList: [sheet] },
      },
      e2eTools: {
        GridRange: FakeGridRange,
        DimensionRange: FakeDimensionRange,
        getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
      },
      behaviorApi: {
        dimensionApi: {
          insertRows: async (opts) => {
            insertCalls.push(opts);
            const item = opts.dimensionDataList[0];
            const idx = item.index;
            const count = item.count || 1;
            const blanks = Array.from({ length: count }, () =>
              Array.from({ length: 10 }, () => ({ text: "" }))
            );
            rows.splice(idx, 0, ...blanks);
          },
          moveDimension: async (opts) => {
            moveCalls.push(opts);
            const src = opts.from.startIndex;
            const to = opts.to;
            const [moved] = rows.splice(src, 1);
            const insertAt = to > src ? to - 1 : to;
            rows.splice(insertAt, 0, moved);
          },
        },
        cellApi: {
          setSingleValue: async (payload) => {
            const r = payload.rowIndex;
            const c = payload.colIndex;
            while (rows.length <= r) {
              rows.push(Array.from({ length: 10 }, () => ({ text: "" })));
            }
            rows[r][c] = { text: String(payload.text ?? "") };
            return { ok: true };
          },
        },
      },
    };
    return { rows, sheet, app, insertCalls, moveCalls };
  }

  try {
    global.document = { hidden: true, visibilityState: "hidden" };
    const env = makeMockRowSheet([
      ["日期", "话题词", "主持人", "榜单类型", "最高位", "阅读", "讨论", "话题类型", "类型", "备注"],
      // 昨天数据（绝不可动）
      ["2027/1/1", "#昨天体育#", "新浪热点", "体育", "10", "", "", "热点", "热搜", "旧备注"],
      ["2027/1/1", "#昨天主榜#", "新浪热点", "主榜", "3", "", "", "热点", "热搜", ""],
      // 当天区块（row0=3..5）：主榜、体育(含人工填的E列)、实时(含人工填的E列)
      ["2027/1/2", "#今日主榜1#", "新浪热点", "主榜", "5", "", "", "热点", "热搜", ""],
      ["2027/1/2", "#今日体育1#", "新浪热点", "体育", "12", "1.2亿", "", "热点", "热搜", "人工笔记"],
      ["2027/1/2", "#今日实时1#", "新浪热点", "", "上升3", "", "", "热点", "实时", ""],
    ]);
    global.window = { SpreadsheetApp: env.app };

    // 1. 新增「社会」-> 自动插在主榜与体育之间（index=4），体育与实时连同人工数据整体下移
    const rSoc = await hw.directWriteHotsearchRowToDoc("bvt6zy", [
      "1月2日", "#今日社会1#", "新浪热点", "社会", "", "", "", "热点", "热搜",
    ]);
    assert.equal(rSoc.ok, true);
    assert.equal(rSoc.row, 5); // 0-based index 4
    assert.equal(env.insertCalls.length, 1);
    assert.equal(env.insertCalls[0].direction, 1);
    assert.equal(env.insertCalls[0].dimensionDataList[0].index, 4);
    assert.equal(env.rows[4][1].text, "#今日社会1#");
    assert.equal(env.rows[5][1].text, "#今日体育1#");
    assert.equal(env.rows[5][4].text, "12");
    assert.equal(env.rows[5][5].text, "1.2亿");
    assert.equal(env.rows[5][9].text, "人工笔记");
    // 昨天行完全未动
    assert.equal(env.rows[1][1].text, "#昨天体育#");
    assert.equal(env.rows[2][1].text, "#昨天主榜#");

    // 2. 新增第二条「主榜」-> 插在 #今日主榜1# 后面（index=4），不会与社会混排
    const rMain2 = await hw.directWriteHotsearchRowToDoc("bvt6zy", [
      "1月2日", "#今日主榜2#", "新浪热点", "主榜", "", "", "", "热点", "热搜",
    ]);
    assert.equal(rMain2.ok, true);
    assert.equal(rMain2.row, 5);
    assert.deepEqual(
      env.rows.slice(3, 8).map((r) => [r[1].text, r[3].text, r[8].text]),
      [
        ["#今日主榜1#", "主榜", "热搜"],
        ["#今日主榜2#", "主榜", "热搜"],
        ["#今日社会1#", "社会", "热搜"],
        ["#今日体育1#", "体育", "热搜"],
        ["#今日实时1#", "", "实时"],
      ]
    );

    // 3. 新增「实时」-> 原本就在表尾，直接追加不触发 insertRows
    const prevInsertCount = env.insertCalls.length;
    const rRt2 = await hw.directWriteHotsearchRowToDoc("bvt6zy", [
      "1月2日", "#今日实时2#", "新浪热点", "", "", "", "", "热点", "实时",
    ]);
    assert.equal(rRt2.ok, true);
    assert.equal(rRt2.row, 9);
    assert.equal(env.insertCalls.length, prevInsertCount);

    // 4. 已有「实时」升上「主榜」-> 原地更新后自动 moveDimension 搬回主榜组末尾，保留原人工 E 列
    const rUpgrade = await hw.directWriteHotsearchRowToDoc("bvt6zy", [
      "1月2日", "#今日实时1#", "新浪热点", "主榜", "", "", "", "热点", "热搜",
    ]);
    assert.equal(rUpgrade.ok, true);
    assert.equal(rUpgrade.isUpdate, true);
    assert.equal(rUpgrade.reordered, true);
    assert.equal(rUpgrade.row, 6); // 0-based index 5（紧跟 #今日主榜2# 之后）
    assert.equal(env.rows[5][1].text, "#今日实时1#");
    assert.equal(env.rows[5][4].text, "上升3"); // 人工列完整保留

    // 5. 仅切换 H 列「热点⇄商业」(onlyColIndex=7) -> 不移动行
    const prevMoves = env.moveCalls.length;
    const rBiz = await hw.directWriteHotsearchRowToDoc(
      "bvt6zy",
      ["1月2日", "#今日主榜1#", "新浪热点", "主榜", "", "", "", "商业", "热搜"],
      { onlyColIndex: 7, matchTopic: "#今日主榜1#" }
    );
    assert.equal(rBiz.ok, true);
    assert.equal(env.moveCalls.length, prevMoves);

    // 6. 当天区间存在合并单元格 -> 自动安全降级为表尾追加，绝不调用 insertRows
    const envMerge = makeMockRowSheet(
      [
        ["日期", "话题词", "主持人", "榜单类型", "", "", "", "话题类型", "类型", ""],
        ["2027/1/2", "#合并区体育#", "新浪热点", "体育", "", "", "", "热点", "热搜", ""],
      ],
      [{ startRowIndex: 1, endRowIndex: 1, startColIndex: 0, endColIndex: 0 }]
    );
    global.window = { SpreadsheetApp: envMerge.app };
    const rMergeFallback = await hw.directWriteHotsearchRowToDoc("bvt6zy", [
      "1月2日", "#合并区主榜#", "新浪热点", "主榜", "", "", "", "热点", "热搜",
    ]);
    assert.equal(rMergeFallback.ok, true);
    assert.equal(rMergeFallback.row, 3); // 降级表尾
    assert.equal(envMerge.insertCalls.length, 0);
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});

test("directOrganizeTodayHotsearchRows 稳定整理当天乱序榜单，不碰昨天数据并识别合并单元格护栏", async () => {
  const prevWindow = global.window;
  const prevDocument = global.document;

  try {
    global.document = { hidden: true, visibilityState: "hidden" };
    const rows = [
      ["日期", "话题词", "主持人", "榜单类型", "最高位", "", "", "话题类型", "类型", ""],
      // 昨天故意乱序：整理今日绝不能碰昨天
      ["2027/1/1", "#昨天体育#", "新浪热点", "体育", "y1", "", "", "热点", "热搜", ""],
      ["2027/1/1", "#昨天主榜#", "新浪热点", "主榜", "y2", "", "", "热点", "热搜", ""],
      // 今天乱序：体育、实时、主榜1、社会、主榜2、体育2
      ["2027/1/2", "#今天体育1#", "新浪热点", "体育", "e1", "", "", "热点", "热搜", ""],
      ["2027/1/2", "#今天实时1#", "新浪热点", "", "e2", "", "", "热点", "实时", ""],
      ["2027/1/2", "#今天主榜1#", "新浪热点", "主榜", "e3", "", "", "热点", "热搜", ""],
      ["2027/1/2", "#今天社会1#", "新浪热点", "社会", "e4", "", "", "热点", "热搜", ""],
      ["2027/1/2", "#今天主榜2#", "新浪热点", "主榜", "e5", "", "", "热点", "热搜", ""],
      ["2027/1/2", "#今天体育2#", "新浪热点", "体育", "e6", "", "", "热点", "热搜", ""],
    ].map((r) => r.map((v) => ({ text: v })));

    class FakeDimensionRange {
      constructor(sheetId, startIndex, endIndex, dimensionType) {
        this.sheetId = sheetId;
        this.startIndex = startIndex;
        this.endIndex = endIndex;
        this.dimensionType = dimensionType;
      }
    }
    const moveCalls = [];
    const sheet = {
      getSheetId: () => "bvt6zy",
      getSheetName: () => "2027",
      getIsInitialized: () => true,
      getRowCount: () => 50,
      mergeManager: { mergeList: [{ startRowIndex: 0, endRowIndex: 0, startColIndex: 14, endColIndex: 15 }] },
      getCellDataAtPosition: (r, c) => (rows[r] && rows[r][c] ? rows[r][c] : null),
    };
    global.window = {
      SpreadsheetApp: {
        workbook: { isReadOnly: () => false, worksheetManager: { sheetList: [sheet] } },
        e2eTools: {
          DimensionRange: FakeDimensionRange,
          getCellEditValue: (_wb, _r, _c, _sid, cell) => cell?.text || "",
        },
        behaviorApi: {
          dimensionApi: {
            moveDimension: async (opts) => {
              moveCalls.push(opts);
              const src = opts.from.startIndex;
              const to = opts.to;
              assert.ok(to < src, "整理今日应只执行向上移动，避免索引偏移歧义");
              const [moved] = rows.splice(src, 1);
              rows.splice(to, 0, moved);
            },
          },
        },
      },
    };

    const res = await hw.directOrganizeTodayHotsearchRows("bvt6zy", "1月2日");
    assert.equal(res.ok, true);
    assert.equal(res.totalRows, 6);
    assert.ok(res.movedCount > 0);
    assert.deepEqual(res.groups, ["主榜", "社会", "体育", "实时"]);

    // 昨天行顺序原封不动
    assert.equal(rows[1][1].text, "#昨天体育#");
    assert.equal(rows[2][1].text, "#昨天主榜#");

    // 今天行已按 主榜 -> 社会 -> 体育 -> 实时 稳定归组，且人工 E 列随行完整保留
    assert.deepEqual(
      rows.slice(3, 9).map((r) => [r[1].text, r[3].text, r[4].text, r[8].text]),
      [
        ["#今天主榜1#", "主榜", "e3", "热搜"],
        ["#今天主榜2#", "主榜", "e5", "热搜"],
        ["#今天社会1#", "社会", "e4", "热搜"],
        ["#今天体育1#", "体育", "e1", "热搜"],
        ["#今天体育2#", "体育", "e6", "热搜"],
        ["#今天实时1#", "", "e2", "实时"],
      ]
    );

    // 再次整理应为 0 次移动
    const res2 = await hw.directOrganizeTodayHotsearchRows("bvt6zy", "1月2日");
    assert.equal(res2.ok, true);
    assert.equal(res2.movedCount, 0);

    // 合并单元格护栏：当天区块存在合并单元格时安全跳过
    sheet.mergeManager.mergeList = [{ startRowIndex: 3, endRowIndex: 5, startColIndex: 0, endColIndex: 0 }];
    const resMerge = await hw.directOrganizeTodayHotsearchRows("bvt6zy", "1月2日");
    assert.equal(resMerge.ok, true);
    assert.equal(resMerge.skippedReason, "merged_cells");
    assert.equal(resMerge.movedCount, 0);
  } finally {
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevDocument === undefined) delete global.document;
    else global.document = prevDocument;
  }
});
