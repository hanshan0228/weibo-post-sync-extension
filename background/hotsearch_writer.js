/**
 * hotsearch_writer.js - 微博热搜截图/通知识别 -> 腾讯文档自动写入引擎 (Chrome MV3)
 * 整合自 weibo-hotsearch-writer：支持视觉大模型识别（主模型 + 兜底模型）、
 * 纯文字热搜通知直解析、B列话题查重与截断标题智能择优、以及腾讯文档原生写入。
 */

const DEFAULT_HOTSEARCH_CONFIG = {
  docUrl: "https://docs.qq.com/sheet/DTkd5dHl0VHdIYk9y",
  sheetId: "bvt6zy",
  businessDefault: false,
  autoGroupTodayByBoard: true,
  ocrMode: "local_only",
  timeoutMs: 25000,
  primary: {
    name: "Google Gemini 官方",
    apiBase: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKey: "AIzaSyB3MmqCbKluU9Cm_4MUbz37z8tTV9ADCdU",
    model: "gemini-3.6-flash",
  },
  fallback: {
    enabled: true,
    name: "阿里云百炼 DashScope",
    apiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: "sk-ws-H.EYMYRHP.Tnik.MEYCIQDn4CXV4lys8VmXqPmPbxAt399-I4QYgQIihxvrlcoQgQIhAIA316ydH3eS3FTK1V-24xeFdM9k9fhKWEJ8IPKMXfsQ",
    model: "qwen3-vl-plus",
  },
  autoBoardWatch: {
    enabled: false,
    mode: "review", // "review" (待确认一键写热点/商业) | "auto" (带H列保护自动直写)
    intervalMin: 3,
    hostAccountName: "新浪热点",
  },
};

const HOTSEARCH_PROMPT = `你是极其严谨的微博截图字符级 OCR 解析器。精准提取图片上真实字符，严禁语义脑补、纠错或扩写，只输出一个 JSON 对象（不要输出任何其他文字、不要代码围栏）。

图片分类：
(1) 手机端话题详情页（顶部搜索框、大标题、主持人、榜单角标）
(2) 主持人热搜通知（"亲爱的@新浪热点，您主持的#话题#已经成功登上微博热搜！..."）
(3) 微博数据中心/热搜看板页（顶部#话题#大标题，下方数据总览、主持人、话题分类、热搜记录卡片）

字段提取规则：
1. topic: 话题词（必须带 # 号）。
   - 第(1)类优先取【顶部搜索框】内带 # 号的文本为绝对基准；原图每一个字符是什么就原样输出，国家/机构单字简称（如"葡足协"）严禁擅自展开！若搜索框无内容再取大标题/博文话题。
   - 第(3)类看板页以页面上方带 # 号的完整大标题为准，字母汉字100%精准逐字输出。
2. board_type: 榜单类型。
   - 若出现"热搜榜第X位"、"热搜榜最高位置"或"主榜"（主热搜榜），即使同时有垂直榜（如"科技榜第6位"），优先填"主榜"；
   - 否则优先取"XX榜最高位置"中的垂直榜名（如"体育"、"文娱"、"科技"等）；
   - 次选"话题分类"（如"话题分类 社会"→"社会"）；
   - 第(1)类仅出现"社会TOP30"或"文娱榜第40位"等垂直榜单角标时取榜名（如"社会"、"文娱"）。无则 null。注意"娱乐"与"文娱"原样保留。
3. host: 主持人账号名（"主持人：X"取 X，通知截图取"@"后的账号），无则 null。
4. list_type: "实时上升"标签→"实时"；"热搜"角标/热搜记录卡片→"热搜"；两者都有→"实时"；无则 null。
5. has_rising: 布尔，仅当图片中明确出现完整的"实时上升"榜单标签时为 true（此时 board_type 输出 null）。导航栏的"实时"、"实时微博"及正文中普通的"实时"均不算；不得推测标签存在。
6. has_hotsearch: 布尔，是否出现"热搜"角标或热搜记录/榜位卡片。
7. notice: 布尔，是否为第(2)类主持人通知；若为通知，notice_topic 填通知内话题，notice_host 填主持人名。

无法识别的字段输出 null，绝对禁止编造。`;

const HOTSEARCH_BOARD_TYPE_KEYWORDS = [
  ["主榜", "主榜"],
  ["体育", "体育"],
  ["文娱", "文娱"],
  ["娱乐", "娱乐"],
  ["社会", "社会"],
  ["科技", "科技"],
  ["生活", "生活"],
  ["ACG", "ACG"],
  ["财经", "财经"],
  ["游戏", "游戏"],
  ["汽车", "汽车"],
  ["数码", "数码"],
  ["电影", "电影"],
  ["剧集", "剧集"],
  ["综艺", "综艺"],
  ["音乐", "音乐"],
  ["动漫", "动漫"],
  ["军事", "军事"],
  ["健康", "健康"],
  ["旅游", "旅游"],
  ["美食", "美食"],
  ["时尚", "时尚"],
  ["美妆", "美妆"],
  ["搞笑", "搞笑"],
  ["校园", "校园"],
  ["育儿", "育儿"],
  ["母婴", "母婴"],
  ["房产", "房产"],
  ["知识", "知识"],
  ["公益", "公益"],
  ["电竞", "电竞"],
  ["政务", "政务"],
];

const HOTSEARCH_NOTICE_PATTERNS = [
  /您主持的\s*[#＃]([^#＃\s]+)[#＃]\s*.*?(?:登上|进入|冲上|上).{0,6}热搜/,
  /[#＃]([^#＃\s]+)[#＃].{0,20}(?:登上|进入|冲上)(?:微博)?热搜/,
  /主持人身份将被收回|话题管理规范/,
];

const HOTSEARCH_MAX_HISTORY = 50;
let hotsearchWriteQueue = Promise.resolve();
let hotsearchHistoryQueue = Promise.resolve();

class HotsearchSkipError extends Error {
  constructor(message) {
    super(message);
    this.name = "HotsearchSkipError";
    this.isSkip = true;
  }
}

function hotsearchLog(msg, level = "info") {
  const line = `[热搜写入] ${msg}`;
  if (typeof appendLog === "function") {
    appendLog(line, level);
  } else {
    console.log(line);
  }
}

function withHotsearchWriteLock(operation) {
  const result = hotsearchWriteQueue.then(operation);
  hotsearchWriteQueue = result.catch((err) => {
    console.warn("热搜写入队列异常:", err?.message || err);
  });
  return result;
}

function withHotsearchHistoryLock(operation) {
  const result = hotsearchHistoryQueue.then(operation);
  hotsearchHistoryQueue = result.catch((err) => {
    console.warn("热搜历史队列异常:", err?.message || err);
  });
  return result;
}

function cloneDefaultHotsearchConfig() {
  return {
    ...DEFAULT_HOTSEARCH_CONFIG,
    primary: { ...DEFAULT_HOTSEARCH_CONFIG.primary },
    fallback: { ...DEFAULT_HOTSEARCH_CONFIG.fallback },
    autoBoardWatch: { ...DEFAULT_HOTSEARCH_CONFIG.autoBoardWatch },
  };
}

function extractSheetIdFromUrl(docUrl) {
  const raw = String(docUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return String(u.searchParams.get("tab") || "").trim();
  } catch (_) {
    const m = raw.match(/[?&]tab=([^&#]+)/i);
    return m ? decodeURIComponent(m[1]).trim() : "";
  }
}

function normalizeHotsearchConfig(raw = {}) {
  const def = cloneDefaultHotsearchConfig();
  const src = raw && typeof raw === "object" ? raw : {};
  const pSrc = src.primary && typeof src.primary === "object" ? src.primary : {};
  const fSrc = src.fallback && typeof src.fallback === "object" ? src.fallback : {};
  const wSrc = src.autoBoardWatch && typeof src.autoBoardWatch === "object" ? src.autoBoardWatch : {};

  const docUrl = typeof src.docUrl === "string" && src.docUrl.trim() ? src.docUrl.trim() : def.docUrl;
  const fallbackSheetId = docUrl === def.docUrl ? def.sheetId : "";
  const sheetId = typeof src.sheetId === "string"
    ? src.sheetId.trim()
    : (extractSheetIdFromUrl(docUrl) || fallbackSheetId);

  const timeoutNum = Number(src.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutNum) && timeoutNum >= 5000 && timeoutNum <= 120000
    ? Math.round(timeoutNum)
    : def.timeoutMs;

  const validModes = new Set(["local_first", "local_only", "cloud_only"]);
  const ocrMode = validModes.has(src.ocrMode) ? src.ocrMode : def.ocrMode;

  return {
    docUrl,
    sheetId,
    businessDefault: Boolean(src.businessDefault),
    autoGroupTodayByBoard: src.autoGroupTodayByBoard !== undefined ? Boolean(src.autoGroupTodayByBoard) : def.autoGroupTodayByBoard,
    ocrMode,
    timeoutMs,
    primary: {
      name: typeof pSrc.name === "string" ? pSrc.name.trim() : def.primary.name,
      apiBase: typeof pSrc.apiBase === "string" ? pSrc.apiBase.trim().replace(/\/+$/, "") : def.primary.apiBase,
      apiKey: typeof pSrc.apiKey === "string" ? pSrc.apiKey.trim() : def.primary.apiKey,
      model: typeof pSrc.model === "string" ? pSrc.model.trim() : def.primary.model,
    },
    fallback: {
      enabled: fSrc.enabled !== undefined ? Boolean(fSrc.enabled) : def.fallback.enabled,
      name: typeof fSrc.name === "string" ? fSrc.name.trim() : def.fallback.name,
      apiBase: typeof fSrc.apiBase === "string" ? fSrc.apiBase.trim().replace(/\/+$/, "") : def.fallback.apiBase,
      apiKey: typeof fSrc.apiKey === "string" ? fSrc.apiKey.trim() : def.fallback.apiKey,
      model: typeof fSrc.model === "string" ? fSrc.model.trim() : def.fallback.model,
    },
    autoBoardWatch: {
      enabled: Boolean(wSrc.enabled),
      mode: wSrc.mode === "auto" ? "auto" : "review",
      intervalMin: Number.isFinite(Number(wSrc.intervalMin))
        ? Math.max(2, Math.min(30, Math.round(Number(wSrc.intervalMin))))
        : def.autoBoardWatch.intervalMin,
      hostAccountName: typeof wSrc.hostAccountName === "string" && wSrc.hostAccountName.trim()
        ? wSrc.hostAccountName.trim()
        : def.autoBoardWatch.hostAccountName,
    },
  };
}

async function getHotsearchConfig() {
  const { hotsearchConfig } = await chrome.storage.local.get(["hotsearchConfig"]);
  if (!hotsearchConfig || typeof hotsearchConfig !== "object") {
    return cloneDefaultHotsearchConfig();
  }
  return normalizeHotsearchConfig(hotsearchConfig);
}

let hotsearchConfigMutationQueue = Promise.resolve();
function withHotsearchConfigLock(operation) {
  const run = hotsearchConfigMutationQueue.then(operation, operation);
  hotsearchConfigMutationQueue = run.then(() => undefined, () => undefined);
  return run;
}

function stripNullishKeys(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

async function saveHotsearchConfig(rawConfig) {
  return withHotsearchConfigLock(async () => {
    const incoming = stripNullishKeys(rawConfig);
    const existing = await getHotsearchConfig().catch(() => cloneDefaultHotsearchConfig());
    const def = cloneDefaultHotsearchConfig();
    const hasIncomingDocUrl = Object.prototype.hasOwnProperty.call(incoming, "docUrl");
    const incomingDocUrl = typeof incoming.docUrl === "string" ? incoming.docUrl.trim() : "";
    const docUrlChanged = Boolean(incomingDocUrl && incomingDocUrl !== existing.docUrl);
    const docUrlCleared = hasIncomingDocUrl && !incomingDocUrl;
    const incomingPrimary = incoming.primary && typeof incoming.primary === "object" ? stripNullishKeys(incoming.primary) : null;
    const incomingFallback = incoming.fallback && typeof incoming.fallback === "object" ? stripNullishKeys(incoming.fallback) : null;
    const incomingWatch = incoming.autoBoardWatch && typeof incoming.autoBoardWatch === "object" ? stripNullishKeys(incoming.autoBoardWatch) : null;
    const merged = {
      ...existing,
      ...incoming,
      primary: incomingPrimary
        ? { ...(existing.primary || {}), ...incomingPrimary }
        : existing.primary,
      fallback: incomingFallback
        ? { ...(existing.fallback || {}), ...incomingFallback }
        : existing.fallback,
      autoBoardWatch: incomingWatch
        ? { ...(existing.autoBoardWatch || {}), ...incomingWatch }
        : existing.autoBoardWatch,
    };
    if (docUrlChanged && typeof incoming.sheetId !== "string") {
      merged.sheetId = extractSheetIdFromUrl(incomingDocUrl);
    } else if (docUrlCleared && (typeof incoming.sheetId !== "string" || !incoming.sheetId.trim())) {
      merged.sheetId = def.sheetId;
    }
    const normalized = normalizeHotsearchConfig(merged);
    await chrome.storage.local.set({ hotsearchConfig: normalized });
    if (typeof syncHotsearchBoardWatchAlarm === "function") {
      await syncHotsearchBoardWatchAlarm(normalized).catch(() => {});
    }
    return normalized;
  });
}

async function resetHotsearchConfig() {
  return withHotsearchConfigLock(async () => {
    const def = cloneDefaultHotsearchConfig();
    await chrome.storage.local.set({ hotsearchConfig: def });
    return def;
  });
}

async function getHotsearchHistory() {
  const { hotsearchHistory = [] } = await chrome.storage.local.get(["hotsearchHistory"]);
  return Array.isArray(hotsearchHistory) ? hotsearchHistory : [];
}

async function appendHotsearchHistory(item) {
  return withHotsearchHistoryLock(async () => {
    const history = await getHotsearchHistory();
    const sanitizedItem = item && typeof item === "object" ? { ...item } : item;
    if (sanitizedItem && typeof sanitizedItem.previewDataUrl === "string" && sanitizedItem.previewDataUrl.length > 120000) {
      sanitizedItem.previewDataUrl = "";
    }
    let next = [sanitizedItem, ...history.filter((h) => h && h.id !== sanitizedItem?.id)].slice(0, HOTSEARCH_MAX_HISTORY);
    try {
      await chrome.storage.local.set({ hotsearchHistory: next });
      return next;
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (!/QUOTA|quota|exceeded/i.test(msg)) {
        console.warn("写入热搜历史失败:", msg);
        return next;
      }
      // 配额不足时剥离旧记录预览图并压缩条数降级保存，避免推翻已成功的写表结果
      next = next.slice(0, 30).map((entry, idx) => (
        idx === 0 || !entry?.previewDataUrl ? entry : { ...entry, previewDataUrl: "" }
      ));
      try {
        await chrome.storage.local.set({ hotsearchHistory: next });
      } catch (_) {
        next = next.slice(0, 15).map((entry) => (entry ? { ...entry, previewDataUrl: "" } : entry));
        await chrome.storage.local.set({ hotsearchHistory: next }).catch(() => {});
      }
      return next;
    }
  });
}

async function clearHotsearchHistory() {
  return withHotsearchHistoryLock(async () => {
    await chrome.storage.local.set({ hotsearchHistory: [] });
    return [];
  });
}

function formatHotsearchToday(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function normalizeHotsearchTopic(topic) {
  if (typeof topic !== "string" || !topic.trim()) {
    throw new HotsearchSkipError("话题词为空");
  }
  const core = topic.trim().replace(/\s+/g, "").replace(/^[#＃]+|[#＃]+$/g, "");
  if (!core || core === "话题") {
    throw new HotsearchSkipError("话题词为空");
  }
  return `#${core}#`;
}

function stripAvatarPrefixTokens(text) {
  const parts = text.split(/\s+/).filter(Boolean);
  while (parts.length >= 2) {
    const head = parts[0];
    const rest = parts.slice(1).join("");
    const headLow = head.toLowerCase();
    const restLow = rest.toLowerCase();
    const isSub = head.length >= 2 && (restLow.startsWith(headLow) || restLow.endsWith(headLow));
    const isOfficialRest = head.length <= 3 && /^(?:新浪|微博)[\u4e00-\u9fa5A-Za-z0-9·_-]{2,}$/.test(rest);
    const headChars = [...head];
    const isFuzzyAffix = head.length === 2
      && rest.length >= 4
      && (headChars.some((c) => rest.slice(0, 2).includes(c)) || headChars.some((c) => rest.slice(-2).includes(c)));
    const isSingleIcon = head.length === 1 && parts[1].length >= 2 && rest.length >= 3;
    if (isSub || isOfficialRest || isFuzzyAffix || isSingleIcon) {
      parts.shift();
      continue;
    }
    break;
  }
  return parts.join(" ");
}

function normalizeHotsearchHost(host) {
  if (typeof host !== "string" || !host.trim()) return "";
  let clean = host.trim().replace(/^[@＠]+/, "");
  // 剥离 OCR 把 "主持人：新浪热点 | 1家媒体发布" 中 "|" 误识为 "一/丨/I/l" 的后缀及常见 UI 尾标
  clean = clean
    .replace(/\s*(?:[|｜/\\]|(?:[一丨｜|/\\·\-_Il]\s*)?\d+\s*家媒体).*$/i, "")
    .replace(/\s+(?:热搜|实时上升|阅读|讨论|榜单|查看详情|话题分类|已认领|查看|管理).*$/i, "")
    .replace(/(?:已认领|查看详情|去管理|[>›»]+)$/g, "");
  clean = stripAvatarPrefixTokens(clean)
    .replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, "$1")
    .replace(/[,，。；;：:\s]+$/g, "")
    .trim();
  // 去除头像图标文字（如 "新浪"/"微博"/"BOOM"/"热点"）与右侧账号名拼接产生的重复前后缀或整串重复
  clean = clean
    .replace(/^([A-Za-z0-9\u4e00-\u9fa5]{2,12})\1$/i, "$1")
    .replace(/^([A-Za-z0-9\u4e00-\u9fa5]{2,6})\1([A-Za-z0-9\u4e00-\u9fa5·_-]+)$/i, "$1$2")
    .replace(/^([A-Za-z0-9\u4e00-\u9fa5]{2,4})([A-Za-z0-9\u4e00-\u9fa5·_-]{2,})\1$/i, "$2$1")
    .replace(/^[\u4e00-\u9fa5]{1,2}((?:新浪|微博)[\u4e00-\u9fa5]{2,4})$/, "$1");
  if (/^[Vv@·•|｜>›»\-_]$/.test(clean)) return "";
  // OCR 漏识别后半截仅剩 "新浪" 时，按高频默认规则兜底为 "新浪热点"
  if (clean === "新浪") return "新浪热点";
  return clean;
}

function hasKnownBoardKeyword(boardType) {
  if (typeof boardType !== "string" || !boardType.trim()) return false;
  return HOTSEARCH_BOARD_TYPE_KEYWORDS.some(([kw]) => boardType.includes(kw));
}

function normalizeHotsearchBoardType(boardType) {
  if (typeof boardType !== "string" || !boardType.trim()) return "";
  const t = boardType.trim();
  for (const [kw, std] of HOTSEARCH_BOARD_TYPE_KEYWORDS) {
    if (t.includes(kw)) return std;
  }
  return t;
}

function normalizeHotsearchListType(raw) {
  if (raw && raw.has_rising) return "实时";
  if (raw && raw.has_hotsearch) return "热搜";
  if (raw && hasKnownBoardKeyword(raw.board_type)) return "热搜";
  throw new HotsearchSkipError("既无『实时上升』也无『热搜』标签，跳过");
}

const HOTSEARCH_BOARD_GROUP_PRIORITY = {
  主榜: 0,
  社会: 10,
  文娱: 20,
  娱乐: 21,
  体育: 30,
  科技: 40,
  财经: 50,
  汽车: 60,
  数码: 70,
  游戏: 80,
  电竞: 85,
  美食: 90,
  健康: 100,
  旅游: 110,
  生活: 120,
  时尚: 130,
  美妆: 140,
  电影: 150,
  剧集: 151,
  综艺: 152,
  音乐: 153,
  动漫: 154,
  ACG: 155,
  教育: 160,
  校园: 161,
  军事: 170,
  政务: 180,
  搞笑: 190,
  房产: 200,
  育儿: 210,
  母婴: 211,
  知识: 220,
  公益: 230,
};

function getHotsearchBoardGroupMeta(boardType, listType) {
  const b = String(boardType || "").trim();
  const l = String(listType || "").trim();
  if (b) {
    const rank = Object.prototype.hasOwnProperty.call(HOTSEARCH_BOARD_GROUP_PRIORITY, b)
      ? HOTSEARCH_BOARD_GROUP_PRIORITY[b]
      : 500;
    return { key: b, label: b, rank };
  }
  if (l === "实时") {
    return { key: "__realtime__", label: "实时", rank: 900 };
  }
  return { key: "__other__", label: "其他", rank: 950 };
}

function buildHotsearchRow(raw, options = {}) {
  if (!raw || typeof raw !== "object") {
    throw new HotsearchSkipError("识别结果为空");
  }
  const business = Boolean(options.business);
  const now = options.now ? new Date(options.now) : new Date();
  const topicType = business ? "商业" : "热点";
  const today = formatHotsearchToday(now);

  if (raw.notice) {
    const topic = normalizeHotsearchTopic(raw.notice_topic || raw.topic);
    const host = normalizeHotsearchHost(raw.notice_host || raw.host);
    return {
      row: [today, topic, host, "主榜", "", "", "", topicType, "热搜"],
      notice: true,
    };
  }

  const topic = normalizeHotsearchTopic(raw.topic);
  if (raw.has_rising && hasKnownBoardKeyword(raw.board_type)) {
    throw new HotsearchSkipError("识别结果冲突：同时出现实时上升和明确榜单，请核对图片后重试");
  }

  const boardType = raw.has_rising ? "" : normalizeHotsearchBoardType(raw.board_type);
  const listType = normalizeHotsearchListType(raw);

  return {
    row: [
      today,
      topic,
      normalizeHotsearchHost(raw.host),
      boardType,
      "",
      "",
      "",
      topicType,
      listType,
    ],
    notice: false,
  };
}

function parseHotsearchText(text, options = {}) {
  const cleaned = String(text || "").trim();
  if (!cleaned) {
    throw new HotsearchSkipError("文字为空");
  }
  const business = Boolean(options.business);
  const now = options.now ? new Date(options.now) : new Date();
  const topicType = business ? "商业" : "热点";
  const today = formatHotsearchToday(now);

  const isNotice = HOTSEARCH_NOTICE_PATTERNS.some((re) => re.test(cleaned));
  const topicMatch = cleaned.match(/[#＃]([^#＃\r\n]{1,80})[#＃]/);
  const topic = topicMatch ? normalizeHotsearchTopic(topicMatch[1]) : null;

  if (isNotice) {
    if (!topic) {
      throw new HotsearchSkipError("通知文字中未找到 #话题#");
    }
    const hostMatch = cleaned.match(/(?:亲爱的\s*)?[@＠]([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5·_-]{0,24})(?:\s*[，,：:]\s*您主持|.*?您主持的)/)
      || cleaned.match(/[@＠]([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5·_-]{0,24})/);
    const host = normalizeHotsearchHost(hostMatch ? hostMatch[1].trim() : "");
    return {
      row: [today, topic, host, "主榜", "", "", "", topicType, "热搜"],
      notice: true,
    };
  }

  if (topic) {
    return {
      row: [
        today,
        topic,
        "",
        "",
        "",
        "",
        "",
        topicType,
        cleaned.includes("实时上升") ? "实时" : "热搜",
      ],
      notice: false,
    };
  }

  throw new HotsearchSkipError("文字中未找到 #话题#，无法识别");
}

function extractJsonFromModelOutput(text) {
  const raw = String(text || "").trim();
  if (!raw) throw new Error("模型返回内容为空");

  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim() || raw;
  const assertPlainObject = (val) => {
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      throw new Error(`模型输出 JSON 非对象结构: ${raw.slice(0, 200)}`);
    }
    return val;
  };
  const tryParseJsonText = (candidate) => {
    const text = String(candidate || "").trim();
    if (!text) return null;
    try {
      return assertPlainObject(JSON.parse(text));
    } catch (_) {
      // 平衡花括号扫描，兼容推理文本中穿插的花括号，优先取最后一个合法对象
      const candidates = [];
      let depth = 0;
      let start = -1;
      let inStr = false;
      let escaped = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          if (depth === 0) start = i;
          depth += 1;
        } else if (ch === "}" && depth > 0) {
          depth -= 1;
          if (depth === 0 && start >= 0) {
            candidates.push(text.slice(start, i + 1));
            start = -1;
          }
        }
      }
      for (let i = candidates.length - 1; i >= 0; i--) {
        try {
          return assertPlainObject(JSON.parse(candidates[i]));
        } catch (__) {
          // continue
        }
      }
      const objMatch = text.match(/\{[\s\S]*\}/);
      if (objMatch) {
        try {
          return assertPlainObject(JSON.parse(objMatch[0]));
        } catch (__) {
          // continue
        }
      }
      return null;
    }
  };

  const fenceMatches = Array.from(stripped.matchAll(/```(\w*)\s*([\s\S]*?)```/gi));
  if (fenceMatches.length > 0) {
    const jsonTagged = fenceMatches.filter((m) => String(m[1] || "").toLowerCase() === "json");
    const otherFences = fenceMatches.filter((m) => String(m[1] || "").toLowerCase() !== "json");
    for (const m of [...jsonTagged.reverse(), ...otherFences.reverse()]) {
      const parsed = tryParseJsonText(m[2]);
      if (parsed) return parsed;
    }
  }

  const fallbackParsed = tryParseJsonText(stripped);
  if (fallbackParsed) return fallbackParsed;
  throw new Error(`模型输出中未找到 JSON: ${raw.slice(0, 200)}`);
}

function cleanHotsearchStem(topic) {
  return String(topic || "")
    .trim()
    .replace(/^[#＃\s]+|[#＃\s]+$/g, "")
    .replace(/\s+/g, "");
}

function isTruncatedHotsearchStem(stem) {
  const m = String(stem || "").match(/^(.*?)(?:\.{2,}|…+)$/);
  if (m) {
    return { truncated: true, prefix: m[1].replace(/[.…\s]+$/g, "") };
  }
  return { truncated: false, prefix: String(stem || "") };
}

function findMatchingHotsearchTopicRow(rowsWithTopics, incomingTopic) {
  const topic = String(incomingTopic || "").trim();
  if (!topic || !Array.isArray(rowsWithTopics)) return null;

  for (const item of rowsWithTopics) {
    if (item && item.topic === topic) {
      return { row: item.row, matchedTopic: item.topic };
    }
  }

  const stem = cleanHotsearchStem(topic);
  if (!stem) return null;
  const incomingInfo = isTruncatedHotsearchStem(stem);

  for (const item of rowsWithTopics) {
    if (!item || !item.topic) continue;
    const cStem = cleanHotsearchStem(item.topic);
    if (!cStem) continue;
    if (cStem === stem) {
      return { row: item.row, matchedTopic: item.topic };
    }
    const cInfo = isTruncatedHotsearchStem(cStem);
    if (incomingInfo.truncated && incomingInfo.prefix.length >= 6) {
      const minLen = Math.min(incomingInfo.prefix.length, cInfo.prefix.length);
      if (
        cStem.startsWith(incomingInfo.prefix) ||
        (cInfo.truncated && minLen >= 6 && cInfo.prefix.startsWith(incomingInfo.prefix.slice(0, minLen)))
      ) {
        return { row: item.row, matchedTopic: item.topic };
      }
    } else if (cInfo.truncated && cInfo.prefix.length >= 6) {
      if (stem.startsWith(cInfo.prefix)) {
        return { row: item.row, matchedTopic: item.topic };
      }
    }
  }
  return null;
}

function normalizeOpenAiApiBase(rawBase) {
  return String(rawBase || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(chat\/completions|models)$/i, "")
    .replace(/\/+$/, "");
}

async function callVisionEndpoint(endpoint, imageDataUrl, timeoutMs = 25000) {
  const apiBase = normalizeOpenAiApiBase(endpoint?.apiBase);
  const apiKey = String(endpoint?.apiKey || "").trim();
  const model = String(endpoint?.model || "").trim();

  if (!apiBase) throw new Error("未配置视觉模型 API Base 地址");
  if (!apiKey) throw new Error(`未配置 ${endpoint?.name || "视觉模型"} API Key`);
  if (!model) throw new Error("未配置视觉模型名称");

  const url = `${apiBase}/chat/completions`;
  const payload = {
    model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: HOTSEARCH_PROMPT },
          { type: "image_url", image_url: { url: imageDataUrl } },
        ],
      },
    ],
    temperature: 0,
  };

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 260)}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw new Error(`接口返回非 JSON: ${text.slice(0, 200)}`);
    }
    const content = data?.choices?.[0]?.message?.content;
    const contentStr = Array.isArray(content)
      ? content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("\n")
      : String(content || "");
    if (!contentStr.trim()) {
      throw new Error("模型返回 content 为空");
    }
    return extractJsonFromModelOutput(contentStr);
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`模型请求超时 (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let hotsearchOffscreenPromise = null;

async function ensureHotsearchOffscreenDocument() {
  if (typeof chrome === "undefined" || !chrome.offscreen || typeof chrome.offscreen.createDocument !== "function") {
    throw new Error("当前浏览器环境不支持 Offscreen 本地 OCR");
  }
  const offscreenUrl = chrome.runtime.getURL("offscreen/ocr_offscreen.html");
  if (typeof chrome.runtime.getContexts === "function") {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    }).catch(() => []);
    if (Array.isArray(existing) && existing.length > 0) return;
  } else if (typeof chrome.offscreen.hasDocument === "function") {
    const hasDoc = await chrome.offscreen.hasDocument().catch(() => false);
    if (hasDoc) return;
  }
  if (!hotsearchOffscreenPromise) {
    hotsearchOffscreenPromise = chrome.offscreen.createDocument({
      url: "offscreen/ocr_offscreen.html",
      reasons: ["DOM_PARSER"],
      justification: "Run local PaddleOCR (ONNX Runtime Web) on Weibo hotsearch screenshots without external API fees",
    }).catch((err) => {
      if (!/Only a single offscreen/i.test(String(err?.message || err))) {
        throw err;
      }
    }).finally(() => {
      hotsearchOffscreenPromise = null;
    });
  }
  await hotsearchOffscreenPromise;
}

let localOcrQueue = Promise.resolve();
let localOcrIdleTimer = null;
let localOcrActiveCount = 0;
let LOCAL_OCR_IDLE_CLOSE_MS = 3 * 60 * 1000;
const HOTSEARCH_OCR_IDLE_ALARM = "hotsearchOcrIdleClose";

async function closeIdleLocalOcrOffscreen() {
  if (localOcrActiveCount > 0) return false;
  let closed = false;
  const run = localOcrQueue.then(async () => {
    if (localOcrActiveCount > 0) return;
    if (typeof chrome !== "undefined" && chrome.offscreen && typeof chrome.offscreen.closeDocument === "function") {
      await chrome.offscreen.closeDocument().catch(() => {});
      closed = true;
      hotsearchLog("本地 OCR 引擎空闲超时，已自动释放 Offscreen 内存", "info");
    }
  });
  localOcrQueue = run.catch(() => {});
  await localOcrQueue;
  return closed;
}

function cancelLocalOcrIdleClose() {
  if (localOcrIdleTimer) {
    clearTimeout(localOcrIdleTimer);
    localOcrIdleTimer = null;
  }
  try {
    if (typeof chrome !== "undefined" && chrome.alarms && typeof chrome.alarms.clear === "function") {
      Promise.resolve(chrome.alarms.clear(HOTSEARCH_OCR_IDLE_ALARM)).catch(() => {});
    }
  } catch (_) {}
}

function scheduleLocalOcrIdleClose() {
  cancelLocalOcrIdleClose();
  if (!(LOCAL_OCR_IDLE_CLOSE_MS > 0)) return;
  try {
    if (typeof chrome !== "undefined" && chrome.alarms && typeof chrome.alarms.create === "function") {
      Promise.resolve(chrome.alarms.create(HOTSEARCH_OCR_IDLE_ALARM, {
        when: Date.now() + Math.max(1000, Number(LOCAL_OCR_IDLE_CLOSE_MS) || 180000),
      })).catch(() => {});
    }
  } catch (_) {}
  localOcrIdleTimer = setTimeout(() => {
    localOcrIdleTimer = null;
    if (localOcrActiveCount > 0) return;
    // 串行排入 localOcrQueue，避免与新进 OCR 任务的 createDocument 并发竞态
    closeIdleLocalOcrOffscreen().catch(() => {});
  }, LOCAL_OCR_IDLE_CLOSE_MS);
  if (localOcrIdleTimer && typeof localOcrIdleTimer.unref === "function") {
    localOcrIdleTimer.unref();
  }
}

function withLocalOcrLock(operation) {
  cancelLocalOcrIdleClose();
  localOcrActiveCount += 1;
  const result = localOcrQueue.then(operation);
  localOcrQueue = result.catch(() => {});
  return result.finally(() => {
    localOcrActiveCount = Math.max(0, localOcrActiveCount - 1);
    if (localOcrActiveCount === 0) {
      scheduleLocalOcrIdleClose();
    }
  });
}

async function runLocalOcrInOffscreen(imageDataUrl, timeoutMs = 60000) {
  return withLocalOcrLock(async () => {
    await ensureHotsearchOffscreenDocument();
    let ready = false;
    let lastPingErr = "";
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const ping = await chrome.runtime.sendMessage({ action: "OFFSCREEN_PING" });
        if (ping && ping.ok) {
          ready = true;
          break;
        }
        if (ping && ping.error) {
          lastPingErr = ping.error;
          break;
        }
      } catch (err) {
        lastPingErr = err?.message || String(err);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!ready) {
      if (chrome.offscreen && typeof chrome.offscreen.closeDocument === "function") {
        await chrome.offscreen.closeDocument().catch(() => {});
      }
      throw new Error(lastPingErr || "Offscreen 本地 OCR 页面未就绪，请刷新扩展后重试");
    }
    let timerId = null;
    let settled = false;
    const ocrPromise = chrome.runtime.sendMessage({
      action: "OFFSCREEN_RUN_LOCAL_OCR",
      imageDataUrl,
    });
    const res = await Promise.race([
      ocrPromise.then(
        (val) => {
          if (settled) return new Promise(() => {});
          settled = true;
          return val;
        },
        (err) => {
          if (settled) return new Promise(() => {});
          settled = true;
          throw err;
        }
      ),
      new Promise((_, reject) => {
        timerId = setTimeout(async () => {
          if (settled) return;
          settled = true;
          let diag = "";
          try {
            let statusTimer = null;
            const st = await Promise.race([
              chrome.runtime.sendMessage({ action: "OFFSCREEN_STATUS" }).catch((e) => ({ __statusErr: e?.message || String(e) })),
              new Promise((resolve) => {
                statusTimer = setTimeout(() => resolve({ __statusTimeout: true }), 1500);
              }),
            ]).finally(() => {
              if (statusTimer) clearTimeout(statusTimer);
            });
            if (st?.__statusTimeout) {
              diag = "，主线程无响应(状态查询超时)";
            } else if (st?.__statusErr) {
              diag = `，状态查询失败=${st.__statusErr}`;
            } else if (st) {
              diag = `，阶段=${st.stage || "未知"}@${Math.round((st.stageMs || 0) / 100) / 10}s`;
              if (st.bootError) diag += `(${st.bootError})`;
            }
          } catch (e) {
            diag = `，状态查询失败=${e?.message || e}`;
          }
          // 超时时先通知 Offscreen 秒杀卡死的 OCR Worker 线程，再关闭 Offscreen 文档彻底释放资源
          if (!diag.includes("状态查询超时") && !diag.includes("状态查询失败")) {
            try {
              await Promise.race([
                chrome.runtime.sendMessage({ action: "OFFSCREEN_RESET_WORKER", reason: "本地 OCR 识别超时重置" }).catch(() => null),
                new Promise((resolve) => setTimeout(() => resolve(null), 300)),
              ]);
            } catch (_) {}
          }
          if (chrome.offscreen && typeof chrome.offscreen.closeDocument === "function") {
            await chrome.offscreen.closeDocument().catch(() => {});
          }
          reject(new Error(`本地 OCR 识别超时 (${Math.round(timeoutMs / 1000)}s${diag})`));
        }, timeoutMs);
      }),
    ]).finally(() => {
      settled = true;
      if (timerId) clearTimeout(timerId);
    });
    if (!res || !res.ok || !Array.isArray(res.lines)) {
      throw new Error(res?.error || "Offscreen 本地 OCR 未返回有效结果");
    }
    return res.lines;
  });
}

function extractHotsearchTopicsFromLines(lineTexts) {
  const formatTopic = (raw) => {
    const cleaned = `#${String(raw || "").replace(/^[#＃]+|[#＃]+$/g, "").replace(/\s+/g, "")}#`;
    return cleaned !== "#话题#" && cleaned !== "##" && cleaned.length >= 3 ? cleaned : "";
  };

  const matchClosedTopicsInLine = (line) => {
    const found = [];
    const re = /[#＃]([^#＃\r\n]{2,80})[#＃]/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const endPos = m.index + m[0].length;
      const tail = line.slice(endPos);
      // 若结束 # 紧跟另一段无空格话题且带闭合 #，仅当前一段含空白或后续 # 为奇数个（漏闭合特征）时才回退重配
      const tailHashes = (tail.match(/[#＃]/g) || []).length;
      if (/^[^\s#＃]{1,40}[#＃]/.test(tail) && (/\s/.test(m[1]) || tailHashes % 2 === 1)) {
        re.lastIndex = endPos - 1;
        continue;
      }
      found.push(m[1]);
    }
    return found;
  };

  // 先界定头部区（遇到信息流/导语/阅读量等分割行之前），避免下方博文正文中的 #子话题# 抢占顶部主话题
  let feedBoundary = lineTexts.length;
  for (let i = 1; i < lineTexts.length; i++) {
    if (/^(?:综合|热门|实时\s*热门|精选|视频|图片)(?:\s+(?:智搜|实时|热门|视频|图片|关注|用户|文章|话题)|$)/.test(lineTexts[i]) ||
        /^(?:导语\s*[:：]|阅读量?\s*[\d.]+\s*[万亿]?)/.test(lineTexts[i])) {
      feedBoundary = i;
      break;
    }
  }
  const headerLimit = Math.min(lineTexts.length, feedBoundary, 10);
  const hostBoundaryIdx = lineTexts.findIndex((t) => /(?:主持人|主理人)\s*[:：]?/.test(t));

  const scanRange = (startIdx, endIdx, includeSingleLeftHash) => {
    const firstClosedHits = [];
    for (let i = startIdx; i < endIdx; i++) {
      for (const raw of matchClosedTopicsInLine(lineTexts[i])) {
        const formatted = formatTopic(raw);
        if (formatted) firstClosedHits.push({ idx: i, topic: formatted });
      }
    }

    const preHostClosed = hostBoundaryIdx > startIdx
      ? firstClosedHits.filter((h) => h.idx < hostBoundaryIdx)
      : firstClosedHits;
    if (preHostClosed.length > 0) return preHostClosed.map((h) => h.topic);

    // 处理长话题或通知截图中跨行折断的 #...#（最多向后合并 3 行）
    const wrappedClosed = [];
    for (let i = startIdx; i < endIdx; i++) {
      const line = lineTexts[i];
      const hashCount = (line.match(/[#＃]/g) || []).length;
      if (hashCount % 2 === 1) {
        let merged = line;
        const maxWrapIdx = hostBoundaryIdx > i ? Math.min(endIdx, hostBoundaryIdx, i + 4) : Math.min(endIdx, i + 4);
        for (let j = i + 1; j < maxWrapIdx; j++) {
          const nextLine = lineTexts[j];
          if (/^[#＃]/.test(nextLine) || /(?:主持人|主理人)\s*[:：]?|^导语\s*[:：]|^(?:综合|热门|精选|视频|图片)(?:\s|$)/.test(nextLine)) break;
          merged += nextLine;
          const m = matchClosedTopicsInLine(merged);
          if (m.length) {
            for (const raw of m) {
              const formatted = formatTopic(raw);
              if (formatted) wrappedClosed.push(formatted);
            }
            break;
          }
        }
        if (wrappedClosed.length > 0) return wrappedClosed;
      }
    }

    if (includeSingleLeftHash && hostBoundaryIdx > startIdx && firstClosedHits.length > 0) {
      // 若 "主持人" 之前存在单边左 # 话题，而唯一闭合 # 出现在 "主持人" 之后（正文子话题），优先取 "主持人" 之前的左 # 主话题
      const preHostLimit = Math.min(endIdx, hostBoundaryIdx, 6);
      for (let i = startIdx; i < preHostLimit; i++) {
        const m = lineTexts[i].match(/[#＃]([^#＃\r\n]{2,60})/);
        if (m && m[1]) {
          const candidate = m[1].split(/\s+(?:热搜|实时上升|阅读|讨论|主持人|T[O0DQ]P\s*\d+|第\s*\d+\s*位|[热新沸爆荐暖]$)/i)[0].trim();
          const formatted = candidate.length >= 2 && candidate !== "话题" ? formatTopic(candidate) : "";
          if (formatted) return [formatted];
        }
      }
    }

    if (firstClosedHits.length > 0) return firstClosedHits.map((h) => h.topic);

    if (includeSingleLeftHash) {
      const headLimit = Math.min(endIdx, 6);
      for (let i = startIdx; i < headLimit; i++) {
        const m = lineTexts[i].match(/[#＃]([^#＃\r\n]{2,60})/);
        if (m && m[1]) {
          const candidate = m[1].split(/\s+(?:热搜|实时上升|阅读|讨论|主持人|T[O0DQ]P\s*\d+|第\s*\d+\s*位|[热新沸爆荐暖]$)/i)[0].trim();
          const formatted = candidate.length >= 2 && candidate !== "话题" ? formatTopic(candidate) : "";
          if (formatted) return [formatted];
        }
      }
    }
    return [];
  };

  const collectAllClosedTopics = (startIdx, endIdx) => {
    const out = [];
    const seen = new Set();
    const pushTopic = (raw) => {
      const formatted = formatTopic(raw);
      if (formatted && !seen.has(formatted)) {
        seen.add(formatted);
        out.push(formatted);
      }
    };
    for (let i = startIdx; i < endIdx; i++) {
      const line = lineTexts[i];
      for (const raw of matchClosedTopicsInLine(line)) {
        pushTopic(raw);
      }
      const hashCount = (line.match(/[#＃]/g) || []).length;
      if (hashCount % 2 === 1) {
        let merged = line;
        const maxWrapIdx = Math.min(endIdx, i + 4);
        for (let j = i + 1; j < maxWrapIdx; j++) {
          const nextLine = lineTexts[j];
          if (/^[#＃]/.test(nextLine) || /(?:主持人|主理人)\s*[:：]?|^导语\s*[:：]|^(?:综合|热门|精选|视频|图片)(?:\s|$)/.test(nextLine)) break;
          merged += nextLine;
          const m = matchClosedTopicsInLine(merged);
          if (m.length) {
            for (const raw of m) pushTopic(raw);
            if ((merged.match(/[#＃]/g) || []).length % 2 === 0) break;
          }
        }
      }
    }
    return out;
  };

  const headRes = scanRange(0, headerLimit, true);
  if (headRes.length > 0) {
    const firstTopic = headRes[0];
    const firstStem = cleanHotsearchStem(firstTopic);
    const firstInfo = isTruncatedHotsearchStem(firstStem);
    // 判断头部主话题是否未完整闭合（末尾带省略号，或顶部搜索框渐变淡出导致无右 #）
    const headRawHasClosed = lineTexts.slice(0, headerLimit).some((line) =>
      matchClosedTopicsInLine(line).some((raw) => formatTopic(raw) === firstTopic)
    );
    const needsCompletion = firstInfo.truncated || !headRawHasClosed;

    if (needsCompletion && firstInfo.prefix.length >= 4) {
      const candidatePool = [
        ...headRes.slice(1),
        ...collectAllClosedTopics(0, lineTexts.length),
      ];
      // 构建前缀列表：若为搜索框右侧渐隐无闭合 #，容忍末尾 1~3 个淡出误识字（如 "带色性" vs "带色情物品"），并兼顾大标题截断前缀
      const prefixes = [firstInfo.prefix];
      if (!firstInfo.truncated) {
        if (firstStem.length >= 6) prefixes.push(firstStem.slice(0, -1));
        if (firstStem.length >= 8) prefixes.push(firstStem.slice(0, -2));
        if (firstStem.length >= 10) prefixes.push(firstStem.slice(0, -3));
      }
      for (let i = 0; i < headerLimit; i++) {
        const m = lineTexts[i].match(/[#＃]([^#＃\r\n]{4,60})/);
        if (m && m[1]) {
          const seg = m[1].split(/\s+(?:[印口日中申由田目火心甲电]?热搜|实时上升|阅读|讨论|主持人)/i)[0].trim();
          const segInfo = isTruncatedHotsearchStem(cleanHotsearchStem(seg));
          if (segInfo.truncated && segInfo.prefix.length >= 4 && !prefixes.includes(segInfo.prefix)) {
            prefixes.push(segInfo.prefix);
          }
        }
      }
      let fuller = "";
      for (const pfx of prefixes) {
        if (pfx.length < 4) continue;
        const hit = candidatePool.find((cand) => {
          const cStem = cleanHotsearchStem(cand);
          if (!cStem || isTruncatedHotsearchStem(cStem).truncated) return false;
          if (!cStem.startsWith(pfx)) return false;
          return firstInfo.truncated ? cStem.length >= pfx.length : cStem.length > firstStem.length;
        });
        if (hit) {
          fuller = hit;
          break;
        }
      }
      if (fuller) {
        return [fuller, ...headRes.filter((t) => t !== fuller)];
      }
    }

    // 即使头部看似完整闭合，也用下方正文闭合话题做交叉校验：
    // 1) 头部省略号被 OCR 吞掉或误识为 # 导致尾部缺字（如 "#...13200英#" vs 正文 "#...13200英镑#"）
    // 2) 顶部搜索框小字单字误识（如 "#...13200英榜#" vs 正文清晰大字 "#...13200英镑#"）
    if (!firstInfo.truncated && firstStem.length >= 6 && headerLimit < lineTexts.length) {
      const bodyTopics = collectAllClosedTopics(headerLimit, lineTexts.length);
      if (bodyTopics.length > 0) {
        const longerMatch = bodyTopics.find((cand) => {
          const cStem = cleanHotsearchStem(cand);
          return (
            cStem &&
            !isTruncatedHotsearchStem(cStem).truncated &&
            cStem.startsWith(firstStem) &&
            cStem.length > firstStem.length &&
            cStem.length <= firstStem.length + 12
          );
        });
        if (longerMatch) {
          return [longerMatch, ...headRes.filter((t) => t !== longerMatch)];
        }
        if (firstStem.length >= 8) {
          const firstChars = [...firstStem];
          const oneCharFix = bodyTopics.find((cand) => {
            const cStem = cleanHotsearchStem(cand);
            if (!cStem || isTruncatedHotsearchStem(cStem).truncated) return false;
            const cChars = [...cStem];
            if (cChars.length !== firstChars.length) return false;
            let diffs = 0;
            for (let k = 0; k < firstChars.length; k++) {
              if (firstChars[k] !== cChars[k]) {
                diffs += 1;
                if (diffs > 1) return false;
              }
            }
            return diffs === 1;
          });
          if (oneCharFix) {
            return [oneCharFix, ...headRes.filter((t) => t !== oneCharFix)];
          }
        }
      }
    }
    return headRes;
  }

  if (headerLimit < lineTexts.length) {
    const tailRes = scanRange(headerLimit, lineTexts.length, false);
    if (tailRes.length > 0) return tailRes;
  }

  return [];
}

function parseHotsearchOcrLines(lines) {
  const normalizedLines = (Array.isArray(lines) ? lines : [])
    .map((item, idx) => (typeof item === "string"
      ? { text: item.trim(), top: 0, left: 0, height: 0, idx }
      : {
          text: String(item?.text || "").trim(),
          top: Number.isFinite(Number(item?.frame?.top)) ? Number(item.frame.top) : 0,
          left: Number.isFinite(Number(item?.frame?.left)) ? Number(item.frame.left) : 0,
          height: Number.isFinite(Number(item?.frame?.height)) ? Number(item.frame.height) : 0,
          idx,
        }))
    .filter((item) => item.text);

  if (normalizedLines.length === 0) {
    throw new Error("本地离线 OCR 未识别出任何文字");
  }

  // 按垂直坐标聚类成“同一水平行”，行内再严格按 left 从左到右排序，避免 PP-OCR 框上下抖动几像素导致同排词序颠倒
  const topSorted = [...normalizedLines].sort(
    (a, b) => (a.top - b.top) || (a.left - b.left) || (a.idx - b.idx)
  );
  const rows = [];
  for (const box of topSorted) {
    const curRow = rows[rows.length - 1];
    if (!curRow) {
      rows.push({
        anchorTop: box.top,
        minBottom: box.top + box.height,
        maxHeight: box.height,
        items: [box],
      });
      continue;
    }
    const tol = curRow.maxHeight > 0
      ? Math.max(10, Math.min(22, Math.round(curRow.maxHeight * 0.45)))
      : 12;
    const bothHaveHeight = curRow.maxHeight > 0 && box.height > 0;
    const overlap = bothHaveHeight
      ? Math.min(curRow.minBottom, box.top + box.height) - Math.max(curRow.anchorTop, box.top)
      : 0;
    const minH = bothHaveHeight ? Math.min(curRow.maxHeight, box.height) : 0;
    const sameRow = (box.top - curRow.anchorTop <= tol)
      || (bothHaveHeight && minH > 0 && overlap >= minH * 0.45);
    if (sameRow) {
      curRow.items.push(box);
      if (box.height > curRow.maxHeight) curRow.maxHeight = box.height;
      if (box.height > 0) curRow.minBottom = Math.max(curRow.minBottom, box.top + box.height);
    } else {
      rows.push({
        anchorTop: box.top,
        minBottom: box.top + box.height,
        maxHeight: box.height,
        items: [box],
      });
    }
  }
  const ordered = rows.flatMap((row) =>
    row.items.sort((a, b) => (a.left - b.left) || (a.idx - b.idx))
  );
  const lineTexts = ordered.map((l) => l.text);
  const fullText = lineTexts.join("\n");
  const compactText = lineTexts.join("");

  const hasStrongNoticeCue = /亲爱的|您主持的|恭喜您|主持人身份将被收回|话题管理规范/.test(fullText)
    || /亲爱的|您主持的|恭喜您|主持人身份将被收回|话题管理规范/.test(compactText);
  const hasTopicPageChrome = lineTexts.some((t) => /^(?:主持人|主理人)\s*[:：]|^导语\s*[:：]|^阅读\s*[\d.]/.test(t));
  const isNotice = HOTSEARCH_NOTICE_PATTERNS.some((re) => re.test(fullText) || re.test(compactText))
    && (hasStrongNoticeCue || !hasTopicPageChrome);
  const topicMatches = extractHotsearchTopicsFromLines(lineTexts);
  const topic = topicMatches[0] || "";

  if (isNotice) {
    const noticeHostRe = /(?:亲爱的\s*)?[@＠]([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5·_-]{0,24})(?:\s*[，,：:]\s*您主持|.*?您主持的)/;
    const hostMatch = fullText.match(noticeHostRe)
      || compactText.match(noticeHostRe)
      || fullText.match(/[@＠]([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5·_-]{0,24})/)
      || compactText.match(/[@＠]([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5·_-]{0,24})/);
    const cleanNoticeHost = normalizeHotsearchHost(hostMatch ? hostMatch[1].trim() : "");
    return {
      topic: topic || null,
      board_type: "主榜",
      host: cleanNoticeHost || null,
      has_rising: false,
      has_hotsearch: true,
      notice: true,
      notice_topic: topic || null,
      notice_host: cleanNoticeHost || null,
    };
  }

  let host = "";
  const hostLineStopRe = /(?:[|｜,，/]|(?:[一丨｜|/\\·\-_Il]\s*)?\d+\s*家媒体|\s+(?:热搜|实时上升|阅读|讨论|榜单|查看详情|话题分类|已认领|查看|管理))/i;
  const hostSuffixRe = /^(?:热点|体育|财经|新闻|娱乐|科技|军事|汽车|旅游|游戏|美食|时尚|健康|教育|法治|搞笑|历史|数码|房产|家居|公益|校园|政务|电竞|篮球|足球|电影|音乐|综艺|动漫|美妆|母婴|萌宠|育儿|星座|出行)$/;
  const isIconNoise = (s) => !s || /^(?:是|暂无|未认领|[Vv@·•|｜>›»\-_])$/.test(s);
  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i].text;
    const m = t.match(/(?:主\s*持\s*人|主\s*理\s*人)\s*[:：]?\s*([^\r\n]+)?/);
    if (m) {
      const rawSeg = String(m[1] || "").split(hostLineStopRe)[0].trim();
      const cleanedSeg = rawSeg.replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, "$1$2").trim();
      if (!isIconNoise(cleanedSeg)) {
        host = rawSeg;
        const nextBox = ordered[i + 1];
        if (cleanedSeg === "新浪" && nextBox && Math.abs(nextBox.top - ordered[i].top) <= 24) {
          const nextToken = String(nextBox.text || "").split(hostLineStopRe)[0].trim();
          if (/^新浪[\u4e00-\u9fa5A-Za-z0-9·_-]+$/.test(nextToken)) {
            host = nextToken;
          } else if (hostSuffixRe.test(nextToken)) {
            host = `${cleanedSeg}${nextToken}`;
          }
        }
        host = normalizeHotsearchHost(host);
        if (host) break;
      }
      for (let k = i + 1; k <= Math.min(ordered.length - 1, i + 2); k++) {
        const nextLine = lineTexts[k] || "";
        if (!nextLine || /[#＃]|热搜|实时|榜单|话题分类/.test(nextLine) || nextLine.length > 24) break;
        const rawCand = nextLine.split(hostLineStopRe)[0].trim();
        let candidate = rawCand
          .replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, "$1")
          .trim();
        if (isIconNoise(candidate)) continue;
        let candToNorm = rawCand;
        const boxAfter = ordered[k + 1];
        if (candidate === "新浪" && boxAfter && Math.abs(boxAfter.top - ordered[k].top) <= 24) {
          const afterToken = String(boxAfter.text || "")
            .split(hostLineStopRe)[0]
            .replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, "$1")
            .trim();
          if (/^新浪[\u4e00-\u9fa5A-Za-z0-9·_-]+$/.test(afterToken)) {
            candToNorm = afterToken;
          } else if (hostSuffixRe.test(afterToken)) {
            candToNorm = `${candidate}${afterToken}`;
          }
        }
        host = normalizeHotsearchHost(candToNorm);
        if (host) break;
      }
      if (host) break;
    }
  }

  // 剥离 #话题# 文本后再匹配榜单/实时上升/热搜标签，防止话题词或长段博文正文误触发
  // 注意：排除数字小数点（如 "社会TOP 1 > 事件|甘肃会宁5.8级地震" 中的 5.8），避免把带小数点的胶囊行误当成正文句号过滤掉
  const hasSentencePunct = (s) => /[，。！？,!?]/.test(s) || /(?:^|[^\d])\.(?:$|[^\d])/.test(s);
  const nonTopicLines = lineTexts
    .map((t) => t.replace(/[#＃][^#＃\r\n]{1,80}[#＃]?/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const badgeCandidateLines = nonTopicLines.filter((t) => t.length <= 48 && !hasSentencePunct(t));
  const badgeText = badgeCandidateLines.join("\n");
  const badgeCompact = badgeCandidateLines.join("");

  const hasRising = badgeCandidateLines.some((t) =>
    /^(?:热搜\s*[·•|｜/]?\s*)?实时上升(?:榜|中)?(?:\s*[·•|｜/].*)?$/i.test(t) ||
    (t.length <= 20 && /实时上升/.test(t))
  );
  let boardType = "";
  // 主榜（如“热搜榜第20位”）优先级高于“科技榜第6位”等垂直分榜
  if (/(?:热搜榜\s*(?:最高位置|第\s*\d+\s*位|T[O0DQ]P\s*(?:\d+|[Il|]))|热搜\s*(?:最高位置|第\s*\d+\s*位|T[O0DQ]P\s*(?:\d+|[Il|]))|主榜)/i.test(badgeText)) {
    boardType = "主榜";
  }
  const verticalBoardGroup = HOTSEARCH_BOARD_TYPE_KEYWORDS
    .filter(([kw]) => kw !== "主榜")
    .map(([kw]) => kw)
    .join("|");
  const boardPatterns = [
    new RegExp(`(${verticalBoardGroup})\\s*(?:榜最高位置|榜第\\s*\\d+\\s*位|榜|[·•]?\\s*第\\s*\\d+\\s*位|[·•\\s]?T[O0DQ]P\\s*(?:\\d+|[Il|])(?:\\s*[>›》])?)`, "i"),
  ];
  if (!boardType) {
    for (const re of boardPatterns) {
      const bm = badgeText.match(re) || badgeCompact.match(re);
      if (bm && bm[1]) {
        boardType = normalizeHotsearchBoardType(bm[1]);
        break;
      }
    }
  }
  const navWordsRe = /^(?:综合|实时|热门|视频|图片|用户|文章|问答|地点|同城|话题)$/;
  if (!boardType && !hasRising) {
    for (let i = 0; i < Math.min(ordered.length, 14); i++) {
      const rawLine = ordered[i].text.replace(/[#＃][^#＃\r\n]{1,80}[#＃]?/g, " ").trim();
      if (!rawLine || rawLine.length > 28 || hasSentencePunct(rawLine) || /话题分类/.test(rawLine)) continue;
      const sameRowCount = ordered.filter((o) => Math.abs(o.top - ordered[i].top) <= 14 && navWordsRe.test(o.text)).length;
      if (sameRowCount >= 2) continue;
      for (const [kw, std] of HOTSEARCH_BOARD_TYPE_KEYWORDS) {
        if (rawLine === kw || rawLine === `${kw}榜` || new RegExp(`^${kw}(?:榜|T[O0DQ]P\\s*(?:\\d+|[Il|])|第\\s*\\d+\\s*位)?\\s*[>›》]?$`, "i").test(rawLine)) {
          boardType = std;
          break;
        }
      }
      if (boardType) break;
    }
  }

  const hasHotsearch = Boolean(boardType)
    || badgeCandidateLines.some((t) =>
      !/[没未不]上热搜|热搜预定/.test(t) &&
      (/(?:热搜榜|热搜记录|已上热搜|登上(?:微博)?热搜|热搜\s*(?:第\s*\d+\s*位|T[O0DQ]P\s*\d+))/.test(t) ||
        /^热搜$|^热搜\s+|\s+热搜$|[|｜·•]热搜$/.test(t) ||
        (t.length <= 16 && /(?:^|\s)[印口日中申由田目火心甲电□■▪▫🔥]?热搜(?:\s|$)/.test(t)))
    )
    || /登上微博热搜|登上热搜|已上热搜|热搜榜/.test(badgeCompact);

  const isDataDetail = /数据详情|数据总览/.test(badgeText);

  return {
    topic: topic || null,
    board_type: hasRising ? null : (boardType || null),
    host: host || null,
    has_rising: hasRising,
    has_hotsearch: hasHotsearch,
    notice: false,
    ...(isDataDetail ? { is_data_detail: true } : {}),
  };
}

async function cropTopRegionForFastOcr(imageDataUrl, cropRatio = 0.52) {
  if (
    typeof imageDataUrl !== "string" ||
    !imageDataUrl.startsWith("data:image/") ||
    typeof fetch !== "function" ||
    typeof createImageBitmap !== "function" ||
    typeof OffscreenCanvas !== "function"
  ) {
    return null;
  }
  let bitmap = null;
  try {
    const resp = await fetch(imageDataUrl);
    const blob = await resp.blob();
    bitmap = await createImageBitmap(blob);
    const w = bitmap.width || 0;
    const h = bitmap.height || 0;
    // 仅对典型竖屏长截图（如手机话题页 1080x2340）做上半区极速裁剪，横屏/短图直接走全图
    if (w < 300 || h < 1200 || h / w < 1.45) return null;
    const cropH = Math.max(500, Math.min(h, Math.round(h * cropRatio)));
    if (cropH >= h - 80) return null;
    const canvas = new OffscreenCanvas(w, cropH);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, cropH, 0, 0, w, cropH);
    const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
    const buf = new Uint8Array(await outBlob.arrayBuffer());
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < buf.length; i += chunk) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, Math.min(i + chunk, buf.length)));
    }
    return `data:image/jpeg;base64,${btoa(bin)}`;
  } catch (_) {
    return null;
  } finally {
    if (bitmap && typeof bitmap.close === "function") {
      try { bitmap.close(); } catch (_) {}
    }
  }
}

function isFastCropResultComplete(raw) {
  if (!raw || typeof raw !== "object") return false;
  // 「数据详情」页的热搜记录卡片在下半屏（60%~70%），必须强制回退全图识别
  if (raw.is_data_detail) return false;
  if (raw.notice) {
    return Boolean(raw.notice_topic && raw.notice_host);
  }
  // 必须话题词、主持人、明确榜单/实时上升全部齐备才采纳上半区结果，缺任意一项自动回退全图
  return Boolean(raw.topic && raw.host && (raw.board_type || raw.has_rising));
}

function detectSuspectTopicOcr(ocrLines, topic) {
  const stem = cleanHotsearchStem(topic);
  if (!stem || !Array.isArray(ocrLines) || ocrLines.length === 0) return null;
  const compactStem = stem.replace(/\s+/g, "");
  const matched = [];
  for (const item of ocrLines) {
    if (!item || typeof item !== "object") continue;
    const rawText = String(item.text || "").replace(/\s+/g, "");
    if (!rawText) continue;
    const normalizedText = rawText.replace(/＃/g, "#");
    const isHit = normalizedText.includes(`#${compactStem}#`)
      || normalizedText.includes(compactStem)
      || (compactStem.length >= 6 && normalizedText.includes(`#${compactStem.slice(0, 6)}`));
    if (isHit) matched.push(item);
  }
  if (matched.length === 0) return null;

  // 若同一话题出现多处（如顶部搜索框 + 下方清晰正文），只要存在至少一条完全清晰的高置信命中，则不误报
  const isLineSuspect = (line) => {
    const minChar = Number.isFinite(Number(line.minCharScore)) ? Number(line.minCharScore) : 1;
    const minBlank = Number.isFinite(Number(line.minInnerBlankScore)) ? Number(line.minInnerBlankScore) : 1;
    const drops = Number.isFinite(Number(line.suspectDrops)) ? Number(line.suspectDrops) : 0;
    return minChar < 0.65 || drops > 0 || minBlank < 0.78;
  };
  const suspectLines = matched.filter(isLineSuspect);
  if (suspectLines.length === 0 || suspectLines.length < matched.length) return null;

  let worstChar = 1;
  let worstBlank = 1;
  let maxDrops = 0;
  for (const line of suspectLines) {
    const minChar = Number.isFinite(Number(line.minCharScore)) ? Number(line.minCharScore) : 1;
    const minBlank = Number.isFinite(Number(line.minInnerBlankScore)) ? Number(line.minInnerBlankScore) : 1;
    const drops = Number.isFinite(Number(line.suspectDrops)) ? Number(line.suspectDrops) : 0;
    if (minChar < worstChar) worstChar = minChar;
    if (minBlank < worstBlank) worstBlank = minBlank;
    if (drops > maxDrops) maxDrops = drops;
  }
  const reasons = [];
  if (maxDrops > 0 || worstBlank < 0.78) {
    reasons.push(`疑似吞字(blank=${worstBlank.toFixed(2)})`);
  }
  if (worstChar < 0.65) {
    reasons.push(`单字低置信(${worstChar.toFixed(2)})`);
  }
  return {
    reason: reasons.join("、") || "话题行置信度异常",
    minCharScore: worstChar,
    minInnerBlankScore: worstBlank,
    suspectDrops: maxDrops,
  };
}

async function recognizeHotsearchImage(imageDataUrl, config) {
  const cfg = normalizeHotsearchConfig(config);
  const timeoutMs = cfg.timeoutMs || 25000;
  const ocrMode = cfg.ocrMode || "local_only";

  let localErrorMsg = "";
  let localFallbackResult = null;
  if (ocrMode === "local_first" || ocrMode === "local_only") {
    let ocrLines = null;
    try {
      // 极速通道：竖屏长截图先裁上半区 52% 识别；仅当核心字段全部完整且无疑似漏字时采纳，否则无缝回退全图
      const topCropUrl = await cropTopRegionForFastOcr(imageDataUrl, 0.52);
      if (topCropUrl) {
        try {
          const fastLines = await runLocalOcrInOffscreen(topCropUrl, Math.max(timeoutMs, 60000));
          const fastRaw = parseHotsearchOcrLines(fastLines);
          if (isFastCropResultComplete(fastRaw)) {
            buildHotsearchRow(fastRaw, { business: cfg.businessDefault });
            const fastTopic = fastRaw.notice ? fastRaw.notice_topic : fastRaw.topic;
            const fastSuspect = detectSuspectTopicOcr(fastLines, fastTopic);
            if (!fastSuspect) {
              return {
                raw: fastRaw,
                providerName: "本地离线 OCR(极速)",
                model: "PP-OCRv4(本地免费)",
                usedFallback: false,
              };
            }
          }
        } catch (_) {
          // 上半区未完整命中时静默回退全图 OCR，不影响识别正确性
        }
      }

      ocrLines = await runLocalOcrInOffscreen(imageDataUrl, Math.max(timeoutMs, 60000));
      const raw = parseHotsearchOcrLines(ocrLines);
      // 预校验必须能产出合法话题与榜单类型（实时/热搜），否则视作本地未识别完整
      buildHotsearchRow(raw, { business: cfg.businessDefault });
      const localTopic = raw.notice ? raw.notice_topic : raw.topic;
      const suspect = detectSuspectTopicOcr(ocrLines, localTopic);
      const localResult = {
        raw,
        providerName: "本地离线 OCR",
        model: "PP-OCRv4(本地免费)",
        usedFallback: false,
        ...(suspect ? { suspectWarning: `本地OCR话题行${suspect.reason}，请核对` } : {}),
      };
      if (!suspect) {
        return localResult;
      }
      if (ocrMode === "local_only") {
        hotsearchLog(`⚠️ 话题 ${localTopic || ""} ${suspect.reason}，当前为纯本地模式，建议人工核对或切「本地优先+云端兜底」`, "warn");
        return localResult;
      }
      localFallbackResult = localResult;
      localErrorMsg = `话题行${suspect.reason}`;
      hotsearchLog(`本地 OCR 话题 ${localTopic || ""} 疑似漏字/错字 (${suspect.reason})，自动切换云端模型 [${cfg.primary.model}] 复核`, "warn");
    } catch (localErr) {
      const preview = Array.isArray(ocrLines) && ocrLines.length > 0
        ? ` [OCR片段: ${ocrLines.slice(0, 6).map((l) => (typeof l === "string" ? l : l?.text || "")).filter(Boolean).join(" / ").slice(0, 90)}]`
        : "";
      localErrorMsg = `${localErr?.message || String(localErr)}${preview}`;
      if (ocrMode === "local_only") {
        if (localErr?.isSkip) {
          throw new HotsearchSkipError(localErrorMsg);
        }
        throw new Error(localErrorMsg);
      }
      hotsearchLog(`本地离线 OCR 未能完整识别 (${localErrorMsg})，自动切换云端模型 [${cfg.primary.model}]`, "warn");
    }
  }

  try {
    const raw = await callVisionEndpoint(cfg.primary, imageDataUrl, timeoutMs);
    return {
      raw,
      providerName: cfg.primary.name || "主模型",
      model: cfg.primary.model,
      usedFallback: Boolean(localFallbackResult),
    };
  } catch (primaryErr) {
    const fb = cfg.fallback;
    const prefix = localErrorMsg ? `本地OCR(${localErrorMsg})；` : "";
    if (!fb || !fb.enabled || !fb.apiBase || !fb.apiKey || !fb.model) {
      if (localFallbackResult) {
        hotsearchLog(`云端复核失败 (${primaryErr.message})，保留本地 OCR 结果并标记疑似漏字告警`, "warn");
        return localFallbackResult;
      }
      throw new Error(`${prefix}${primaryErr.message}`);
    }
    hotsearchLog(`主模型 [${cfg.primary.model}] 识别失败 (${primaryErr.message})，自动切换兜底模型 [${fb.model}]`, "warn");
    try {
      const raw = await callVisionEndpoint(fb, imageDataUrl, timeoutMs);
      return {
        raw,
        providerName: fb.name || "兜底模型",
        model: fb.model,
        usedFallback: true,
        primaryError: primaryErr.message,
      };
    } catch (fbErr) {
      if (localFallbackResult) {
        hotsearchLog(`主/兜底云端复核均失败 (${fbErr.message})，保留本地 OCR 结果并标记疑似漏字告警`, "warn");
        return localFallbackResult;
      }
      throw new Error(`${prefix}主模型失败: ${primaryErr.message}；兜底模型失败: ${fbErr.message}`);
    }
  }
}

async function fetchHotsearchModels(endpoint) {
  const apiBase = normalizeOpenAiApiBase(endpoint?.apiBase);
  const apiKey = String(endpoint?.apiKey || "").trim();
  if (!apiBase) throw new Error("请先填写 API 请求地址");
  if (!apiKey) throw new Error("请先填写 API Key");

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
  try {
    const resp = await fetch(`${apiBase}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller ? controller.signal : undefined,
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new Error(data?.error?.message || `HTTP ${resp.status}`);
    }
    const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
    const ids = list
      .map((item) => String(item?.id || item?.name || "").replace(/^models\//, "").trim())
      .filter(Boolean);
    return Array.from(new Set(ids)).sort();
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error("获取模型列表超时 (12s)");
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 注入到腾讯文档页面 MAIN world 的整行写入函数（自包含，不依赖外部闭包）。
 */
async function directWriteHotsearchRowToDoc(targetSheetId, rowData, options = {}) {
  try {
    if (!Array.isArray(rowData) || rowData.length < 2) {
      return { ok: false, error: "待写入行数据格式无效" };
    }
    const keepTabOpen = Boolean(options && options.keepTabOpen);
    const preserveExistingCommercial = Boolean(options && options.preserveExistingCommercial);
    const preventBoardDowngrade = Boolean(options && options.preventBoardDowngrade);
    const groupTodayByBoard = !(options && options.groupTodayByBoard === false);
    const onlyColIndex = Number.isInteger(options && options.onlyColIndex) ? options.onlyColIndex : -1;
    const onlyCols = Array.isArray(options && options.onlyCols)
      ? options.onlyCols.filter((c) => Number.isInteger(c) && c >= 0 && c <= 8)
      : [];
    const explicitCols = onlyCols.length > 0 ? onlyCols : (onlyColIndex >= 0 ? [onlyColIndex] : null);
    const allowClearCols = Array.isArray(options && options.allowClearCols)
      ? options.allowClearCols.filter((c) => Number.isInteger(c) && c >= 0 && c <= 8)
      : [];
    const matchTopicOverride = String((options && options.matchTopic) || "").trim();
    const isBgTab = typeof document !== "undefined" && (document.hidden === true || document.visibilityState === "hidden");
    const yieldFast = () => new Promise((resolve) => {
      if (typeof MessageChannel === "function") {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          ch.port1.close();
          ch.port2.close();
          resolve();
        };
        ch.port2.postMessage(0);
      } else {
        setTimeout(resolve, 0);
      }
    });
    const normalizedRow = Array.from({ length: 9 }, (_, i) => String(rowData[i] ?? ""));

    const app = window.SpreadsheetApp;
    const wb = app && app.workbook;
    const tools = app && app.e2eTools;
    const list = (wb && wb.worksheetManager && wb.worksheetManager.sheetList) || [];

    if (!wb || !tools || !list.length) {
      return { ok: false, error: "腾讯文档运行时尚未就绪，请等待表格加载完成" };
    }

    let targetSheet = null;
    if (targetSheetId) {
      targetSheet = list.find((s) => s.getSheetId && s.getSheetId() === targetSheetId);
      if (!targetSheet) {
        return { ok: false, error: `未找到指定子表 [${targetSheetId}]，已阻断写入` };
      }
    } else {
      targetSheet = list.find((s) => s.getIsInitialized && s.getIsInitialized()) || list[0];
    }

    if (!targetSheet || !app.behaviorApi || !app.behaviorApi.cellApi) {
      return { ok: false, error: "腾讯文档编辑接口尚未就绪，请刷新表格后重试" };
    }

    const isReadOnly = Boolean(
      (typeof wb.isReadOnly === "function" && wb.isReadOnly()) ||
      (typeof wb.getIsReadOnly === "function" && wb.getIsReadOnly()) ||
      (typeof targetSheet.isReadOnly === "function" && targetSheet.isReadOnly()) ||
      wb.readOnly === true ||
      app.readOnly === true
    );
    if (isReadOnly) {
      return { ok: false, error: "当前腾讯文档处于只读/无编辑权限状态，已阻断写入" };
    }

    const colNames = ["A(日期)", "B(话题词)", "C(主持人)", "D(榜单类型)", "E", "F", "G", "H(话题类型)", "I(类型)"];
    const inspectBehaviorWriteStatus = () => {
      const res = { appEditable: true, canEditDoc: true, editFrozen: false, shutDown: false, checkerBlocked: false };
      try {
        const beh = (app.behaviorApi && app.behaviorApi.cellApi && app.behaviorApi.cellApi.behavior) || app.behavior;
        const uu = beh && beh._uu;
        if (uu) {
          if (typeof uu.getAppEditable === "function") res.appEditable = Boolean(uu.getAppEditable());
          if (typeof uu.canEditDocument === "function") res.canEditDoc = Boolean(uu.canEditDocument());
          if (uu.statusChecker && typeof uu.statusChecker._cMo === "function") res.editFrozen = Boolean(uu.statusChecker._cMo());
          if (uu.shutDownStatus && uu.shutDownStatus.status && uu.shutDownStatus.status.activate && !uu.shutDownStatus.status.canEdit) {
            res.shutDown = true;
          }
        }
        if (beh && Array.isArray(beh._BSg)) {
          res.checkerBlocked = beh._BSg.some((c) => typeof c?.canExecute === "function" && !c.canExecute());
        }
      } catch (_) {}
      return res;
    };

    const preStatus = inspectBehaviorWriteStatus();
    if (preStatus.shutDown || preStatus.checkerBlocked) {
      return { ok: false, needReload: true, error: "腾讯文档编辑连接已断开或进入保护态，需要刷新表格后重试" };
    }
    if (!preStatus.canEditDoc || !preStatus.appEditable) {
      return { ok: false, error: "腾讯文档编辑权限尚未就绪，请等待表格加载完成或检查编辑权限" };
    }
    if (preStatus.editFrozen) {
      const freezeWaitStart = Date.now();
      while (Date.now() - freezeWaitStart < 2500) {
        await new Promise((r) => setTimeout(r, 250));
        if (!inspectBehaviorWriteStatus().editFrozen) break;
      }
      if (inspectBehaviorWriteStatus().editFrozen) {
        return { ok: false, needReload: true, error: "腾讯文档正在同步锁定中，需要刷新或稍后重试" };
      }
    }

    const sid = targetSheet.getSheetId();
    const sheetName = targetSheet.getSheetName ? targetSheet.getSheetName() : sid;
    let rowCount = typeof targetSheet.getRowCount === "function" ? targetSheet.getRowCount() : 5000;

    const readCellText = (r, c) => {
      const cell = targetSheet.getCellDataAtPosition(r, c);
      if (!cell) return "";
      try {
        return String(tools.getCellEditValue(wb, r, c, sid, cell) ?? "").trim();
      } catch (_) {
        return String(cell.formattedValue || cell.text || cell.m || "").trim();
      }
    };

    const isColValueMatched = (r, c, expected) => {
      const exp = String(expected || "").trim();
      const editVal = readCellText(r, c);
      if (editVal === exp) return true;
      const cell = targetSheet.getCellDataAtPosition(r, c);
      const dispVal = cell ? String(cell.formattedValue || cell.m || cell.text || "").trim() : "";
      if (dispVal === exp) return true;
      if (exp) {
        const normExp = exp.replace(/\s+/g, " ");
        if (editVal.replace(/\s+/g, " ") === normExp || dispVal.replace(/\s+/g, " ") === normExp) return true;
      }
      // 腾讯文档把 "11月20日" 自动解析为日期后，getCellEditValue 可能返回 "2026/11/20"、"2026-11-20 0:00:00" 或 "11月09日"
      if (c === 0 && exp) {
        const md = exp.match(/^0?(\d{1,2})月0?(\d{1,2})日$/);
        if (md) {
          const m = Number(md[1]);
          const d = Number(md[2]);
          const dateRe = new RegExp(`^(?:\\d{4}[/-])?0?${m}[/-]0?${d}(?:[ T]\\d{1,2}:\\d{2}(?::\\d{2})?)?$|^0?${m}月0?${d}日$`);
          if (dateRe.test(editVal) || dateRe.test(dispVal)) return true;
        }
      }
      return false;
    };

    const cleanStem = (topic) =>
      String(topic || "").trim().replace(/^[#＃\s]+|[#＃\s]+$/g, "").replace(/\s+/g, "");
    const isTruncated = (stem) => {
      const m = String(stem || "").match(/^(.*?)(?:\.{2,}|…+)$/);
      return m ? { truncated: true, prefix: m[1].replace(/[.…\s]+$/g, "") } : { truncated: false, prefix: String(stem || "") };
    };

    const BOARD_GROUP_PRIORITY = {
      主榜: 0,
      社会: 10,
      文娱: 20,
      娱乐: 21,
      体育: 30,
      科技: 40,
      财经: 50,
      汽车: 60,
      数码: 70,
      游戏: 80,
      电竞: 85,
      美食: 90,
      健康: 100,
      旅游: 110,
      生活: 120,
      时尚: 130,
      美妆: 140,
      电影: 150,
      剧集: 151,
      综艺: 152,
      音乐: 153,
      动漫: 154,
      ACG: 155,
      教育: 160,
      校园: 161,
      军事: 170,
      政务: 180,
      搞笑: 190,
      房产: 200,
      育儿: 210,
      母婴: 211,
      知识: 220,
      公益: 230,
    };
    const getBoardGroupMeta = (boardVal, listVal) => {
      const b = String(boardVal || "").trim();
      const l = String(listVal || "").trim();
      if (b) {
        const rank = Object.prototype.hasOwnProperty.call(BOARD_GROUP_PRIORITY, b)
          ? BOARD_GROUP_PRIORITY[b]
          : 500;
        return { key: b, rank };
      }
      if (l === "实时") return { key: "__realtime__", rank: 900 };
      return { key: "__other__", rank: 950 };
    };
    const parseMonthDayKey = (raw) => {
      const s = String(raw || "").trim();
      if (!s) return "";
      let m = s.match(/^0?(\d{1,2})月0?(\d{1,2})日$/);
      if (m) return `${Number(m[1])}-${Number(m[2])}`;
      m = s.match(/^(?:\d{4}[/-])?0?(\d{1,2})[/-]0?(\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/);
      if (m) return `${Number(m[1])}-${Number(m[2])}`;
      return "";
    };
    const readDateKey = (r) => {
      const k1 = parseMonthDayKey(readCellText(r, 0));
      if (k1) return k1;
      const cell = targetSheet.getCellDataAtPosition(r, 0);
      const disp = cell ? String(cell.formattedValue || cell.m || cell.text || "").trim() : "";
      return parseMonthDayKey(disp);
    };
    const hasIntersectingMerge = (startRow0, endRow0) => {
      try {
        const mm = targetSheet.mergeManager;
        if (!mm) return false;
        let conflict = false;
        const checkRange = (mr) => {
          if (!mr || typeof mr !== "object") return;
          const sr = Number(mr.startRowIndex ?? mr.startRow ?? -1);
          const er = Number(mr.endRowIndex ?? mr.endRow ?? -1);
          if (sr >= 0 && er >= 0 && sr <= endRow0 && er >= startRow0) {
            conflict = true;
          }
        };
        if (Array.isArray(mm.mergeList)) {
          mm.mergeList.forEach(checkRange);
        } else if (typeof mm.each === "function") {
          mm.each(checkRange);
        }
        return conflict;
      } catch (_) {
        return false;
      }
    };
    const findContiguousTailDateBlock = (targetDateKey, tailRow0) => {
      if (!targetDateKey || tailRow0 < 1) return null;
      if (readDateKey(tailRow0) !== targetDateKey) return null;
      let startRow0 = tailRow0;
      while (startRow0 > 1 && readDateKey(startRow0 - 1) === targetDateKey) {
        startRow0 -= 1;
      }
      return { startRow0, endRow0: tailRow0 };
    };
    const computeInsertRow0InBlock = (startRow0, endRow0, incomingMeta, excludeRow0 = -1) => {
      let lastSameGroupRow0 = -1;
      let firstGreaterRankRow0 = -1;
      for (let r = startRow0; r <= endRow0; r++) {
        if (r === excludeRow0) continue;
        const meta = getBoardGroupMeta(readCellText(r, 3), readCellText(r, 8));
        if (meta.key === incomingMeta.key) {
          lastSameGroupRow0 = r;
        }
        if (firstGreaterRankRow0 === -1 && meta.rank > incomingMeta.rank) {
          firstGreaterRankRow0 = r;
        }
      }
      if (lastSameGroupRow0 >= 0) return lastSameGroupRow0 + 1;
      if (firstGreaterRankRow0 >= 0) return firstGreaterRankRow0;
      return endRow0 + 1;
    };

    // 扫描 A 列和 B 列：记录话题查重映射与第一个空行
    const bColEntries = [];
    let firstEmptyRow0 = -1;
    let lastNonEmptyRow0 = -1;
    let consecutiveEmpty = 0;

    for (let r = 0; r < rowCount; r++) {
      const bVal = readCellText(r, 1);
      if (bVal) {
        lastNonEmptyRow0 = r;
        consecutiveEmpty = 0;
        if (r > 0) {
          bColEntries.push({ row0: r, topic: bVal });
        }
        continue;
      }
      const aVal = readCellText(r, 0);
      if (aVal) {
        lastNonEmptyRow0 = r;
        consecutiveEmpty = 0;
      } else {
        if (r > 0 && firstEmptyRow0 === -1) {
          firstEmptyRow0 = r;
        }
        consecutiveEmpty += 1;
        // 若表尾已连续 60 行为空，停止扫描
        if (r > 20 && consecutiveEmpty >= 60) {
          break;
        }
      }
    }

    const incomingTopic = normalizedRow[1];
    const lookupTopics = matchTopicOverride && matchTopicOverride !== incomingTopic
      ? [matchTopicOverride, incomingTopic]
      : [incomingTopic];

    let matched = null;
    for (const lookupTopic of lookupTopics) {
      const lookupStem = cleanStem(lookupTopic);
      const lookupInfo = isTruncated(lookupStem);
      for (const entry of bColEntries) {
        if (entry.topic === lookupTopic) {
          matched = entry;
          break;
        }
      }
      if (!matched && lookupStem) {
        for (const entry of bColEntries) {
          const cStem = cleanStem(entry.topic);
          if (!cStem) continue;
          if (cStem === lookupStem) {
            matched = entry;
            break;
          }
          const cInfo = isTruncated(cStem);
          if (lookupInfo.truncated && lookupInfo.prefix.length >= 6) {
            const minLen = Math.min(lookupInfo.prefix.length, cInfo.prefix.length);
            if (cStem.startsWith(lookupInfo.prefix) || (cInfo.truncated && minLen >= 6 && cInfo.prefix.startsWith(lookupInfo.prefix.slice(0, minLen)))) {
              matched = entry;
              break;
            }
          } else if (cInfo.truncated && cInfo.prefix.length >= 6 && lookupStem.startsWith(cInfo.prefix)) {
            matched = entry;
            break;
          }
        }
      }
      if (matched) break;
    }
    const incomingStem = cleanStem(incomingTopic);
    const incomingInfo = isTruncated(incomingStem);

    let isUpdate = false;
    let targetRow0;
    let colsToWrite;

    if (explicitCols && !matched) {
      return { ok: false, error: `表格中未找到该话题行 (${matchTopicOverride || incomingTopic})，无法原位修改` };
    }

    if (matched) {
      isUpdate = true;
      targetRow0 = matched.row0;
      const cInfo = isTruncated(cleanStem(matched.topic));
      if (!explicitCols && incomingInfo.truncated && (!cInfo.truncated || cInfo.prefix.length > incomingInfo.prefix.length)) {
        normalizedRow[1] = matched.topic;
      }
      const existingBoard = readCellText(targetRow0, 3);
      const existingTopicType = readCellText(targetRow0, 7);
      const existingListType = readCellText(targetRow0, 8);
      if (explicitCols) {
        colsToWrite = explicitCols;
      } else {
        if (preventBoardDowngrade) {
          const isExistingMain = existingBoard === "主榜";
          const isExistingVertical = Boolean(existingBoard && existingBoard !== "主榜");
          const isIncomingMain = normalizedRow[3] === "主榜";
          const isIncomingRealtime = normalizedRow[8] === "实时" && !normalizedRow[3];
          const wouldDowngrade =
            (isExistingMain && !isIncomingMain) ||
            (isExistingVertical && isIncomingRealtime);
          if (wouldDowngrade) {
            return {
              ok: true,
              row: targetRow0 + 1,
              isUpdate: true,
              skippedDowngrade: true,
              sheetName: targetSheet.getName ? targetSheet.getName() : (targetSheet.name || ""),
              finalRow: [
                readCellText(targetRow0, 0) || normalizedRow[0],
                matched.topic || normalizedRow[1],
                readCellText(targetRow0, 2) || normalizedRow[2],
                existingBoard,
                "",
                "",
                "",
                existingTopicType || normalizedRow[7],
                existingListType || normalizedRow[8],
              ],
            };
          }
        }
        // 更新已有行时仅覆盖业务字段 A,B,C,D,H,I，保留人工填写的 E/F/G 榜位与阅读量
        colsToWrite = [0, 1, 2, 3, 7, 8];
        if (preserveExistingCommercial && existingTopicType === "商业" && normalizedRow[7] !== "商业") {
          normalizedRow[7] = "商业";
          colsToWrite = colsToWrite.filter((c) => c !== 7);
        }
      }
    } else {
      isUpdate = false;
      let insertedAtGroup = false;
      if (groupTodayByBoard) {
        const dimApi = app.behaviorApi && app.behaviorApi.dimensionApi;
        const incomingDateKey = parseMonthDayKey(normalizedRow[0]);
        const todayBlock = findContiguousTailDateBlock(incomingDateKey, lastNonEmptyRow0);
        if (
          todayBlock &&
          dimApi &&
          typeof dimApi.insertRows === "function" &&
          !hasIntersectingMerge(todayBlock.startRow0, todayBlock.endRow0)
        ) {
          const incomingMeta = getBoardGroupMeta(normalizedRow[3], normalizedRow[8]);
          const desiredRow0 = computeInsertRow0InBlock(todayBlock.startRow0, todayBlock.endRow0, incomingMeta);
          if (desiredRow0 >= todayBlock.startRow0 && desiredRow0 <= todayBlock.endRow0) {
            const prevTopicAtSlot = readCellText(desiredRow0, 1);
            try {
              await dimApi.insertRows({
                sheetId: sid,
                direction: 1, // InsertDirection.BEFORE
                dimensionDataList: [{ index: desiredRow0, count: 1 }],
              });
              for (let waitIdx = 0; waitIdx < 5; waitIdx++) {
                await yieldFast();
                const slotEmpty = !readCellText(desiredRow0, 1) && !readCellText(desiredRow0, 0);
                const shiftedOk = !prevTopicAtSlot || readCellText(desiredRow0 + 1, 1) === prevTopicAtSlot;
                if (slotEmpty && shiftedOk) {
                  insertedAtGroup = true;
                  targetRow0 = desiredRow0;
                  lastNonEmptyRow0 += 1;
                  if (typeof targetSheet.getRowCount === "function") {
                    rowCount = Math.max(rowCount, targetSheet.getRowCount());
                  } else {
                    rowCount += 1;
                  }
                  break;
                }
                if (waitIdx < 4) await new Promise((r) => setTimeout(r, 80));
              }
            } catch (_) {}
          }
        }
      }
      if (!insertedAtGroup) {
        // 默认追加到最后一条非空数据之后，避免表格中间偶然出现空行时把新热搜写进历史位置
        targetRow0 = Math.max(1, lastNonEmptyRow0 + 1);
      }
      if (targetRow0 >= rowCount) {
        try {
          if (typeof targetSheet.insertRows === "function") {
            await targetSheet.insertRows(rowCount, 10);
          } else if (typeof targetSheet.appendRows === "function") {
            await targetSheet.appendRows(10);
          }
          if (typeof targetSheet.getRowCount === "function") {
            rowCount = targetSheet.getRowCount();
          }
        } catch (_) {}
        if (targetRow0 >= rowCount) {
          return { ok: false, error: `目标工作表行数已满（第 ${targetRow0 + 1} 行超出最大行数 ${rowCount}），请在表格末尾新增空行后重试` };
        }
      }
      colsToWrite = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    }

    const waitForCloudSaveAndConfirm = async (colsToCheck) => {
      if (typeof document !== "undefined" && document.querySelector) {
        const saveWaitStart = Date.now();
        while (Date.now() - saveWaitStart < 3000) {
          const statusEl = document.querySelector('[class*="save-status"], [class*="sync-status"], [data-testid*="save-status"]');
          const statusText = String(statusEl?.textContent || "").trim();
          if (!statusText || !/正在保存|保存中|同步中/.test(statusText)) break;
          await new Promise((r) => setTimeout(r, 200));
        }
        if (keepTabOpen) {
          if (isBgTab) {
            await yieldFast();
          } else {
            await new Promise((r) => setTimeout(r, 250));
          }
        } else {
          await new Promise((r) => setTimeout(r, 700));
        }
      }
      return colsToCheck.filter((c) => !isColValueMatched(targetRow0, c, normalizedRow[c]));
    };

    const refRow0 = lastNonEmptyRow0 > 0 && lastNonEmptyRow0 !== targetRow0
      ? lastNonEmptyRow0
      : (targetRow0 > 1 ? targetRow0 - 1 : 1);

    const DROPDOWN_COLS = [2, 3, 7, 8];
    const findReferenceDropdownCell = (colIdx, includeTarget = true) => {
      const candidates = [];
      if (includeTarget) candidates.push(targetRow0);
      candidates.push(refRow0, targetRow0 - 1, targetRow0 - 2, targetRow0 + 1, targetRow0 + 2, 1);
      const seen = new Set();
      for (const r of candidates) {
        if (!Number.isInteger(r) || r < 1 || r >= rowCount || seen.has(r)) continue;
        seen.add(r);
        try {
          const cell = targetSheet.getCellDataAtPosition(r, colIdx);
          if (cell && cell.dataValidation) return cell;
        } catch (_) {}
      }
      return null;
    };

    const dvRestoredCols = new Set();
    const ensureRowDropdownValidation = async () => {
      const dvApi = app.behaviorApi && app.behaviorApi.dataValidationApi;
      const GridRangeCtor = tools && tools.GridRange;
      if (!dvApi || typeof dvApi.setDataValidation !== "function" || typeof GridRangeCtor !== "function") {
        return;
      }
      for (const colIdx of DROPDOWN_COLS) {
        try {
          const targetCell = targetSheet.getCellDataAtPosition(targetRow0, colIdx);
          if (targetCell && targetCell.dataValidation) continue;
          const refDvCell = findReferenceDropdownCell(colIdx, false);
          const refDv = refDvCell && refDvCell.dataValidation;
          if (!refDv) continue;
          const dvToApply = typeof refDv.clone === "function" ? refDv.clone() : refDv;
          const range = new GridRangeCtor({
            sheetId: sid,
            startRowIndex: targetRow0,
            endRowIndex: targetRow0,
            startColIndex: colIdx,
            endColIndex: colIdx,
          });
          await dvApi.setDataValidation({
            sheetId: sid,
            ranges: [range],
            colIndexes: [],
            dataValidation: dvToApply,
          });
          dvRestoredCols.add(colIdx);
          await yieldFast();
        } catch (_) {}
      }
    };

    await ensureRowDropdownValidation();

    const getCellBorderSide = (r, c) => {
      try {
        const cell = targetSheet.getCellDataAtPosition(r, c);
        if (!cell) return null;
        const styleObj = (typeof cell.getStyle === "function" ? cell.getStyle(wb) : null) || cell.style;
        const border = (styleObj && typeof styleObj.getBorder === "function" ? styleObj.getBorder() : null) || (styleObj && styleObj.border);
        if (!border || typeof border !== "object") return null;
        for (const side of [border.bottom, border.top, border.left, border.right]) {
          if (side && (side.style || side.color)) return side;
        }
      } catch (_) {}
      return null;
    };

    const ensureRowBorders = async () => {
      try {
        const cellApi = app.behaviorApi && app.behaviorApi.cellApi;
        const GridRangeCtor = tools && tools.GridRange;
        if (!cellApi || typeof cellApi.setBorder !== "function" || typeof GridRangeCtor !== "function") {
          return false;
        }
        if (getCellBorderSide(targetRow0, 0) && getCellBorderSide(targetRow0, 1)) {
          return false;
        }
        const candidateRows = [];
        for (let r = targetRow0 - 1; r >= Math.max(1, targetRow0 - 30); r--) {
          candidateRows.push(r);
        }
        if (targetRow0 + 1 < rowCount) candidateRows.push(targetRow0 + 1);
        if (targetRow0 > 31) candidateRows.push(1);
        let refBorderRow = -1;
        let refSide = null;
        for (const r of candidateRows) {
          const s0 = getCellBorderSide(r, 0);
          const s1 = getCellBorderSide(r, 1);
          if (s0 || s1) {
            refBorderRow = r;
            refSide = s0 || s1;
            break;
          }
        }
        if (refBorderRow < 0 || !refSide) return false;

        const maxColScan = Math.min(15, typeof targetSheet.getColCount === "function" ? targetSheet.getColCount() - 1 : 15);
        let endCol = 8;
        for (let c = 0; c <= maxColScan; c++) {
          if (getCellBorderSide(refBorderRow, c)) {
            if (c > endCol) endCol = c;
          } else if (c > 8) {
            break;
          }
        }

        const range = new GridRangeCtor({
          sheetId: sid,
          startRowIndex: targetRow0,
          endRowIndex: targetRow0,
          startColIndex: 0,
          endColIndex: endCol,
        });
        const colorObj = refSide.color && typeof refSide.color.clone === "function"
          ? refSide.color.clone()
          : refSide.color;
        await cellApi.setBorder({
          gridRanges: [range],
          category: "all",
          props: {
            style: refSide.style,
            color: colorObj,
          },
        });
        await yieldFast();
        return true;
      } catch (_) {
        return false;
      }
    };

    if (isUpdate && dvRestoredCols.size === 0) {
      const allColsAlreadyMatch = colsToWrite.every((colIdx) => {
        const val = normalizedRow[colIdx];
        if (!val && (colIdx === 2 || colIdx === 3)) return true;
        if (!isColValueMatched(targetRow0, colIdx, val)) return false;
        if (DROPDOWN_COLS.includes(colIdx)) {
          const cellBefore = targetSheet.getCellDataAtPosition(targetRow0, colIdx);
          if (val && cellBefore && typeof cellBefore.getExtendedType === "function" && cellBefore.getExtendedType() !== 1) {
            return false;
          }
          if (!val && cellBefore && Boolean(cellBefore.extendedValue)) {
            return false;
          }
        }
        return true;
      });
      if (allColsAlreadyMatch) {
        const borderFixed = await ensureRowBorders();
        if (borderFixed) {
          const checkCols = [0, 1, 2, 3, 7, 8].filter((c) => normalizedRow[c]);
          await waitForCloudSaveAndConfirm(checkCols);
        }
        return {
          ok: true,
          row: targetRow0 + 1,
          isUpdate: true,
          unchanged: !borderFixed,
          topic: normalizedRow[1],
          sheetName,
          provider: borderFixed ? "borderRepair" : "unchanged",
          finalRow: normalizedRow.slice(0, 9),
        };
      }
    }

    // ── Tier 1: 通过 NameBox 定位到 A{row} 并触发 TSV 粘贴（100% 触发腾讯文档下拉选项胶囊与列样式） ──
    let pasteSkipReason = "";
    const tryTsvPaste = async () => {
      if (explicitCols) {
        pasteSkipReason = "single-col-use-tier2";
        return false;
      }
      if (typeof document === "undefined" || typeof DataTransfer === "undefined" || typeof ClipboardEvent === "undefined") {
        pasteSkipReason = "no-dom";
        return false;
      }
      // 刚修复过 dataValidation 的行直接走 Tier 2 精确写入 extendedType=1 + extendedValue，避免纯文本粘贴失效
      if (dvRestoredCols.size > 0) {
        pasteSkipReason = "dv-restored-use-tier2";
        return false;
      }
      // 后台标签页无真实焦点且定时器会被 Chrome 强制限流，跳过模拟粘贴直接走 Tier 2 setSingleValue
      if (isBgTab) {
        pasteSkipReason = "tab-hidden";
        return false;
      }
      // 严禁跨子表粘贴：仅当 targetSheet 就是当前 UI 激活工作表时才允许走 Tier 1 TSV 粘贴
      const activeSheetObj = wb.worksheetManager?.getActiveWorksheet?.() || wb.getActiveSheet?.();
      const activeSheetId = String(activeSheetObj?.getSheetId?.() || wb.activeSheetId || "").trim();
      if ((list.length > 1 && !activeSheetId) || (activeSheetId && activeSheetId !== sid)) {
        pasteSkipReason = "sheet-not-active";
        return false;
      }
      const nameBox =
        document.querySelector("#formula-name-box") ||
        document.querySelector(".formula-cell-position input") ||
        document.querySelector(".formula-cell-position") ||
        document.querySelector('input[class*="name-box"]') ||
        document.querySelector('input[class*="nameBox"]') ||
        document.querySelector('[class*="name-box"] input') ||
        document.querySelector('[class*="nameBox"] input');
      if (!nameBox) {
        pasteSkipReason = "no-namebox";
        return false;
      }

      const targetAddr = `A${targetRow0 + 1}`;
      try {
        nameBox.focus();
        if ("value" in nameBox) {
          const setter = nameBox.tagName === "INPUT" && typeof window !== "undefined" && window.HTMLInputElement?.prototype
            ? Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set
            : null;
          if (setter) setter.call(nameBox, targetAddr);
          else nameBox.value = targetAddr;
          nameBox.dispatchEvent(new Event("input", { bubbles: true }));
          nameBox.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          nameBox.textContent = targetAddr;
        }
        nameBox.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        nameBox.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      } catch (_) {
        pasteSkipReason = "namebox-focus-err";
        return false;
      }

      await new Promise((r) => setTimeout(r, 180));
      const curAddr = String(("value" in nameBox ? nameBox.value : nameBox.textContent) || "").trim().toUpperCase();
      if (curAddr !== targetAddr) {
        pasteSkipReason = `namebox-mismatch:${curAddr}!=${targetAddr}`;
        return false;
      }
      let activeCellConfirmed = false;
      try {
        const sel =
          (typeof targetSheet.getActiveSelection === "function" && targetSheet.getActiveSelection()) ||
          (typeof targetSheet.getSelection === "function" && targetSheet.getSelection()) ||
          (typeof wb.getActiveSelection === "function" && wb.getActiveSelection()) ||
          (typeof targetSheet.getActiveCell === "function" && targetSheet.getActiveCell()) ||
          (typeof targetSheet.getActiveRange === "function" && targetSheet.getActiveRange());
        if (sel && typeof sel === "object") {
          const rIdx = sel.rowIndex ?? sel.row ?? sel.startRow ?? sel.r ?? sel?.range?.startRow ?? sel?.activeCell?.row;
          const cIdx = sel.colIndex ?? sel.col ?? sel.column ?? sel.startCol ?? sel.c ?? sel?.range?.startCol ?? sel?.activeCell?.col;
          if (Number.isInteger(rIdx)) {
            if (rIdx !== targetRow0 || (Number.isInteger(cIdx) && cIdx !== 0)) {
              pasteSkipReason = `active-cell-mismatch:${rIdx}:${cIdx ?? "?"}!=${targetRow0}:0`;
              return false;
            }
            activeCellConfirmed = true;
          }
        }
      } catch (_) {}
      if (!activeCellConfirmed && document.activeElement === nameBox) {
        pasteSkipReason = "namebox-still-focused";
        return false;
      }

      // 若为更新已有行，保留原 E/F/G 列人工数据，且新值缺失时不清空已有的 C(主持人)/D(榜单类型)
      const tsvCells = normalizedRow.map((v, idx) => {
        if (isUpdate && idx >= 4 && idx <= 6) {
          return readCellText(targetRow0, idx);
        }
        if (isUpdate && !v && (idx === 2 || idx === 3)) {
          return readCellText(targetRow0, idx);
        }
        return v;
      });
      if (tsvCells.some((cell) => /[\r\n\t]/.test(String(cell ?? "")))) {
        pasteSkipReason = "multiline-cell";
        return false;
      }
      const tsvText = tsvCells.join("\t");

      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", tsvText);
        const pasteEvt = new ClipboardEvent("paste", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const targetEl = document.activeElement || document.body || document;
        targetEl.dispatchEvent(pasteEvt);
      } catch (_) {
        pasteSkipReason = "paste-dispatch-err";
        return false;
      }

      const checkCols = [0, 1, 2, 3, 7, 8].filter((c) => normalizedRow[c]);
      const areDropdownPillsIntact = () => DROPDOWN_COLS.every((c) => {
        const val = normalizedRow[c];
        if (!val) return true;
        const cell = targetSheet.getCellDataAtPosition(targetRow0, c);
        if (!cell) return false;
        const refDvCell = findReferenceDropdownCell(c, true);
        if (!refDvCell || !refDvCell.dataValidation) return true;
        // 仅当参考列下拉配置包含该选项时，强制要求粘贴后保留胶囊状态，否则降级 Tier 2 补写
        const opts = Array.isArray(refDvCell.dataValidation.selectConfig) ? refDvCell.dataValidation.selectConfig : [];
        const isKnownOption = opts.some((o) => String(o?.text ?? o?.value ?? o?.label ?? "").trim() === val);
        if (!isKnownOption) return true;
        const extTypeOk = typeof cell.getExtendedType !== "function" || cell.getExtendedType() === 1;
        return Boolean(cell.dataValidation && extTypeOk && cell.extendedValue);
      });
      for (let attempt = 0; attempt < 4; attempt++) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 180 : 200));
        if (checkCols.every((c) => isColValueMatched(targetRow0, c, normalizedRow[c]))) {
          if (!areDropdownPillsIntact()) {
            pasteSkipReason = "paste-missing-dropdown-pill";
            return false;
          }
          await ensureRowBorders();
          const rolledBack = await waitForCloudSaveAndConfirm(checkCols);
          if (rolledBack.length === 0) return true;
          pasteSkipReason = "paste-rolled-back";
          return false;
        }
      }
      pasteSkipReason = "paste-unverified";
      return false;
    };

    const maybeRelocateUpdatedRowToGroup = async () => {
      if (!isUpdate || !groupTodayByBoard) return false;
      if (explicitCols && !explicitCols.includes(3) && !explicitCols.includes(8)) return false;
      const dimApi = app.behaviorApi && app.behaviorApi.dimensionApi;
      const DimRangeCtor = tools && tools.DimensionRange;
      if (!dimApi || typeof dimApi.moveDimension !== "function" || typeof DimRangeCtor !== "function") {
        return false;
      }
      const rowDateKey = readDateKey(targetRow0);
      const todayBlock = findContiguousTailDateBlock(rowDateKey, lastNonEmptyRow0);
      if (!todayBlock || targetRow0 < todayBlock.startRow0 || targetRow0 > todayBlock.endRow0) {
        return false;
      }
      if (hasIntersectingMerge(todayBlock.startRow0, todayBlock.endRow0)) {
        return false;
      }
      const curBoard = readCellText(targetRow0, 3);
      const curList = readCellText(targetRow0, 8);
      const curMeta = getBoardGroupMeta(curBoard, curList);
      const prevMeta = targetRow0 > todayBlock.startRow0
        ? getBoardGroupMeta(readCellText(targetRow0 - 1, 3), readCellText(targetRow0 - 1, 8))
        : null;
      const nextMeta = targetRow0 < todayBlock.endRow0
        ? getBoardGroupMeta(readCellText(targetRow0 + 1, 3), readCellText(targetRow0 + 1, 8))
        : null;
      const prevRankOk = !prevMeta || prevMeta.rank <= curMeta.rank;
      const nextRankOk = !nextMeta || nextMeta.rank >= curMeta.rank;
      const adjacentSameGroup = Boolean((prevMeta && prevMeta.key === curMeta.key) || (nextMeta && nextMeta.key === curMeta.key));
      const strictlyOrderedSingleton = (!prevMeta || prevMeta.rank < curMeta.rank) && (!nextMeta || nextMeta.rank > curMeta.rank);
      if (prevRankOk && nextRankOk && (adjacentSameGroup || strictlyOrderedSingleton)) {
        return false;
      }
      const destRow0 = computeInsertRow0InBlock(
        todayBlock.startRow0,
        todayBlock.endRow0,
        curMeta,
        targetRow0
      );
      if (destRow0 === targetRow0 || destRow0 === targetRow0 + 1) {
        return false;
      }
      const movingTopic = readCellText(targetRow0, 1);
      if (!movingTopic) return false;
      try {
        await dimApi.moveDimension({
          sheetId: sid,
          type: 1, // DimensionType.Row
          from: new DimRangeCtor(sid, targetRow0, targetRow0, 1),
          to: destRow0,
        });
        const landedRow0 = destRow0 > targetRow0 ? destRow0 - 1 : destRow0;
        for (let waitIdx = 0; waitIdx < 6; waitIdx++) {
          await yieldFast();
          if (readCellText(landedRow0, 1) === movingTopic) {
            targetRow0 = landedRow0;
            await waitForCloudSaveAndConfirm([1]);
            return true;
          }
          if (waitIdx < 5) await new Promise((r) => setTimeout(r, 80));
        }
      } catch (_) {}
      return false;
    };

    if (await tryTsvPaste()) {
      const reordered = await maybeRelocateUpdatedRowToGroup();
      return {
        ok: true,
        row: targetRow0 + 1,
        isUpdate,
        reordered,
        topic: normalizedRow[1],
        sheetName,
        provider: "ClipboardPaste",
        finalRow: normalizedRow.slice(0, 9),
      };
    }

    // ── Tier 2: 逐列 setSingleValue 写入（下拉胶囊列 2,3,7,8 不写 richString，避免破坏选项渲染） ──
    const extractRPr = (r, c) => {
      try {
        const cell = targetSheet.getCellDataAtPosition(r, c);
        if (!cell) return null;
        const rs = (typeof cell.getRichString === "function" ? cell.getRichString() : null) || cell.richString || cell.richText;
        const rPr = rs && Array.isArray(rs.r) && rs.r[0] && rs.r[0].rPr ? rs.r[0].rPr : null;
        return rPr ? JSON.parse(JSON.stringify(rPr)) : null;
      } catch (_) {
        return null;
      }
    };

    const findDropdownExtendedValue = (cell, val) => {
      try {
        const dv = cell && cell.dataValidation;
        if (!dv || !val) return "";
        const visited = new Set();
        const search = (node, depth) => {
          if (!node || typeof node !== "object" || depth > 5 || visited.has(node)) return null;
          visited.add(node);
          if (Array.isArray(node)) {
            for (const item of node) {
              const found = search(item, depth + 1);
              if (found) return found;
            }
            return null;
          }
          const label = node.value ?? node.label ?? node.text ?? node.name ?? node.title;
          const id = node.id ?? node.optionId ?? node.key;
          if (String(label ?? "").trim() === val && id !== undefined && id !== null) {
            const fg = node.fontColor || node.textColor || node.color || "#FFFFFF";
            const bg = node.bgColor || node.backgroundColor || node.fillColor || node.background || "";
            if (bg) {
              return JSON.stringify([[String(id), val, String(fg), String(bg)]]);
            }
          }
          for (const k of Object.keys(node)) {
            const found = search(node[k], depth + 1);
            if (found) return found;
          }
          return null;
        };
        return search(dv, 0) || "";
      } catch (_) {
        return "";
      }
    };

    const buildCellPayload = (colIdx, val) => {
      const targetCell = targetSheet.getCellDataAtPosition(targetRow0, colIdx);
      const refCell = refRow0 !== targetRow0 ? targetSheet.getCellDataAtPosition(refRow0, colIdx) : null;
      const payload = {
        sheetId: sid,
        rowIndex: targetRow0,
        colIndex: colIdx,
        text: val,
        isTextChanged: true,
        userEnterValue: val,
        isChanged: true,
        selectedRangeSnapshot: [
          {
            sheetId: sid,
            startRowIndex: targetRow0,
            startColIndex: colIdx,
            endRowIndex: targetRow0,
            endColIndex: colIdx,
          },
        ],
        activePositionSnapshot: {
          sheetId: sid,
          rowIndex: targetRow0,
          colIndex: colIdx,
        },
      };
      // 若该列为腾讯文档下拉选项胶囊 (dvType=4)，匹配选项 ID 与配色写入 extendedValue + extendedType
      const refDvCell = findReferenceDropdownCell(colIdx, true);
      const firstDataCell = targetRow0 > 1 && refRow0 !== 1 ? targetSheet.getCellDataAtPosition(1, colIdx) : null;
      const extVal = findDropdownExtendedValue(targetCell, val)
        || findDropdownExtendedValue(refDvCell, val)
        || findDropdownExtendedValue(refCell, val)
        || findDropdownExtendedValue(firstDataCell, val);
      if (extVal) {
        payload.extendedValue = extVal;
        payload.isExtendedValueChanged = true;
        payload.extendedType = (refDvCell && typeof refDvCell.getExtendedType === "function" ? refDvCell.getExtendedType() : null) || 1;
      } else if (!val && targetCell && targetCell.extendedValue) {
        payload.extendedValue = "";
        payload.isExtendedValueChanged = true;
      } else if (colIdx <= 1 && val) {
        // 仅对日期/话题词列 (0, 1) 继承 rPr；下拉选项列不注入 richString，防止覆盖下拉胶囊
        const rPr = extractRPr(targetRow0, colIdx) || (refRow0 !== targetRow0 ? extractRPr(refRow0, colIdx) : null);
        if (rPr) {
          payload.richString = {
            r: [{ rPr, t: val, type: 1 }],
          };
          payload.isRichStringChanged = true;
        }
      }
      return payload;
    };

    const writtenCols = [];
    for (const colIdx of colsToWrite) {
      const val = normalizedRow[colIdx];
      // 新行 E/F/G 空列跳过；更新已有行时若新识别的 C(主持人)/D(榜单类型) 为空，保留原列不清空（除非用户显式清空）
      if (!val && colIdx >= 4 && colIdx <= 6 && !isUpdate) continue;
      if (!val && isUpdate && (colIdx === 2 || colIdx === 3) && !allowClearCols.includes(colIdx)) continue;
      const targetCellBefore = targetSheet.getCellDataAtPosition(targetRow0, colIdx);
      const needsDropdownRepair =
        dvRestoredCols.has(colIdx) ||
        (DROPDOWN_COLS.includes(colIdx) &&
          ((val && targetCellBefore && typeof targetCellBefore.getExtendedType === "function" && targetCellBefore.getExtendedType() !== 1) ||
            (!val && targetCellBefore && Boolean(targetCellBefore.extendedValue))));
      if (!needsDropdownRepair && isColValueMatched(targetRow0, colIdx, val)) {
        if (val) writtenCols.push(colIdx);
        continue;
      }

      let cellWritten = false;
      for (let cellAttempt = 0; cellAttempt < 3; cellAttempt++) {
        const payload = buildCellPayload(colIdx, val);
        let writeRes;
        try {
          writeRes = await app.behaviorApi.cellApi.setSingleValue(payload);
        } catch (callErr) {
          if (isColValueMatched(targetRow0, colIdx, val)) {
            cellWritten = true;
            break;
          }
          const rawErr = callErr?.message || String(callErr);
          const isNumericRequestKey = /^\d{6,15}$/.test(rawErr);
          const st = inspectBehaviorWriteStatus();
          if (st.shutDown || st.checkerBlocked) {
            return {
              ok: false,
              needReload: true,
              error: `写入第 ${targetRow0 + 1} 行 ${colNames[colIdx]} 被中断(requestKey=${rawErr}，腾讯文档连接已断开/保护态)，需要刷新表格后重试`,
            };
          }
          if (!st.canEditDoc || !st.appEditable) {
            return {
              ok: false,
              error: `写入第 ${targetRow0 + 1} 行 ${colNames[colIdx]} 被拒绝(requestKey=${rawErr}，无编辑权限或权限未就绪)`,
            };
          }
          if (cellAttempt < 2) {
            await new Promise((r) => setTimeout(r, 250 * (cellAttempt + 1)));
            continue;
          }
          return {
            ok: false,
            needReload: isNumericRequestKey,
            error: `写入第 ${targetRow0 + 1} 行 ${colNames[colIdx]}="${val}" 失败: ${
              isNumericRequestKey
                ? `腾讯文档内部写锁/校验拒绝(requestKey=${rawErr}${st.editFrozen ? ",EditFrozen" : ""})`
                : rawErr
            }`,
          };
        }
        if (writeRes === false || (writeRes && typeof writeRes === "object" && (writeRes.ok === false || writeRes.success === false))) {
          return { ok: false, error: `写入第 ${targetRow0 + 1} 行第 ${colIdx + 1} 列被拒绝: ${writeRes?.error || writeRes?.message || "请检查编辑权限"}` };
        }
        // 使用非限流宏任务让腾讯文档刷新事务队列，避免后台标签页 setTimeout 被 Chrome 限流至 1s/列
        await yieldFast();
        if (isColValueMatched(targetRow0, colIdx, val)) {
          cellWritten = true;
          if (!isBgTab) {
            await new Promise((r) => setTimeout(r, 35));
          }
          break;
        }
        await new Promise((r) => setTimeout(r, isBgTab ? 120 : 90));
        if (isColValueMatched(targetRow0, colIdx, val)) {
          cellWritten = true;
          break;
        }
      }
      if (!cellWritten && !isColValueMatched(targetRow0, colIdx, val)) {
        // 暂记待最终统一复核
      }
      if (val) writtenCols.push(colIdx);
    }

    // 核验整行关键字段全部落盘（指定列模式仅核验指定列；整行模式核验 A, B, C, D, H, I 中所有非空列）
    const checkCols = explicitCols
      ? explicitCols.filter((c) => normalizedRow[c] || allowClearCols.includes(c))
      : [0, 1, 2, 3, 7, 8].filter((c) => normalizedRow[c]);
    let missingCols = checkCols.filter((c) => !isColValueMatched(targetRow0, c, normalizedRow[c]));
    for (let attempt = 0; attempt < 6; attempt++) {
      if (missingCols.length === 0) {
        await ensureRowBorders();
        // 等待腾讯文档云端保存完成，防止最后一列 (I列 热搜) 尚未同步到服务端就被关闭后台标签页
        const rolledBack = await waitForCloudSaveAndConfirm(checkCols);
        if (rolledBack.length === 0) {
          const reordered = await maybeRelocateUpdatedRowToGroup();
          return {
            ok: true,
            row: targetRow0 + 1,
            isUpdate,
            reordered,
            topic: normalizedRow[1],
            sheetName,
            provider: "setSingleValue",
            finalRow: normalizedRow.slice(0, 9),
          };
        }
        missingCols = rolledBack;
        break;
      }
      if (attempt < 5) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 180 : 280));
        missingCols = checkCols.filter((c) => !isColValueMatched(targetRow0, c, normalizedRow[c]));
      }
    }

    const missingDesc = missingCols.map((c) => `${colNames[c]}期望"${normalizedRow[c]}"实际"${readCellText(targetRow0, c) || "空"}"`).join("；");
    return {
      ok: false,
      error: `第 ${targetRow0 + 1} 行部分列未写入成功: ${missingDesc}`,
    };
  } catch (err) {
    return { ok: false, error: `写入腾讯文档异常: ${err?.message || String(err)}` };
  }
}

const HOTSEARCH_RECENT_TTL_MS = 15 * 1000;
const recentHotsearchWrites = new Map();

let hotsearchBatchState = {
  isRunning: false,
  batchId: "",
  total: 0,
  completed: 0,
  written: 0,
  skipped: 0,
  error: 0,
  pendingItems: [],
};

function computeHotsearchFingerprint(str) {
  const s = String(str || "");
  let h = 2166136261;
  const step = s.length > 4096 ? Math.floor(s.length / 2048) : 1;
  for (let i = 0; i < s.length; i += step) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${s.length}_${(h >>> 0).toString(16)}`;
}

function getRecentHotsearchWrite(key) {
  const now = Date.now();
  for (const [k, v] of recentHotsearchWrites.entries()) {
    if (now - v.ts > HOTSEARCH_RECENT_TTL_MS) recentHotsearchWrites.delete(k);
  }
  const hit = recentHotsearchWrites.get(key);
  return hit && now - hit.ts <= HOTSEARCH_RECENT_TTL_MS ? hit.record : null;
}

function putRecentHotsearchWrite(key, record) {
  recentHotsearchWrites.set(key, { ts: Date.now(), record });
}

function getHotsearchBatchState() {
  return {
    ...hotsearchBatchState,
    pendingItems: [...hotsearchBatchState.pendingItems],
  };
}

function broadcastHotsearchProgress(record = null) {
  if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
    chrome.runtime.sendMessage({
      action: "HOTSEARCH_BATCH_PROGRESS",
      batchState: getHotsearchBatchState(),
      record,
    }).catch(() => {});
  }
}

async function testHotsearchEndpoint(endpoint) {
  const apiBase = normalizeOpenAiApiBase(endpoint?.apiBase);
  const apiKey = String(endpoint?.apiKey || "").trim();
  const model = String(endpoint?.model || "").trim();
  if (!apiBase) throw new Error("请先填写 API 请求地址");
  if (!apiKey) throw new Error("请先填写 API Key");
  if (!model) throw new Error("请先填写模型名称");

  const startedAt = Date.now();
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 10000) : null;
  try {
    const resp = await fetch(`${apiBase}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 5,
        temperature: 0,
      }),
      signal: controller ? controller.signal : undefined,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 180)}`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      throw new Error(`接口返回非 JSON 内容，请检查 API 地址是否正确: ${text.slice(0, 120)}`);
    }
    if (!parsed || (!Array.isArray(parsed.choices) && !parsed.id)) {
      throw new Error(`接口返回结构异常（缺少 choices），请检查 API 地址或模型配置`);
    }
    return {
      ok: true,
      model,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error("连接超时 (10s)");
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function writeHotsearchRowToDoc(docUrl, sheetId, rowData, options = {}) {
  const cleanUrl = String(docUrl || "").trim();
  if (!cleanUrl.startsWith("http")) {
    throw new Error("请先配置有效的腾讯文档链接");
  }
  const effectiveSheetId = String(sheetId || "").trim() || extractSheetIdFromUrl(cleanUrl);
  const batchSession = options && typeof options.batchSession === "object" ? options.batchSession : null;

  let tempTabId = null;
  let docTab = null;
  let wasCreated = false;
  let reusedBatchTab = false;

  const trackEphemeralTab = (id) => {
    if (id != null && typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.add === "function") {
      ephemeralDocTabIds.add(id);
    }
  };
  const untrackEphemeralTab = (id) => {
    if (id != null && typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.delete === "function") {
      ephemeralDocTabIds.delete(id);
    }
  };

  try {
    const resolveCurTabId = (id) => (id && typeof resolveLiveTabId === "function" ? resolveLiveTabId(id) : id);
    const cleanBaseUrl = cleanUrl.split("?")[0];

    if (batchSession && batchSession.tabId && batchSession.baseUrl === cleanBaseUrl && typeof chrome?.tabs?.get === "function") {
      const liveBatchId = resolveCurTabId(batchSession.tabId);
      const existingBatchTab = await chrome.tabs.get(liveBatchId).catch(() => null);
      if (existingBatchTab && existingBatchTab.id) {
        docTab = existingBatchTab;
        reusedBatchTab = Boolean(!existingBatchTab.discarded && existingBatchTab.status === "complete");
      } else {
        untrackEphemeralTab(batchSession.tabId);
        batchSession.tabId = null;
        batchSession.isTemp = false;
      }
    }

    if (!docTab && typeof managedBackgroundDocTabs !== "undefined" && typeof chrome?.tabs?.get === "function") {
      const reusedBgId = managedBackgroundDocTabs.get(`tencent:${cleanBaseUrl}`);
      if (reusedBgId) {
        const liveBgId = resolveCurTabId(reusedBgId);
        const bgTab = await chrome.tabs.get(liveBgId).catch(() => null);
        if (bgTab?.id && !bgTab.discarded && bgTab.status === "complete" && /docs\.qq\.com/i.test(String(bgTab.url || ""))) {
          docTab = bgTab;
          reusedBatchTab = true;
          if (batchSession) {
            batchSession.tabId = bgTab.id;
            batchSession.isTemp = true;
            batchSession.baseUrl = cleanBaseUrl;
          }
          if (typeof scheduleBackgroundTencentTabCleanup === "function") {
            await scheduleBackgroundTencentTabCleanup(`tencent:${cleanBaseUrl}`, bgTab.id).catch(() => {});
          }
        }
      }
    }

    if (!docTab) {
      docTab = await findOrCreateTab(cleanBaseUrl, cleanUrl, false, () => {
        wasCreated = true;
      });
      if (wasCreated) {
        if (batchSession) {
          batchSession.tabId = docTab.id;
          batchSession.isTemp = true;
          batchSession.baseUrl = cleanBaseUrl;
          trackEphemeralTab(docTab.id);
        } else {
          tempTabId = docTab.id;
          trackEphemeralTab(tempTabId);
        }
      } else if (batchSession && docTab?.id) {
        batchSession.tabId = docTab.id;
        batchSession.isTemp = false;
        batchSession.baseUrl = cleanBaseUrl;
      }
    }

    if (reusedBatchTab) {
      docTab = { ...docTab, id: resolveCurTabId(docTab.id) };
    } else if (wasCreated || docTab?.discarded || docTab?.status === "unloaded") {
      const loadedTab = await waitForTabLoaded(docTab.id, 15000, true).catch(() => null);
      if (loadedTab?.id) docTab = loadedTab;
      await new Promise((r) => setTimeout(r, 450));
      docTab = { ...docTab, id: resolveCurTabId(docTab.id) };
    } else {
      const loadedTab = await waitForTabLoaded(docTab.id, 10000).catch(() => null);
      if (loadedTab?.id) docTab = loadedTab;
      await new Promise((r) => setTimeout(r, 150));
      docTab = { ...docTab, id: resolveCurTabId(docTab.id) };
    }
    if (batchSession && docTab?.id) {
      batchSession.tabId = docTab.id;
    }

    const executeSerializedDocWrite = async () => {
      const runWriteAttempts = async (execTimeoutMs = 25000) => {
        const keepTabOpen = Boolean(batchSession || !tempTabId);
        let res = null;
        for (let attempt = 0; attempt < 12; attempt++) {
          res = await executeInTabDirect(
            resolveCurTabId(docTab.id),
            directWriteHotsearchRowToDoc,
            [
              effectiveSheetId,
              rowData,
              {
                keepTabOpen,
                preserveExistingCommercial: Boolean(options?.preserveExistingCommercial),
                preventBoardDowngrade: Boolean(options?.preventBoardDowngrade),
                groupTodayByBoard: options?.groupTodayByBoard !== false,
                ...(Number.isInteger(options?.onlyColIndex) ? { onlyColIndex: options.onlyColIndex } : {}),
                ...(Array.isArray(options?.onlyCols) && options.onlyCols.length ? { onlyCols: options.onlyCols } : {}),
                ...(Array.isArray(options?.allowClearCols) && options.allowClearCols.length ? { allowClearCols: options.allowClearCols } : {}),
                ...(options?.matchTopic ? { matchTopic: String(options.matchTopic) } : {}),
              },
            ],
            "MAIN",
            cleanUrl,
            false,
            null,
            execTimeoutMs
          );
          const errText = String(res?.error || "");
          if (res?.ok || (!errText.includes("尚未就绪") && !errText.includes("未找到指定子表"))) {
            break;
          }
          if (attempt < 11) {
            await new Promise((r) => setTimeout(r, 600));
          }
        }
        return res;
      };

      // 优先无痕直写（不挂 debugger）；仅在未成功且非硬阻断时才挂保活重试，避免平时触发顶部调试横幅
      let writeRes = null;
      let firstErr = null;
      try {
        writeRes = await runWriteAttempts(25000);
      } catch (err) {
        firstErr = err;
      }
      if (!writeRes?.ok) {
        const errText = String(writeRes?.error || firstErr?.message || "");
        const isTabGone = /No tab with id|已关闭或不存在|不存在或已被关闭|The tab was closed/i.test(errText);
        const isTransientFrameErr = /Frame with ID \d+ was removed|No frame with id|The frame was removed|Frame with ID \d+ is showing error page|Cannot access contents of|目标标签页 .* 尚未就绪|页面执行函数返回了空结果/i.test(errText);
        if (isTabGone) {
          let reopenedCreated = false;
          docTab = await findOrCreateTab(cleanBaseUrl, cleanUrl, false, () => {
            reopenedCreated = true;
          });
          if (reopenedCreated && docTab?.id) {
            if (batchSession) {
              untrackEphemeralTab(batchSession.tabId);
              batchSession.tabId = docTab.id;
              batchSession.isTemp = true;
              batchSession.baseUrl = cleanBaseUrl;
              trackEphemeralTab(docTab.id);
            } else {
              untrackEphemeralTab(tempTabId);
              tempTabId = docTab.id;
              trackEphemeralTab(tempTabId);
            }
          }
          if (docTab?.id) {
            const expectNav = reopenedCreated || Boolean(docTab.discarded || docTab.status === "unloaded");
            const loadedRetry = await waitForTabLoaded(docTab.id, 15000, expectNav).catch(() => null);
            if (loadedRetry?.id) docTab = loadedRetry;
            if (batchSession && docTab?.id) batchSession.tabId = resolveCurTabId(docTab.id);
            await new Promise((r) => setTimeout(r, 300));
            try {
              writeRes = await runWriteAttempts(25000);
              firstErr = null;
            } catch (retryErr) {
              firstErr = retryErr;
            }
          }
        } else if (isTransientFrameErr && docTab?.id) {
          const liveId = resolveCurTabId(docTab.id);
          const curTab = typeof chrome?.tabs?.get === "function"
            ? await chrome.tabs.get(liveId).catch(() => null)
            : docTab;
          if (!curTab) {
            let reopenedCreated = false;
            docTab = await findOrCreateTab(cleanBaseUrl, cleanUrl, false, () => {
              reopenedCreated = true;
            });
            if (reopenedCreated && docTab?.id) {
              if (batchSession) {
                untrackEphemeralTab(batchSession.tabId);
                batchSession.tabId = docTab.id;
                batchSession.isTemp = true;
                batchSession.baseUrl = cleanBaseUrl;
                trackEphemeralTab(docTab.id);
              } else {
                untrackEphemeralTab(tempTabId);
                tempTabId = docTab.id;
                trackEphemeralTab(tempTabId);
              }
            }
            if (docTab?.id) {
              const expectNav = reopenedCreated || Boolean(docTab.discarded || docTab.status === "unloaded");
              const loadedRetry = await waitForTabLoaded(docTab.id, 15000, expectNav).catch(() => null);
              if (loadedRetry?.id) docTab = loadedRetry;
            }
          } else {
            docTab = curTab;
            const curUrl = String(curTab.url || "").trim().toLowerCase();
            const isProtected = typeof isProtectedBrowserUrl === "function"
              ? (curTab.url ? isProtectedBrowserUrl(curTab.url) : false)
              : /^(chrome|edge|about|chrome-extension|chrome-error|devtools|view-source):/i.test(curUrl);
            if (curTab.discarded || curTab.status === "unloaded" || isProtected) {
              if (typeof chrome?.tabs?.update === "function") {
                await chrome.tabs.update(curTab.id, { url: cleanUrl }).catch(() => {});
              } else if (typeof chrome?.tabs?.reload === "function") {
                await chrome.tabs.reload(curTab.id).catch(() => {});
              }
              const loadedRetry = await waitForTabLoaded(curTab.id, 15000, true).catch(() => null);
              if (loadedRetry?.id) docTab = loadedRetry;
            } else {
              const loadedRetry = await waitForTabLoaded(curTab.id, 15000, false).catch(() => null);
              if (loadedRetry?.id) docTab = loadedRetry;
            }
          }
          if (batchSession && docTab?.id) batchSession.tabId = resolveCurTabId(docTab.id);
          await new Promise((r) => setTimeout(r, 300));
          if (docTab?.id) {
            try {
              writeRes = await runWriteAttempts(25000);
              firstErr = null;
            } catch (retryErr) {
              firstErr = retryErr;
            }
          }
        }
      }
      if (!writeRes?.ok) {
        const errText = String(writeRes?.error || firstErr?.message || "");
        const needsReload = Boolean(writeRes?.needReload) || /连接已断开|保护态|同步锁定中|requestKey=/i.test(errText);
        if (needsReload && docTab?.id && typeof chrome?.tabs?.reload === "function") {
          const liveId = resolveCurTabId(docTab.id);
          const curTab = typeof chrome?.tabs?.get === "function"
            ? await chrome.tabs.get(liveId).catch(() => null)
            : docTab;
          const isManagedBgTab = Boolean(batchSession?.isTemp || tempTabId) || Boolean(curTab && !curTab.active);
          if (curTab && isManagedBgTab) {
            await chrome.tabs.reload(liveId).catch(() => {});
            const loadedRetry = await waitForTabLoaded(liveId, 15000, true).catch(() => null);
            if (loadedRetry?.id) docTab = loadedRetry;
            if (batchSession && docTab?.id) batchSession.tabId = resolveCurTabId(docTab.id);
            await new Promise((r) => setTimeout(r, 500));
            try {
              writeRes = await runWriteAttempts(25000);
              firstErr = null;
            } catch (reloadErr) {
              firstErr = reloadErr;
            }
          }
        }
      }
      if (!writeRes?.ok) {
        const errText = String(writeRes?.error || firstErr?.message || "");
        const isHardBlock = !writeRes?.needReload && /只读|格式无效|未找到指定子表|无编辑权限/.test(errText);
        const awakeId = resolveCurTabId(docTab?.id);
        if (!isHardBlock && awakeId) {
          const awake = await holdBackgroundTabAwake(awakeId);
          try {
            writeRes = await runWriteAttempts(45000);
            firstErr = null;
          } finally {
            if (awake) await releaseBackgroundTab(awakeId);
          }
        }
      }
      if (firstErr) throw firstErr;
      if (!writeRes?.ok) {
        throw new Error(writeRes?.error || "写入腾讯文档失败");
      }
      return writeRes;
    };

    const lockedTabId = resolveCurTabId(docTab.id);
    return typeof withTencentTabWriteLock === "function"
      ? await withTencentTabWriteLock(lockedTabId, executeSerializedDocWrite)
      : await executeSerializedDocWrite();
  } finally {
    if (tempTabId) {
      const removeId = typeof resolveLiveTabId === "function" ? resolveLiveTabId(tempTabId) : tempTabId;
      untrackEphemeralTab(tempTabId);
      untrackEphemeralTab(removeId);
      await chrome.tabs.remove(removeId).catch(() => {});
    }
  }
}

async function directOrganizeTodayHotsearchRows(targetSheetId, targetDateStr, options = {}) {
  try {
    const keepTabOpen = Boolean(options && options.keepTabOpen);
    const isBgTab = typeof document !== "undefined" && (document.hidden === true || document.visibilityState === "hidden");
    const yieldFast = () => new Promise((resolve) => {
      if (typeof MessageChannel === "function") {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          ch.port1.close();
          ch.port2.close();
          resolve();
        };
        ch.port2.postMessage(0);
      } else {
        setTimeout(resolve, 0);
      }
    });

    const app = window.SpreadsheetApp;
    const wb = app && app.workbook;
    const tools = app && app.e2eTools;
    const list = (wb && wb.worksheetManager && wb.worksheetManager.sheetList) || [];
    if (!wb || !tools || !list.length) {
      return { ok: false, error: "腾讯文档运行时尚未就绪，请等待表格加载完成" };
    }
    let targetSheet = null;
    if (targetSheetId) {
      targetSheet = list.find((s) => s.getSheetId && s.getSheetId() === targetSheetId);
      if (!targetSheet) {
        return { ok: false, error: `未找到指定子表 [${targetSheetId}]，已阻断整理` };
      }
    } else {
      targetSheet = list.find((s) => s.getIsInitialized && s.getIsInitialized()) || list[0];
    }
    if (!targetSheet || !app.behaviorApi || !app.behaviorApi.dimensionApi) {
      return { ok: false, error: "腾讯文档行操作接口尚未就绪，请刷新表格后重试" };
    }
    const dimApi = app.behaviorApi.dimensionApi;
    const DimRangeCtor = tools.DimensionRange;
    if (typeof dimApi.moveDimension !== "function" || typeof DimRangeCtor !== "function") {
      return { ok: false, error: "当前腾讯文档版本暂不支持原生行移动整理" };
    }

    const isReadOnly = Boolean(
      (typeof wb.isReadOnly === "function" && wb.isReadOnly()) ||
      (typeof wb.getIsReadOnly === "function" && wb.getIsReadOnly()) ||
      (typeof targetSheet.isReadOnly === "function" && targetSheet.isReadOnly()) ||
      wb.readOnly === true ||
      targetSheet.readOnly === true
    );
    if (isReadOnly) {
      return { ok: false, error: "当前腾讯文档处于只读/无编辑权限状态，已阻断整理" };
    }

    const sid = targetSheet.getSheetId();
    const sheetName = targetSheet.getSheetName ? targetSheet.getSheetName() : sid;
    const rowCount = typeof targetSheet.getRowCount === "function" ? targetSheet.getRowCount() : 5000;

    const readCellText = (r, c) => {
      const cell = targetSheet.getCellDataAtPosition(r, c);
      if (!cell) return "";
      try {
        return String(tools.getCellEditValue(wb, r, c, sid, cell) ?? "").trim();
      } catch (_) {
        return String(cell.formattedValue || cell.text || cell.m || "").trim();
      }
    };
    const parseMonthDayKey = (raw) => {
      const s = String(raw || "").trim();
      if (!s) return "";
      let m = s.match(/^0?(\d{1,2})月0?(\d{1,2})日$/);
      if (m) return `${Number(m[1])}-${Number(m[2])}`;
      m = s.match(/^(?:\d{4}[/-])?0?(\d{1,2})[/-]0?(\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/);
      if (m) return `${Number(m[1])}-${Number(m[2])}`;
      return "";
    };
    const readDateKey = (r) => {
      const k1 = parseMonthDayKey(readCellText(r, 0));
      if (k1) return k1;
      const cell = targetSheet.getCellDataAtPosition(r, 0);
      const disp = cell ? String(cell.formattedValue || cell.m || cell.text || "").trim() : "";
      return parseMonthDayKey(disp);
    };

    const BOARD_GROUP_PRIORITY = {
      主榜: 0,
      社会: 10,
      文娱: 20,
      娱乐: 21,
      体育: 30,
      科技: 40,
      财经: 50,
      汽车: 60,
      数码: 70,
      游戏: 80,
      电竞: 85,
      美食: 90,
      健康: 100,
      旅游: 110,
      生活: 120,
      时尚: 130,
      美妆: 140,
      电影: 150,
      剧集: 151,
      综艺: 152,
      音乐: 153,
      动漫: 154,
      ACG: 155,
      教育: 160,
      校园: 161,
      军事: 170,
      政务: 180,
      搞笑: 190,
      房产: 200,
      育儿: 210,
      母婴: 211,
      知识: 220,
      公益: 230,
    };
    const getBoardGroupMeta = (boardVal, listVal) => {
      const b = String(boardVal || "").trim();
      const l = String(listVal || "").trim();
      if (b) {
        const rank = Object.prototype.hasOwnProperty.call(BOARD_GROUP_PRIORITY, b)
          ? BOARD_GROUP_PRIORITY[b]
          : 500;
        return { key: b, label: b, rank };
      }
      if (l === "实时") return { key: "__realtime__", label: "实时", rank: 900 };
      return { key: "__other__", label: "其他", rank: 950 };
    };

    // 定位最后一条非空行
    let lastNonEmptyRow0 = -1;
    let consecutiveEmpty = 0;
    for (let r = 0; r < rowCount; r++) {
      if (readCellText(r, 1) || readCellText(r, 0)) {
        lastNonEmptyRow0 = r;
        consecutiveEmpty = 0;
      } else {
        consecutiveEmpty += 1;
        if (r > 20 && consecutiveEmpty >= 60) break;
      }
    }

    const targetDateKey = parseMonthDayKey(targetDateStr);
    if (!targetDateKey || lastNonEmptyRow0 < 1 || readDateKey(lastNonEmptyRow0) !== targetDateKey) {
      return {
        ok: true,
        sheetName,
        date: String(targetDateStr || ""),
        totalRows: 0,
        movedCount: 0,
        skippedReason: "no_today_rows",
      };
    }

    let startRow0 = lastNonEmptyRow0;
    while (startRow0 > 1 && readDateKey(startRow0 - 1) === targetDateKey) {
      startRow0 -= 1;
    }
    const endRow0 = lastNonEmptyRow0;
    const totalRows = endRow0 - startRow0 + 1;
    if (totalRows <= 1) {
      return { ok: true, sheetName, date: String(targetDateStr || ""), totalRows, movedCount: 0 };
    }

    // 合并单元格安全护栏
    try {
      const mm = targetSheet.mergeManager;
      let hasMerge = false;
      const checkRange = (mr) => {
        if (!mr || typeof mr !== "object") return;
        const sr = Number(mr.startRowIndex ?? mr.startRow ?? -1);
        const er = Number(mr.endRowIndex ?? mr.endRow ?? -1);
        if (sr >= 0 && er >= 0 && sr <= endRow0 && er >= startRow0) hasMerge = true;
      };
      if (mm) {
        if (Array.isArray(mm.mergeList)) mm.mergeList.forEach(checkRange);
        else if (typeof mm.each === "function") mm.each(checkRange);
      }
      if (hasMerge) {
        return {
          ok: true,
          sheetName,
          date: String(targetDateStr || ""),
          totalRows,
          movedCount: 0,
          skippedReason: "merged_cells",
        };
      }
    } catch (_) {}

    const items = [];
    const firstSeenByKey = new Map();
    for (let r = startRow0; r <= endRow0; r++) {
      const idx = r - startRow0;
      const topic = readCellText(r, 1);
      const meta = getBoardGroupMeta(readCellText(r, 3), readCellText(r, 8));
      if (!firstSeenByKey.has(meta.key)) firstSeenByKey.set(meta.key, idx);
      items.push({ id: idx, topic, key: meta.key, label: meta.label, rank: meta.rank });
    }

    const desired = [...items].sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.key !== b.key) return (firstSeenByKey.get(a.key) || 0) - (firstSeenByKey.get(b.key) || 0);
      return a.id - b.id;
    });

    const currentIds = items.map((x) => x.id);
    let movedCount = 0;
    for (let targetPos = 0; targetPos < desired.length; targetPos++) {
      const want = desired[targetPos];
      const curPos = currentIds.indexOf(want.id);
      if (curPos === targetPos || curPos < 0) continue;
      const srcRow0 = startRow0 + curPos;
      const destRow0 = startRow0 + targetPos;
      await dimApi.moveDimension({
        sheetId: sid,
        type: 1, // DimensionType.Row
        from: new DimRangeCtor(sid, srcRow0, srcRow0, 1),
        to: destRow0,
      });
      let landedOk = false;
      for (let w = 0; w < 6; w++) {
        await yieldFast();
        if (!want.topic || readCellText(destRow0, 1) === want.topic) {
          landedOk = true;
          break;
        }
        if (w < 5) await new Promise((r) => setTimeout(r, 80));
      }
      if (!landedOk) {
        return {
          ok: false,
          sheetName,
          date: String(targetDateStr || ""),
          totalRows,
          movedCount,
          error: `整理第 ${srcRow0 + 1} 行 (${want.topic}) 到第 ${destRow0 + 1} 行未确认落盘，已中止后续移动`,
        };
      }
      currentIds.splice(curPos, 1);
      currentIds.splice(targetPos, 0, want.id);
      movedCount += 1;
    }

    if (movedCount > 0 && typeof document !== "undefined" && document.querySelector) {
      const saveWaitStart = Date.now();
      while (Date.now() - saveWaitStart < 3000) {
        const statusEl = document.querySelector('[class*="save-status"], [class*="sync-status"], [data-testid*="save-status"]');
        const statusText = String(statusEl?.textContent || "").trim();
        if (!statusText || !/正在保存|保存中|同步中/.test(statusText)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (keepTabOpen) {
        if (isBgTab) await yieldFast();
        else await new Promise((r) => setTimeout(r, 250));
      } else {
        await new Promise((r) => setTimeout(r, 700));
      }
    }

    const groupSummary = [];
    for (const it of desired) {
      if (!groupSummary.includes(it.label)) groupSummary.push(it.label);
    }
    return {
      ok: true,
      sheetName,
      date: String(targetDateStr || ""),
      totalRows,
      movedCount,
      startRow: startRow0 + 1,
      endRow: endRow0 + 1,
      groups: groupSummary,
    };
  } catch (err) {
    return { ok: false, error: `整理今日榜单异常: ${err?.message || String(err)}` };
  }
}

async function organizeTodayHotsearchRowsTask(payload = {}) {
  const cfg = await getHotsearchConfig();
  const cleanUrl = String(cfg.docUrl || "").trim();
  if (!cleanUrl.startsWith("http")) {
    throw new Error("请先配置有效的腾讯文档链接");
  }
  const effectiveSheetId = String(cfg.sheetId || "").trim() || extractSheetIdFromUrl(cleanUrl);
  const targetDate = String(payload?.date || "").trim() || formatHotsearchToday();

  return withHotsearchWriteLock(async () => {
    let tempTabId = null;
    let docTab = null;
    let wasCreated = false;
    let reusedBgTab = false;
    const trackEphemeralTab = (id) => {
      if (id != null && typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.add === "function") {
        ephemeralDocTabIds.add(id);
      }
    };
    const untrackEphemeralTab = (id) => {
      if (id != null && typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.delete === "function") {
        ephemeralDocTabIds.delete(id);
      }
    };
    const resolveCurTabId = (id) => (id && typeof resolveLiveTabId === "function" ? resolveLiveTabId(id) : id);
    const cleanBaseUrl = cleanUrl.split("?")[0];

    try {
      if (typeof managedBackgroundDocTabs !== "undefined" && typeof chrome?.tabs?.get === "function") {
        const reusedBgId = managedBackgroundDocTabs.get(`tencent:${cleanBaseUrl}`);
        if (reusedBgId) {
          const liveBgId = resolveCurTabId(reusedBgId);
          const bgTab = await chrome.tabs.get(liveBgId).catch(() => null);
          if (bgTab?.id && !bgTab.discarded && bgTab.status === "complete" && /docs\.qq\.com/i.test(String(bgTab.url || ""))) {
            docTab = bgTab;
            reusedBgTab = true;
            if (typeof scheduleBackgroundTencentTabCleanup === "function") {
              await scheduleBackgroundTencentTabCleanup(`tencent:${cleanBaseUrl}`, bgTab.id).catch(() => {});
            }
          }
        }
      }
      if (!docTab) {
        docTab = await findOrCreateTab(cleanBaseUrl, cleanUrl, false, () => {
          wasCreated = true;
        });
        if (wasCreated) {
          tempTabId = docTab.id;
          trackEphemeralTab(tempTabId);
        }
      }
      if (reusedBgTab) {
        docTab = { ...docTab, id: resolveCurTabId(docTab.id) };
      } else {
        const loadedTab = await waitForTabLoaded(docTab.id, 15000, Boolean(wasCreated || docTab?.discarded || docTab?.status === "unloaded")).catch(() => null);
        if (loadedTab?.id) docTab = loadedTab;
        await new Promise((r) => setTimeout(r, wasCreated ? 450 : 150));
        docTab = { ...docTab, id: resolveCurTabId(docTab.id) };
      }

      const runOrganize = async () => {
        const keepTabOpen = Boolean(!tempTabId);
        let res = null;
        for (let attempt = 0; attempt < 10; attempt++) {
          res = await executeInTabDirect(
            resolveCurTabId(docTab.id),
            directOrganizeTodayHotsearchRows,
            [effectiveSheetId, targetDate, { keepTabOpen }],
            "MAIN",
            cleanUrl,
            false,
            null,
            30000
          );
          const errText = String(res?.error || "");
          if (res?.ok || (!errText.includes("尚未就绪") && !errText.includes("未找到指定子表"))) break;
          if (attempt < 9) await new Promise((r) => setTimeout(r, 600));
        }
        if (!res?.ok) throw new Error(res?.error || "整理今日榜单失败");
        return res;
      };

      const lockedTabId = resolveCurTabId(docTab.id);
      const res = typeof withTencentTabWriteLock === "function"
        ? await withTencentTabWriteLock(lockedTabId, runOrganize)
        : await runOrganize();

      if (res.movedCount > 0) {
        hotsearchLog(
          `已按榜单类型整理 ${res.date} 热搜（共 ${res.totalRows} 条，移动 ${res.movedCount} 行：${(res.groups || []).join(" / ")}）`,
          "success"
        );
      } else if (res.skippedReason === "merged_cells") {
        hotsearchLog(`检测到 ${res.date} 区域存在合并单元格，已安全跳过整理`, "warn");
      } else if (res.skippedReason === "no_today_rows") {
        hotsearchLog(`表格末尾暂无 ${res.date} 热搜记录，无需整理`, "info");
      } else {
        hotsearchLog(`${res.date} 共 ${res.totalRows} 条热搜已按榜单类型整齐排列，无需移动`, "info");
      }
      return res;
    } finally {
      if (tempTabId) {
        const removeId = resolveCurTabId(tempTabId);
        untrackEphemeralTab(tempTabId);
        untrackEphemeralTab(removeId);
        await chrome.tabs.remove(removeId).catch(() => {});
      }
    }
  });
}

async function processHotsearchImageTask(payload = {}) {
  const { id, fileName = "截图.png", imageDataUrl, previewDataUrl = "", business, autoWrite = true, batchSession = null } = payload;
  if (!imageDataUrl) {
    throw new Error("缺少图片数据");
  }
  const cfg = await getHotsearchConfig();
  const useBusiness = business !== undefined ? Boolean(business) : cfg.businessDefault;
  const startedAt = Date.now();
  const itemId = id || `hs_${startedAt}_${Math.random().toString(36).slice(2, 7)}`;

  const cacheKey = `img:${computeHotsearchFingerprint(imageDataUrl)}:biz=${useBusiness}:doc=${cfg.docUrl}:${cfg.sheetId}`;
  if (autoWrite) {
    const cached = getRecentHotsearchWrite(cacheKey);
    if (cached) {
      const dupRecord = { ...cached, id: itemId, duplicate: true, createdAt: Date.now(), elapsedMs: 0 };
      await appendHotsearchHistory(dupRecord);
      hotsearchLog(`${fileName} 15s内重复提交，已复用第 ${dupRecord.rowNum} 行结果`, "info");
      return { ok: true, duplicate: true, record: dupRecord };
    }
  }

  try {
    const rec = await recognizeHotsearchImage(imageDataUrl, cfg);
    const { row, notice } = buildHotsearchRow(rec.raw, { business: useBusiness });

    if (!autoWrite) {
      const reviewRecord = {
        id: itemId,
        kind: "image",
        fileName,
        previewDataUrl: previewDataUrl || "",
        status: "review",
        rowNum: null,
        isUpdate: false,
        sheetName: cfg.sheetId || "",
        row,
        topic: row[1],
        host: row[2],
        boardType: row[3],
        topicType: row[7],
        listType: row[8],
        notice,
        providerName: rec.providerName,
        model: rec.model,
        usedFallback: rec.usedFallback,
        suspectWarning: rec.suspectWarning || "",
        elapsedMs: Date.now() - startedAt,
        createdAt: Date.now(),
        error: "",
      };
      await appendHotsearchHistory(reviewRecord);
      return { ok: true, review: true, record: reviewRecord };
    }

    const writeRes = await withHotsearchWriteLock(() =>
      writeHotsearchRowToDoc(cfg.docUrl, cfg.sheetId, row, batchSession ? { batchSession } : {})
    );

    const effectiveTopic = writeRes.topic || row[1];
    const effectiveRow = [...row];
    effectiveRow[1] = effectiveTopic;

    const record = {
      id: itemId,
      kind: "image",
      fileName,
      previewDataUrl: previewDataUrl || "",
      status: writeRes.isUpdate ? "updated" : "written",
      rowNum: writeRes.row,
      isUpdate: Boolean(writeRes.isUpdate),
      sheetName: writeRes.sheetName || cfg.sheetId || "",
      row: effectiveRow,
      topic: effectiveTopic,
      host: effectiveRow[2],
      boardType: effectiveRow[3],
      topicType: effectiveRow[7],
      listType: effectiveRow[8],
      notice,
      providerName: rec.providerName,
      model: rec.model,
      usedFallback: rec.usedFallback,
      elapsedMs: Date.now() - startedAt,
      createdAt: Date.now(),
      error: "",
    };
    putRecentHotsearchWrite(cacheKey, record);
    await appendHotsearchHistory(record);
    hotsearchLog(
      `${writeRes.isUpdate ? "更新" : "新增"}第 ${writeRes.row} 行: ${effectiveTopic} (${effectiveRow[7]}/${effectiveRow[8]}) [${rec.model}]`,
      "success"
    );
    return { ok: true, record };
  } catch (err) {
    const isSkip = Boolean(err?.isSkip || err?.name === "HotsearchSkipError");
    const record = {
      id: itemId,
      kind: "image",
      fileName,
      previewDataUrl: previewDataUrl || "",
      status: isSkip ? "skipped" : "error",
      rowNum: null,
      isUpdate: false,
      row: null,
      topic: "",
      elapsedMs: Date.now() - startedAt,
      createdAt: Date.now(),
      error: err?.message || String(err),
    };
    await appendHotsearchHistory(record);
    hotsearchLog(`${fileName} ${isSkip ? "已跳过" : "处理失败"}: ${record.error}`, isSkip ? "info" : "error");
    return { ok: isSkip, skipped: isSkip, record, error: record.error };
  }
}

async function writeHotsearchPreparedRowTask(payload = {}) {
  const { id, kind = "image", sourceText = "", row, fileName = "人工确认", previewDataUrl = "", model = "", providerName = "", usedFallback = false } = payload;
  if (!Array.isArray(row) || row.length < 2) {
    throw new Error("缺少待写入行数据");
  }
  const cfg = await getHotsearchConfig();
  const startedAt = Date.now();
  const itemId = id || `hs_${startedAt}_${Math.random().toString(36).slice(2, 7)}`;
  const normalized = Array.from({ length: 9 }, (_, i) => String(row[i] ?? "").trim());
  normalized[0] = normalized[0] || formatHotsearchToday();
  normalized[1] = normalizeHotsearchTopic(normalized[1]);
  normalized[2] = normalizeHotsearchHost(normalized[2]);
  normalized[3] = normalizeHotsearchBoardType(normalized[3]);
  normalized[7] = normalized[7] || "热点";
  normalized[8] = normalized[8] || "热搜";

  const writeRes = await withHotsearchWriteLock(() =>
    writeHotsearchRowToDoc(cfg.docUrl, cfg.sheetId, normalized)
  );
  const effectiveTopic = writeRes.topic || normalized[1];
  normalized[1] = effectiveTopic;
  const record = {
    id: itemId,
    kind: kind === "text" ? "text" : "image",
    fileName,
    ...(sourceText ? { sourceText: String(sourceText) } : {}),
    previewDataUrl,
    status: writeRes.isUpdate ? "updated" : "written",
    rowNum: writeRes.row,
    isUpdate: Boolean(writeRes.isUpdate),
    sheetName: writeRes.sheetName || cfg.sheetId || "",
    row: normalized,
    topic: effectiveTopic,
    host: normalized[2],
    boardType: normalized[3],
    topicType: normalized[7] || "热点",
    listType: normalized[8] || "热搜",
    providerName,
    model,
    usedFallback,
    elapsedMs: Date.now() - startedAt,
    createdAt: Date.now(),
    error: "",
  };
  await appendHotsearchHistory(record);
  hotsearchLog(`确认写入第 ${writeRes.row} 行: ${effectiveTopic} (${normalized[7]}/${normalized[8]})`, "success");
  return { ok: true, record };
}

async function toggleHotsearchRecordTopicTypeTask(payload = {}) {
  const targetType = String(payload?.topicType || "").trim() === "商业" ? "商业" : "热点";
  const recordId = String(payload?.id || "").trim();
  const cfg = await getHotsearchConfig();
  const history = await getHotsearchHistory();
  const existing = recordId ? history.find((h) => h && h.id === recordId) : null;

  const baseRow = Array.isArray(existing?.row) && existing.row.length >= 2
    ? existing.row
    : (Array.isArray(payload?.row) && payload.row.length >= 2 ? payload.row : null);
  const rawTopic = String(payload?.topic || existing?.topic || (baseRow && baseRow[1]) || "").trim();
  if (!rawTopic) {
    throw new Error("缺少话题词，无法修改话题类型");
  }

  const normalized = Array.from({ length: 9 }, (_, i) => String((baseRow && baseRow[i]) ?? "").trim());
  normalized[0] = normalized[0] || formatHotsearchToday();
  normalized[1] = normalizeHotsearchTopic(rawTopic);
  normalized[2] = normalized[2] || normalizeHotsearchHost(existing?.host || "");
  normalized[3] = normalized[3] || normalizeHotsearchBoardType(existing?.boardType || "");
  normalized[7] = targetType;
  normalized[8] = normalized[8] || String(existing?.listType || "热搜").trim() || "热搜";

  const writeRes = await withHotsearchWriteLock(() =>
    writeHotsearchRowToDoc(cfg.docUrl, cfg.sheetId, normalized, {
      onlyColIndex: 7,
      preserveExistingCommercial: false,
      preventBoardDowngrade: false,
    })
  );

  const effectiveTopic = writeRes.topic || normalized[1];
  normalized[1] = effectiveTopic;
  const updatedRecord = existing
    ? {
        ...existing,
        rowNum: writeRes.row || existing.rowNum,
        sheetName: writeRes.sheetName || existing.sheetName || cfg.sheetId || "",
        row: normalized,
        topic: effectiveTopic,
        topicType: targetType,
        error: "",
      }
    : {
        id: recordId || `hs_toggle_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: "text",
        fileName: "切换商业标注",
        status: "updated",
        rowNum: writeRes.row || null,
        isUpdate: true,
        sheetName: writeRes.sheetName || cfg.sheetId || "",
        row: normalized,
        topic: effectiveTopic,
        host: normalized[2],
        boardType: normalized[3],
        topicType: targetType,
        listType: normalized[8],
        createdAt: Date.now(),
        elapsedMs: 0,
        error: "",
      };

  await withHotsearchHistoryLock(async () => {
    const cur = await getHotsearchHistory();
    const idx = cur.findIndex((h) => h && h.id === updatedRecord.id);
    const next = idx >= 0
      ? cur.map((h, i) => (i === idx ? updatedRecord : h))
      : [updatedRecord, ...cur].slice(0, HOTSEARCH_MAX_HISTORY);
    await chrome.storage.local.set({ hotsearchHistory: next }).catch(() => {});
  });
  hotsearchLog(`已将第 ${writeRes.row || "?"} 行 ${effectiveTopic} 的话题类型改为「${targetType}」`, "success");
  return { ok: true, record: updatedRecord };
}

async function updateHotsearchRecordFieldsTask(payload = {}) {
  const recordId = String(payload?.id || "").trim();
  const cfg = await getHotsearchConfig();
  const history = await getHotsearchHistory();
  const existing = recordId ? history.find((h) => h && h.id === recordId) : null;

  const baseRow = Array.isArray(existing?.row) && existing.row.length >= 2
    ? existing.row
    : (Array.isArray(payload?.row) && payload.row.length >= 2 ? payload.row : null);
  const prevTopic = String(existing?.topic || (baseRow && baseRow[1]) || payload?.prevTopic || "").trim();
  const rawNextTopic = payload?.topic !== undefined ? String(payload.topic || "").trim() : prevTopic;
  if (!rawNextTopic) {
    throw new Error("话题词不能为空");
  }

  const prevRow = Array.from({ length: 9 }, (_, i) => String((baseRow && baseRow[i]) ?? "").trim());
  prevRow[0] = prevRow[0] || formatHotsearchToday();
  prevRow[1] = prevTopic ? normalizeHotsearchTopic(prevTopic) : normalizeHotsearchTopic(rawNextTopic);
  prevRow[2] = prevRow[2] || normalizeHotsearchHost(existing?.host || "");
  prevRow[3] = prevRow[3] || normalizeHotsearchBoardType(existing?.boardType || "");
  prevRow[7] = prevRow[7] || String(existing?.topicType || "热点").trim() || "热点";
  prevRow[8] = prevRow[8] || String(existing?.listType || "热搜").trim() || "热搜";

  const nextRow = [...prevRow];
  nextRow[1] = normalizeHotsearchTopic(rawNextTopic);
  if (payload?.host !== undefined) {
    const h = String(payload.host || "").trim();
    nextRow[2] = h ? normalizeHotsearchHost(h) : "";
  }
  if (payload?.boardType !== undefined) {
    const b = String(payload.boardType || "").trim();
    nextRow[3] = b ? (normalizeHotsearchBoardType(b) || b) : "";
  }
  if (payload?.topicType !== undefined) {
    nextRow[7] = String(payload.topicType || "").trim() || "热点";
  }
  if (payload?.listType !== undefined) {
    nextRow[8] = String(payload.listType || "").trim() || "热搜";
  }

  const changedCols = [1, 2, 3, 7, 8].filter((c) => nextRow[c] !== prevRow[c]);
  if (changedCols.length === 0) {
    return { ok: true, unchanged: true, record: existing || { id: recordId, row: nextRow, topic: nextRow[1], host: nextRow[2], boardType: nextRow[3], topicType: nextRow[7], listType: nextRow[8] } };
  }
  const allowClearCols = changedCols.filter((c) => !nextRow[c] && (c === 2 || c === 3));

  const writeRes = await withHotsearchWriteLock(() =>
    writeHotsearchRowToDoc(cfg.docUrl, cfg.sheetId, nextRow, {
      onlyCols: changedCols,
      allowClearCols,
      matchTopic: prevRow[1],
      preserveExistingCommercial: false,
      preventBoardDowngrade: false,
    })
  );

  const updatedRecord = existing
    ? {
        ...existing,
        rowNum: writeRes.row || existing.rowNum,
        sheetName: writeRes.sheetName || existing.sheetName || cfg.sheetId || "",
        row: nextRow,
        topic: nextRow[1],
        host: nextRow[2],
        boardType: nextRow[3],
        topicType: nextRow[7],
        listType: nextRow[8],
        error: "",
      }
    : {
        id: recordId || `hs_edit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: "text",
        fileName: "原位修改",
        status: "updated",
        rowNum: writeRes.row || null,
        isUpdate: true,
        sheetName: writeRes.sheetName || cfg.sheetId || "",
        row: nextRow,
        topic: nextRow[1],
        host: nextRow[2],
        boardType: nextRow[3],
        topicType: nextRow[7],
        listType: nextRow[8],
        createdAt: Date.now(),
        elapsedMs: 0,
        error: "",
      };

  await withHotsearchHistoryLock(async () => {
    const cur = await getHotsearchHistory();
    const idx = cur.findIndex((h) => h && h.id === updatedRecord.id);
    const next = idx >= 0
      ? cur.map((h, i) => (i === idx ? updatedRecord : h))
      : [updatedRecord, ...cur].slice(0, HOTSEARCH_MAX_HISTORY);
    await chrome.storage.local.set({ hotsearchHistory: next }).catch(() => {});
  });

  hotsearchLog(
    `已原位修改第 ${writeRes.row || "?"} 行: ${nextRow[1]} (${nextRow[2] || "-"}/${nextRow[3] || "空"}/${nextRow[7]}/${nextRow[8]})`,
    "success"
  );
  return { ok: true, record: updatedRecord, changedCols };
}

async function processHotsearchTextTask(payload = {}) {
  const { id, text = "", business, autoWrite = true, batchSession = null } = payload;
  const cfg = await getHotsearchConfig();
  const useBusiness = business !== undefined ? Boolean(business) : cfg.businessDefault;
  const shouldAutoWrite = autoWrite !== false;
  const startedAt = Date.now();
  const itemId = id || `hs_txt_${startedAt}_${Math.random().toString(36).slice(2, 7)}`;

  const cacheKey = `txt:${computeHotsearchFingerprint(text.trim())}:biz=${useBusiness}:doc=${cfg.docUrl}:${cfg.sheetId}`;
  if (shouldAutoWrite) {
    const cached = getRecentHotsearchWrite(cacheKey);
    if (cached) {
      const dupRecord = { ...cached, id: itemId, duplicate: true, createdAt: Date.now(), elapsedMs: 0 };
      await appendHotsearchHistory(dupRecord);
      hotsearchLog(`文字通知 15s 内重复提交，已复用第 ${dupRecord.rowNum} 行结果`, "info");
      return { ok: true, duplicate: true, record: dupRecord };
    }
  }

  try {
    const { row, notice } = parseHotsearchText(text, { business: useBusiness });
    if (!shouldAutoWrite) {
      const reviewRecord = {
        id: itemId,
        kind: "text",
        fileName: text.trim().slice(0, 40),
        sourceText: text.trim(),
        status: "review",
        rowNum: null,
        isUpdate: false,
        sheetName: cfg.sheetId || "",
        row,
        topic: row[1],
        host: row[2],
        boardType: row[3],
        topicType: row[7],
        listType: row[8],
        notice,
        providerName: "规则直解析",
        model: "本地正则",
        usedFallback: false,
        elapsedMs: Date.now() - startedAt,
        createdAt: Date.now(),
        error: "",
      };
      await appendHotsearchHistory(reviewRecord);
      return { ok: true, review: true, record: reviewRecord };
    }
    const writeRes = await withHotsearchWriteLock(() =>
      writeHotsearchRowToDoc(cfg.docUrl, cfg.sheetId, row, batchSession ? { batchSession } : {})
    );
    const effectiveTopic = writeRes.topic || row[1];
    row[1] = effectiveTopic;
    const record = {
      id: itemId,
      kind: "text",
      fileName: text.trim().slice(0, 40),
      sourceText: text.trim(),
      status: writeRes.isUpdate ? "updated" : "written",
      rowNum: writeRes.row,
      isUpdate: Boolean(writeRes.isUpdate),
      sheetName: writeRes.sheetName || cfg.sheetId || "",
      row,
      topic: effectiveTopic,
      host: row[2],
      boardType: row[3],
      topicType: row[7],
      listType: row[8],
      notice,
      providerName: "规则直解析",
      model: "本地正则",
      usedFallback: false,
      elapsedMs: Date.now() - startedAt,
      createdAt: Date.now(),
      error: "",
    };
    putRecentHotsearchWrite(cacheKey, record);
    await appendHotsearchHistory(record);
    hotsearchLog(
      `文字直解析${writeRes.isUpdate ? "更新" : "新增"}第 ${writeRes.row} 行: ${row[1]} (${row[7]}/${row[8]})`,
      "success"
    );
    return { ok: true, record };
  } catch (err) {
    const isSkip = Boolean(err?.isSkip || err?.name === "HotsearchSkipError");
    const record = {
      id: itemId,
      kind: "text",
      fileName: text.trim().slice(0, 40) || "纯文字",
      sourceText: text.trim(),
      status: isSkip ? "skipped" : "error",
      rowNum: null,
      isUpdate: false,
      row: null,
      topic: "",
      elapsedMs: Date.now() - startedAt,
      createdAt: Date.now(),
      error: err?.message || String(err),
    };
    await appendHotsearchHistory(record);
    hotsearchLog(`文字解析${isSkip ? "已跳过" : "失败"}: ${record.error}`, isSkip ? "info" : "error");
    return { ok: isSkip, skipped: isSkip, record, error: record.error };
  }
}

async function processHotsearchBatchTask(payload = {}) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const text = String(payload.text || "").trim();
  const business = payload.business !== undefined ? Boolean(payload.business) : undefined;
  const autoWrite = payload.autoWrite !== undefined ? Boolean(payload.autoWrite) : true;

  const total = items.length + (text ? 1 : 0);
  if (total === 0) {
    return { ok: false, error: "没有可处理的图片或文字" };
  }
  if (hotsearchBatchState && hotsearchBatchState.isRunning) {
    return { ok: false, busy: true, error: "上一批热搜识别任务仍在处理中，请稍候完成再提交" };
  }

  const batchId = `hs_batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const txtId = text ? `hs_txt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` : "";
  const pendingList = items.map((it) => ({
    id: it.id,
    kind: "image",
    fileName: it.fileName || "截图.jpg",
    previewDataUrl: it.previewDataUrl || "",
    status: "pending",
    topic: it.fileName || "识别中...",
    createdAt: Date.now(),
  }));
  if (txtId) {
    pendingList.push({
      id: txtId,
      kind: "text",
      fileName: text.slice(0, 40),
      previewDataUrl: "",
      status: "pending",
      topic: text.slice(0, 40),
      createdAt: Date.now(),
    });
  }
  hotsearchBatchState = {
    isRunning: true,
    batchId,
    total,
    completed: 0,
    written: 0,
    skipped: 0,
    error: 0,
    pendingItems: pendingList,
  };
  broadcastHotsearchProgress();

  // 后台异步执行整批任务，弹窗关闭也不会中断
  (async () => {
    const isCurrentBatch = () => hotsearchBatchState && hotsearchBatchState.batchId === batchId;
    const markDone = (itemId, resRecord) => {
      if (!isCurrentBatch()) return;
      hotsearchBatchState.completed += 1;
      hotsearchBatchState.pendingItems = hotsearchBatchState.pendingItems.filter((p) => p.id !== itemId);
      const st = resRecord?.status;
      if (st === "written" || st === "updated" || st === "review") hotsearchBatchState.written += 1;
      else if (st === "skipped") hotsearchBatchState.skipped += 1;
      else hotsearchBatchState.error += 1;
      broadcastHotsearchProgress(resRecord || null);
    };

    const batchDocSession = { tabId: null, isTemp: false, baseUrl: "" };
    const swKeepAliveTimer = typeof setInterval === "function"
      ? setInterval(() => {
          try {
            chrome?.runtime?.getPlatformInfo?.(() => {});
          } catch (_) {}
        }, 20000)
      : null;
    if (swKeepAliveTimer && typeof swKeepAliveTimer.unref === "function") {
      swKeepAliveTimer.unref();
    }

    try {
      const jobs = [];
      if (items.length) {
        const cfg = await getHotsearchConfig().catch(() => ({ ocrMode: "local_only" }));
        const concurrency = cfg.ocrMode === "cloud_only" ? Math.min(3, items.length) : Math.min(2, items.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < items.length) {
            const cur = items[cursor++];
            try {
              const res = await processHotsearchImageTask({ ...cur, business, autoWrite, batchSession: batchDocSession });
              markDone(cur.id, res?.record);
            } catch (err) {
              markDone(cur.id, {
                id: cur.id,
                kind: "image",
                fileName: cur.fileName,
                status: "error",
                error: err?.message || String(err),
                createdAt: Date.now(),
              });
            }
          }
        };
        jobs.push(...Array.from({ length: concurrency }, () => worker()));
      }
      if (txtId) {
        jobs.push(
          processHotsearchTextTask({ id: txtId, text, business, autoWrite, batchSession: batchDocSession })
            .then((res) => markDone(txtId, res?.record))
            .catch((err) => markDone(txtId, { id: txtId, kind: "text", status: "error", error: err?.message || String(err) }))
        );
      }

      await Promise.all(jobs);
    } finally {
      if (swKeepAliveTimer) clearInterval(swKeepAliveTimer);
      if (batchDocSession.isTemp && batchDocSession.tabId) {
        const rmId = typeof resolveLiveTabId === "function" ? resolveLiveTabId(batchDocSession.tabId) : batchDocSession.tabId;
        if (
          batchDocSession.baseUrl &&
          typeof managedBackgroundDocTabs !== "undefined" &&
          typeof scheduleBackgroundTencentTabCleanup === "function"
        ) {
          // 优先交由 2 分钟空闲闹钟托管复用，连续粘贴多张截图时免去重复加载腾讯文档耗时
          const cleanupKey = `tencent:${batchDocSession.baseUrl}`;
          managedBackgroundDocTabs.set(cleanupKey, rmId);
          if (typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.add === "function") {
            ephemeralDocTabIds.add(rmId);
          }
          await scheduleBackgroundTencentTabCleanup(cleanupKey, rmId).catch(() => {});
        } else {
          // 兜底：无闹钟托管时留足云端落盘时间后直接关闭临时标签页
          await new Promise((r) => setTimeout(r, 1500));
          if (typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.delete === "function") {
            ephemeralDocTabIds.delete(batchDocSession.tabId);
            ephemeralDocTabIds.delete(rmId);
          }
          await chrome?.tabs?.remove?.(rmId)?.catch?.(() => {});
        }
      }
      if (isCurrentBatch()) {
        hotsearchBatchState.isRunning = false;
        broadcastHotsearchProgress();
      }
    }
  })();

  return { ok: true, batchId, total };
}

const HOTSEARCH_BOARD_WATCH_ALARM = "hotsearchBoardWatchTick";
const HOTSEARCH_BOARD_SEEN_KEY = "__hotsearchAutoBoardSeen__";
let hotsearchBoardWatchRunning = false;

function normalizeHotsearchFuzzyStem(text) {
  return String(text || "")
    .replace(/[#＃\s]+/g, "")
    .replace(/[，。！？、：；“”‘’"'（）()【】\[\]《》—…·\-_,.:;!?]/g, "")
    .toLowerCase()
    .trim();
}

async function syncHotsearchBoardWatchAlarm(cfgInput = null, { force = false } = {}) {
  try {
    if (typeof chrome === "undefined" || !chrome.alarms) return;
    const cfg = cfgInput ? normalizeHotsearchConfig(cfgInput) : await getHotsearchConfig();
    const watch = cfg.autoBoardWatch || DEFAULT_HOTSEARCH_CONFIG.autoBoardWatch;
    if (!watch.enabled) {
      await chrome.alarms.clear(HOTSEARCH_BOARD_WATCH_ALARM).catch(() => {});
      return;
    }
    if (!force && typeof chrome.alarms.get === "function") {
      const existing = await new Promise((resolve) => {
        try {
          const maybe = chrome.alarms.get(HOTSEARCH_BOARD_WATCH_ALARM, (a) => resolve(a || null));
          if (maybe && typeof maybe.then === "function") maybe.then((a) => resolve(a || null)).catch(() => resolve(null));
        } catch (_) {
          resolve(null);
        }
      });
      if (existing) return;
    }
    const intervalMin = Math.max(2, Math.min(30, Number(watch.intervalMin) || 3));
    await chrome.alarms.create(HOTSEARCH_BOARD_WATCH_ALARM, {
      delayInMinutes: intervalMin,
      periodInMinutes: intervalMin,
    });
  } catch (_) {}
}

async function fetchWeiboMobileHotBoards() {
  if (typeof fetch !== "function") return { ok: false, error: "fetch_unavailable", items: [] };
  const url = "https://m.weibo.cn/api/container/getIndex?containerid=106003type%3D25%26t%3D3%26disable_hot%3D1%26filter_type%3Drealtimehot";
  let controller = null;
  let timer = null;
  try {
    if (typeof AbortController === "function") {
      controller = new AbortController();
      timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, 10000);
    }
    const resp = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json, text/plain, */*" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!resp || !resp.ok) return { ok: false, error: `HTTP ${resp?.status || 0}`, items: [] };
    const json = await resp.json().catch(() => null);
    if (!json || json.ok !== 1 || !Array.isArray(json.data?.cards)) {
      return { ok: false, error: "invalid_board_json", items: [] };
    }

    const byStem = new Map();
    const upsert = (word, tier) => {
      const cleanWord = String(word || "").replace(/^[#＃\s]+|[#＃\s]+$/g, "").trim();
      const stem = normalizeHotsearchFuzzyStem(cleanWord);
      if (!cleanWord || !stem) return;
      const existing = byStem.get(stem);
      if (existing && existing.tier === "main") return;
      byStem.set(stem, {
        word: cleanWord,
        stem,
        tier,
        boardType: tier === "main" ? "主榜" : "",
        listType: tier === "main" ? "热搜" : "实时",
      });
    };

    for (const card of json.data.cards) {
      if (!card || !Array.isArray(card.card_group)) continue;
      const title = String(card.title || card.card_type_name || "");
      let tier = "";
      if (/实时上升/.test(title)) {
        tier = "realtime";
      } else if (/实时热点|热搜/.test(title)) {
        tier = "main";
      }
      if (!tier) continue;
      for (const item of card.card_group) {
        if (!item || typeof item !== "object") continue;
        if (item.promotion || item.is_ad) continue;
        const desc = String(item.desc || "").trim();
        if (!desc) continue;
        upsert(desc, tier);
      }
    }

    return { ok: true, items: Array.from(byStem.values()) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), items: [] };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function collectLocalHotsearchCandidateTopics(now = Date.now(), { manual = false } = {}) {
  const cutoff = now - 48 * 60 * 60 * 1000;
  const stored = await chrome.storage.local.get([
    "topicPinTasks",
    "publishLedger",
    "__autoRelaySentTopics__",
    "hotsearchHistory",
    "topicPinConfig",
  ]).catch(() => ({}));

  const byStem = new Map();
  const addTopic = (rawTopic, ts = 0) => {
    const clean = String(rawTopic || "").replace(/^[#＃\s]+|[#＃\s]+$/g, "").trim();
    const stem = normalizeHotsearchFuzzyStem(clean);
    if (!clean || !stem) return;
    const safeTs = Number.isFinite(Number(ts)) ? Number(ts) : 0;
    const prev = byStem.get(stem);
    if (!prev) {
      byStem.set(stem, { word: clean, ts: safeTs });
    } else if (safeTs > prev.ts) {
      prev.ts = safeTs;
    }
  };
  const decodeEntities = (txt) => {
    let out = String(txt || "");
    if (!out || !out.includes("&")) return out;
    for (let pass = 0; pass < 2 && /&(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);/i.test(out); pass++) {
      out = out
        .replace(/&#(\d+);/g, (m, code) => {
          const cp = Number(code);
          if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
          try { return String.fromCodePoint(cp); } catch (_) { return m; }
        })
        .replace(/&#x([0-9a-fA-F]+);/gi, (m, hex) => {
          const cp = parseInt(hex, 16);
          if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
          try { return String.fromCodePoint(cp); } catch (_) { return m; }
        })
        .replace(/&quot;/gi, '"')
        .replace(/&apos;/gi, "'")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&");
    }
    return out;
  };
  const addTextTags = (txt, ts = 0) => {
    const raw = decodeEntities(String(txt || "").replace(/<[^>]+>/g, " "));
    const matches = raw.match(/[#＃]([^#＃\r\n]{1,60}?)[#＃]/g) || [];
    for (const m of matches) addTopic(m, ts);
  };

  for (const t of Array.isArray(stored?.topicPinTasks) ? stored.topicPinTasks : []) {
    if (!t || typeof t !== "object") continue;
    const ts = Number(t.createdAt || 0);
    if (ts > 0 && ts < cutoff) continue;
    for (const tp of Array.isArray(t.topics) ? t.topics : []) {
      addTopic(tp?.hashtag, ts);
    }
    addTextTags(t.text, ts);
  }

  for (const item of Array.isArray(stored?.publishLedger) ? stored.publishLedger : []) {
    if (!item || typeof item !== "object" || item.dryRun || item.mode === "安全演练") continue;
    const ts = Number(item.timestamp || item.createdAt || 0);
    if (ts > 0 && ts < cutoff) continue;
    addTextTags(item.fullContent || item.content || item.contentSummary || "", ts);
  }

  for (const entry of Array.isArray(stored?.__autoRelaySentTopics__) ? stored.__autoRelaySentTopics__ : []) {
    if (entry && typeof entry === "object") {
      const ts = Number(entry.ts || entry.createdAt || 0);
      addTopic(entry.topic || entry.key, ts);
    }
  }

  for (const h of Array.isArray(stored?.hotsearchHistory) ? stored.hotsearchHistory : []) {
    if (!h || typeof h !== "object") continue;
    const ts = Number(h.createdAt || 0);
    if (ts > 0 && ts < cutoff) continue;
    if (manual || h.listType === "实时" || (h.boardType && h.boardType !== "主榜")) {
      addTopic(h.topic, ts);
    }
  }

  // 补充拉取「新浪热点」主页最近 36 小时内微博的话题（含转发博所带主持话题；定时翻 2 页、手动翻 3 页，避免高峰期被顶出第 1 页）
  const monitorUid = String(stored?.topicPinConfig?.monitorUid || "2318910945").trim();
  if (monitorUid && typeof fetch === "function") {
    try {
      const profileCutoff = now - 36 * 60 * 60 * 1000;
      const xsrfToken = typeof getWeiboXsrfTokenSafe === "function" ? await getWeiboXsrfTokenSafe().catch(() => "") : "";
      const maxPages = manual ? 3 : 2;
      for (let page = 1; page <= maxPages; page++) {
        const resp = await fetch(
          `https://weibo.com/ajax/statuses/mymblog?uid=${encodeURIComponent(monitorUid)}&page=${page}&feature=0`,
          {
            method: "GET",
            credentials: "include",
            headers: {
              Accept: "application/json, text/plain, */*",
              "X-Requested-With": "XMLHttpRequest",
              ...(xsrfToken ? { "X-XSRF-TOKEN": xsrfToken } : {}),
            },
          }
        );
        if (!resp || !resp.ok) break;
        const json = await resp.json().catch(() => null);
        const list = Array.isArray(json?.data?.list) ? json.data.list : [];
        if (!list.length) break;
        let hitCutoff = false;
        for (const post of list.slice(0, 20)) {
          if (!post || typeof post !== "object") continue;
          const createdTs = Date.parse(String(post.created_at || ""));
          if (Number.isFinite(createdTs) && createdTs < profileCutoff) {
            hitCutoff = true;
            continue;
          }
          const tsVal = Number.isFinite(createdTs) ? createdTs : 0;
          const mainText = decodeEntities(String(post.longText?.longTextContent || post.text_raw || post.text || "").replace(/<[^>]+>/g, " "));
          addTextTags(mainText, tsVal);
          // 转发博若主评语未带 #话题#，补充提取被转发原博里的话题入候选池（后续仍严格校验主持人 === 新浪热点）
          if (post.retweeted_status && !/[#＃][^#＃\r\n]{1,60}?[#＃]/.test(mainText)) {
            addTextTags(post.retweeted_status.longText?.longTextContent || post.retweeted_status.text_raw || post.retweeted_status.text || "", tsVal);
          }
        }
        if (hitCutoff || list.length < 15) break;
      }
    } catch (_) {}
  }

  // 按时间倒序排列，确保当天最新发博/最近写入话题始终排在最前面，不被 48 小时前的旧记录挤掉
  const sorted = new Map();
  Array.from(byStem.entries())
    .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
    .forEach(([stem, info]) => sorted.set(stem, info.word));
  return sorted;
}

async function collectLocalHotsearchCandidateStems(now = Date.now()) {
  const byStem = await collectLocalHotsearchCandidateTopics(now);
  return new Set(byStem.keys());
}

function isFuzzySimilarHotsearchStem(a, b) {
  const s1 = String(a || "");
  const s2 = String(b || "");
  if (!s1 || !s2) return false;
  if (s1 === s2) return true;
  const minLen = Math.min(s1.length, s2.length);
  const maxLen = Math.max(s1.length, s2.length);
  if (minLen < 5 || maxLen - minLen > 3) return false;
  // 包含关系（如「美提醒公民切勿前往中东7国」与「美国提醒公民切勿前往中东7国」或前后增减 1~2 字）
  if (minLen >= 6 && (s1.includes(s2) || s2.includes(s1)) && minLen / maxLen >= 0.75) {
    return true;
  }
  // 2-gram 重叠相似度（应对中间增删/替换 1~2 字的微博改词）
  const toBigrams = (s) => {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  };
  const b1 = toBigrams(s1);
  const b2 = toBigrams(s2);
  let inter = 0;
  for (const g of b1) {
    if (b2.has(g)) inter += 1;
  }
  const union = b1.size + b2.size - inter;
  return union > 0 && inter / union >= 0.62;
}

function hasFuzzyLocalTopicMatch(boardStem, localTopicMap) {
  if (!boardStem || !localTopicMap || localTopicMap.size === 0) return false;
  if (localTopicMap.has(boardStem)) return true;
  for (const localStem of localTopicMap.keys()) {
    if (isFuzzySimilarHotsearchStem(boardStem, localStem)) return true;
  }
  return false;
}

function parseTopicDetailHotsearchData(data, expectedHost = "新浪热点") {
  if (!data || typeof data !== "object") return null;
  const hostName = String(expectedHost || "新浪热点").trim() || "新浪热点";
  const detectedHost = String(
    data.baseClaimList?.cur_claim_info?.screen_name ||
    data.baseInfo?.claim_info?.screen_name ||
    data.hot_source_user_info?.screen_name ||
    data.hotSourceUserInfo?.screen_name ||
    ""
  ).trim();
  const hostMatched = Boolean(detectedHost && detectedHost === hostName);

  const subRankBeta = Array.isArray(data.sub_ranks_beta) ? data.sub_ranks_beta : [];
  const rawRecords = Array.isArray(data.baseData?.m_rank_pos_duration?.data)
    ? data.baseData.m_rank_pos_duration.data
    : [];
  const records = rawRecords.filter((e) => e && typeof e === "object" && subRankBeta.indexOf(e.cate) < 0);
  if (!records.length) {
    // 兜底识别「实时上升」榜单状态（m.weibo.cn 仅展示前十几条实时上升，排名更靠后的词仅出现在 baseInfo.band_info）
    const bandInfo = data.baseInfo?.band_info && !Array.isArray(data.baseInfo.band_info) && typeof data.baseInfo.band_info === "object"
      ? data.baseInfo.band_info
      : null;
    if (bandInfo) {
      const rtBand = bandInfo.real_time_plus_band && typeof bandInfo.real_time_plus_band === "object"
        ? bandInfo.real_time_plus_band
        : null;
      const hotPlus = bandInfo.hot_plus_band && typeof bandInfo.hot_plus_band === "object"
        ? bandInfo.hot_plus_band
        : null;
      const everRealtimeHot = String(hotPlus?.ori?.ever_been_in_realtime_hot ?? "") === "1";
      const isRealtimeRising = Boolean(
        everRealtimeHot ||
        (rtBand && (Number(rtBand?.ori?.onband) === 1 || /实时上升/.test(String(rtBand?.text || "")))) ||
        (hotPlus && Number(hotPlus?.ori?.onband) === 1 && /实时上升/.test(String(hotPlus?.text || "")))
      );
      if (isRealtimeRising) {
        return {
          hostMatched,
          detectedHost,
          hasHotsearchRecord: true,
          tier: "realtime",
          boardType: "",
          listType: "实时",
          topPos: Number(rtBand?.ori?.pos || hotPlus?.ori?.pos || 0) || null,
        };
      }
    }
    return { hostMatched, detectedHost, hasHotsearchRecord: false };
  }

  // 主榜优先（与 HOTSEARCH_PROMPT 规则 100% 一致）
  const mainRec = records.find(
    (s) => s.cate === "hot_board" || /热搜榜|主榜/.test(String(s.cate_desc || ""))
  );
  if (mainRec) {
    return {
      hostMatched,
      detectedHost,
      hasHotsearchRecord: true,
      tier: "main",
      boardType: "主榜",
      listType: "热搜",
      topPos: mainRec.top_pos ?? null,
    };
  }

  const first = records[0];
  const rawDesc = String(first.cate_desc || (first.cate === "ent_board" ? "文娱榜" : "") || "").trim();
  const catFallback = String(data.baseInfo?.object?.category_str || "").trim();
  const boardType = normalizeHotsearchBoardType(rawDesc) || normalizeHotsearchBoardType(catFallback) || "";
  if (!boardType) {
    return { hostMatched, detectedHost, hasHotsearchRecord: false };
  }
  return {
    hostMatched,
    detectedHost,
    hasHotsearchRecord: true,
    tier: "vertical",
    boardType,
    listType: "热搜",
    topPos: first.top_pos ?? null,
  };
}

async function fetchTopicHotsearchDetailViaHttp(word, expectedHost = "新浪热点") {
  if (typeof fetch !== "function") return null;
  const cleanWord = String(word || "").replace(/^[#＃\s]+|[#＃\s]+$/g, "").trim();
  if (!cleanWord) return null;
  const url = `https://m.s.weibo.com/ajax_topic/detail?q=%23${encodeURIComponent(cleanWord)}%23&show_rank_info=1&is_hot_search=&is_show_ai_summary=`;
  let controller = null;
  let timer = null;
  try {
    if (typeof AbortController === "function") {
      controller = new AbortController();
      timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, 8000);
    }
    const resp = await fetch(url, {
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/json, text/plain, */*",
        "X-Requested-With": "XMLHttpRequest",
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!resp || !resp.ok) return null;
    const rawText = typeof resp.text === "function" ? await resp.text() : "";
    if (!rawText || rawText[0] !== "{") return null;
    let json = null;
    try { json = JSON.parse(rawText); } catch (_) { return null; }
    if (!json || String(json.code || "") !== "100000" || !json.data) return null;
    return parseTopicDetailHotsearchData(json.data, expectedHost);
  } catch (_) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkTopicHostForAutoBoard(word, hostAccountName = "新浪热点") {
  if (typeof inspectTopicHostViaMobileJsonInPinner === "function") {
    return inspectTopicHostViaMobileJsonInPinner(word, hostAccountName);
  }
  if (typeof inspectTopicHostViaMobileJson === "function") {
    return inspectTopicHostViaMobileJson(word, hostAccountName);
  }
  return null;
}

async function runHotsearchAutoBoardWatchOnce({ manual = false, now = Date.now() } = {}) {
  if (hotsearchBoardWatchRunning) {
    return { ok: true, busy: true, matched: 0, written: 0, reviewed: 0 };
  }
  hotsearchBoardWatchRunning = true;
  try {
    const cfg = await getHotsearchConfig();
    const watch = cfg.autoBoardWatch || DEFAULT_HOTSEARCH_CONFIG.autoBoardWatch;
    if (!manual && !watch.enabled) {
      return { ok: true, skipped: true, reason: "disabled", matched: 0, written: 0, reviewed: 0 };
    }
    if (!manual && watch.mode === "auto" && typeof state !== "undefined" && state?.isRunning) {
      return { ok: true, skipped: true, reason: "pipeline_busy", matched: 0, written: 0, reviewed: 0 };
    }

    const [boardRes, localTopicMap] = await Promise.all([
      fetchWeiboMobileHotBoards().catch((err) => ({ ok: false, error: err?.message || String(err), items: [] })),
      collectLocalHotsearchCandidateTopics(now, { manual }),
    ]);
    if (!localTopicMap.size) {
      return { ok: true, scanned: boardRes.items.length, topicChecked: 0, matched: 0, written: 0, reviewed: 0 };
    }

    const today = formatHotsearchToday(new Date(now));
    const seenStored = await chrome.storage.local.get([HOTSEARCH_BOARD_SEEN_KEY]).catch(() => ({}));
    const seenAll = seenStored?.[HOTSEARCH_BOARD_SEEN_KEY] && typeof seenStored[HOTSEARCH_BOARD_SEEN_KEY] === "object"
      ? seenStored[HOTSEARCH_BOARD_SEEN_KEY]
      : {};
    const todaySeen = seenAll[today] && typeof seenAll[today] === "object" ? { ...seenAll[today] } : {};

    const tierRank = (t) => (t === "main" ? 3 : (t === "vertical" ? 2 : (t === "realtime" ? 1 : 0)));
    const hostName = watch.hostAccountName || "新浪热点";
    // 手动点「立即抓榜」时忽略本地当日去重（便于删行后补录或补齐边框），定时自动抓榜仍严格去重
    const ignoreTodaySeen = Boolean(manual);

    // 汇总两路发现：key = stem -> { word, stem, tier, boardType, listType, hostVerified, sourceLabel }
    const hitsByStem = new Map();
    const mergeHit = (hit) => {
      const prevRank = ignoreTodaySeen ? 0 : tierRank(todaySeen[hit.stem]);
      if (tierRank(hit.tier) <= prevRank) return;
      const cur = hitsByStem.get(hit.stem);
      if (!cur || tierRank(hit.tier) > tierRank(cur.tier)) {
        hitsByStem.set(hit.stem, hit);
      }
    };

    // 通道 1：当前实时主榜 + 实时上升（捕捉正在实时上升的词；支持 1~2 字改词弱匹配，后续仍严格校验主持人 === 新浪热点）
    if (boardRes.ok) {
      for (const item of boardRes.items) {
        if (!hasFuzzyLocalTopicMatch(item.stem, localTopicMap)) continue;
        mergeHit({
          word: item.word,
          stem: item.stem,
          tier: item.tier,
          boardType: item.boardType,
          listType: item.listType,
          hostVerified: false,
          sourceLabel: item.tier === "main" ? "自动抓榜·主榜" : "自动抓榜·实时上升",
        });
      }
    }

    // 通道 2：官方「数据详情」热搜记录（覆盖已下榜 + 社会/文娱/体育/科技等全部垂直细分榜）
    let topicChecked = 0;
    const detailCap = manual ? 40 : 20;
    const detailCandidates = Array.from(localTopicMap.entries())
      .filter(([stem]) => {
        const alreadyMain = !ignoreTodaySeen && tierRank(todaySeen[stem]) >= 3;
        const alreadyHitMain = hitsByStem.get(stem)?.tier === "main";
        return !alreadyMain && !alreadyHitMain;
      })
      .slice(0, detailCap);

    const detailConcurrency = manual ? 3 : 2;
    let detailIdx = 0;
    const detailWorker = async () => {
      while (detailIdx < detailCandidates.length) {
        const [stem, word] = detailCandidates[detailIdx++];
        topicChecked += 1;
        const detail = await fetchTopicHotsearchDetailViaHttp(word, hostName).catch(() => null);
        if (!detail || !detail.hasHotsearchRecord) continue;
        if (detail.detectedHost && !detail.hostMatched) continue;
        mergeHit({
          word,
          stem,
          tier: detail.tier,
          boardType: detail.boardType,
          listType: detail.listType,
          hostVerified: Boolean(detail.hostMatched),
          sourceLabel: detail.tier === "main"
            ? "自动抓榜·热搜记录(主榜)"
            : detail.tier === "realtime"
              ? "自动抓榜·热搜记录(实时上升)"
              : `自动抓榜·热搜记录(${detail.boardType})`,
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(detailConcurrency, detailCandidates.length) }, () => detailWorker()));

    let matched = 0;
    let written = 0;
    let reviewed = 0;
    let skippedExisting = 0;
    let failed = 0;
    const errors = [];
    const notifiedHits = [];
    const batchDocSession = watch.mode === "auto" ? { tabId: null, isTemp: false, baseUrl: "" } : null;
    const maxHitsToProcess = manual ? 30 : 12;

    try {
      for (const item of Array.from(hitsByStem.values()).slice(0, maxHitsToProcess)) {
        if (!item.hostVerified) {
          const hostRes = await checkTopicHostForAutoBoard(item.word, hostName).catch(() => null);
          if (!hostRes || hostRes.hostStatus !== "self") continue;
        }

        matched += 1;
        const topic = normalizeHotsearchTopic(item.word);
        const row = [today, topic, hostName, item.boardType, "", "", "", "热点", item.listType];
        const modelLabel = item.sourceLabel || "自动抓榜";

        if (watch.mode === "auto") {
          try {
            const writeRes = await withHotsearchWriteLock(() =>
              writeHotsearchRowToDoc(cfg.docUrl, cfg.sheetId, row, {
                batchSession: batchDocSession,
                preserveExistingCommercial: true,
                preventBoardDowngrade: true,
              })
            );
            if (tierRank(item.tier) > tierRank(todaySeen[item.stem])) {
              todaySeen[item.stem] = item.tier;
            }
            if (writeRes?.unchanged || writeRes?.skippedDowngrade) {
              skippedExisting += 1;
              continue;
            }
            const effectiveRow = Array.isArray(writeRes?.finalRow) && writeRes.finalRow.length >= 9 ? writeRes.finalRow : row;
            const record = {
              id: `hs_board_${now}_${Math.random().toString(36).slice(2, 6)}`,
              kind: "text",
              fileName: modelLabel,
              sourceText: `${topic} (${item.boardType || "实时上升"})`,
              status: writeRes?.isUpdate ? "updated" : "written",
              rowNum: writeRes?.row || null,
              isUpdate: Boolean(writeRes?.isUpdate),
              sheetName: writeRes?.sheetName || cfg.sheetId || "",
              row: effectiveRow,
              topic: effectiveRow[1] || topic,
              host: effectiveRow[2] || hostName,
              boardType: effectiveRow[3] || "",
              topicType: effectiveRow[7] || "热点",
              listType: effectiveRow[8] || item.listType,
              notice: false,
              providerName: "自动抓榜",
              model: modelLabel,
              usedFallback: false,
              createdAt: Date.now(),
              elapsedMs: 0,
              error: "",
            };
            await appendHotsearchHistory(record);
            hotsearchLog(
              `自动抓榜${writeRes?.isUpdate ? "更新" : "新增"}第 ${writeRes?.row || "?"} 行: ${record.topic} (${record.boardType || "实时"}/${record.topicType})`,
              "success"
            );
            notifiedHits.push({
              topic: record.topic,
              boardType: record.boardType || "实时上升",
              rowNum: record.rowNum,
              isUpdate: record.isUpdate,
            });
            written += 1;
          } catch (writeErr) {
            const errMsg = writeErr?.message || String(writeErr);
            failed += 1;
            errors.push({ topic, error: errMsg });
            const errRecord = {
              id: `hs_board_err_${now}_${Math.random().toString(36).slice(2, 6)}`,
              kind: "text",
              fileName: modelLabel,
              sourceText: `${topic} (${item.boardType || "实时上升"})`,
              status: "error",
              rowNum: null,
              isUpdate: false,
              sheetName: cfg.sheetId || "",
              row,
              topic,
              host: hostName,
              boardType: item.boardType,
              topicType: "热点",
              listType: item.listType,
              notice: false,
              providerName: "自动抓榜",
              model: modelLabel,
              usedFallback: false,
              createdAt: Date.now(),
              elapsedMs: 0,
              error: errMsg,
            };
            await appendHotsearchHistory(errRecord);
            hotsearchLog(`自动抓榜写入失败 (${topic}): ${errMsg}`, "error");
          }
        } else {
          const reviewRecord = {
            id: `hs_board_${now}_${Math.random().toString(36).slice(2, 6)}`,
            kind: "text",
            fileName: modelLabel,
            sourceText: `${topic} (${item.boardType || "实时上升"})`,
            status: "review",
            rowNum: null,
            isUpdate: false,
            sheetName: cfg.sheetId || "",
            row,
            topic,
            host: hostName,
            boardType: item.boardType,
            topicType: "热点",
            listType: item.listType,
            notice: false,
            providerName: "自动抓榜",
            model: modelLabel,
            usedFallback: false,
            createdAt: Date.now(),
            elapsedMs: 0,
            error: "",
          };
          await appendHotsearchHistory(reviewRecord);
          hotsearchLog(`自动抓榜发现上榜话题（待确认写入）: ${topic} (${item.boardType || "实时上升"})`, "info");
          if (tierRank(item.tier) > tierRank(todaySeen[item.stem])) {
            todaySeen[item.stem] = item.tier;
          }
          notifiedHits.push({
            topic,
            boardType: item.boardType || "实时上升",
            rowNum: null,
            isUpdate: false,
          });
          reviewed += 1;
        }
      }
    } finally {
      if (written > 0 || reviewed > 0 || skippedExisting > 0) {
        await chrome.storage.local.set({ [HOTSEARCH_BOARD_SEEN_KEY]: { [today]: todaySeen } }).catch(() => {});
      }
      if (batchDocSession && batchDocSession.isTemp && batchDocSession.tabId) {
        const rmId = typeof resolveLiveTabId === "function" ? resolveLiveTabId(batchDocSession.tabId) : batchDocSession.tabId;
        if (
          batchDocSession.baseUrl &&
          typeof managedBackgroundDocTabs !== "undefined" &&
          typeof scheduleBackgroundTencentTabCleanup === "function"
        ) {
          const cleanupKey = `tencent:${batchDocSession.baseUrl}`;
          managedBackgroundDocTabs.set(cleanupKey, rmId);
          if (typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.add === "function") {
            ephemeralDocTabIds.add(rmId);
          }
          await scheduleBackgroundTencentTabCleanup(cleanupKey, rmId).catch(() => {});
        } else {
          await new Promise((r) => setTimeout(r, 1500));
          if (typeof ephemeralDocTabIds !== "undefined" && typeof ephemeralDocTabIds.delete === "function") {
            ephemeralDocTabIds.delete(batchDocSession.tabId);
            ephemeralDocTabIds.delete(rmId);
          }
          await chrome?.tabs?.remove?.(rmId)?.catch?.(() => {});
        }
      }
    }

    if (!manual && notifiedHits.length > 0 && typeof chrome !== "undefined" && typeof chrome.notifications?.create === "function") {
      try {
        const first = notifiedHits[0];
        const title = watch.mode === "auto" ? "🔥 热搜上榜 · 已自动写表" : "🔥 热搜上榜 · 待确认写入";
        const message = notifiedHits.length === 1
          ? `${first.topic}（${first.boardType}）${first.rowNum ? `已${first.isUpdate ? "更新" : "写入"}第 ${first.rowNum} 行` : "已加入待确认列表"}，如需标商业可在插件卡片一键切换`
          : `共新增 ${notifiedHits.length} 条上榜：${first.topic}（${first.boardType}）等，${watch.mode === "auto" ? "已自动写表" : "已加入待确认列表"}`;
        const iconUrl = typeof chrome.runtime?.getURL === "function" ? chrome.runtime.getURL("icons/icon128.png") : "icons/icon128.png";
        Promise.resolve(
          chrome.notifications.create(`wb_hs_hit_${now}`, {
            type: "basic",
            iconUrl,
            title,
            message,
            priority: 1,
          })
        ).catch(() => {});
      } catch (_) {}
    }

    if (matched > 0 && written === 0 && reviewed === 0 && skippedExisting === 0 && failed > 0) {
      return {
        ok: false,
        error: `${errors[0].topic}: ${errors[0].error}`,
        scanned: boardRes.items.length,
        topicChecked,
        matched,
        written,
        reviewed,
        skippedExisting,
        failed,
        errors,
      };
    }
    return {
      ok: true,
      scanned: boardRes.items.length,
      topicChecked,
      matched,
      written,
      reviewed,
      skippedExisting,
      failed,
      ...(errors.length ? { errors } : {}),
    };
  } finally {
    hotsearchBoardWatchRunning = false;
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    DEFAULT_HOTSEARCH_CONFIG,
    HOTSEARCH_PROMPT,
    HotsearchSkipError,
    normalizeHotsearchConfig,
    extractSheetIdFromUrl,
    formatHotsearchToday,
    normalizeHotsearchTopic,
    normalizeHotsearchBoardType,
    normalizeHotsearchListType,
    getHotsearchBoardGroupMeta,
    buildHotsearchRow,
    parseHotsearchText,
    extractJsonFromModelOutput,
    cleanHotsearchStem,
    isTruncatedHotsearchStem,
    findMatchingHotsearchTopicRow,
    callVisionEndpoint,
    parseHotsearchOcrLines,
    detectSuspectTopicOcr,
    isFastCropResultComplete,
    recognizeHotsearchImage,
    fetchHotsearchModels,
    testHotsearchEndpoint,
    computeHotsearchFingerprint,
    directWriteHotsearchRowToDoc,
    writeHotsearchRowToDoc,
    directOrganizeTodayHotsearchRows,
    organizeTodayHotsearchRowsTask,
    toggleHotsearchRecordTopicTypeTask,
    updateHotsearchRecordFieldsTask,
    normalizeHotsearchFuzzyStem,
    isFuzzySimilarHotsearchStem,
    hasFuzzyLocalTopicMatch,
    fetchWeiboMobileHotBoards,
    collectLocalHotsearchCandidateTopics,
    collectLocalHotsearchCandidateStems,
    parseTopicDetailHotsearchData,
    fetchTopicHotsearchDetailViaHttp,
    runHotsearchAutoBoardWatchOnce,
    syncHotsearchBoardWatchAlarm,
  };
}
