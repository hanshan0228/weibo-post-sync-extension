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
  assert.equal(cfg.sheetId, "lqs80s");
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
