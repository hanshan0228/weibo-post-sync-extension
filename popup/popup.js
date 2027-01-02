/**
 * popup.js - 微博与云文档多卡槽同步与定时调度控制器
 * 支持多文档卡槽联动扫描、各表独立子表解析、精准分表回写、独立大屏模式与定时队列
 */

document.addEventListener("DOMContentLoaded", async () => {
  // 动态同步 manifest 版本号到顶部标签
  const extVersionTag = document.getElementById("extVersionTag");
  const manifestVersion = chrome?.runtime?.getManifest?.()?.version;
  if (extVersionTag && manifestVersion) {
    extVersionTag.textContent = `v${manifestVersion}`;
  }

  // ── 1. 独立大屏模式绑定 ──
  const btnOpenInTab = document.getElementById("btnOpenInTab");
  if (btnOpenInTab) {
    btnOpenInTab.addEventListener("click", () => {
      chrome.tabs.create({ url: chrome.runtime.getURL("popup/popup.html") });
    });
  }

  // ── 1b. 自定义背景（精选高级纯色 + 自定义壁纸实时切换） ──
  const customBgFileInput = document.getElementById("customBgFileInput");
  const customBgThumb = document.getElementById("customBgThumb");
  const btnPickCustomBg = document.getElementById("btnPickCustomBg");
  const btnClearCustomBg = document.getElementById("btnClearCustomBg");
  const bgSwatchRow = document.getElementById("bgSwatchRow");
  const customBgColorPicker = document.getElementById("customBgColorPicker");

  const syncBgSwatches = (activeColor = "", hasImage = false, themeMode = "") => {
    if (!bgSwatchRow || typeof bgSwatchRow.querySelectorAll !== "function") return;
    const norm = themeMode === "classic"
      ? "__CLASSIC__"
      : themeMode === "dark"
        ? "__DARK__"
        : String(activeColor || "").trim().toUpperCase();
    bgSwatchRow.querySelectorAll(".bg-swatch").forEach((btn) => {
      const val = String(btn.getAttribute("data-bg-color") || "").trim().toUpperCase();
      btn.classList?.toggle("active", !hasImage && val === norm);
    });
    if (customBgColorPicker && /^#[0-9A-F]{6}$/i.test(norm)) {
      customBgColorPicker.value = norm;
    }
  };

  const applyCustomBgToUI = (dataUrl, solidColor = "", themeMode = "") => {
    const resolvedMode = themeMode === "classic" || solidColor === "__classic__"
      ? "classic"
      : (themeMode === "dark" || solidColor === "__dark__" ? "dark" : "");
    const cleanImg = !resolvedMode && typeof dataUrl === "string" && dataUrl.startsWith("data:image/") ? dataUrl : "";
    const cleanColor = !resolvedMode && !cleanImg && typeof solidColor === "string" && /^#[0-9a-fA-F]{6}$/.test(solidColor.trim())
      ? solidColor.trim()
      : "";
    if (resolvedMode) {
      document.documentElement?.setAttribute?.("data-theme", resolvedMode);
      try { if (typeof localStorage !== "undefined") localStorage.setItem("wb_theme_mode", resolvedMode); } catch (_) {}
      document.documentElement?.style?.removeProperty?.("--custom-bg-url");
      document.documentElement?.style?.removeProperty?.("--custom-bg-color");
      document.body?.classList?.remove("has-custom-bg", "has-custom-bg-color");
      if (customBgThumb) {
        customBgThumb.removeAttribute?.("src");
        customBgThumb.style.display = "none";
      }
      if (btnClearCustomBg) btnClearCustomBg.style.display = "inline-flex";
      syncBgSwatches("", false, resolvedMode);
      return;
    }
    document.documentElement?.removeAttribute?.("data-theme");
    try { if (typeof localStorage !== "undefined") localStorage.removeItem("wb_theme_mode"); } catch (_) {}
    if (cleanImg) {
      document.documentElement?.style?.setProperty?.("--custom-bg-url", `url("${cleanImg}")`);
      document.documentElement?.style?.removeProperty?.("--custom-bg-color");
      document.body?.classList?.add("has-custom-bg");
      document.body?.classList?.remove("has-custom-bg-color");
      if (customBgThumb) {
        customBgThumb.src = cleanImg;
        customBgThumb.style.display = "inline-block";
      }
      if (btnClearCustomBg) btnClearCustomBg.style.display = "inline-flex";
      syncBgSwatches("", true, "");
    } else if (cleanColor) {
      document.documentElement?.style?.removeProperty?.("--custom-bg-url");
      document.documentElement?.style?.setProperty?.("--custom-bg-color", cleanColor);
      document.body?.classList?.remove("has-custom-bg");
      document.body?.classList?.add("has-custom-bg-color");
      if (customBgThumb) {
        customBgThumb.removeAttribute?.("src");
        customBgThumb.style.display = "none";
      }
      if (btnClearCustomBg) btnClearCustomBg.style.display = "inline-flex";
      syncBgSwatches(cleanColor, false, "");
    } else {
      document.documentElement?.style?.removeProperty?.("--custom-bg-url");
      document.documentElement?.style?.removeProperty?.("--custom-bg-color");
      document.body?.classList?.remove("has-custom-bg", "has-custom-bg-color");
      if (customBgThumb) {
        customBgThumb.removeAttribute?.("src");
        customBgThumb.style.display = "none";
      }
      if (btnClearCustomBg) btnClearCustomBg.style.display = "none";
      syncBgSwatches("", false, "");
    }
  };

  if (chrome?.storage?.local?.get) {
    chrome.storage.local.get(["customBgImage", "customBgColor", "uiThemeMode"]).then((res) => {
      if (res?.uiThemeMode === "classic" || res?.uiThemeMode === "dark") {
        applyCustomBgToUI("", "", res.uiThemeMode);
      } else if (res?.customBgImage) {
        applyCustomBgToUI(res.customBgImage, "");
      } else if (res?.customBgColor) {
        applyCustomBgToUI("", res.customBgColor);
      }
    }).catch(() => {});
  }

  if (bgSwatchRow && typeof bgSwatchRow.querySelectorAll === "function") {
    bgSwatchRow.querySelectorAll(".bg-swatch").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const color = String(btn.getAttribute("data-bg-color") || "").trim();
        if (color === "__classic__" || color === "__dark__") {
          const mode = color === "__dark__" ? "dark" : "classic";
          applyCustomBgToUI("", "", mode);
          try {
            await chrome.storage.local.remove(["customBgImage", "customBgColor"]);
            await chrome.storage.local.set({ uiThemeMode: mode });
          } catch (_) {}
          return;
        }
        applyCustomBgToUI("", color, "");
        try {
          await chrome.storage.local.remove("uiThemeMode");
          if (color) {
            await chrome.storage.local.remove("customBgImage");
            await chrome.storage.local.set({ customBgColor: color });
          } else {
            await chrome.storage.local.remove(["customBgImage", "customBgColor"]);
          }
        } catch (_) {}
      });
    });
  }

  customBgColorPicker?.addEventListener("input", (e) => {
    const color = String(e?.target?.value || "").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(color)) {
      applyCustomBgToUI("", color, "");
    }
  });
  customBgColorPicker?.addEventListener("change", async (e) => {
    const color = String(e?.target?.value || "").trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return;
    applyCustomBgToUI("", color, "");
    try {
      await chrome.storage.local.remove(["customBgImage", "uiThemeMode"]);
      await chrome.storage.local.set({ customBgColor: color });
    } catch (_) {}
  });

  btnPickCustomBg?.addEventListener("click", () => {
    customBgFileInput?.click?.();
  });

  customBgFileInput?.addEventListener("change", async (e) => {
    const file = e?.target?.files?.[0];
    if (customBgFileInput) customBgFileInput.value = "";
    if (!file || !/^image\//i.test(file.type || "")) return;
    try {
      const rawUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(file);
      });
      let finalUrl = rawUrl;
      if (typeof Image !== "undefined" && typeof document !== "undefined") {
        finalUrl = await new Promise((resolve) => {
          const img = new Image();
          img.onload = () => {
            try {
              const maxW = 1920;
              const scale = img.width > maxW ? maxW / img.width : 1;
              const w = Math.max(1, Math.round(img.width * scale));
              const h = Math.max(1, Math.round(img.height * scale));
              const canvas = document.createElement("canvas");
              canvas.width = w;
              canvas.height = h;
              const ctx = canvas.getContext("2d");
              ctx.drawImage(img, 0, 0, w, h);
              resolve(canvas.toDataURL("image/jpeg", 0.82));
            } catch (_) {
              resolve(rawUrl);
            }
          };
          img.onerror = () => resolve(rawUrl);
          img.src = rawUrl;
        });
      }
      applyCustomBgToUI(finalUrl, "", "");
      await chrome.storage.local.remove(["customBgColor", "uiThemeMode"]);
      await chrome.storage.local.set({ customBgImage: finalUrl });
      showToast("已切换自定义壁纸，液态玻璃效果已生效", "success");
    } catch (err) {
      showToast(`背景图设置失败: ${err?.message || err}`, "error");
    }
  });

  btnClearCustomBg?.addEventListener("click", async () => {
    applyCustomBgToUI("", "", "");
    try {
      await chrome.storage.local.remove(["customBgImage", "customBgColor", "uiThemeMode"]);
    } catch (_) {}
    showToast("已恢复默认冷白背景", "info");
  });

  // ── 2. 多 Tab 导航切换 ──
  const tabNavSync = document.getElementById("tabNavSync");
  const tabNavSchedule = document.getElementById("tabNavSchedule");
  const tabNavQuickPost = document.getElementById("tabNavQuickPost");
  const tabNavParser = document.getElementById("tabNavParser");
  const tabNavLedger = document.getElementById("tabNavLedger");
  const tabNavTopicPin = document.getElementById("tabNavTopicPin");
  const tabNavHotsearch = document.getElementById("tabNavHotsearch");
  const tabNavMore = document.getElementById("tabNavMore");
  const tabNavMoreLabel = document.getElementById("tabNavMoreLabel");
  const navMoreBadge = document.getElementById("navMoreBadge");
  const navMorePopover = document.getElementById("navMorePopover");
  const tabNavSettings = document.getElementById("tabNavSettings");
  const tabNavLogs = document.getElementById("tabNavLogs");

  const panelSync = document.getElementById("panelSync");
  const panelSchedule = document.getElementById("panelSchedule");
  const panelQuickPost = document.getElementById("panelQuickPost");
  const panelParser = document.getElementById("panelParser");
  const navCustomizeList = document.getElementById("navCustomizeList");
  const navCustomizeCountBadge = document.getElementById("navCustomizeCountBadge");
  const btnResetNavCustom = document.getElementById("btnResetNavCustom");
  const panelLedger = document.getElementById("panelLedger");
  const panelTopicPin = document.getElementById("panelTopicPin");
  const panelHotsearch = document.getElementById("panelHotsearch");
  const panelSettings = document.getElementById("panelSettings");
  const panelLogs = document.getElementById("panelLogs");
  const schedBadge = document.getElementById("schedBadge");
  const topicPinBadge = document.getElementById("topicPinBadge");
  const hotsearchBadge = document.getElementById("hotsearchBadge");
  const headerLogErrorBadge = document.getElementById("headerLogErrorBadge");

  const NAV_ERROR_ALERT_TTL_MS = 15 * 60 * 1000; // 红色异常提醒限时 15 分钟，超时自动消退
  const isWithinNavErrorWindow = (ts) => {
    const n = Number(ts || 0);
    if (!Number.isFinite(n) || n <= 0) return false;
    const age = Date.now() - n;
    return age >= -60000 && age <= NAV_ERROR_ALERT_TTL_MS;
  };
  const navBadgeExpireTimers = new Map();

  const updateNavBadge = (badgeEl, normalCount = 0, errorCount = 0, { asString = true, latestErrorTs = 0 } = {}) => {
    if (!badgeEl) return;
    const key = badgeEl.id || badgeEl;
    const prevTimer = navBadgeExpireTimers.get(key);
    if (prevTimer) {
      clearTimeout(prevTimer);
      navBadgeExpireTimers.delete(key);
    }
    const norm = Math.max(0, Number(normalCount) || 0);
    const err = Math.max(0, Number(errorCount) || 0);
    if (err > 0) {
      const displayVal = norm > 0 ? norm : err;
      badgeEl.style.display = "inline-block";
      badgeEl.textContent = asString ? String(displayVal) : displayVal;
      badgeEl.classList?.add("is-error");
      badgeEl.title = norm > 0 ? `待处理 ${norm} 条 · 近15分钟异常 ${err} 条` : `近15分钟异常 ${err} 条`;
      if (isBrowserPaint && latestErrorTs > 0) {
        const remainMs = Math.max(1000, NAV_ERROR_ALERT_TTL_MS - (Date.now() - latestErrorTs) + 500);
        const timer = setTimeout(() => {
          navBadgeExpireTimers.delete(key);
          updateNavBadge(badgeEl, norm, 0, { asString });
        }, remainMs);
        navBadgeExpireTimers.set(key, timer);
      }
    } else if (norm > 0) {
      badgeEl.style.display = "inline-block";
      badgeEl.textContent = asString ? String(norm) : norm;
      badgeEl.classList?.remove("is-error");
      badgeEl.title = `待处理 ${norm} 条`;
    } else {
      badgeEl.style.display = "none";
      badgeEl.classList?.remove("is-error");
      badgeEl.title = "";
    }
  };
  const footerLogStatus = document.getElementById("footerLogStatus");
  const footerStatusDot = document.getElementById("footerStatusDot");

  const navTabIndicator = document.getElementById("navTabIndicator");
  const DEFAULT_MAIN_NAV_ORDER = ["sync", "schedule", "quickPost", "parser", "ledger", "topicPin", "hotsearch"];
  const NAV_TAB_LABELS = {
    sync: "文档发布",
    schedule: "定时管理",
    quickPost: "快捷直发",
    parser: "任务解析",
    ledger: "发博记录",
    topicPin: "话题置顶",
    hotsearch: "热搜写入",
  };

  let navCustomConfig = {
    order: [...DEFAULT_MAIN_NAV_ORDER],
    more: [],
    hidden: [],
  };

  const normalizeNavCustomConfig = (raw) => {
    const src = raw && typeof raw === "object" ? raw : {};
    const validMain = new Set(DEFAULT_MAIN_NAV_ORDER);
    const rawOrder = Array.isArray(src.order) ? [...src.order] : [];
    const hadQuickPost = rawOrder.includes("quickPost");
    const order = [];
    for (const k of rawOrder) {
      if (validMain.has(k) && !order.includes(k)) order.push(k);
    }
    if (!hadQuickPost && order.includes("parser")) {
      // 平滑迁移旧版 6-tab（内容发布）配置：把「快捷直发」插在「任务解析」之前
      order.splice(order.indexOf("parser"), 0, "quickPost");
    }
    for (const k of DEFAULT_MAIN_NAV_ORDER) {
      if (!order.includes(k)) order.push(k);
    }
    const hidden = [];
    for (const k of Array.isArray(src.hidden) ? src.hidden : []) {
      if (validMain.has(k) && !hidden.includes(k)) hidden.push(k);
    }
    if (!hadQuickPost) {
      if (hidden.includes("parser") && !hidden.includes("quickPost")) {
        hidden.push("quickPost");
      }
      const legacySubHidden = Array.isArray(src.contentSubHidden) ? src.contentSubHidden : [];
      if (legacySubHidden.includes("quick") && !hidden.includes("quickPost")) {
        hidden.push("quickPost");
      }
      if (legacySubHidden.includes("parser") && !hidden.includes("parser")) {
        hidden.push("parser");
      }
    }
    const hiddenSet = new Set(hidden);
    const more = [];
    for (const k of Array.isArray(src.more) ? src.more : []) {
      if (validMain.has(k) && !hiddenSet.has(k) && !more.includes(k)) more.push(k);
    }
    const moreSet = new Set(more);
    // 顶栏至少保留 1 个常驻导航（若全部被收进更多或隐藏，自动提拔第一个可用项回顶栏）
    const pinnedCount = order.filter((k) => !hiddenSet.has(k) && !moreSet.has(k)).length;
    if (pinnedCount === 0) {
      const candidate = order.find((k) => !hiddenSet.has(k)) || order[0] || "quickPost";
      const mIdx = more.indexOf(candidate);
      if (mIdx !== -1) more.splice(mIdx, 1);
      const hIdx = hidden.indexOf(candidate);
      if (hIdx !== -1) hidden.splice(hIdx, 1);
    }
    return { order, more, hidden };
  };

  const getTabPlacement = (tabKey, cfg = navCustomConfig) => {
    if ((cfg.hidden || []).includes(tabKey)) return "hidden";
    if ((cfg.more || []).includes(tabKey)) return "more";
    return "pinned";
  };

  const getPinnedMainTabs = (cfg = navCustomConfig) => {
    const hiddenSet = new Set(cfg.hidden || []);
    const moreSet = new Set(cfg.more || []);
    const list = (cfg.order || DEFAULT_MAIN_NAV_ORDER).filter((k) => !hiddenSet.has(k) && !moreSet.has(k));
    return list.length > 0 ? list : [DEFAULT_MAIN_NAV_ORDER[0]];
  };

  const getMoreMainTabs = (cfg = navCustomConfig) => {
    const hiddenSet = new Set(cfg.hidden || []);
    const moreSet = new Set(cfg.more || []);
    return (cfg.order || DEFAULT_MAIN_NAV_ORDER).filter((k) => !hiddenSet.has(k) && moreSet.has(k));
  };

  const getVisibleMainTabs = (cfg = navCustomConfig) => {
    const hiddenSet = new Set(cfg.hidden || []);
    const list = (cfg.order || DEFAULT_MAIN_NAV_ORDER).filter((k) => !hiddenSet.has(k));
    return list.length > 0 ? list : [DEFAULT_MAIN_NAV_ORDER[0]];
  };

  const isMainTabHidden = (tabKey) => (navCustomConfig.hidden || []).includes(tabKey);
  const isMainTabInMore = (tabKey) => (navCustomConfig.more || []).includes(tabKey);

  const tabOrder = [...DEFAULT_MAIN_NAV_ORDER, "settings", "logs"];
  const mainTabNames = new Set(DEFAULT_MAIN_NAV_ORDER);
  let activeTabName = "quickPost";
  let lastMainTabName = "quickPost";
  const isBrowserPaint = typeof requestAnimationFrame === "function";
  const debounceInBrowser = (fn, delayMs = 120) => {
    let timer = null;
    return (...args) => {
      if (!isBrowserPaint || typeof setTimeout !== "function") {
        fn(...args);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn(...args);
      }, delayMs);
    };
  };
  let logsRenderDirty = false;
  let syncSlotsDirty = false;
  let syncTasksDirty = false;
  let scheduleDirty = false;
  let parserDirty = false;
  let preloadedScheduleData = null;
  let topicPinLoaded = false;
  let scannedCacheLoaded = false;
  let parsedDraftLoaded = false;
  let scheduleBadgeLoaded = false;
  let scannedCacheLoadPromise = null;
  let parsedDraftLoadPromise = null;
  let scheduleBadgeLoadPromise = null;

  const prefersReducedMotion = () => {
    try {
      return typeof window !== "undefined" && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (_) {
      return false;
    }
  };

  // 纯 GPU 合成器驱动的 iOS 液态玻璃弹簧滑动（仅动 transform + 伪元素 opacity，零 Layout/Paint 卡顿）
  const clearLiquidGlassAnim = (indicator, state) => {
    if (state.anim) {
      try { state.anim.cancel(); } catch (_) {}
      state.anim = null;
    }
    indicator?.classList?.remove?.("is-sliding-right", "is-sliding-left");
  };

  const animateLiquidGlassPill = (indicator, rail, toLeft, toWidth, instant, state) => {
    let startLeft = state.left;
    let startWidth = state.width;
    const wasVisible = indicator.style.opacity === "1" && startLeft !== null && startWidth > 0;

    // 连续快点时无缝接管当前飞行中的真实视觉位置（可中断弹簧）
    if (!instant && state.anim && state.anim.playState === "running" && rail && typeof indicator.getBoundingClientRect === "function" && typeof rail.getBoundingClientRect === "function") {
      try {
        const railRect = rail.getBoundingClientRect();
        const indRect = indicator.getBoundingClientRect();
        if (indRect.width > 0) {
          startLeft = indRect.left - railRect.left + (rail.scrollLeft || 0);
          startWidth = indRect.width;
        }
      } catch (_) {}
    }

    clearLiquidGlassAnim(indicator, state);
    indicator.style.width = `${toWidth}px`;
    indicator.style.transform = `translate3d(${toLeft}px, 0, 0)`;
    indicator.style.opacity = "1";
    state.left = toLeft;
    state.width = toWidth;

    if (instant || !wasVisible || !isBrowserPaint || prefersReducedMotion() || typeof indicator.animate !== "function") {
      return;
    }
    const dx = toLeft - startLeft;
    const absDx = Math.abs(dx);
    if (absDx < 1 && Math.abs(toWidth - startWidth) < 1) {
      return;
    }

    const dir = dx >= 0 ? 1 : -1;
    const distRatio = Math.min(1, absDx / 260);
    const duration = Math.round(370 + distRatio * 110);
    const sx0 = toWidth > 0 ? startWidth / toWidth : 1;
    const tx0 = startLeft + (startWidth - toWidth) / 2;
    const stretchX = 1 + 0.12 + distRatio * 0.16;
    const liftY = 1.1 + distRatio * 0.05;
    const rawOvershoot = dir * (3 + distRatio * 4);
    const railWidth = rail?.clientWidth || (toLeft + toWidth + 4);
    const maxLeft = Math.max(toLeft, railWidth - toWidth - 1);
    const overshootX = Math.min(maxLeft, Math.max(1, toLeft + rawOvershoot));
    const reboundX = toLeft - (overshootX - toLeft) * 0.24;
    const midX = startLeft + dx * 0.52 + (startWidth - toWidth) * 0.24;

    const slideClass = dir >= 0 ? "is-sliding-right" : "is-sliding-left";
    indicator.classList?.add?.(slideClass);

    const anim = indicator.animate(
      [
        {
          offset: 0,
          transform: `translate3d(${tx0}px, 0, 0) scale(${sx0}, 1)`,
          easing: "cubic-bezier(0.22, 0.9, 0.3, 1)",
        },
        {
          offset: 0.28,
          transform: `translate3d(${midX}px, 0, 0) scale(${stretchX}, ${liftY})`,
          easing: "cubic-bezier(0.24, 0.85, 0.34, 1)",
        },
        {
          offset: 0.68,
          transform: `translate3d(${overshootX}px, 0, 0) scale(0.955, 1.035)`,
          easing: "cubic-bezier(0.32, 0, 0.28, 1)",
        },
        {
          offset: 0.86,
          transform: `translate3d(${reboundX}px, 0, 0) scale(1.015, 0.992)`,
          easing: "cubic-bezier(0.32, 0, 0.28, 1)",
        },
        {
          offset: 1,
          transform: `translate3d(${toLeft}px, 0, 0) scale(1, 1)`,
        },
      ],
      { duration, fill: "none" }
    );
    state.anim = anim;
    const finishCleanup = () => {
      if (state.anim === anim) {
        state.anim = null;
        indicator.classList?.remove?.("is-sliding-right", "is-sliding-left");
      }
    };
    anim.onfinish = finishCleanup;
    anim.oncancel = finishCleanup;
  };

  const navIndicatorState = { anim: null, left: null, width: null };
  const syncNavIndicator = (activeBtn, instant = false, measuredRect = null) => {
    if (!navTabIndicator) return;
    if (!activeBtn || !activeBtn.classList?.contains?.("nav-tab")) {
      clearLiquidGlassAnim(navTabIndicator, navIndicatorState);
      navTabIndicator.style.opacity = "0";
      return;
    }
    const width = measuredRect ? measuredRect.width : (activeBtn.offsetWidth || 0);
    const left = measuredRect ? measuredRect.left : (activeBtn.offsetLeft || 0);
    if (width <= 0) {
      clearLiquidGlassAnim(navTabIndicator, navIndicatorState);
      activeBtn.classList.add("is-fallback-bg");
      return;
    }
    activeBtn.classList.remove("is-fallback-bg");
    const rail = navTabIndicator.parentElement || activeBtn.parentElement || null;
    animateLiquidGlassPill(navTabIndicator, rail, left, width, instant, navIndicatorState);
  };

  // 全站二级分段栏共用 iOS 液态玻璃滑动指示器（仅真实浏览器 DOM 环境启用）
  const segGlassRailSyncers = [];
  const initSegmentedGlassRails = () => {
    if (!isBrowserPaint || typeof document.createElement !== "function" || typeof Element === "undefined") return;
    const railIds = [
      "schedFilterChips",
      "ledgerFilterChips",
      "topicManualTabs",
      "topicPinFilterChips",
      "hsFilterChips",
      "logFilterGroup",
    ];
    railIds.forEach((id) => {
      const rail = document.getElementById(id);
      if (
        !rail ||
        typeof rail.insertBefore !== "function" ||
        typeof rail.querySelector !== "function" ||
        typeof rail.setAttribute !== "function" ||
        rail.getAttribute?.("data-seg-glass") === "1"
      ) return;
      const indicator = document.createElement("div");
      if (!indicator || typeof indicator.setAttribute !== "function") return;
      indicator.className = "seg-glass-indicator";
      indicator.setAttribute("aria-hidden", "true");
      rail.insertBefore(indicator, rail.firstChild);
      rail.setAttribute("data-seg-glass", "1");

      const railState = { anim: null, left: null, width: null };
      let lastActiveEl = null;

      const findActiveItem = () => rail.querySelector(".filter-chip.active, .topic-seg-btn.active, .log-filter-btn.active");

      const syncRail = (instant = false) => {
        const activeEl = findActiveItem();
        rail.querySelectorAll(".is-fallback-bg").forEach((el) => {
          if (el !== activeEl) el.classList.remove("is-fallback-bg");
        });
        if (!activeEl) {
          clearLiquidGlassAnim(indicator, railState);
          indicator.style.opacity = "0";
          lastActiveEl = null;
          railState.left = null;
          railState.width = null;
          return;
        }
        const width = activeEl.offsetWidth || 0;
        const left = activeEl.offsetLeft || 0;
        if (width <= 0) {
          clearLiquidGlassAnim(indicator, railState);
          indicator.style.opacity = "0";
          activeEl.classList.add("is-fallback-bg");
          lastActiveEl = activeEl;
          railState.left = 0;
          railState.width = 0;
          return;
        }
        activeEl.classList.remove("is-fallback-bg");
        const activeChanged = lastActiveEl !== null && lastActiveEl !== activeEl;
        lastActiveEl = activeEl;
        animateLiquidGlassPill(indicator, rail, left, width, instant || !activeChanged, railState);
      };

      if (typeof MutationObserver === "function") {
        const mo = new MutationObserver((mutations) => {
          const relevant = mutations.some((m) => m.target !== indicator);
          if (!relevant) return;
          const activeEl = findActiveItem();
          const width = activeEl?.offsetWidth || 0;
          const left = activeEl?.offsetLeft || 0;
          if (activeEl !== lastActiveEl) {
            syncRail(false);
          } else if (width !== railState.width || left !== railState.left) {
            syncRail(true);
          }
        });
        mo.observe(rail, {
          subtree: true,
          attributes: true,
          attributeFilter: ["class"],
          characterData: true,
          childList: true,
        });
      }
      if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(() => syncRail(true));
        ro.observe(rail);
      }

      segGlassRailSyncers.push(syncRail);
      syncRail(true);
    });
  };
  const syncAllSegmentedGlassRails = (instant = true) => {
    segGlassRailSyncers.forEach((fn) => fn(instant));
  };

  const animatePanelEnter = (panel, dir) => {
    if (!panel) return;
    if (typeof panel.style?.setProperty === "function") {
      panel.style.setProperty("--panel-enter-x", dir > 0 ? "10px" : dir < 0 ? "-10px" : "0px");
    }
    panel.classList.remove("is-entering");
    if (isBrowserPaint) {
      requestAnimationFrame(() => {
        if (panel.style.display !== "none") {
          panel.classList.add("is-entering");
        }
      });
    } else {
      panel.classList.add("is-entering");
    }
  };

  let navMoreMenuOpen = false;
  const setNavMoreMenuOpen = (open) => {
    const moreTabs = getMoreMainTabs();
    const nextOpen = Boolean(open) && moreTabs.length > 0;
    navMoreMenuOpen = nextOpen;
    if (nextOpen) renderNavMoreMenu();
    navMorePopover?.classList?.toggle("is-open", nextOpen);
    navMorePopover?.setAttribute?.("aria-hidden", nextOpen ? "false" : "true");
    tabNavMore?.classList?.toggle("is-menu-open", nextOpen);
    tabNavMore?.setAttribute?.("aria-expanded", nextOpen ? "true" : "false");
  };

  const getTabBadgeSnapshot = (key) => {
    const badgeMap = {
      schedule: schedBadge,
      topicPin: topicPinBadge,
      hotsearch: hotsearchBadge,
    };
    const el = badgeMap[key];
    if (!el || el.style?.display === "none") return { visible: false, text: "", count: 0, isError: false };
    const text = String(el.textContent || "").trim();
    const count = parseInt(text, 10) || 0;
    const isError = Boolean(el.classList?.contains?.("is-error"));
    return { visible: count > 0 || Boolean(text && text !== "0"), text, count, isError };
  };

  const syncNavMoreBadge = () => {
    const moreTabs = getMoreMainTabs();
    if (!navMoreBadge) return;
    let total = 0;
    let hasError = false;
    for (const key of moreTabs) {
      const snap = getTabBadgeSnapshot(key);
      if (snap.visible) {
        total += snap.count > 0 ? snap.count : 1;
        if (snap.isError) hasError = true;
      }
    }
    if (total > 0) {
      navMoreBadge.textContent = String(total > 99 ? "99+" : total);
      navMoreBadge.style.display = "inline-flex";
      navMoreBadge.classList?.toggle("is-error", hasError);
    } else {
      navMoreBadge.style.display = "none";
      navMoreBadge.classList?.remove("is-error");
    }
  };

  const renderNavMoreMenu = () => {
    if (!navMorePopover) return;
    const moreTabs = getMoreMainTabs();
    navMorePopover.innerHTML = "";
    moreTabs.forEach((key) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const isCurrent = activeTabName === key;
      btn.className = `nav-more-item${isCurrent ? " active" : ""}`;
      btn.dataset.navKey = key;
      if (typeof btn.setAttribute === "function") btn.setAttribute("role", "menuitem");
      const snap = getTabBadgeSnapshot(key);
      const badgeHtml = snap.visible
        ? `<span class="nav-badge${snap.isError ? " is-error" : ""}">${snap.text}</span>`
        : "";
      const checkHtml = isCurrent
        ? `<svg class="nav-more-check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`
        : "";
      btn.innerHTML = `<span>${NAV_TAB_LABELS[key] || key}</span><span class="nav-more-item-right">${badgeHtml}${checkHtml}</span>`;
      btn.addEventListener("click", () => {
        setNavMoreMenuOpen(false);
        switchTab(key);
      });
      navMorePopover.appendChild(btn);
    });
    syncNavMoreBadge();
  };

  if (isBrowserPaint && typeof MutationObserver === "function") {
    [schedBadge, topicPinBadge, hotsearchBadge].forEach((badgeEl) => {
      if (!badgeEl) return;
      const mo = new MutationObserver(() => {
        syncNavMoreBadge();
        if (navMoreMenuOpen) renderNavMoreMenu();
      });
      mo.observe(badgeEl, { attributes: true, childList: true, characterData: true, subtree: true });
    });
  }

  let draggedNavKey = "";
  const renderNavCustomizeList = () => {
    if (!navCustomizeList) return;
    const cfg = navCustomConfig;
    const pinnedCount = getPinnedMainTabs(cfg).length;
    const moreCount = getMoreMainTabs(cfg).length;
    const hiddenCount = cfg.hidden.length;

    if (navCustomizeCountBadge) {
      if (moreCount === 0 && hiddenCount === 0) {
        navCustomizeCountBadge.textContent = `${pinnedCount}/${cfg.order.length} 顶栏`;
      } else {
        const parts = [`${pinnedCount} 顶栏`];
        if (moreCount > 0) parts.push(`${moreCount} 更多`);
        if (hiddenCount > 0) parts.push(`${hiddenCount} 隐藏`);
        navCustomizeCountBadge.textContent = parts.join(" · ");
      }
    }

    navCustomizeList.innerHTML = "";
    cfg.order.forEach((key, idx) => {
      const place = getTabPlacement(key, cfg);
      const isLastPinned = place === "pinned" && pinnedCount <= 1;
      const item = document.createElement("div");
      item.className = `nav-custom-item${place === "hidden" ? " is-hidden" : ""}`;
      item.dataset.navKey = key;
      if (typeof item.setAttribute === "function") item.setAttribute("draggable", "true");

      const statusTagHtml = place === "more"
        ? `<span class="nav-custom-hidden-tag is-more">更多</span>`
        : place === "hidden"
          ? `<span class="nav-custom-hidden-tag">已隐藏</span>`
          : "";

      item.innerHTML = `
        <div class="nav-custom-row">
          <div class="nav-custom-left">
            <span class="nav-custom-drag" title="按住拖拽调整顺序" aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                <circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/>
                <circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/>
                <circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/>
              </svg>
            </span>
            <span class="nav-custom-title">${NAV_TAB_LABELS[key] || key}</span>
            ${statusTagHtml}
          </div>
          <div class="nav-custom-controls">
            <button type="button" class="nav-custom-move-btn btn-nav-move-up" data-nav-key="${key}" title="上移" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="nav-custom-move-btn btn-nav-move-down" data-nav-key="${key}" title="下移" ${idx === cfg.order.length - 1 ? "disabled" : ""}>↓</button>
            <div class="nav-place-seg" role="radiogroup" aria-label="${NAV_TAB_LABELS[key] || key} 显示位置">
              <button type="button" class="nav-place-btn${place === "pinned" ? " active" : ""}" data-nav-key="${key}" data-place="pinned" title="常驻显示在顶部导航栏">顶栏</button>
              <button type="button" class="nav-place-btn${place === "more" ? " active" : ""}" data-nav-key="${key}" data-place="more" ${isLastPinned ? "disabled" : ""} title="${isLastPinned ? "顶栏至少保留 1 个常驻导航" : "收进顶部「更多 ▾」下拉菜单"}">更多</button>
              <button type="button" class="nav-place-btn${place === "hidden" ? " active" : ""}" data-nav-key="${key}" data-place="hidden" ${isLastPinned ? "disabled" : ""} title="${isLastPinned ? "顶栏至少保留 1 个常驻导航" : "从顶栏与更多菜单彻底隐藏"}">隐藏</button>
            </div>
          </div>
        </div>
      `;

      const moveNav = (delta) => {
        const curIdx = navCustomConfig.order.indexOf(key);
        const nextIdx = curIdx + delta;
        if (curIdx === -1 || nextIdx < 0 || nextIdx >= navCustomConfig.order.length) return;
        const nextOrder = [...navCustomConfig.order];
        const [moved] = nextOrder.splice(curIdx, 1);
        nextOrder.splice(nextIdx, 0, moved);
        applyNavCustomConfig({ ...navCustomConfig, order: nextOrder }, { persist: true });
      };

      const setPlacement = (targetPlace) => {
        const curPlace = getTabPlacement(key);
        if (curPlace === targetPlace) return;
        if (curPlace === "pinned" && getPinnedMainTabs().length <= 1 && targetPlace !== "pinned") return;
        const nextMore = new Set(navCustomConfig.more);
        const nextHidden = new Set(navCustomConfig.hidden);
        nextMore.delete(key);
        nextHidden.delete(key);
        if (targetPlace === "more") nextMore.add(key);
        else if (targetPlace === "hidden") nextHidden.add(key);
        applyNavCustomConfig({
          ...navCustomConfig,
          more: Array.from(nextMore),
          hidden: Array.from(nextHidden),
        }, { persist: true });
      };

      item.querySelector?.(".btn-nav-move-up")?.addEventListener?.("click", () => moveNav(-1));
      item.querySelector?.(".btn-nav-move-down")?.addEventListener?.("click", () => moveNav(1));
      item.querySelectorAll?.(".nav-place-btn")?.forEach?.((pBtn) => {
        pBtn.addEventListener("click", () => {
          const targetPlace = pBtn.dataset?.place;
          if (targetPlace === "pinned" || targetPlace === "more" || targetPlace === "hidden") {
            setPlacement(targetPlace);
          }
        });
      });

      if (typeof item.addEventListener === "function") {
        item.addEventListener("dragstart", (ev) => {
          draggedNavKey = key;
          item.classList.add("is-dragging");
          try {
            ev.dataTransfer?.setData("text/plain", key);
            if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
          } catch (_) {}
        });
        item.addEventListener("dragover", (ev) => {
          if (!draggedNavKey || draggedNavKey === key) return;
          ev.preventDefault?.();
          const rect = item.getBoundingClientRect?.();
          const midY = rect ? rect.top + rect.height / 2 : 0;
          const before = rect ? (ev.clientY || 0) < midY : true;
          item.classList.toggle("is-drag-over-top", before);
          item.classList.toggle("is-drag-over-bottom", !before);
        });
        item.addEventListener("dragleave", () => {
          item.classList.remove("is-drag-over-top", "is-drag-over-bottom");
        });
        item.addEventListener("drop", (ev) => {
          ev.preventDefault?.();
          const before = item.classList.contains("is-drag-over-top");
          item.classList.remove("is-drag-over-top", "is-drag-over-bottom");
          const fromKey = draggedNavKey;
          draggedNavKey = "";
          if (!fromKey || fromKey === key) return;
          const nextOrder = navCustomConfig.order.filter((k) => k !== fromKey);
          const targetIdx = nextOrder.indexOf(key);
          if (targetIdx === -1) return;
          nextOrder.splice(before ? targetIdx : targetIdx + 1, 0, fromKey);
          applyNavCustomConfig({ ...navCustomConfig, order: nextOrder }, { persist: true });
        });
        item.addEventListener("dragend", () => {
          draggedNavKey = "";
          item.classList.remove("is-dragging", "is-drag-over-top", "is-drag-over-bottom");
        });
      }

      navCustomizeList.appendChild(item);
    });
  };

  const applyNavCustomConfig = (rawCfg, { persist = false, syncGlass = true } = {}) => {
    const cfg = normalizeNavCustomConfig(rawCfg);
    navCustomConfig = cfg;

    try {
      document.getElementById?.("wbNavBootStyle")?.remove?.();
    } catch (_) {}

    const mainBtnMap = {
      sync: tabNavSync,
      schedule: tabNavSchedule,
      quickPost: tabNavQuickPost,
      parser: tabNavParser,
      ledger: tabNavLedger,
      topicPin: tabNavTopicPin,
      hotsearch: tabNavHotsearch,
    };
    const hiddenSet = new Set(cfg.hidden);
    const moreSet = new Set(cfg.more);
    const pinnedMain = getPinnedMainTabs(cfg);
    const moreMain = getMoreMainTabs(cfg);
    const navBarEl = tabNavQuickPost?.parentElement || tabNavParser?.parentElement || tabNavSync?.parentElement || null;

    if (navBarEl && typeof navBarEl.appendChild === "function") {
      cfg.order.forEach((key) => {
        const btn = mainBtnMap[key];
        if (btn) navBarEl.appendChild(btn);
      });
      if (tabNavMore) navBarEl.appendChild(tabNavMore);
    }
    cfg.order.forEach((key) => {
      const btn = mainBtnMap[key];
      if (!btn) return;
      const onBar = !hiddenSet.has(key) && !moreSet.has(key);
      btn.style.display = onBar ? "" : "none";
      if (btn.dataset) btn.dataset.navPlacement = getTabPlacement(key, cfg);
    });

    if (tabNavMore) {
      tabNavMore.style.display = moreMain.length > 0 ? "" : "none";
    }
    if (moreMain.length === 0) {
      setNavMoreMenuOpen(false);
    }
    if (tabNavMoreLabel) {
      tabNavMoreLabel.textContent = moreSet.has(activeTabName) ? (NAV_TAB_LABELS[activeTabName] || "更多") : "更多";
    }
    renderNavMoreMenu();

    const hiddenMain = cfg.order.filter((k) => hiddenSet.has(k));
    tabOrder.splice(0, tabOrder.length, ...pinnedMain, ...moreMain, ...hiddenMain, "settings", "logs");

    if (hiddenSet.has(lastMainTabName)) {
      lastMainTabName = pinnedMain[0];
    }

    if (typeof updateQuickPostContentMeta === "function") {
      updateQuickPostContentMeta();
    }

    if (persist) {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("wb_nav_custom_config", JSON.stringify(cfg));
        }
      } catch (_) {}
      chrome?.storage?.local?.set?.({ navCustomConfig: cfg })?.catch?.(() => {});
    }

    if (mainTabNames.has(activeTabName) && hiddenSet.has(activeTabName)) {
      switchTab(pinnedMain[0], persist);
    } else {
      if (mainTabNames.has(activeTabName)) {
        const highlightBtn = moreSet.has(activeTabName) ? tabNavMore : mainBtnMap[activeTabName];
        [tabNavSync, tabNavSchedule, tabNavQuickPost, tabNavParser, tabNavLedger, tabNavTopicPin, tabNavHotsearch, tabNavMore].forEach((b) => {
          b?.classList?.remove("active", "is-fallback-bg");
        });
        if (highlightBtn) {
          highlightBtn.classList?.add("active");
          if (syncGlass && isBrowserPaint) {
            requestAnimationFrame(() => syncNavIndicator(highlightBtn, true));
          }
        }
      } else if (syncGlass && isBrowserPaint) {
        requestAnimationFrame(() => {
          const currentActive = document.querySelector(".nav-tab.active");
          if (currentActive) syncNavIndicator(currentActive, true);
        });
      }
    }

    renderNavCustomizeList();
  };

  btnResetNavCustom?.addEventListener?.("click", () => {
    applyNavCustomConfig({
      order: [...DEFAULT_MAIN_NAV_ORDER],
      more: [],
      hidden: [],
    }, { persist: true });
    appendLog("已恢复默认导航栏顺序与显示设置", "info");
  });

  let tabSwitchSeq = 0;
  const switchTab = (tabName, persist = true) => {
    setNavMoreMenuOpen(false);
    const seq = ++tabSwitchSeq;
    const prevIdx = tabOrder.indexOf(activeTabName);
    const nextIdx = tabOrder.indexOf(tabName);
    const dir = prevIdx !== -1 && nextIdx !== -1 && prevIdx !== nextIdx ? (nextIdx > prevIdx ? 1 : -1) : 0;
    if (mainTabNames.has(tabName)) {
      lastMainTabName = tabName;
    }
    activeTabName = tabName;
    document.documentElement?.removeAttribute?.("data-boot-tab");
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("wb_last_tab", tabName);
      }
    } catch (_) {}
    if (persist && chrome?.storage?.local?.set) {
      chrome.storage.local.set({ lastActivePopupTab: tabName }).catch(() => {});
    }

    const tabMap = {
      sync: [tabNavSync, panelSync],
      schedule: [tabNavSchedule, panelSchedule],
      quickPost: [tabNavQuickPost, panelQuickPost],
      parser: [tabNavParser, panelParser],
      ledger: [tabNavLedger, panelLedger],
      topicPin: [tabNavTopicPin, panelTopicPin],
      hotsearch: [tabNavHotsearch, panelHotsearch],
      settings: [tabNavSettings, panelSettings],
      logs: [tabNavLogs, panelLogs],
    };
    const [rawBtn, activePanel] = tabMap[tabName] || [null, null];
    const inMore = mainTabNames.has(tabName) && isMainTabInMore(tabName);
    const activeBtn = inMore && tabNavMore ? tabNavMore : rawBtn;

    if (tabNavMoreLabel) {
      tabNavMoreLabel.textContent = inMore ? (NAV_TAB_LABELS[tabName] || "更多") : "更多";
    }

    // 先在任何 DOM 写操作前读取按钮几何尺寸，避免强制同步回流（Layout Thrashing）
    const measuredRect = activeBtn ? { width: activeBtn.offsetWidth || 0, left: activeBtn.offsetLeft || 0 } : null;

    [tabNavSync, tabNavSchedule, tabNavQuickPost, tabNavParser, tabNavLedger, tabNavTopicPin, tabNavHotsearch, tabNavMore, tabNavSettings, tabNavLogs].forEach((btn) => {
      btn?.classList.remove("active", "is-fallback-bg");
    });
    [panelSync, panelSchedule, panelQuickPost, panelParser, panelLedger, panelTopicPin, panelHotsearch, panelSettings, panelLogs].forEach((p) => {
      if (p) {
        p.style.display = "none";
        p.classList.remove("is-entering");
      }
    });

    if (activeBtn) {
      activeBtn.classList.add("active");
      syncNavIndicator(activeBtn, !persist, measuredRect);
    }
    if (activePanel) {
      activePanel.style.display = tabName === "quickPost" ? "flex" : "block";
      if (persist) animatePanelEnter(activePanel, dir);
      if (isBrowserPaint) {
        requestAnimationFrame(() => syncAllSegmentedGlassRails(true));
      }
    }
    if (getMoreMainTabs().length > 0) {
      renderNavMoreMenu();
    }

    const hydrateActiveTab = () => {
      if (seq !== tabSwitchSeq) return;
      if (tabName === "sync") {
        if (syncSlotsDirty) {
          syncSlotsDirty = false;
          renderDocSlots();
        }
        if (!scannedCacheLoaded) {
          ensureScannedCacheLoaded();
        } else if (syncTasksDirty) {
          syncTasksDirty = false;
          renderTaskList(scannedTasks);
        }
        if (!scheduleBadgeLoaded) {
          ensureScheduleBadgeLoaded();
        }
      } else if (tabName === "schedule") {
        const pre = scheduleDirty ? preloadedScheduleData : null;
        scheduleDirty = false;
        preloadedScheduleData = null;
        scheduleBadgeLoaded = true;
        refreshScheduleQueue(pre);
      } else if (tabName === "quickPost") {
        if (!quickPostLoaded) {
          ensureQuickPostLoaded();
        } else {
          renderQuickPostAccounts();
          renderQuickPostPresets();
          renderQuickPostImages();
        }
      } else if (tabName === "parser") {
        if (!parsedDraftLoaded) {
          ensureParsedDraftLoaded();
        } else if (parserDirty) {
          parserDirty = false;
          renderParserSharedImages();
          renderParsedTasksPreview();
        }
      } else if (tabName === "ledger") {
        renderLedgerList();
      } else if (tabName === "topicPin") {
        topicPinLoaded = true;
        refreshTopicPinState();
      } else if (tabName === "hotsearch") {
        refreshHotsearchState();
      } else if (tabName === "settings") {
        renderNavCustomizeList();
        renderSupportedAccountsList();
        renderAliasList();
        updateSchedulePauseUI(initialSchedulePausedFlag);
      } else if (tabName === "logs") {
        if (logsRenderDirty) {
          renderLogsByFilter();
        }
      }
    };

    if (isBrowserPaint && persist) {
      requestAnimationFrame(hydrateActiveTab);
    } else {
      hydrateActiveTab();
    }
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", () => {
      const currentActive = document.querySelector(".nav-tab.active");
      if (currentActive) syncNavIndicator(currentActive, true);
      syncAllSegmentedGlassRails(true);
    });
  }
  initSegmentedGlassRails();

  const toggleUtilityTab = (tabName) => {
    if (activeTabName === tabName) {
      const visibleMain = getVisibleMainTabs();
      const targetMain = visibleMain.includes(lastMainTabName) ? lastMainTabName : visibleMain[0];
      switchTab(targetMain);
    } else {
      switchTab(tabName);
    }
  };

  tabNavSync?.addEventListener("click", () => switchTab("sync"));
  tabNavSchedule?.addEventListener("click", () => switchTab("schedule"));
  tabNavQuickPost?.addEventListener("click", () => switchTab("quickPost"));
  tabNavParser?.addEventListener("click", () => switchTab("parser"));
  tabNavLedger?.addEventListener("click", () => switchTab("ledger"));
  tabNavTopicPin?.addEventListener("click", () => switchTab("topicPin"));
  tabNavHotsearch?.addEventListener("click", () => switchTab("hotsearch"));
  tabNavMore?.addEventListener("click", () => setNavMoreMenuOpen(!navMoreMenuOpen));
  tabNavSettings?.addEventListener("click", () => toggleUtilityTab("settings"));
  tabNavLogs?.addEventListener("click", () => toggleUtilityTab("logs"));
  footerLogStatus?.addEventListener("click", () => toggleUtilityTab("logs"));

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("click", (e) => {
      if (!navMoreMenuOpen) return;
      const target = e?.target || null;
      if (
        target &&
        (target === tabNavMore ||
          target === navMorePopover ||
          tabNavMore?.contains?.(target) ||
          navMorePopover?.contains?.(target))
      ) {
        return;
      }
      setNavMoreMenuOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e?.key !== "Escape") return;
      if (navMoreMenuOpen) {
        setNavMoreMenuOpen(false);
        return;
      }
      if (activeTabName !== "logs" && activeTabName !== "settings") return;
      const tag = String(document.activeElement?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const openModal = typeof document.querySelector === "function"
        ? document.querySelector(".modal-overlay[style*='flex'], .modal-overlay[style*='block']")
        : null;
      if (openModal) return;
      toggleUtilityTab(activeTabName);
    });
  }

  // ── 3. 运行日志面板 ──
  const logHeaderToggle = document.getElementById("logHeaderToggle");
  const logArrow = document.getElementById("logArrow");
  const logWindow = document.getElementById("logWindow");
  const logStatusPeek = document.getElementById("logStatusPeek");
  const btnCopyLog = document.getElementById("btnCopyLog");
  const btnClearLog = document.getElementById("btnClearLog");
  const btnLogFilterAll = document.getElementById("btnLogFilterAll");
  const btnLogFilterError = document.getElementById("btnLogFilterError");

  let currentLogFilter = "all";
  let allRunLogs = [];
  let persistedErrorLogs = [];

  if (logHeaderToggle && logArrow) {
    logHeaderToggle.addEventListener("click", (e) => {
      if (["btnClearLog", "btnCopyLog", "btnLogFilterAll", "btnLogFilterError"].includes(e.target?.id)) return;
      logWindow?.classList.toggle("collapsed");
      logArrow.classList.toggle("collapsed");
      if (!logWindow?.classList.contains("collapsed") && logsRenderDirty) {
        renderLogsByFilter();
      }
    });
  }

  // ── 4. 核心控件绑定 ──
  const docSlotsContainer = document.getElementById("docSlotsContainer");
  const docSlotsCount = document.getElementById("docSlotsCount");
  const btnToggleDocSlots = document.getElementById("btnToggleDocSlots");
  const btnAddDocSlot = document.getElementById("btnAddDocSlot");
  const dryRunToggle = document.getElementById("dryRunToggle");
  const dryRunDesc = document.getElementById("dryRunDesc");
  const silentModeToggle = document.getElementById("silentModeToggle");
  const schedulePauseToggle = document.getElementById("schedulePauseToggle");
  const allowDuplicateBypassToggle = document.getElementById("allowDuplicateBypassToggle");
  const dryRunActiveBanner = document.getElementById("dryRunActiveBanner");
  const btnDisableDryRunQuick = document.getElementById("btnDisableDryRunQuick");
  const btnGoToSettingsFromParser = document.getElementById("btnGoToSettingsFromParser");
  const btnScanTasks = document.getElementById("btnScanTasks");
  const btnToggleSelectAll = document.getElementById("btnToggleSelectAll");
  const btnDeleteSelectedTasks = document.getElementById("btnDeleteSelectedTasks");
  const btnClearScannedTasks = document.getElementById("btnClearScannedTasks");
  const taskCountBadge = document.getElementById("taskCountBadge");
  const scanWriteColBanner = document.getElementById("scanWriteColBanner");
  const taskFilterBar = document.getElementById("taskFilterBar");
  const taskSearchInput = document.getElementById("taskSearchInput");
  const taskDocFilterChips = document.getElementById("taskDocFilterChips");
  const taskListContainer = document.getElementById("taskListContainer");
  const btnStart = document.getElementById("btnStart");
  const btnStartText = document.getElementById("btnStartText");
  const btnAddToSchedule = document.getElementById("btnAddToSchedule");
  const btnStop = document.getElementById("btnStop");
  const btnGlobalStop = document.getElementById("btnGlobalStop");
  const progressWrap = document.getElementById("progressWrap");
  const progressBar = document.getElementById("progressBar");
  const progressStage = document.getElementById("progressStage");
  const progressPct = document.getElementById("progressPct");
  const globalProgressWrap = document.getElementById("globalProgressWrap");
  const globalProgressBar = document.getElementById("globalProgressBar");
  const globalProgressStage = document.getElementById("globalProgressStage");
  const globalProgressPct = document.getElementById("globalProgressPct");
  const btnToggleGlobalJobs = document.getElementById("btnToggleGlobalJobs");
  const btnCloseGlobalProgress = document.getElementById("btnCloseGlobalProgress");
  const globalJobsDetail = document.getElementById("globalJobsDetail");
  let globalJobsExpanded = false;
  let lastGlobalJobs = [];
  let globalProgressHideTimer = null;
  let globalProgressDismissed = false;

  btnCloseGlobalProgress?.addEventListener("click", () => {
    if (globalProgressHideTimer) {
      clearTimeout(globalProgressHideTimer);
      globalProgressHideTimer = null;
    }
    globalProgressDismissed = true;
    globalJobsExpanded = false;
    if (globalJobsDetail) globalJobsDetail.style.display = "none";
    if (globalProgressWrap) globalProgressWrap.style.display = "none";
  });

  function renderGlobalJobsDetail(jobs) {
    if (!globalJobsDetail || !btnToggleGlobalJobs) return;
    if (!Array.isArray(jobs) || jobs.length === 0) {
      btnToggleGlobalJobs.style.display = "none";
      globalJobsDetail.style.display = "none";
      globalJobsDetail.innerHTML = "";
      return;
    }
    const runningCount = jobs.filter((j) => j.isRunning).length;
    btnToggleGlobalJobs.style.display = "inline-block";
    btnToggleGlobalJobs.textContent = `${globalJobsExpanded ? "▴" : "▾"} 明细 (${runningCount > 0 ? runningCount : jobs.length})`;
    if (!globalJobsExpanded) {
      globalJobsDetail.style.display = "none";
      return;
    }
    globalJobsDetail.style.display = "flex";
    globalJobsDetail.innerHTML = jobs.map((j) => {
      const pct = Math.max(0, Math.min(100, Number(j.percentage) || 0));
      const rowCls = j.status === "error" ? "is-error" : (j.status === "done" && !j.isRunning ? "is-done" : "");
      const stopBtn = j.isRunning && j.id === "pipeline"
        ? `<button type="button" class="btn-xs btn-outline danger-text btn-stop-global-job" data-job-id="${escapeHtml(j.id)}" style="padding:0 5px;height:18px;font-size:10px;">⏹</button>`
        : "";
      return `
        <div class="global-job-row ${rowCls}">
          <span class="global-job-badge">${escapeHtml(j.label || j.id)}</span>
          <span class="global-job-stage" title="${escapeHtml(j.stage || "")}">${escapeHtml(j.stage || "")}</span>
          <div class="global-job-mini-track"><div class="global-job-mini-bar" style="width:${pct}%"></div></div>
          <span class="global-job-pct">${pct}%</span>
          ${stopBtn}
        </div>
      `;
    }).join("");
    globalJobsDetail.querySelectorAll(".btn-stop-global-job").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.jobId === "pipeline") handleStopPipelineClick();
      });
    });
  }

  btnToggleGlobalJobs?.addEventListener("click", () => {
    globalJobsExpanded = !globalJobsExpanded;
    renderGlobalJobsDetail(lastGlobalJobs);
  });

  function syncProgressUI(stage, percentage, isRunning, activeJobs = null) {
    const pct = Math.max(0, Math.min(100, Number(percentage) || 0));
    const stageText = String(stage || "准备就绪");
    if (progressWrap) progressWrap.style.display = "block";
    if (progressStage) progressStage.textContent = stageText;
    if (progressPct) progressPct.textContent = `${pct}%`;
    if (progressBar) progressBar.style.width = `${pct}%`;

    const jobs = Array.isArray(activeJobs) && activeJobs.length > 0
      ? activeJobs
      : [{ id: "pipeline", label: "主发博", stage: stageText, percentage: pct, isRunning: !!isRunning, status: isRunning ? "running" : (pct >= 100 ? "done" : "idle") }];
    lastGlobalJobs = jobs;
    const runningJobs = jobs.filter((j) => j.isRunning);
    const hasError = jobs.some((j) => j.status === "error");
    const anyRunning = runningJobs.length > 0 || !!isRunning;

    let summaryStage = stageText;
    let summaryPct = pct;
    if (runningJobs.length >= 2) {
      summaryPct = Math.round(runningJobs.reduce((sum, j) => sum + (Number(j.percentage) || 0), 0) / runningJobs.length);
      summaryStage = `🚀 运行中 (${runningJobs.length} 项任务) · ${runningJobs.map((j) => `${j.label} ${Math.round(Number(j.percentage) || 0)}%`).join(" | ")}`;
    } else if (runningJobs.length === 1) {
      summaryPct = Math.round(Number(runningJobs[0].percentage) || pct);
      summaryStage = `🚀 [${runningJobs[0].label}] ${runningJobs[0].stage || stageText}`;
    } else if (hasError) {
      summaryStage = `⚠️ ${jobs.find((j) => j.status === "error")?.stage || stageText}`;
    } else if (summaryPct >= 100) {
      summaryStage = `✅ ${stageText}`;
    }

    if (globalProgressStage) globalProgressStage.textContent = summaryStage;
    if (globalProgressPct) globalProgressPct.textContent = `${summaryPct}%`;
    if (globalProgressBar) globalProgressBar.style.width = `${summaryPct}%`;
    if (globalProgressWrap) {
      if (globalProgressHideTimer) {
        clearTimeout(globalProgressHideTimer);
        globalProgressHideTimer = null;
      }
      globalProgressWrap.classList?.toggle("is-running", anyRunning);
      globalProgressWrap.classList?.toggle("has-error", !anyRunning && hasError);
      globalProgressWrap.classList?.toggle("is-done", !anyRunning && !hasError && summaryPct >= 100);
      if (btnCloseGlobalProgress) {
        btnCloseGlobalProgress.style.display = !anyRunning && (hasError || summaryPct >= 100) ? "inline-block" : "none";
      }
      if (anyRunning) {
        globalProgressDismissed = false;
        globalProgressWrap.style.display = "block";
      } else if (hasError) {
        if (!globalProgressDismissed) globalProgressWrap.style.display = "block";
      } else if (summaryPct >= 100) {
        if (!globalProgressDismissed) {
          globalProgressWrap.style.display = "block";
          globalProgressHideTimer = setTimeout(() => {
            if (globalProgressWrap) globalProgressWrap.style.display = "none";
            globalJobsExpanded = false;
            if (globalJobsDetail) globalJobsDetail.style.display = "none";
            globalProgressHideTimer = null;
          }, 4000);
        }
      } else {
        globalProgressWrap.style.display = "none";
      }
    }
    renderGlobalJobsDetail(jobs);
  }

  // 定时面板控件
  const schedModeRadios = document.querySelectorAll('input[name="schedMode"]');
  const parserSchedModeRadios = document.querySelectorAll('input[name="parserSchedMode"]');
  const customTimePickerWrap = document.getElementById("customTimePickerWrap");
  const customScheduleTime = document.getElementById("customScheduleTime");
  const btnTogglePauseSched = document.getElementById("btnTogglePauseSched");
  const schedPausedBanner = document.getElementById("schedPausedBanner");
  const btnResumeSchedQuick = document.getElementById("btnResumeSchedQuick");
  const btnRefreshSched = document.getElementById("btnRefreshSched");
  const btnClearDoneSched = document.getElementById("btnClearDoneSched");
  const btnClearAllSched = document.getElementById("btnClearAllSched");
  const schedListContainer = document.getElementById("schedListContainer");
  const schedQueueCount = document.getElementById("schedQueueCount");
  const schedFilterChips = document.querySelectorAll("#schedFilterChips .filter-chip, #schedFilterChips .sched-filter-chip");
  const schedDocFilter = document.getElementById("schedDocFilter");
  const btnOpenSchedDoc = document.getElementById("btnOpenSchedDoc");
  const btnClearSchedDoc = document.getElementById("btnClearSchedDoc");
  const schedSearchInput = document.getElementById("schedSearchInput");
  const schedSelectAllCb = document.getElementById("schedSelectAllCb");
  const btnSchedInvertSelect = document.getElementById("btnSchedInvertSelect");
  const schedSelectedCount = document.getElementById("schedSelectedCount");
  const schedBatchActions = document.getElementById("schedBatchActions");
  const btnBatchDelay15 = document.getElementById("btnBatchDelay15");
  const btnBatchDelay30 = document.getElementById("btnBatchDelay30");
  const btnBatchFireSched = document.getElementById("btnBatchFireSched");
  const batchFireCount = document.getElementById("batchFireCount");
  const btnBatchDeleteSched = document.getElementById("btnBatchDeleteSched");
  const batchDelCount = document.getElementById("batchDelCount");

  // 入队确认弹窗控件
  const enqueueScheduleModal = document.getElementById("enqueueScheduleModal");
  const btnEnqueueModalClose = document.getElementById("btnEnqueueModalClose");
  const btnEnqueueCancel = document.getElementById("btnEnqueueCancel");
  const btnEnqueueConfirm = document.getElementById("btnEnqueueConfirm");
  const enqueueTaskCount = document.getElementById("enqueueTaskCount");
  const enqueueModeRadiosSync = document.getElementById("enqueueModeRadiosSync");
  const enqueueModeRadiosParser = document.getElementById("enqueueModeRadiosParser");
  const customStaggerToggle = document.getElementById("customStaggerToggle");
  const customStaggerMinutes = document.getElementById("customStaggerMinutes");

  // 账本面板控件
  const ledgerListContainer = document.getElementById("ledgerListContainer");
  const ledgerCountBadge = document.getElementById("ledgerCountBadge");
  const ledgerFilterChips = document.querySelectorAll("#ledgerFilterChips .filter-chip");
  const ledgerSearchInput = document.getElementById("ledgerSearchInput");
  const ledgerDocFilter = document.getElementById("ledgerDocFilter");
  const ledgerAccountFilter = document.getElementById("ledgerAccountFilter");
  const ledgerGroupMode = document.getElementById("ledgerGroupMode");
  const collapsedLedgerGroups = new Set();
  const btnCopyLedgerLinks = document.getElementById("btnCopyLedgerLinks");
  const btnExportLedgerCsv = document.getElementById("btnExportLedgerCsv");
  const btnClearLedger = document.getElementById("btnClearLedger");
  const btnClearPendingLedger = document.getElementById("btnClearPendingLedger");
  const btnClearPublishClaims = document.getElementById("btnClearPublishClaims");

  // 任务解析控件
  const taskParserInput = document.getElementById("taskParserInput");
  const parserImagesDropzone = document.getElementById("parserImagesDropzone");
  const parserSharedFileInput = document.getElementById("parserSharedFileInput");
  const parserTaskFileInput = document.getElementById("parserTaskFileInput");
  const btnParserPickImages = document.getElementById("btnParserPickImages");
  const parserImagesHint = document.getElementById("parserImagesHint");
  const btnParserApplySharedImages = document.getElementById("btnParserApplySharedImages");
  const btnParserClearSharedImages = document.getElementById("btnParserClearSharedImages");
  const parserSharedThumbsList = document.getElementById("parserSharedThumbsList");
  const btnToggleParserInput = document.getElementById("btnToggleParserInput");
  const taskParserStripKeywords = document.getElementById("taskParserStripKeywords");
  const taskParserPollToggle = document.getElementById("taskParserPollQuickToggle") || document.getElementById("taskParserPollToggle");
  const parserCountBadge = document.getElementById("parserCountBadge");
  const btnPasteParser = document.getElementById("btnPasteParser");
  const btnParseTasks = document.getElementById("btnParseTasks");
  const btnClearParser = document.getElementById("btnClearParser");
  const parsedTasksPreviewContainer = document.getElementById("parsedTasksPreviewContainer");
  const btnParserToSchedule = document.getElementById("btnParserToSchedule");
  const btnParserRunNow = document.getElementById("btnParserRunNow");
  const parserAllowDuplicateOnceToggle = document.getElementById("parserAllowDuplicateOnceToggle");

  // 支持的发布账号管理控件
  const supportedAccountsListContainer = document.getElementById("supportedAccountsListContainer");
  const supportedAccountsCountBadge = document.getElementById("supportedAccountsCountBadge");
  const newSupportedAccountInput = document.getElementById("newSupportedAccountInput");
  const btnAddSupportedAccount = document.getElementById("btnAddSupportedAccount");
  const btnResetDefaultAccounts = document.getElementById("btnResetDefaultAccounts");
  const disabledAccountsWrap = document.getElementById("disabledAccountsWrap");

  // 账号别名控件
  const aliasListContainer = document.getElementById("aliasListContainer");
  const aliasCountBadge = document.getElementById("aliasCountBadge");
  const btnAddAliasRow = document.getElementById("btnAddAliasRow");
  const btnResetDefaultAliases = document.getElementById("btnResetDefaultAliases");
  const quickAliasChips = document.getElementById("quickAliasChips");

  // 编辑弹窗控件
  const scheduleEditModal = document.getElementById("scheduleEditModal");
  const btnEditModalClose = document.getElementById("btnEditModalClose");
  const btnEditModalCancel = document.getElementById("btnEditModalCancel");
  const btnEditModalSave = document.getElementById("btnEditModalSave");
  const btnEditModalFireNow = document.getElementById("btnEditModalFireNow");
  const editModalTaskId = document.getElementById("editModalTaskId");
  const editModalAccount = document.getElementById("editModalAccount");
  const editModalDateTime = document.getElementById("editModalDateTime");
  const editModalContent = document.getElementById("editModalContent");
  const editModalCharCount = document.getElementById("editModalCharCount");
  const editModalImagesGroup = document.getElementById("editModalImagesGroup");
  const editModalImagesLabel = document.getElementById("editModalImagesLabel");
  const btnEditModalAddImages = document.getElementById("btnEditModalAddImages");
  const editModalImageFileInput = document.getElementById("editModalImageFileInput");
  const editModalImagesList = document.getElementById("editModalImagesList");
  const editModalPollTitle = document.getElementById("editModalPollTitle");
  const editModalPollOpt1 = document.getElementById("editModalPollOpt1");
  const editModalPollOpt2 = document.getElementById("editModalPollOpt2");
  const editModalPollOpt3 = document.getElementById("editModalPollOpt3");
  const editModalPollOpt4 = document.getElementById("editModalPollOpt4");
  const imagePreviewModal = document.getElementById("imagePreviewModal");
  const imagePreviewImg = document.getElementById("imagePreviewImg");
  const imagePreviewCounter = document.getElementById("imagePreviewCounter");
  const imagePreviewCaption = document.getElementById("imagePreviewCaption");
  const btnImagePreviewClose = document.getElementById("btnImagePreviewClose");
  const btnImagePreviewPrev = document.getElementById("btnImagePreviewPrev");
  const btnImagePreviewNext = document.getElementById("btnImagePreviewNext");

  // 状态变量
  let docSlots = [];
  let scannedTasks = [];
  const taskSelectionOverrides = new Map();
  let cachedScheduledTasks = [];
  let cachedPlatformAccounts = [];
  let customAccounts = [];
  let disabledAccounts = [];
  let currentSchedFilter = "pending";
  let currentSchedDoc = "all";
  let currentTaskDocFilter = "all";
  let currentTaskTeamFilter = "all";
  let currentLedgerFilter = "all";

  // 快捷发博面板控件与状态（前置声明，避免初始化 storage 回调同步执行时触发 TDZ）
  const qpSelectedCountBadge = document.getElementById("qpSelectedCountBadge");
  const btnQpToggleAccts = document.getElementById("btnQpToggleAccts");
  const btnQpSelectAll = document.getElementById("btnQpSelectAll");
  const btnQpDeselectAll = document.getElementById("btnQpDeselectAll");
  const qpAccountSearch = document.getElementById("qpAccountSearch");
  const btnQpSavePreset = document.getElementById("btnQpSavePreset");
  const qpPresetsBar = document.getElementById("qpPresetsBar");
  const qpAutoRelayEnabled = document.getElementById("qpAutoRelayEnabled");
  const qpAutoRelayPreset = document.getElementById("qpAutoRelayPreset");
  const qpAutoRelayMode = document.getElementById("qpAutoRelayMode");
  const qpAutoRelayDelayWrap = document.getElementById("qpAutoRelayDelayWrap");
  const qpAutoRelayDelaySec = document.getElementById("qpAutoRelayDelaySec");
  const qpAutoRelayTimeWindowEnabled = document.getElementById("qpAutoRelayTimeWindowEnabled");
  const qpAutoRelayStartTime = document.getElementById("qpAutoRelayStartTime");
  const qpAutoRelayEndTime = document.getElementById("qpAutoRelayEndTime");
  const qpAutoRelaySummary = document.getElementById("qpAutoRelaySummary");
  const qpAutoRelayDrawer = document.getElementById("qpAutoRelayDrawer");
  const btnToggleQpAutoRelayDrawer = document.getElementById("btnToggleQpAutoRelayDrawer");
  const qpAccountGrid = document.getElementById("qpAccountGrid");
  const qpCharCount = document.getElementById("qpCharCount");
  const btnQpPasteClipboard = document.getElementById("btnQpPasteClipboard");
  const qpExtractedTopicsWrap = document.getElementById("qpExtractedTopicsWrap");
  const qpTopicClosureToggle = document.getElementById("qpTopicClosureToggle");
  const qpComfyToggle = document.getElementById("qpComfyToggle");
  const qpComfyHint = document.getElementById("qpComfyHint");
  const qpHighlightWrap = document.getElementById("qpHighlightWrap");
  const qpContentHighlight = document.getElementById("qpContentHighlight");
  const btnQpClear = document.getElementById("btnQpClear");
  const btnQpToggleRepost = document.getElementById("btnQpToggleRepost");
  const qpRepostRow = document.getElementById("qpRepostRow");
  const qpRepostUrl = document.getElementById("qpRepostUrl");
  const qpCommentOriginal = document.getElementById("qpCommentOriginal");
  const qpContentInput = document.getElementById("qpContentInput");
  const qpTopicWarnBanner = document.getElementById("qpTopicWarnBanner");
  const qpDispatchHintBanner = document.getElementById("qpDispatchHintBanner");
  const qpDispatchHintText = document.getElementById("qpDispatchHintText");
  const btnQpSendToParser = document.getElementById("btnQpSendToParser");
  const qpImagesDropzone = document.getElementById("qpImagesDropzone");
  const qpImageFileInput = document.getElementById("qpImageFileInput");
  const btnQpPickImages = document.getElementById("btnQpPickImages");
  const qpImagesHint = document.getElementById("qpImagesHint");
  const btnQpClearImages = document.getElementById("btnQpClearImages");
  const qpThumbsList = document.getElementById("qpThumbsList");
  const qpAllowDuplicateOnceToggle = document.getElementById("qpAllowDuplicateOnceToggle");
  const qpDraftHint = document.getElementById("qpDraftHint");
  const qpScheduleBox = document.getElementById("qpScheduleBox");
  const qpScheduleDateTime = document.getElementById("qpScheduleDateTime");
  const qpScheduleScatterToggle = document.getElementById("qpScheduleScatterToggle");
  const btnQpConfirmSchedule = document.getElementById("btnQpConfirmSchedule");
  const btnQpToggleSchedule = document.getElementById("btnQpToggleSchedule");
  const btnQpScatterSend = document.getElementById("btnQpScatterSend");
  const btnQpSendNow = document.getElementById("btnQpSendNow");

  let quickPostLoaded = false;
  let quickPostLoadPromise = null;
  let qpSelectedAccounts = new Set();
  let qpAccountPresets = [];
  let qpAutoRelayConfig = {
    enabled: false,
    sourceAccount: "新浪热点",
    presetId: "",
    mode: "countdown",
    delaySec: 8,
    timeWindowEnabled: false,
    startTime: "08:00",
    endTime: "23:00",
  };
  let qpImages = [];
  let qpImageGen = 0;
  let qpTopicStateMap = {};
  let qpComfyManualOverride = null;
  let lastQpBridgeImport = { key: "", at: 0 };
  const docTeamFilterInput = document.getElementById("docTeamFilterInput");
  const docTeamFilterRow = document.getElementById("docTeamFilterRow");
  const btnToggleTeamFilter = document.getElementById("btnToggleTeamFilter");
  const syncTeamFilterVisibility = (forceShow = false) => {
    const hasVal = Boolean(String(docTeamFilterInput?.value || "").trim());
    if (btnToggleTeamFilter) {
      btnToggleTeamFilter.classList?.toggle("is-active", hasVal);
      btnToggleTeamFilter.textContent = hasVal ? "分组过滤 · 已设" : "分组过滤";
    }
    if (docTeamFilterRow && (forceShow || hasVal)) {
      docTeamFilterRow.style.display = "flex";
    }
  };
  btnToggleTeamFilter?.addEventListener("click", () => {
    if (!docTeamFilterRow) return;
    const isHidden = docTeamFilterRow.style.display === "none";
    docTeamFilterRow.style.display = isHidden ? "flex" : "none";
    if (isHidden) docTeamFilterInput?.focus?.();
  });
  docTeamFilterInput?.addEventListener("input", () => {
    syncTeamFilterVisibility(true);
  });
  const taskTeamFilterChips = document.getElementById("taskTeamFilterChips");
  let selectedSchedIds = new Set();
  let pendingEnqueueSource = "sync";
  let pipelineRunning = false;
  const LOCAL_IMG_URI_PREFIX = "localimg://";
  const LOCAL_IMG_STORAGE_PREFIX = "localImgAsset:";
  const LOCAL_IMG_INDEX_KEY = "__localImgAssetIndex__";
  const MAX_WEIBO_IMAGES = 9;
  let parsedTaskGroups = [];
  let parserSharedImages = [];
  const previewImageCache = new Map();
  const MAX_PREVIEW_IMAGE_CACHE = 40;
  function setPreviewImageCache(key, dataUrl) {
    if (!key || !dataUrl) return;
    if (previewImageCache.has(key)) previewImageCache.delete(key);
    previewImageCache.set(key, dataUrl);
    while (previewImageCache.size > MAX_PREVIEW_IMAGE_CACHE) {
      const oldestKey = previewImageCache.keys().next().value;
      previewImageCache.delete(oldestKey);
    }
  }
  const localImageMetaCache = new Map();
  let localImageStorageQueue = Promise.resolve();
  let parserImageGen = 0;
  let pendingParserTaskImageIdx = -1;
  let editModalImages = [];
  let editModalImagesEditable = false;
  let previewState = { urls: [], index: 0, docUrl: "" };

  function updatePipelineControls(isRunning) {
    pipelineRunning = isRunning;
    // 方案 A 支持自动排队：运行期间不再锁死发布/扫描/加定时入口，仅控制停止按钮可见性
    btnStart.disabled = false;
    btnStop.disabled = !isRunning;
    btnStop.style.display = isRunning ? "" : "none";
    if (!isRunning) {
      btnStop.textContent = "停止";
    }
    if (btnGlobalStop) {
      btnGlobalStop.style.display = isRunning ? "inline-flex" : "none";
      btnGlobalStop.disabled = !isRunning;
      if (!isRunning) btnGlobalStop.textContent = "⏹ 停止任务";
    }
    btnScanTasks.disabled = false;
    if (btnParserRunNow) btnParserRunNow.disabled = parsedTaskGroups.length === 0;
    if (btnParserToSchedule) btnParserToSchedule.disabled = parsedTaskGroups.length === 0;
  }

  async function refreshPipelineControls() {
    try {
      const resp = await chrome.runtime.sendMessage({ action: "GET_PIPELINE_STATUS" });
      if (!resp?.ok || !resp.state) throw new Error(resp?.error || "未收到运行状态");
      updatePipelineControls(!!resp.state.isRunning);
    } catch (err) {
      appendLog(`刷新流水线状态失败: ${err.message}`, "error");
    }
  }

  // ── 5. 多文档卡槽初始化与渲染 ──
  const defaultSlots = [
    { id: "slot_1", name: "文档 1 (主表)", url: "", linkCol: "H" },
    { id: "slot_2", name: "文档 2 (副表)", url: "", linkCol: "H" },
  ];

  let cachedDocLinkColsMap = {};
  function renderScanWriteColBanner(docLinkCols) {
    cachedDocLinkColsMap = (docLinkCols && typeof docLinkCols === "object") ? docLinkCols : {};
    if (!scanWriteColBanner) return;
    const entries = Object.values(docLinkCols || {}).filter((item) => item && item.col);
    if (!entries.length) {
      scanWriteColBanner.style.display = "none";
      scanWriteColBanner.classList.remove("has-warning");
      scanWriteColBanner.innerHTML = "";
      return;
    }
    const hasWarn = entries.some((item) => item.warning);
    scanWriteColBanner.classList.toggle("has-warning", hasWarn);
    const pills = entries.map((item) => {
      const prefix = entries.length > 1 && item.docName ? `${escapeHtml(item.docName)}：` : "";
      const src = item.source ? `（${escapeHtml(item.source)}）` : "";
      const warn = item.warning ? ` · ⚠ ${escapeHtml(item.warning)}` : "";
      return `<span class="scan-write-col-pill">${prefix}写回列 ${escapeHtml(item.col)} 列${src}</span>${warn ? `<span class="scan-write-col-warn">${warn}</span>` : ""}`;
    });
    scanWriteColBanner.innerHTML = `<span>📌 当前回写列：</span>${pills.join("")}`;
    scanWriteColBanner.style.display = "flex";
  }

  const applyScheduleBadgeAndSweep = (schedArr, schedPausedFlag) => {
    cachedScheduledTasks = Array.isArray(schedArr) ? schedArr : [];
    scheduleBadgeLoaded = true;
    if (!isBrowserPaint || activeTabName === "schedule") {
      scheduleDirty = false;
      refreshScheduleQueue({ scheduledTasks: cachedScheduledTasks, schedulePaused: schedPausedFlag });
      return;
    }
    scheduleDirty = true;
    preloadedScheduleData = { scheduledTasks: cachedScheduledTasks, schedulePaused: schedPausedFlag };
    const pendingCnt = cachedScheduledTasks.filter((t) => t.status === "pending" || t.status === "firing").length;
    const recentAbnormalTasks = cachedScheduledTasks.filter(
      (t) =>
        (t.status === "error" ||
          t.needsManualWrite ||
          t.writebackStatus === "failed" ||
          (t.status === "done" && (t.missingReceiptCount > 0 || t.writebackFailedCount > 0))) &&
        isWithinNavErrorWindow(t.executedAt || t.updatedAt || t.fireAtTimestamp || t.createdAt)
    );
    const latestSchedErrTs = recentAbnormalTasks.reduce(
      (mx, t) => Math.max(mx, Number(t.executedAt || t.updatedAt || t.fireAtTimestamp || t.createdAt || 0)),
      0
    );
    updateNavBadge(schedBadge, pendingCnt, recentAbnormalTasks.length, { asString: false, latestErrorTs: latestSchedErrTs });
    if (activeTabName === "sync" && scannedTasks.length > 0) {
      renderTaskList(scannedTasks);
    }
    if (!schedPausedFlag && cachedScheduledTasks.some((t) => t.status === "firing" || (t.status === "pending" && Number(t.fireAtTimestamp || 0) <= Date.now() + 2000))) {
      try {
        chrome.runtime.sendMessage({ action: "SWEEP_DUE_SCHEDULES" }, () => {
          if (chrome.runtime.lastError) {}
        });
      } catch (_) {}
    }
  };

  const applyScannedCacheData = (stored, forceRender = false) => {
    scannedCacheLoaded = true;
    if (scannedTasks.length > 0) return;
    if (!Array.isArray(stored.cachedScannedTasks) || stored.cachedScannedTasks.length === 0) return;
    const cacheAgeMs = stored.cachedScannedAt ? Date.now() - Number(stored.cachedScannedAt) : 0;
    if (stored.cachedScannedAt && cacheAgeMs >= 24 * 60 * 60 * 1000) {
      chrome.storage.local.set({ cachedScannedTasks: [], cachedScannedAt: 0 });
      return;
    }
    scannedTasks = stored.cachedScannedTasks.map(enrichScannedTaskPoll);
    renderScanWriteColBanner(stored.cachedDocLinkCols || {});
    if (forceRender || !isBrowserPaint || activeTabName === "sync") {
      syncTasksDirty = false;
      renderTaskList(scannedTasks);
    } else {
      syncTasksDirty = true;
    }
    if (taskCountBadge && stored.cachedScannedAt) {
      const cacheTime = new Date(stored.cachedScannedAt).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
      taskCountBadge.textContent = `共 ${scannedTasks.length} 条 (缓存 ${cacheTime})`;
      taskCountBadge.title = "来自上次扫描缓存，若云文档已更新请点击【重新扫描全部文档】";
    }
  };

  const applyParsedDraftData = (stored, forceRender = false) => {
    parsedDraftLoaded = true;
    const parsedDraftAgeMs = stored.cachedParsedAt ? Date.now() - Number(stored.cachedParsedAt) : 0;
    const isParsedDraftExpired = Boolean(stored.cachedParsedAt && parsedDraftAgeMs >= 7 * 24 * 60 * 60 * 1000);
    if (isParsedDraftExpired) {
      clearParsedTasksDraftStorage();
      return;
    }
    if (taskParserInput && typeof stored.cachedParsedInput === "string" && stored.cachedParsedInput && !taskParserInput.value) {
      taskParserInput.value = stored.cachedParsedInput;
    }
    if (Array.isArray(stored.cachedParsedSharedImages) && stored.cachedParsedSharedImages.length > 0 && parserSharedImages.length === 0) {
      parserSharedImages = sanitizeParsedSharedImagesForStorage(stored.cachedParsedSharedImages);
      hydrateLocalImagePreviews(parserSharedImages.map((it) => it.url)).then(() => {
        patchHydratedImagesInContainer(parserSharedThumbsList);
      }).catch(() => {});
      if (forceRender || !isBrowserPaint || activeTabName === "parser") {
        renderParserSharedImages();
      } else {
        parserDirty = true;
      }
    }
    if (Array.isArray(stored.cachedParsedTasks) && stored.cachedParsedTasks.length > 0 && parsedTaskGroups.length === 0) {
      parsedTaskGroups = sanitizeParsedTasksForStorage(stored.cachedParsedTasks);
      const taskImgUrls = parsedTaskGroups.flatMap((t) => (Array.isArray(t.imgUrls) ? t.imgUrls : []));
      if (taskImgUrls.some((u) => isLocalImgUrl(u))) {
        hydrateLocalImagePreviews(taskImgUrls).then(() => {
          patchHydratedImagesInContainer(parsedTasksPreviewContainer);
        }).catch(() => {});
      }
      if (forceRender || !isBrowserPaint || activeTabName === "parser") {
        parserDirty = false;
        renderParsedTasksPreview();
      } else {
        parserDirty = true;
        if (parserCountBadge) {
          parserCountBadge.textContent = `已解析 ${parsedTaskGroups.length} 条任务`;
        }
        if (btnParserToSchedule) btnParserToSchedule.disabled = parsedTaskGroups.length === 0;
        if (btnParserRunNow) btnParserRunNow.disabled = parsedTaskGroups.length === 0;
      }
      if (parsedTaskGroups.length > 0 && taskParserInput) {
        taskParserInput.style.display = "none";
        if (btnToggleParserInput) btnToggleParserInput.textContent = "展开原文";
      }
      if (parserCountBadge && stored.cachedParsedAt) {
        const draftTime = new Date(stored.cachedParsedAt).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
        parserCountBadge.title = `已自动保留上次未发布的解析内容 (${draftTime})`;
      }
    }
  };

  function ensureScannedCacheLoaded() {
    if (scannedCacheLoaded) return Promise.resolve();
    if (!scannedCacheLoadPromise) {
      scannedCacheLoadPromise = chrome.storage.local
        .get(["cachedScannedTasks", "cachedScannedAt", "cachedDocLinkCols"])
        .then((res) => applyScannedCacheData(res || {}, true))
        .catch(() => { scannedCacheLoaded = true; });
    }
    return scannedCacheLoadPromise;
  }

  function ensureParsedDraftLoaded() {
    if (parsedDraftLoaded) return Promise.resolve();
    if (!parsedDraftLoadPromise) {
      parsedDraftLoadPromise = chrome.storage.local
        .get(["cachedParsedTasks", "cachedParsedSharedImages", "cachedParsedInput", "cachedParsedAt"])
        .then((res) => applyParsedDraftData(res || {}, true))
        .catch(() => { parsedDraftLoaded = true; });
    }
    return parsedDraftLoadPromise;
  }

  let initialSchedulePausedFlag = false;
  function ensureScheduleBadgeLoaded() {
    if (scheduleBadgeLoaded) return Promise.resolve();
    if (!scheduleBadgeLoadPromise) {
      scheduleBadgeLoadPromise = chrome.storage.local
        .get(["scheduledTasks", "schedulePaused"])
        .then((res) => {
          if (scheduleBadgeLoaded) return;
          const arr = Array.isArray(res?.scheduledTasks) ? res.scheduledTasks : [];
          const paused = typeof res?.schedulePaused === "boolean" ? res.schedulePaused : initialSchedulePausedFlag;
          applyScheduleBadgeAndSweep(arr, paused);
        })
        .catch(() => { scheduleBadgeLoaded = true; });
    }
    return scheduleBadgeLoadPromise;
  }

  const LIGHT_INIT_KEYS = [
    "docPresets", "docUrl", "linkCol", "dryRun", "silentMode", "allowDuplicateBypass",
    "schedulePaused", "stripKeywords", "lastActivePopupTab", "docTeamFilter",
    "cachedPlatformAccounts", "customAccounts", "disabledAccounts", "docSlotsCollapsed",
    "navCustomConfig",
  ];
  const FULL_INIT_KEYS = [
    ...LIGHT_INIT_KEYS,
    "cachedScannedTasks", "cachedScannedAt", "cachedDocLinkCols",
    "scheduledTasks",
    "cachedParsedTasks", "cachedParsedSharedImages", "cachedParsedInput", "cachedParsedAt",
    "quickPostDraft", "quickPostAccountPresets", "quickPostTopicClosure",
  ];

  chrome.storage.local.get(isBrowserPaint ? LIGHT_INIT_KEYS : FULL_INIT_KEYS, (stored) => {
    if (Array.isArray(stored.cachedPlatformAccounts)) {
      cachedPlatformAccounts = stored.cachedPlatformAccounts.filter((n) => isValidCachedPlatformAccount(n));
    }
    if (Array.isArray(stored.customAccounts)) {
      customAccounts = Array.from(new Set(stored.customAccounts.map((n) => String(n || "").trim()).filter(Boolean)));
    }
    if (Array.isArray(stored.disabledAccounts)) {
      disabledAccounts = Array.from(new Set(stored.disabledAccounts.map((n) => String(n || "").trim()).filter(Boolean)));
    }
    if (docTeamFilterInput && typeof stored.docTeamFilter === "string") {
      docTeamFilterInput.value = stored.docTeamFilter;
      syncTeamFilterVisibility();
    }

    if (stored.navCustomConfig) {
      applyNavCustomConfig(stored.navCustomConfig, { persist: false, syncGlass: false });
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("wb_nav_custom_config", JSON.stringify(navCustomConfig));
        }
      } catch (_) {}
    } else {
      renderNavCustomizeList();
    }

    const savedTab = stored.lastActivePopupTab;
    const visibleMainTabs = getVisibleMainTabs();
    const defaultMainTab = visibleMainTabs.includes(activeTabName) ? activeTabName : visibleMainTabs[0];
    const initialTab = !savedTab
      ? defaultMainTab
      : tabOrder.includes(savedTab) && (!mainTabNames.has(savedTab) || !isMainTabHidden(savedTab))
        ? savedTab
        : visibleMainTabs[0];
    if (!isBrowserPaint || initialTab === "settings") {
      renderSupportedAccountsList();
    }
    if (Array.isArray(stored.docPresets) && stored.docPresets.length > 0) {
      docSlots = stored.docPresets.map((s) => ({
        ...s,
        linkCol: (!s.manualLinkCol && (!s.linkCol || s.linkCol === "E")) ? "H" : s.linkCol,
      }));
    } else if (stored.docUrl) {
      docSlots = [
        { id: "slot_1", name: "文档 1 (主表)", url: stored.docUrl, linkCol: stored.linkCol || "H" },
        { id: "slot_2", name: "文档 2 (副表)", url: "", linkCol: "H" },
      ];
    } else {
      docSlots = defaultSlots;
    }

    dryRunToggle.checked = stored.dryRun === true;

    if (silentModeToggle) {
      silentModeToggle.checked = stored.silentMode !== false; // 默认开启静默无感发博
    }
    if (allowDuplicateBypassToggle) {
      allowDuplicateBypassToggle.checked = stored.allowDuplicateBypass === true;
    }

    if (!isBrowserPaint || initialTab === "sync") {
      syncSlotsDirty = false;
      renderDocSlots();
    } else {
      syncSlotsDirty = true;
      if (docSlotsCount) docSlotsCount.textContent = `${docSlots.length} 个卡槽`;
    }
    if (docSlotsContainer && btnToggleDocSlots) {
      const applyDocSlotsCollapsed = (collapsed) => {
        docSlotsContainer.style.display = collapsed ? "none" : "flex";
        btnToggleDocSlots.textContent = collapsed ? "展开" : "收起";
      };
      applyDocSlotsCollapsed(!!stored.docSlotsCollapsed);
      btnToggleDocSlots.addEventListener("click", () => {
        const nextCollapsed = docSlotsContainer.style.display !== "none";
        applyDocSlotsCollapsed(nextCollapsed);
        chrome.storage.local.set({ docSlotsCollapsed: nextCollapsed });
      });
    }
    initialSchedulePausedFlag = !!stored.schedulePaused;
    updateDryRunUI(dryRunToggle.checked);
    updateSchedulePauseUI(initialSchedulePausedFlag);

    if (taskParserStripKeywords && stored.stripKeywords) {
      taskParserStripKeywords.value = stored.stripKeywords;
    }

    if (isBrowserPaint) {
      document.documentElement?.removeAttribute?.("data-boot-tab");
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("wb_last_tab", initialTab);
        }
      } catch (_) {}
      if (tabSwitchSeq === 0 && initialTab !== activeTabName) {
        switchTab(initialTab, false);
      } else {
        const currentActive = document.querySelector(".nav-tab.active");
        if (currentActive) syncNavIndicator(currentActive, true);
        if (initialTab === "quickPost") {
          ensureQuickPostLoaded();
        } else if (initialTab === "parser") {
          ensureParsedDraftLoaded();
        } else if (initialTab === "sync") {
          ensureScannedCacheLoaded();
          ensureScheduleBadgeLoaded();
        }
      }
      if (!scheduleBadgeLoaded) {
        setTimeout(() => {
          if (!scheduleBadgeLoaded) ensureScheduleBadgeLoaded();
        }, 120);
      }
    } else {
      document.documentElement?.removeAttribute?.("data-boot-tab");
      applyScheduleBadgeAndSweep(Array.isArray(stored.scheduledTasks) ? stored.scheduledTasks : [], initialSchedulePausedFlag);
      applyScannedCacheData(stored, initialTab === "sync");
      applyParsedDraftData(stored, initialTab === "parser");
      applyQuickPostData(stored);
      if (tabSwitchSeq === 0 && initialTab !== activeTabName) {
        switchTab(initialTab, false);
      }
    }
  });

  // 恢复正在执行的任务进度与日志（浏览器模式下放到首帧稳定后再唤醒后台拉取，避免首次开窗卡顿）
  const restorePipelineStatus = () => {
    try {
      chrome.runtime.sendMessage({ action: "GET_PIPELINE_STATUS" }, (resp) => {
        if (chrome.runtime.lastError) return;
        if (resp && resp.ok && resp.state) {
          const { isRunning, stage, percentage, logs } = resp.state;
          const serverErrorLogs = Array.isArray(resp.errorLogs) ? resp.errorLogs : null;
          if (serverErrorLogs) {
            persistedErrorLogs = serverErrorLogs.slice(-500);
          }
          if (logs && logs.length > 0) {
            allRunLogs = logs.slice(-400);
            if (!serverErrorLogs) {
              persistedErrorLogs = allRunLogs.filter((item) => item && item.level === "error").slice(-500);
            }
            updateErrorLogBadge();
            renderLogsByFilter();
          } else {
            updateErrorLogBadge();
          }
          updatePipelineControls(!!isRunning);
          const recentJobs = Array.isArray(resp.activeJobs) ? resp.activeJobs : [];
          const hasRecentActivity = isRunning ||
            recentJobs.some((j) => j.isRunning || j.status === "error" || (j.updatedAt && Date.now() - j.updatedAt < 5000));
          if (hasRecentActivity) {
            syncProgressUI(stage, percentage, !!isRunning, recentJobs);
          }
        }
      });
    } catch (_) {}
  };
  if (isBrowserPaint) {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(restorePipelineStatus, 60)));
  } else {
    restorePipelineStatus();
  }

  function saveSlotsConfig() {
    chrome.storage.local.set({
      docPresets: docSlots,
      docUrl: docSlots[0] ? docSlots[0].url : "",
      linkCol: docSlots[0] ? docSlots[0].linkCol : "H",
      dryRun: dryRunToggle.checked,
      silentMode: silentModeToggle ? silentModeToggle.checked : true,
    });
    if (docSlotsCount) {
      docSlotsCount.textContent = `${docSlots.length} 个卡槽`;
    }
  }

  function parseSubSheetHint(url) {
    if (!url || typeof url !== "string") return "📌 默认首个工作表";
    const raw = url.trim();
    const tabMatch = raw.match(/[?&](?:tab|sub|sheet_id|gid)=([A-Za-z0-9_-]+)/i);
    if (tabMatch && tabMatch[1]) {
      return `抓取子表: ${tabMatch[1]}`;
    }
    const hashMatch = raw.match(/#([A-Za-z0-9_-]+)/);
    if (hashMatch && hashMatch[1] && !hashMatch[1].startsWith("/")) {
      return `🎯 子表锚点: ${hashMatch[1]}`;
    }
    return "📌 默认首个工作表";
  }

  function cleanCloudDocTitle(rawTitle) {
    const cleaned = String(rawTitle || "")
      .replace(/\s*[-–—|]\s*(?:腾讯在线文档|腾讯文档|钉钉文档|钉钉).*$/i, "")
      .trim();
    if (!cleaned || /^(?:腾讯在线文档|腾讯文档|钉钉文档|加载中\.{0,3}|无标题)$/i.test(cleaned)) {
      return "";
    }
    return cleaned;
  }

  function renderDocSlots() {
    docSlotsContainer.innerHTML = "";
    if (docSlotsCount) {
      docSlotsCount.textContent = `${docSlots.length} 个卡槽`;
    }

    docSlots.forEach((slot, index) => {
      const row = document.createElement("div");
      row.className = "doc-slot-row";
      row.dataset.id = slot.id;

      const slotBadgeClass = index === 0 ? "slot-1" : index === 1 ? "slot-2" : "slot-other";
      const defaultName = index === 0 ? "文档 1 (主表)" : index === 1 ? "文档 2 (副表)" : `文档 ${index + 1}`;
      const slotName = slot.name || defaultName;
      const posHint = parseSubSheetHint(slot.url);
      const canDelete = docSlots.length > 1;
      const getDocPlatformMeta = (u) => {
        const s = String(u || "").toLowerCase();
        if (s.includes("docs.qq.com")) return { cls: "is-qq", label: "腾", title: "腾讯文档" };
        if (s.includes("dingtalk.com") || s.includes("alidocs")) return { cls: "is-ding", label: "钉", title: "钉钉表格" };
        return { cls: "is-generic", label: "表", title: "在线表格" };
      };
      const platMeta = getDocPlatformMeta(slot.url);

      row.innerHTML = `
        <div class="doc-slot-top">
          <div class="doc-slot-badge-group">
            <span class="doc-platform-dot ${platMeta.cls}" title="${platMeta.title}" aria-hidden="true">${platMeta.label}</span>
            <input type="text" class="doc-slot-name-input ${slotBadgeClass}" maxlength="80" placeholder="${escapeHtml(defaultName)}" value="${escapeHtml(slotName)}" title="点击修改文档自定义名称">
            <span class="doc-slot-tag-pos" title="${escapeHtml(posHint)}">${escapeHtml(posHint)}</span>
          </div>
          <div class="doc-slot-quick-btns">
            <button type="button" class="btn-text-action btn-fill-curr" title="将浏览器当前激活标签页的云文档填入此卡槽">填入当前页</button>
            <button type="button" class="btn-text-action btn-scan-single" title="仅扫描此卡槽对应的文档">仅扫此表</button>
            ${canDelete ? `<button type="button" class="btn-text-action text-danger btn-del-slot" title="移除该文档卡槽">✕</button>` : ""}
          </div>
        </div>
        <div class="doc-slot-input-wrap">
          <div class="doc-slot-url-box">
            <input type="text" class="ui-input doc-slot-url-input" placeholder="输入或粘贴腾讯文档/钉钉表格链接 (含 tab=xxx 指定子表)..." value="${escapeHtml(slot.url || "")}">
            <button type="button" class="doc-slot-clear-btn btn-clear-slot-url" title="清空当前链接" aria-label="清空链接" style="${slot.url ? "" : "display:none;"}">✕</button>
          </div>
          <button type="button" class="btn-text-action btn-paste-slot-url" title="从剪贴板粘贴表格链接">粘贴</button>
        </div>
        <div class="doc-slot-subbar">
          <span class="doc-slot-tab-hint">💡 智能识别表头，表头空白时按兜底列回写</span>
          <label class="doc-slot-col-wrap" title="当表头未写“微博链接/回执”等名称时，默认回写到该列（如 H）">
            回写列<input type="text" class="doc-slot-col-input" maxlength="3" placeholder="H" value="${escapeHtml((slot.linkCol || "H").toUpperCase())}">
          </label>
        </div>
      `;

      // 绑定自定义文档名称输入框
      const nameInput = row.querySelector(".doc-slot-name-input");
      const syncScannedDocName = (nextName) => {
        let changed = false;
        scannedTasks.forEach((t) => {
          if (t.docId === slot.id && t.docName !== nextName) {
            t.docName = nextName;
            changed = true;
          }
        });
        if (changed) {
          persistScannedTasksCache();
          renderTaskList(scannedTasks);
        }
      };
      if (nameInput) {
        nameInput.addEventListener("input", (e) => {
          const val = e.target.value.trim();
          slot.name = val || defaultName;
          slot.manualName = !!val;
          saveSlotsConfig();
          syncScannedDocName(slot.name);
        });
        nameInput.addEventListener("blur", (e) => {
          const val = e.target.value.trim();
          const finalName = val || defaultName;
          slot.name = finalName;
          slot.manualName = !!val;
          e.target.value = finalName;
          saveSlotsConfig();
          syncScannedDocName(finalName);
        });
      }

      // 绑定输入框联动
      const urlInput = row.querySelector(".doc-slot-url-input");
      const posTag = row.querySelector(".doc-slot-tag-pos");
      const platDot = row.querySelector(".doc-platform-dot");
      const btnClearUrl = row.querySelector(".btn-clear-slot-url");
      const btnPasteUrl = row.querySelector(".btn-paste-slot-url");

      const applySlotUrlChange = (rawNextUrl) => {
        const nextUrl = String(rawNextUrl || "").trim();
        if (nextUrl !== slot.url) slot.manualName = false;
        slot.url = nextUrl;
        if (urlInput && urlInput.value !== nextUrl) urlInput.value = nextUrl;
        if (posTag) {
          posTag.textContent = parseSubSheetHint(slot.url);
          posTag.title = posTag.textContent;
        }
        if (platDot) {
          const nextPlat = getDocPlatformMeta(slot.url);
          platDot.className = `doc-platform-dot ${nextPlat.cls}`;
          platDot.textContent = nextPlat.label;
          platDot.title = nextPlat.title;
        }
        if (btnClearUrl) {
          btnClearUrl.style.display = nextUrl ? "" : "none";
        }
        saveSlotsConfig();
      };

      urlInput.addEventListener("input", (e) => {
        applySlotUrlChange(e.target.value);
      });

      btnClearUrl?.addEventListener("click", () => {
        applySlotUrlChange("");
        urlInput?.focus?.();
      });

      btnPasteUrl?.addEventListener("click", async () => {
        try {
          const text = await navigator.clipboard?.readText?.();
          if (!text || !text.trim()) {
            appendLog("剪贴板为空，请先复制云文档链接", "warn");
            return;
          }
          applySlotUrlChange(text.trim());
          urlInput?.focus?.();
          appendLog("已粘贴云文档链接到卡槽", "info");
        } catch (err) {
          appendLog(`读取剪贴板失败: ${err?.message || err}`, "error");
        }
      });

      const linkColInput = row.querySelector(".doc-slot-col-input");
      if (linkColInput) {
        linkColInput.addEventListener("input", (e) => {
          const cleanCol = e.target.value.replace(/[^a-zA-Z]/g, "").toUpperCase().slice(0, 3);
          e.target.value = cleanCol;
          slot.linkCol = cleanCol || "H";
          slot.manualLinkCol = !!cleanCol;
          saveSlotsConfig();
        });
        linkColInput.addEventListener("blur", (e) => {
          const cleanCol = e.target.value.replace(/[^a-zA-Z]/g, "").toUpperCase().slice(0, 3);
          e.target.value = cleanCol || "H";
          slot.linkCol = cleanCol || "H";
          slot.manualLinkCol = !!cleanCol;
          saveSlotsConfig();
        });
      }

      // 绑定“填入当前页”
      const btnFillCurr = row.querySelector(".btn-fill-curr");
      btnFillCurr.addEventListener("click", async () => {
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab && tab.url) {
            if (tab.url.includes("docs.qq.com") || tab.url.includes("alidocs.dingtalk.com")) {
              slot.url = tab.url;
              slot.manualName = false;
              urlInput.value = tab.url;
              posTag.textContent = parseSubSheetHint(tab.url);
              posTag.title = posTag.textContent;
              const pageDocTitle = cleanCloudDocTitle(tab.title || "");
              if (pageDocTitle) {
                slot.name = pageDocTitle;
                if (nameInput) nameInput.value = pageDocTitle;
                syncScannedDocName(pageDocTitle);
              }
              saveSlotsConfig();
              appendLog(`已成功将当前页填入 [${slot.name || defaultName}]: ${tab.title || tab.url}`, "success");
            } else {
              appendLog("当前激活标签页不是腾讯文档或钉钉表格，请先切换到云文档页面！", "warn");
            }
          }
        } catch (err) {
          appendLog(`读取当前页异常: ${err.message}`, "error");
        }
      });

      // 绑定“仅扫此表”
      const btnScanSingle = row.querySelector(".btn-scan-single");
      btnScanSingle.addEventListener("click", async () => {
        if (!slot.url || !slot.url.startsWith("http")) {
          appendLog(`请先填入 [${slot.name || defaultName}] 的有效云文档链接！`, "warn");
          return;
        }
        await executeScan([slot]);
      });

      // 绑定“删除卡槽”
      if (canDelete) {
        const btnDel = row.querySelector(".btn-del-slot");
        btnDel.addEventListener("click", () => {
          docSlots = docSlots.filter((s) => s.id !== slot.id);
          saveSlotsConfig();
          renderDocSlots();
        });
      }

      docSlotsContainer.appendChild(row);
    });
  }

  // 绑定“＋ 添加文档卡槽”
  btnAddDocSlot.addEventListener("click", () => {
    const newIdx = docSlots.length + 1;
    const newSlot = {
      id: `slot_${Date.now()}`,
      name: `文档 ${newIdx}`,
      url: "",
      linkCol: "H",
    };
    docSlots.push(newSlot);
    saveSlotsConfig();
    renderDocSlots();
    // 聚焦新建的输入框
    setTimeout(() => {
      const inputs = docSlotsContainer.querySelectorAll(".doc-slot-url-input");
      if (inputs.length) inputs[inputs.length - 1].focus();
    }, 50);
  });

  // 安全演练开关
  dryRunToggle.addEventListener("change", async () => {
    const isDryRun = dryRunToggle.checked;
    updateDryRunUI(isDryRun);
    saveSlotsConfig();
    try {
      const resp = await chrome.runtime.sendMessage({ action: "SET_DRY_RUN_MODE", dryRun: isDryRun });
      if (!resp?.ok) throw new Error(resp?.error || "同步运行模式失败");
      await refreshScheduleQueue();
    } catch (err) {
      appendLog(`运行模式同步失败: ${err.message}`, "error");
    }
  });

  if (btnDisableDryRunQuick) {
    btnDisableDryRunQuick.addEventListener("click", async () => {
      dryRunToggle.checked = false;
      updateDryRunUI(false);
      saveSlotsConfig();
      try {
        await chrome.runtime.sendMessage({ action: "SET_DRY_RUN_MODE", dryRun: false });
        await refreshScheduleQueue();
      } catch (_) {}
    });
  }
  btnGoToSettingsFromParser?.addEventListener("click", () => switchTab("settings"));

  if (silentModeToggle) {
    silentModeToggle.addEventListener("change", () => {
      saveSlotsConfig();
      updateDryRunUI(dryRunToggle.checked);
    });
  }

  function updateDryRunUI(isDryRun) {
    const selectedCount = getSelectedTasks().length;
    const countParen = selectedCount > 0 ? ` (${selectedCount})` : "";

    if (btnAddToSchedule) {
      btnAddToSchedule.textContent = `定时发布${countParen}`;
    }
    if (btnDeleteSelectedTasks) {
      btnDeleteSelectedTasks.disabled = selectedCount === 0;
      btnDeleteSelectedTasks.textContent = `🗑️ 删除已选${countParen}`;
    }
    if (taskCountBadge && scannedTasks.length > 0) {
      taskCountBadge.textContent = `已选 ${selectedCount} / 共 ${scannedTasks.length} 条`;
    }

    if (isDryRun) {
      if (dryRunDesc) {
        dryRunDesc.textContent = "🛠️ 演练调试已开启：仅验证文档抓取与中台装配，绝不向微博点击发送";
        dryRunDesc.style.color = "#D97706";
      }
      if (dryRunActiveBanner) dryRunActiveBanner.style.display = "flex";
      btnStartText.textContent = `🛡️ 演练执行${countParen}`;
      if (typeof syncQuickPostDryRunButtons === "function") syncQuickPostDryRunButtons(true);
    } else {
      if (dryRunDesc) {
        dryRunDesc.textContent = "调试专用：开启后仅验证文档抓取与中台装配，绝不向微博点击发送";
        dryRunDesc.style.color = "";
      }
      if (dryRunActiveBanner) dryRunActiveBanner.style.display = "none";
      btnStartText.textContent = `立即发布${countParen}`;
      if (typeof syncQuickPostDryRunButtons === "function") syncQuickPostDryRunButtons(false);
    }
  }

  docTeamFilterInput?.addEventListener("change", () => {
    chrome.storage.local.set({ docTeamFilter: docTeamFilterInput.value.trim() }).catch?.(() => {});
  });
  const persistDocTeamFilter = debounceInBrowser(() => {
    chrome.storage.local.set({ docTeamFilter: docTeamFilterInput.value.trim() }).catch?.(() => {});
  }, 250);
  docTeamFilterInput?.addEventListener("input", persistDocTeamFilter);

  // ── 6. 扫描全部文档与待发任务列表 ──
  btnScanTasks.addEventListener("click", async () => {
    const validSlots = docSlots.filter((s) => s.url && s.url.trim().startsWith("http"));
    if (validSlots.length === 0) {
      appendLog("请先在卡槽中填入至少一个云文档链接！", "error");
      return;
    }
    await executeScan(validSlots);
  });

  async function executeScan(targetSlots) {
    saveSlotsConfig();
    btnScanTasks.disabled = true;
    btnScanTasks.textContent = "扫描中...";
    appendLog(`正在连接云文档，准备联合扫描 ${targetSlots.length} 个文档卡槽...`, "info");

    const filterTeam = String(docTeamFilterInput?.value || "").trim();
    if (filterTeam) {
      chrome.storage.local.set({ docTeamFilter: filterTeam }).catch?.(() => {});
    }
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "SCAN_DOC_TASKS",
        config: {
          filterTeam,
          docs: targetSlots.map((s, idx) => ({
            id: s.id,
            name: s.name || `文档 ${idx + 1}`,
            manualName: !!s.manualName,
            url: s.url.trim(),
            linkCol: (s.linkCol || "H").trim().toUpperCase(),
            manualLinkCol: !!s.manualLinkCol,
          })),
        },
      });

      if (resp && resp.ok) {
        scannedTasks = (resp.tasks || []).map(enrichScannedTaskPoll);
        const docTitles = resp.docTitles || {};
        let slotsTitleUpdated = false;
        docSlots.forEach((s) => {
          const matchedTaskTitle = scannedTasks.find((t) => t.docId === s.id && t.docTitle)?.docTitle || "";
          const nextTitle = cleanCloudDocTitle(docTitles[s.id] || matchedTaskTitle || "");
          if (nextTitle && !s.manualName && s.name !== nextTitle) {
            s.name = nextTitle;
            slotsTitleUpdated = true;
          }
        });
        if (slotsTitleUpdated) {
          saveSlotsConfig();
          renderDocSlots();
        }
        persistScannedTasksCache();
        chrome.storage.local.set({
          cachedDocLinkCols: resp.docLinkCols || {},
        }).catch(() => {});
        renderScanWriteColBanner(resp.docLinkCols || {});
        if (taskCountBadge) taskCountBadge.title = "";
        renderTaskList(scannedTasks);
        appendLog(`扫描完成！共发现 ${scannedTasks.length} 条待发布任务`, scannedTasks.length ? "success" : "warn");
      } else {
        appendLog(`扫描失败: ${resp?.error || "未知异常"}`, "error");
      }
    } catch (err) {
      appendLog(`扫描通信失败: ${err.message}`, "error");
    } finally {
      btnScanTasks.disabled = false;
      btnScanTasks.textContent = "🔍 重新扫描全部文档";
    }
  }

  function getTaskCardId(task) {
    const identity = [task.docId || "", task.docUrl || "", task.targetSheetId || "", String(task.row ?? "")];
    return `task-card-${encodeURIComponent(JSON.stringify(identity))}`;
  }

  function isLocalImgUrl(rawUrl) {
    return String(rawUrl || "").trim().startsWith(LOCAL_IMG_URI_PREFIX);
  }

  function extractLocalImgId(rawUrl) {
    const key = String(rawUrl || "").trim();
    if (!key.startsWith(LOCAL_IMG_URI_PREFIX)) return "";
    const id = key.slice(LOCAL_IMG_URI_PREFIX.length);
    return /^[A-Za-z0-9_-]{4,80}$/.test(id) ? id : "";
  }

  function sanitizeImgUrlsList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
      const u = String(raw || "").trim();
      if (!u || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
      if (out.length >= MAX_WEIBO_IMAGES) break;
    }
    return out;
  }

  async function hydrateLocalImagePreviews(urls) {
    const keysToLoad = [];
    const keyToUrl = new Map();
    for (const raw of (Array.isArray(urls) ? urls : [])) {
      const url = String(raw || "").trim();
      const id = extractLocalImgId(url);
      if (!id || previewImageCache.has(url)) continue;
      const storageKey = LOCAL_IMG_STORAGE_PREFIX + id;
      if (!keyToUrl.has(storageKey)) {
        keyToUrl.set(storageKey, url);
        keysToLoad.push(storageKey);
      }
    }
    if (!keysToLoad.length) return;
    try {
      const res = await chrome.storage.local.get(keysToLoad);
      for (const [storageKey, url] of keyToUrl.entries()) {
        const asset = res?.[storageKey];
        if (asset && typeof asset.dataUrl === "string" && /^data:image\//i.test(asset.dataUrl)) {
          setPreviewImageCache(url, asset.dataUrl);
          localImageMetaCache.set(url, {
            filename: String(asset.filename || "").trim(),
            mime: String(asset.mime || "").trim(),
          });
        }
      }
    } catch (_) {}
  }

  function patchHydratedImagesInContainer(container) {
    if (!container) return;
    container.querySelectorAll(".task-thumb-img, .modal-thumb-img").forEach((img) => {
      const rawUrl = img.dataset?.rawUrl || "";
      if (isLocalImgUrl(rawUrl) && previewImageCache.has(rawUrl)) {
        img.src = previewImageCache.get(rawUrl);
        img.style.display = "";
      }
    });
  }

  function getPreviewImageSrc(rawUrl) {
    const key = String(rawUrl || "").trim();
    return previewImageCache.get(key) || key;
  }

  async function resolvePreviewImageFallback(rawUrl, docUrl) {
    const key = String(rawUrl || "").trim();
    if (!key) return "";
    if (previewImageCache.has(key)) return previewImageCache.get(key);
    if (isLocalImgUrl(key)) {
      await hydrateLocalImagePreviews([key]);
      if (previewImageCache.has(key)) return previewImageCache.get(key);
    }
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "FETCH_PREVIEW_IMAGE",
        url: key,
        docUrl: docUrl || "",
      });
      if (resp && resp.ok && resp.dataUrl) {
        setPreviewImageCache(key, resp.dataUrl);
        return resp.dataUrl;
      }
    } catch (_) {}
    return "";
  }

  function renderImagePreviewFrame() {
    if (!imagePreviewModal || !previewState.urls.length) return;
    const total = previewState.urls.length;
    const idx = ((previewState.index % total) + total) % total;
    previewState.index = idx;
    const rawUrl = previewState.urls[idx];
    const resolvedSrc = getPreviewImageSrc(rawUrl);

    if (imagePreviewCounter) imagePreviewCounter.textContent = `${idx + 1} / ${total}`;
    if (imagePreviewCaption) {
      if (isLocalImgUrl(rawUrl)) {
        const meta = localImageMetaCache.get(rawUrl);
        imagePreviewCaption.textContent = `本地上传图片${meta?.filename ? ` · ${meta.filename}` : ` · 图 ${idx + 1}`}`;
      } else if (/^data:image\//i.test(rawUrl)) {
        imagePreviewCaption.textContent = `本地图片 · 图 ${idx + 1}`;
      } else {
        imagePreviewCaption.textContent = rawUrl;
      }
    }
    if (btnImagePreviewPrev) btnImagePreviewPrev.style.display = total > 1 ? "flex" : "none";
    if (btnImagePreviewNext) btnImagePreviewNext.style.display = total > 1 ? "flex" : "none";

    if (imagePreviewImg) {
      imagePreviewImg.dataset.rawUrl = rawUrl;
      imagePreviewImg.dataset.fallbackTried = "0";
      const needsProxyFetch = (rawUrl.includes("alidocs.dingtalk.com") || isLocalImgUrl(rawUrl)) && !previewImageCache.has(rawUrl);
      if (needsProxyFetch) {
        imagePreviewImg.src = "";
        imagePreviewImg.dataset.fallbackTried = "1";
        resolvePreviewImageFallback(rawUrl, previewState.docUrl).then((dataUrl) => {
          if (dataUrl && imagePreviewImg.dataset?.rawUrl === rawUrl) {
            imagePreviewImg.src = dataUrl;
          }
        });
      } else {
        imagePreviewImg.src = resolvedSrc;
      }
    }
  }

  function openImagePreview(urls, startIndex = 0, docUrl = "") {
    const list = (Array.isArray(urls) ? urls : []).filter(Boolean);
    if (!list.length || !imagePreviewModal) return;
    previewState = {
      urls: list,
      index: Math.max(0, Math.min(startIndex, list.length - 1)),
      docUrl: docUrl || "",
    };
    renderImagePreviewFrame();
    imagePreviewModal.style.display = "flex";
  }

  function closeImagePreview() {
    if (!imagePreviewModal) return;
    imagePreviewModal.style.display = "none";
    if (imagePreviewImg) imagePreviewImg.src = "";
    previewState = { urls: [], index: 0, docUrl: "" };
  }

  imagePreviewImg?.addEventListener("error", async () => {
    const rawUrl = imagePreviewImg.dataset?.rawUrl || "";
    if (!rawUrl || imagePreviewImg.dataset?.fallbackTried === "1") return;
    if (imagePreviewImg.dataset) imagePreviewImg.dataset.fallbackTried = "1";
    const dataUrl = await resolvePreviewImageFallback(rawUrl, previewState.docUrl);
    if (dataUrl && imagePreviewImg.dataset?.rawUrl === rawUrl) {
      imagePreviewImg.src = dataUrl;
    }
  });

  btnImagePreviewClose?.addEventListener("click", closeImagePreview);
  btnImagePreviewPrev?.addEventListener("click", () => {
    if (previewState.urls.length <= 1) return;
    previewState.index -= 1;
    renderImagePreviewFrame();
  });
  btnImagePreviewNext?.addEventListener("click", () => {
    if (previewState.urls.length <= 1) return;
    previewState.index += 1;
    renderImagePreviewFrame();
  });
  imagePreviewModal?.addEventListener("click", (e) => {
    if (e.target === imagePreviewModal) closeImagePreview();
  });
  document.addEventListener?.("keydown", (e) => {
    if (!imagePreviewModal || imagePreviewModal.style.display === "none") return;
    if (e.key === "ArrowLeft" && previewState.urls.length > 1) {
      previewState.index -= 1;
      renderImagePreviewFrame();
    } else if (e.key === "ArrowRight" && previewState.urls.length > 1) {
      previewState.index += 1;
      renderImagePreviewFrame();
    }
  });

  const THUMB_FETCH_MAX_CONCURRENCY = 4;
  let thumbFetchActive = 0;
  const thumbFetchQueue = [];
  function enqueueThumbFallbackFetch(img, rawUrl, docUrl) {
    if (!img || !rawUrl || img.dataset?.fallbackEnqueued === "1") return Promise.resolve();
    if (img.dataset) {
      img.dataset.fallbackEnqueued = "1";
      img.dataset.fallbackTried = "1";
    }
    return new Promise((resolve) => {
      thumbFetchQueue.push({ img, rawUrl, docUrl, resolve });
      const pump = () => {
        while (thumbFetchActive < THUMB_FETCH_MAX_CONCURRENCY && thumbFetchQueue.length > 0) {
          const job = thumbFetchQueue.shift();
          thumbFetchActive += 1;
          Promise.resolve(resolvePreviewImageFallback(job.rawUrl, job.docUrl))
            .then((dataUrl) => {
              if (dataUrl) {
                job.img.src = dataUrl;
                job.img.style.display = "";
              } else {
                job.img.style.display = "none";
              }
            })
            .catch(() => {
              job.img.style.display = "none";
            })
            .finally(() => {
              thumbFetchActive = Math.max(0, thumbFetchActive - 1);
              job.resolve();
              pump();
            });
        }
      };
      pump();
    });
  }

  function bindThumbImages(container, urlsList, getDocUrl) {
    if (!container) return;
    const useObserver = typeof IntersectionObserver === "function";
    let observer = null;
    if (useObserver) {
      observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const img = entry.target;
          observer.unobserve(img);
          const rawUrl = img.dataset?.rawUrl || "";
          if (!rawUrl) return;
          const taskIdx = parseInt(img.dataset?.taskIndex ?? "0", 10);
          const docUrl = typeof getDocUrl === "function" ? getDocUrl(taskIdx) : getDocUrl;
          enqueueThumbFallbackFetch(img, rawUrl, docUrl);
        });
      }, { root: container, rootMargin: "120px" });
    }
    container.querySelectorAll(".task-thumb-img, .modal-thumb-img").forEach((img) => {
      img.addEventListener("click", (e) => {
        e.stopPropagation?.();
        const taskIdx = parseInt(img.dataset?.taskIndex ?? "0", 10);
        const imgIdx = parseInt(img.dataset?.imgIndex ?? "0", 10);
        const urls = Array.isArray(urlsList) ? urlsList : (urlsList(taskIdx) || []);
        const docUrl = typeof getDocUrl === "function" ? getDocUrl(taskIdx) : getDocUrl;
        openImagePreview(urls, imgIdx, docUrl);
      });
      img.addEventListener("error", async () => {
        const rawUrl = img.dataset?.rawUrl || "";
        if (!rawUrl || img.dataset?.fallbackTried === "1") return;
        const taskIdx = parseInt(img.dataset?.taskIndex ?? "0", 10);
        const docUrl = typeof getDocUrl === "function" ? getDocUrl(taskIdx) : getDocUrl;
        await enqueueThumbFallbackFetch(img, rawUrl, docUrl);
      });
      if (img.dataset?.needsFetch === "1") {
        const rawUrl = img.dataset?.rawUrl || "";
        if (rawUrl) {
          if (observer && !isLocalImgUrl(rawUrl)) {
            observer.observe(img);
          } else {
            const taskIdx = parseInt(img.dataset?.taskIndex ?? "0", 10);
            const docUrl = typeof getDocUrl === "function" ? getDocUrl(taskIdx) : getDocUrl;
            enqueueThumbFallbackFetch(img, rawUrl, docUrl);
          }
        }
      }
    });
  }

  function rememberTaskSelection(cb) {
    const task = scannedTasks[Number(cb.dataset.taskIndex)];
    if (task) taskSelectionOverrides.set(getTaskCardId(task), cb.checked);
  }

  function persistScannedTasksCache() {
    const compactCached = scannedTasks.slice(0, 300).map((t) => ({
      docId: t.docId,
      docUrl: t.docUrl,
      docName: t.docName,
      docIndex: t.docIndex,
      docPlatform: t.docPlatform,
      targetSheetId: t.targetSheetId,
      linkCol: t.linkCol,
      writeSnapshot: t.writeSnapshot,
      row: t.row,
      targetCell: t.targetCell,
      account: t.account,
      team: t.team || "",
      content: t.content,
      time: t.time,
      imgUrls: Array.isArray(t.imgUrls) ? t.imgUrls.slice(0, 9) : [],
      poll: t.poll || null,
      repostUrl: t.repostUrl,
      commentOriginal: t.commentOriginal,
    }));
    chrome.storage.local.set({
      cachedScannedTasks: compactCached,
      cachedScannedAt: compactCached.length > 0 ? Date.now() : 0,
    });
  }

  function removeScannedTasksByIds(idSet) {
    if (!idSet || idSet.size === 0) return 0;
    const beforeLen = scannedTasks.length;
    scannedTasks = scannedTasks.filter((t) => {
      const id = getTaskCardId(t);
      const keep = !idSet.has(id);
      if (!keep) taskSelectionOverrides.delete(id);
      return keep;
    });
    const removed = beforeLen - scannedTasks.length;
    if (removed > 0) {
      persistScannedTasksCache();
      renderTaskList(scannedTasks);
    }
    return removed;
  }

  function renderTaskList(tasks) {
    const validTaskIds = new Set((tasks || []).map(getTaskCardId));
    for (const id of taskSelectionOverrides.keys()) {
      if (!validTaskIds.has(id)) taskSelectionOverrides.delete(id);
    }
    btnToggleSelectAll.title = "全选/取消仅作用于当前筛选结果；立即发布与定时发布也仅处理当前可见勾选项";
    taskListContainer.innerHTML = "";
    if (!tasks || tasks.length === 0) {
      taskListContainer.innerHTML = `<div class="empty-placeholder">没有发现未填链接的待发任务（所有行均已写回或正文为空）</div>`;
      taskCountBadge.textContent = "0 条";
      btnToggleSelectAll.style.display = "none";
      if (btnDeleteSelectedTasks) btnDeleteSelectedTasks.style.display = "none";
      if (btnClearScannedTasks) btnClearScannedTasks.style.display = "none";
      if (taskFilterBar) taskFilterBar.style.display = "none";
      if (taskDocFilterChips) taskDocFilterChips.style.display = "none";
      updateDryRunUI(dryRunToggle.checked);
      return;
    }

    taskCountBadge.textContent = `共 ${tasks.length} 条`;
    btnToggleSelectAll.style.display = "inline-block";
    if (btnDeleteSelectedTasks) btnDeleteSelectedTasks.style.display = "inline-block";
    if (btnClearScannedTasks) btnClearScannedTasks.style.display = "inline-block";
    if (taskFilterBar) taskFilterBar.style.display = "block";

    const distinctDocs = Array.from(new Set(tasks.map((t) => t.docName || `文档 ${t.docIndex || 1}`)));
    if (currentTaskDocFilter !== "all" && !distinctDocs.includes(currentTaskDocFilter)) {
      currentTaskDocFilter = "all";
    }
    if (taskDocFilterChips) {
      if (distinctDocs.length >= 2) {
        taskDocFilterChips.style.display = "flex";
        taskDocFilterChips.innerHTML = ["all", ...distinctDocs]
          .map((d) => `<button type="button" class="filter-chip ${currentTaskDocFilter === d ? "active" : ""}" data-doc="${escapeHtml(d)}">${d === "all" ? `全部 (${tasks.length})` : escapeHtml(d)}</button>`)
          .join("");
        taskDocFilterChips.querySelectorAll(".filter-chip").forEach((chip) => {
          chip.addEventListener("click", () => {
            currentTaskDocFilter = chip.dataset.doc || "all";
            renderTaskList(scannedTasks);
          });
        });
      } else {
        taskDocFilterChips.style.display = "none";
        taskDocFilterChips.innerHTML = "";
      }
    }

    const teamCounts = new Map();
    tasks.forEach((t) => {
      const tm = String(t.team || "").trim();
      if (tm) teamCounts.set(tm, (teamCounts.get(tm) || 0) + 1);
    });
    const distinctTeams = Array.from(teamCounts.keys());
    if (currentTaskTeamFilter !== "all" && !distinctTeams.includes(currentTaskTeamFilter)) {
      currentTaskTeamFilter = "all";
    }
    if (taskTeamFilterChips) {
      if (distinctTeams.length >= 1) {
        taskTeamFilterChips.style.display = "flex";
        taskTeamFilterChips.innerHTML = ["all", ...distinctTeams]
          .map((tm) => {
            const label = tm === "all" ? `全部分组 (${tasks.length})` : `🏷️ ${escapeHtml(tm)} (${teamCounts.get(tm)})`;
            return `<button type="button" class="filter-chip ${currentTaskTeamFilter === tm ? "active" : ""}" data-team="${escapeHtml(tm)}">${label}</button>`;
          })
          .join("");
        taskTeamFilterChips.querySelectorAll(".filter-chip").forEach((chip) => {
          chip.addEventListener("click", () => {
            currentTaskTeamFilter = chip.dataset.team || "all";
            // 切换到特定分组时，将非该分组的任务取消勾选，防止误发其他团队账号
            if (currentTaskTeamFilter !== "all") {
              scannedTasks.forEach((item) => {
                const itemTeam = String(item.team || "").trim();
                taskSelectionOverrides.set(getTaskCardId(item), itemTeam === currentTaskTeamFilter);
              });
            }
            renderTaskList(scannedTasks);
            updateDryRunUI(dryRunToggle.checked);
          });
        });
      } else {
        taskTeamFilterChips.style.display = "none";
        taskTeamFilterChips.innerHTML = "";
      }
    }

    const activeSchedKeys = new Set(
      (cachedScheduledTasks || [])
        .filter((s) => s && (s.status === "pending" || s.status === "firing") && s.docUrl && s.row != null)
        .map((s) => `${String(s.docUrl).trim()}|${String(s.targetSheetId || "")}|${String(s.row)}`)
    );

    const taskQuery = String(taskSearchInput?.value || "").trim().toLowerCase();
    let renderedTaskCount = 0;
    const taskFrag = typeof document.createDocumentFragment === "function" ? document.createDocumentFragment() : null;
    const taskTarget = taskFrag || taskListContainer;

    tasks.forEach((t, index) => {
      const docName = t.docName || `文档 ${t.docIndex || 1}`;
      if (currentTaskDocFilter !== "all" && docName !== currentTaskDocFilter) return;
      if (currentTaskTeamFilter !== "all" && String(t.team || "").trim() !== currentTaskTeamFilter) return;
      if (taskQuery) {
        const hitAcct = String(t.account || "").toLowerCase().includes(taskQuery);
        const hitTeam = String(t.team || "").toLowerCase().includes(taskQuery);
        const hitContent = String(t.content || "").toLowerCase().includes(taskQuery);
        const hitDoc = String(docName).toLowerCase().includes(taskQuery);
        if (!hitAcct && !hitTeam && !hitContent && !hitDoc) return;
      }
      renderedTaskCount += 1;

      const card = document.createElement("div");
      card.className = "task-item-card";
      card.id = getTaskCardId(t);

      const schedKey = `${String(t.docUrl || "").trim()}|${String(t.targetSheetId || "")}|${String(t.row ?? "")}`;
      const isAlreadyScheduled = Boolean(t.docUrl && t.row != null && activeSchedKeys.has(schedKey));
      const isSelected = taskSelectionOverrides.get(getTaskCardId(t)) ?? !isAlreadyScheduled;
      const scheduledBadge = isAlreadyScheduled
        ? `<span class="sched-status-pill pending" title="该行已在定时队列等待触发，默认取消勾选以防重复排程">⏰ 已排程</span>`
        : "";

      const cellHint = t.targetCell ? ` · ${escapeHtml(t.targetCell)}` : "";
      const teamTag = t.team ? `<span class="sched-sub-meta" title="所属分组/团队：${escapeHtml(t.team)}">🏷️ ${escapeHtml(t.team)}</span>` : "";
      const charCountTag = `<span class="sched-sub-meta">${String(t.content || "").length}字</span>`;
      const pollTag = t.poll && Array.isArray(t.poll.options) && t.poll.options.length >= 2
        ? `<span class="sched-sub-meta is-poll" title="${escapeHtml(`投票标题：${t.poll.title || "参与投票"}\n选项：${t.poll.options.join(" / ")}`)}">📊 投票(${t.poll.options.length}项)</span>`
        : "";
      const timeHint = t.time ? `<span class="sched-sub-meta">⏰ ${escapeHtml(t.time)}</span>` : "";
      const imgList = Array.isArray(t.imgUrls) ? t.imgUrls.filter(Boolean).slice(0, 9) : [];
      const imgHint = imgList.length > 0
        ? `<span class="sched-sub-meta" title="点击下方缩略图可放大预览">🖼️ ${imgList.length}张</span>`
        : "";
      const thumbsHtml = imgList.length > 0
        ? `<div class="task-images-row">${imgList.map((u, imgIdx) => {
            const isDingTalkImg = String(u || "").includes("alidocs.dingtalk.com");
            const cached = previewImageCache.has(String(u || "").trim());
            const needsFetch = isDingTalkImg && !cached;
            const srcAttr = needsFetch ? "" : `src="${escapeHtml(getPreviewImageSrc(u))}" `;
            return `
            <img ${srcAttr}loading="lazy" decoding="async" class="task-thumb-img"${isDingTalkImg ? "" : ' referrerpolicy="no-referrer"'}${needsFetch ? ' data-needs-fetch="1"' : ""} data-task-index="${index}" data-img-index="${imgIdx}" data-raw-url="${escapeHtml(u)}" title="点击放大预览配图 ${imgIdx + 1}">
          `;
          }).join("")}</div>`
        : "";

      const buildTaskRiskBadgesHtml = (taskItem) => {
        const risks = [];
        const acctRaw = String(taskItem.account || "").trim();
        const contentStr = String(taskItem.content || "").trim();
        const rawImgs = Array.isArray(taskItem.imgUrls) ? taskItem.imgUrls : [];
        const docColInfo = taskItem.docId && cachedDocLinkColsMap ? cachedDocLinkColsMap[taskItem.docId] : null;
        if (!acctRaw) {
          risks.push({ level: "warn", label: "⚠ 未指定账号", tip: "表格账号列为空，发博将沿用中台默认账号" });
        } else if (/[、，,\r\n+]/.test(acctRaw)) {
          const partsCnt = acctRaw.split(/[、，,\r\n+]+/).map((s) => (s.split(/[/／]+/).map((x) => x.trim()).filter(Boolean)[0] || "")).filter(Boolean).length;
          if (partsCnt > 1) {
            risks.push({ level: "info", label: `👥 多账号(${partsCnt})`, tip: "单行含多个账号，发布后将合并多行链接写回同一单元格" });
          }
        } else if (/[/／]/.test(acctRaw)) {
          const slashParts = acctRaw.split(/[/／]+/).map((s) => s.trim()).filter(Boolean);
          if (slashParts.length > 1) {
            risks.push({ level: "info", label: `🎯 默认发: ${slashParts[0]}`, tip: `斜杠分隔为备选账号，发布时默认只取第一个账号「${slashParts[0]}」` });
          }
        }
        if (docColInfo && docColInfo.source && !/^表头/.test(String(docColInfo.source))) {
          risks.push({ level: "warn", label: `⚠ 推断列${docColInfo.col || ""}`, tip: `回写列通过「${docColInfo.source}」确定，非明确表头，请核对回写单元格` });
        }
        if (contentStr.length > 2000) {
          risks.push({ level: "warn", label: `⚠ 超长(${contentStr.length}字)`, tip: "正文超过 2000 字，可能触发微博字数限制" });
        }
        if (rawImgs.length > 9) {
          risks.push({ level: "warn", label: `⚠ 多图截断(${rawImgs.length}→9)`, tip: "微博单条最多 9 张图，超出部分将自动忽略" });
        }
        const rawSched = String(taskItem.time || taskItem.scheduleTime || "").trim();
        if (rawSched.startsWith("=")) {
          risks.push({ level: "warn", label: "⚠ 公式时间未求值", tip: `定时列为未求值公式 (${rawSched.slice(0, 24)})，请检查时间` });
        }
        return risks.map((r) => `<span class="task-risk-badge is-${r.level}" title="${escapeHtml(r.tip)}">${escapeHtml(r.label)}</span>`).join("");
      };
      const riskBadgesHtml = buildTaskRiskBadgesHtml(t);

      card.innerHTML = `
        <input type="checkbox" class="task-item-cb" data-task-index="${index}" ${isSelected ? "checked" : ""} style="margin-top: 3px;">
        <div class="sched-card-body">
          <div class="sched-card-header task-card-header">
            <div class="sched-card-left-meta task-card-left-meta">
              <span class="sched-acct-name" title="${escapeHtml(t.account || "默认账号")}">${escapeHtml(t.account || "默认账号")}</span>
              ${teamTag}
              <span class="sched-sub-meta is-doc-name" title="${escapeHtml(docName)}">📄 ${escapeHtml(docName)}</span>
              <span class="sched-sub-meta">行 ${escapeHtml(t.row)}${cellHint}</span>
              ${pollTag}
              ${charCountTag}
              ${imgHint}
              ${timeHint}
              ${riskBadgesHtml}
              ${scheduledBadge}
            </div>
            <div class="sched-card-actions task-card-actions">
              <button type="button" class="btn-xs btn-outline danger-text task-delete-btn" data-task-index="${index}" title="从待发清单中删除此条">🗑️ 删除</button>
            </div>
          </div>
          <div class="sched-card-content" title="${escapeHtml(t.content)}">${escapeHtml(t.content)}</div>
          ${thumbsHtml}
        </div>
      `;

      taskTarget.appendChild(card);
    });

    if (renderedTaskCount === 0) {
      taskListContainer.innerHTML = `<div class="empty-placeholder">当前搜索关键词下无匹配任务</div>`;
    } else if (taskFrag) {
      taskListContainer.appendChild(taskFrag);
    }

    taskListContainer.querySelectorAll(".task-item-cb").forEach((cb) => {
      cb.addEventListener("change", () => {
        rememberTaskSelection(cb);
        updateDryRunUI(dryRunToggle.checked);
      });
    });

    taskListContainer.querySelectorAll(".sched-card-header").forEach((hdr) => {
      hdr.style.cursor = "pointer";
      hdr.addEventListener("click", (e) => {
        if (e.target && e.target.closest && e.target.closest("button, a, input")) return;
        const card = hdr.closest ? hdr.closest(".task-item-card") : null;
        const cb = card ? card.querySelector(".task-item-cb") : null;
        if (cb) {
          cb.checked = !cb.checked;
          rememberTaskSelection(cb);
          updateDryRunUI(dryRunToggle.checked);
        }
      });
    });

    taskListContainer.querySelectorAll(".task-delete-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e?.stopPropagation?.();
        const task = scannedTasks[Number(btn.dataset.taskIndex)];
        if (!task) return;
        const removed = removeScannedTasksByIds(new Set([getTaskCardId(task)]));
        if (removed > 0) {
          appendLog(`已从待发清单移除 1 条任务（${task.account || "默认账号"} · 行 ${task.row}）`, "info");
        }
      });
    });

    bindThumbImages(
      taskListContainer,
      (taskIdx) => (tasks[taskIdx]?.imgUrls || []).filter(Boolean).slice(0, 9),
      (taskIdx) => tasks[taskIdx]?.docUrl || ""
    );

    updateDryRunUI(dryRunToggle.checked);
  }

  function getSelectedTasks() {
    const checkedNodes = Array.from(taskListContainer.querySelectorAll(".task-item-cb:checked"));
    return checkedNodes.map((cb) => scannedTasks[Number(cb.dataset.taskIndex)]).filter(Boolean);
  }

  taskSearchInput?.addEventListener("input", debounceInBrowser(() => {
    if (scannedTasks.length > 0) renderTaskList(scannedTasks);
  }, 120));

  btnToggleSelectAll.addEventListener("click", () => {
    const checkboxes = taskListContainer.querySelectorAll(".task-item-cb");
    const anyUnchecked = Array.from(checkboxes).some((cb) => !cb.checked);
    checkboxes.forEach((cb) => {
      cb.checked = anyUnchecked;
      rememberTaskSelection(cb);
    });
    updateDryRunUI(dryRunToggle.checked);
  });

  btnDeleteSelectedTasks?.addEventListener("click", () => {
    const selected = getSelectedTasks();
    if (selected.length === 0) return;
    const removed = removeScannedTasksByIds(new Set(selected.map(getTaskCardId)));
    if (removed > 0) {
      appendLog(`已从待发清单删除 ${removed} 条已选任务`, "info");
    }
  });

  btnClearScannedTasks?.addEventListener("click", () => {
    if (scannedTasks.length === 0) return;
    const total = scannedTasks.length;
    scannedTasks = [];
    taskSelectionOverrides.clear();
    persistScannedTasksCache();
    renderScanWriteColBanner({});
    chrome.storage.local.set({ cachedDocLinkCols: {} }).catch(() => {});
    renderTaskList(scannedTasks);
    appendLog(`已清空待发任务清单（共移除 ${total} 条）`, "info");
  });

  // ── 7. 定时排程选项与入队确认弹窗逻辑 ──
  schedModeRadios.forEach((r) => {
    r.addEventListener("change", (e) => {
      if (customTimePickerWrap) {
        customTimePickerWrap.style.display = e.target.value === "custom" ? "block" : "none";
      }
    });
  });

  parserSchedModeRadios.forEach((r) => {
    r.addEventListener("change", (e) => {
      if (customTimePickerWrap) {
        customTimePickerWrap.style.display = e.target.value === "custom" ? "block" : "none";
      }
    });
  });

  document.querySelectorAll(".chip[data-min]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const addMin = parseInt(chip.dataset.min, 10);
      const targetDate = new Date(Date.now() + addMin * 60 * 1000);
      customScheduleTime.value = formatDateTimeLocal(targetDate);
    });
  });

  function formatDateTimeLocal(d) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function closeEnqueueScheduleModal() {
    if (enqueueScheduleModal) enqueueScheduleModal.style.display = "none";
  }

  function openEnqueueScheduleModal(source) {
    pendingEnqueueSource = source;
    const count = source === "parser" ? parsedTaskGroups.length : getSelectedTasks().length;
    if (!count) {
      appendLog(source === "parser" ? "请先解析出至少一条任务！" : "请先扫描并在列表中勾选要加入定时的任务！", "warn");
      return;
    }

    if (enqueueTaskCount) enqueueTaskCount.textContent = String(count);
    if (enqueueModeRadiosSync) enqueueModeRadiosSync.style.display = source === "sync" ? "flex" : "none";
    if (enqueueModeRadiosParser) enqueueModeRadiosParser.style.display = source === "parser" ? "flex" : "none";

    // 根据当前选择的时间模式决定是否展开时间选择器，且默认预填 +15分钟 避免空值
    if (customScheduleTime && !customScheduleTime.value) {
      customScheduleTime.value = formatDateTimeLocal(new Date(Date.now() + 15 * 60 * 1000));
    }
    const activeMode = source === "sync"
      ? (document.querySelector('input[name="schedMode"]:checked')?.value || "table")
      : (document.querySelector('input[name="parserSchedMode"]:checked')?.value || "stagger");
    if (customTimePickerWrap) {
      customTimePickerWrap.style.display = activeMode === "custom" ? "block" : "none";
    }

    // 同步当前全局演练模式作为入队默认选项
    const isDryRun = !!dryRunToggle?.checked;
    const dryRadio = document.querySelector(`input[name="enqueueDryRun"][value="${isDryRun ? "true" : "false"}"]`);
    if (dryRadio) dryRadio.checked = true;

    if (enqueueScheduleModal) {
      enqueueScheduleModal.style.display = "flex";
    }
  }

  btnEnqueueModalClose?.addEventListener("click", closeEnqueueScheduleModal);
  btnEnqueueCancel?.addEventListener("click", closeEnqueueScheduleModal);

  // ── 8. 加入定时任务队列（扫表后一键直达，无需二次确认） ──
  btnAddToSchedule.addEventListener("click", async () => {
    if (btnAddToSchedule.disabled) return;
    const selected = getSelectedTasks();
    if (!selected.length) {
      appendLog("请先扫描并在列表中勾选要加入定时的任务！", "warn");
      return;
    }

    const isDryRun = !!dryRunToggle?.checked;
    let newSchedTasks = [];
    try {
      newSchedTasks = buildScheduledTasksFromTableSelection(selected, { isDryRun });
    } catch (err) {
      appendLog(`加入定时失败: ${err.message}`, "error");
      return;
    }

    btnAddToSchedule.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "ADD_SCHEDULE_TASKS",
        tasks: newSchedTasks,
      });

      if (resp && resp.ok) {
        const latestTasks = Array.isArray(resp?.res?.scheduledTasks) ? resp.res.scheduledTasks : null;
        if (latestTasks) {
          preloadedScheduleData = { scheduledTasks: latestTasks, schedulePaused: initialSchedulePausedFlag };
          scheduleDirty = true;
        } else {
          scheduleDirty = false;
          preloadedScheduleData = null;
        }
        appendLog(`已成功将 ${newSchedTasks.length} 条任务加入定时队列 [${isDryRun ? "演练" : "实盘"}]！`, "success");
        tabNavSchedule.click();
      } else {
        appendLog(`加入定时失败: ${resp?.error || "未知异常"}`, "error");
      }
    } catch (e) {
      appendLog(`加入定时异常: ${e.message}`, "error");
    } finally {
      btnAddToSchedule.disabled = false;
    }
  });

  btnEnqueueConfirm?.addEventListener("click", async () => {
    if (btnEnqueueConfirm.disabled) return;
    const dryRadioVal = document.querySelector('input[name="enqueueDryRun"]:checked')?.value;
    const isDryRun = dryRadioVal != null ? dryRadioVal === "true" : !!dryRunToggle?.checked;
    const staggerEnabled = !!customStaggerToggle?.checked;
    const staggerStepMs = Math.max(1, Number(customStaggerMinutes?.value || 5)) * 60 * 1000;

    if (pendingEnqueueSource === "parser") {
      if (parsedTaskGroups.length === 0) return;
      for (let i = 0; i < parsedTaskGroups.length; i++) {
        const item = parsedTaskGroups[i];
        if (!String(item?.content || "").trim()) {
          appendLog(`第 ${i + 1} 组任务正文为空，请补充后再加入定时！`, "warn");
          return;
        }
        if (item?.poll) {
          const validOpts = (item.poll.options || []).map((o) => String(o || "").trim()).filter(Boolean);
          if (validOpts.length < 2) {
            appendLog(`第 ${i + 1} 组投票任务有效选项不足 2 个，请补充后再加入定时！`, "warn");
            return;
          }
        }
      }
      const parserMode = document.querySelector('input[name="parserSchedMode"]:checked')?.value || "stagger";
      let customTs = 0;
      if (parserMode === "custom") {
        customTs = new Date(customScheduleTime?.value || "").getTime();
        if (!Number.isFinite(customTs) || customTs <= 0) {
          appendLog("请先填写有效的统一定时时间！", "warn");
          return;
        }
      }

      const baseTs = Date.now() + 10 * 60 * 1000;
      const schedList = parsedTaskGroups.map((t, idx) => {
        const fireTs = parserMode === "custom"
          ? (staggerEnabled ? customTs + idx * staggerStepMs : customTs)
          : (baseTs + idx * 5 * 60 * 1000);
        const fireStr = parserMode === "custom"
          ? formatDateTimeLocal(new Date(fireTs)).replace("T", " ")
          : new Date(fireTs).toLocaleString();
        return {
          id: `sched_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
          docName: t.docName || "任务解析",
          row: `${idx + 1}`,
          targetCell: "-",
          account: String(t.account || "").trim(),
          content: String(t.content || "").trim(),
          poll: t.poll
            ? {
                ...t.poll,
                title: String(t.poll.title || "").trim() || "参与投票",
                options: (t.poll.options || []).map((o) => String(o || "").trim()).filter(Boolean),
              }
            : null,
          repostUrl: t.repostUrl || "",
          commentOriginal: !!t.commentOriginal,
          scatterPublish: !!t.scatterPublish,
          imgUrls: sanitizeImgUrlsList(t.imgUrls),
          fireAtTimestamp: fireTs,
          fireAtTime: fireStr,
          status: "pending",
          dryRun: isDryRun,
          createdAt: Date.now(),
        };
      });

      btnEnqueueConfirm.disabled = true;
      try {
        const resp = await chrome.runtime.sendMessage({
          action: "ADD_SCHEDULE_TASKS",
          tasks: schedList,
        });
        if (resp && resp.ok) {
          const latestTasks = Array.isArray(resp?.res?.scheduledTasks) ? resp.res.scheduledTasks : null;
          if (latestTasks) {
            preloadedScheduleData = { scheduledTasks: latestTasks, schedulePaused: initialSchedulePausedFlag };
            scheduleDirty = true;
          } else {
            scheduleDirty = false;
            preloadedScheduleData = null;
          }
          clearParsedTasksDraftStorage();
          parsedTaskGroups = [];
          parserSharedImages = [];
          if (taskParserInput) {
            taskParserInput.value = "";
            taskParserInput.style.display = "block";
          }
          if (btnToggleParserInput) btnToggleParserInput.textContent = "收起原文";
          renderParserSharedImages();
          renderParsedTasksPreview();
          closeEnqueueScheduleModal();
          appendLog(`✅ 已将解析出的 ${schedList.length} 条任务按${parserMode === "custom" ? (staggerEnabled ? "统一时刻+自动错峰" : "统一时刻") : "错峰 5 分钟"}排入定时队列！`, "success");
          switchTab("schedule");
        } else {
          appendLog(`加入定时队列失败: ${resp?.error || "未知异常"}`, "error");
        }
      } catch (err) {
        appendLog(`加入定时队列异常: ${err.message}`, "error");
      } finally {
        btnEnqueueConfirm.disabled = false;
      }
      return;
    }

    const selected = getSelectedTasks();
    if (!selected.length) {
      appendLog("请先扫描并在列表中勾选要加入定时的任务！", "warn");
      return;
    }

    const mode = document.querySelector('input[name="schedMode"]:checked')?.value || "table";
    const baseCustomTs = mode === "custom" ? new Date(customScheduleTime?.value || "").getTime() : 0;
    if (mode === "custom" && (!Number.isFinite(baseCustomTs) || baseCustomTs <= 0)) {
      appendLog("请先填写有效的统一定时时间！", "warn");
      return;
    }

    let newSchedTasks = [];
    try {
      newSchedTasks = buildScheduledTasksFromTableSelection(selected, {
        isDryRun,
        mode,
        customTimeValue: customScheduleTime?.value || "",
        baseCustomTs,
        staggerEnabled,
        staggerStepMs,
      });
    } catch (err) {
      appendLog(`加入定时失败: ${err.message}`, "error");
      return;
    }

    btnEnqueueConfirm.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "ADD_SCHEDULE_TASKS",
        tasks: newSchedTasks,
      });

      if (resp && resp.ok) {
        const latestTasks = Array.isArray(resp?.res?.scheduledTasks) ? resp.res.scheduledTasks : null;
        if (latestTasks) {
          preloadedScheduleData = { scheduledTasks: latestTasks, schedulePaused: initialSchedulePausedFlag };
          scheduleDirty = true;
        } else {
          scheduleDirty = false;
          preloadedScheduleData = null;
        }
        closeEnqueueScheduleModal();
        appendLog(`已成功将 ${newSchedTasks.length} 条任务加入定时队列 [${isDryRun ? "演练" : "实盘"}]！`, "success");
        tabNavSchedule.click();
      } else {
        appendLog(`加入定时失败: ${resp?.error || "未知异常"}`, "error");
      }
    } catch (e) {
      appendLog(`加入定时异常: ${e.message}`, "error");
    } finally {
      btnEnqueueConfirm.disabled = false;
    }
  });

  function buildScheduledTasksFromTableSelection(selected, options = {}) {
    const {
      isDryRun = false,
      mode = "table",
      customTimeValue = "",
      baseCustomTs = 0,
      staggerEnabled = false,
      staggerStepMs = 5 * 60 * 1000,
    } = options;

    if (mode === "custom" && customTimeValue) {
      return selected.map((item, idx) => {
        const fireTimestamp = staggerEnabled ? (baseCustomTs + idx * staggerStepMs) : baseCustomTs;
        const fireTimeStr = formatDateTimeLocal(new Date(fireTimestamp)).replace("T", " ");
        return Object.assign({}, item, {
          dryRun: isDryRun,
          fireAtTimestamp: fireTimestamp,
          fireAtTime: fireTimeStr,
        });
      });
    }

    const nowMs = Date.now();
    const parsedItems = selected.map((item) => ({
      item,
      parsed: item.time ? parseTableTime(item.time) : null,
    }));

    // 将落在同一时间区间的任务按先后顺序均匀错峰分布到区间 [effectiveStart, endTs) 内
    const rangeGroups = new Map();
    for (const entry of parsedItems) {
      if (entry.parsed?.isRange) {
        const key = `${entry.parsed.startTs}_${entry.parsed.endTs}`;
        if (!rangeGroups.has(key)) rangeGroups.set(key, []);
        rangeGroups.get(key).push(entry);
      }
    }

    const rangeAssignments = new Map();
    for (const entries of rangeGroups.values()) {
      const { startTs, endTs } = entries[0].parsed;
      const effectiveStart = (nowMs > startTs && nowMs <= endTs) ? nowMs : startTs;
      const count = entries.length;
      entries.forEach((entry, idxInGroup) => {
        const fireTimestamp = (count > 1 && endTs > effectiveStart)
          ? Math.round(effectiveStart + ((endTs - effectiveStart) * idxInGroup) / count)
          : effectiveStart;
        rangeAssignments.set(entry, {
          fireTimestamp,
          fireTimeStr: new Date(fireTimestamp).toLocaleString(),
        });
      });
    }

    return parsedItems.map((entry) => {
      let fireTimestamp = 0;
      let fireTimeStr = "";
      if (entry.parsed?.isRange) {
        const assigned = rangeAssignments.get(entry);
        fireTimestamp = assigned.fireTimestamp;
        fireTimeStr = assigned.fireTimeStr;
      } else if (entry.parsed) {
        fireTimestamp = entry.parsed.ts;
        fireTimeStr = entry.parsed.text;
      } else {
        fireTimestamp = nowMs + 15 * 60 * 1000;
        fireTimeStr = new Date(fireTimestamp).toLocaleTimeString();
      }
      return Object.assign({}, entry.item, {
        dryRun: isDryRun,
        fireAtTimestamp: fireTimestamp,
        fireAtTime: fireTimeStr,
      });
    });
  }

  function normalizeTimeText(timeStr) {
    let s = String(timeStr || "")
      .replace(/：/g, ":")
      .replace(/(\d{1,2})[点时]半/g, (_, h) => `${h}:30`)
      .replace(/(\d{1,2})[点时](\d{1,2})?分?/g, (_, h, min) => `${h}:${String(min || "00").padStart(2, "0")}`)
      .trim();
    const to24 = (isPm, h, m, sec) => {
      let hr = Number(h);
      if (isPm && hr >= 1 && hr < 12) hr += 12;
      if (!isPm && hr === 12) hr = 0;
      return `${String(hr).padStart(2, "0")}:${m}${sec ? `:${sec}` : ""}`;
    };
    s = s.replace(/(上午|AM)\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/gi, (_, _p, h, m, sec) => to24(false, h, m, sec));
    s = s.replace(/(下午|晚上|PM)\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/gi, (_, _p, h, m, sec) => to24(true, h, m, sec));
    s = s.replace(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)/gi, (_, h, m, sec, p) => to24(p.toUpperCase() === "PM", h, m, sec));
    return s.trim();
  }

  function parseSingleDateTimePart(part, now, rawForError) {
    const fullDateMatch = part.match(/(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})[日号\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (fullDateMatch) {
      const year = fullDateMatch[1] ? parseInt(fullDateMatch[1], 10) : now.getFullYear();
      const month = parseInt(fullDateMatch[2], 10) - 1;
      const day = parseInt(fullDateMatch[3], 10);
      const hour = parseInt(fullDateMatch[4], 10);
      const minute = parseInt(fullDateMatch[5], 10);
      const sec = fullDateMatch[6] ? parseInt(fullDateMatch[6], 10) : 0;
      const target = new Date(year, month, day, hour, minute, sec, 0);
      if (target.getFullYear() !== year || target.getMonth() !== month || target.getDate() !== day || hour > 23 || minute > 59 || sec > 59) {
        throw new Error(`日期或时间无效: ${rawForError}`);
      }
      return { kind: "full", year, month, day, hour, minute, sec, ts: target.getTime() };
    }

    const dayOnly = part.match(/(?:^|[^\d])(\d{1,2})[日号]\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (dayOnly) {
      const day = parseInt(dayOnly[1], 10);
      const hour = parseInt(dayOnly[2], 10);
      const minute = parseInt(dayOnly[3], 10);
      const sec = dayOnly[4] ? parseInt(dayOnly[4], 10) : 0;
      if (day < 1 || day > 31 || hour > 23 || minute > 59 || sec > 59) throw new Error(`日期或时间无效: ${rawForError}`);
      const target = new Date(now.getFullYear(), now.getMonth(), day, hour, minute, sec, 0);
      if (target.getDate() !== day) throw new Error(`日期或时间无效: ${rawForError}`);
      return { kind: "day", day, hour, minute, sec, ts: target.getTime() };
    }

    const m = part.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (m) {
      const hour = Number(m[1]);
      const minute = Number(m[2]);
      const second = Number(m[3] || 0);
      if (hour > 23 || minute > 59 || second > 59) throw new Error(`时间无效: ${rawForError}`);
      const target = new Date(now.getTime());
      target.setHours(hour, minute, second, 0);
      return { kind: "time", hour, minute, sec: second, ts: target.getTime() };
    }

    if (/(?:\d{4}[-/年])?\d{1,2}[-/月]\d{1,2}|\d{1,2}[日号]/.test(part)) {
      throw new Error(`日期缺少具体时刻，无法排程: ${rawForError}`);
    }
    return null;
  }

  function parseTableTime(timeStr) {
    const raw = normalizeTimeText(timeStr);
    if (raw.startsWith("=")) {
      throw new Error(`时间公式尚未计算出结果，无法排程: ${raw}`);
    }
    const now = new Date();
    const nowMs = now.getTime();
    const graceMs = 30 * 60 * 1000;

    // 拆分时间区间（如 14:05-14:30、14:05~14:30、14:05至14:30、2026-11-27 14:05-14:30）
    const rangeParts = raw
      .split(/(?:\s*(?:[~～至到—–]|->|—>)\s*|\s+-\s+|(?<=\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*(?=\d{1,2}:))/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (rangeParts.length === 2) {
      const startPart = parseSingleDateTimePart(rangeParts[0], now, raw);
      const endPart = parseSingleDateTimePart(rangeParts[1], now, raw);
      if (!startPart || !endPart) {
        throw new Error(`时间区间格式无效: ${raw}`);
      }

      let startTs = startPart.ts;
      let endTs = endPart.ts;
      if (startPart.kind !== "time" && endPart.kind === "time") {
        const anchoredEnd = new Date(startTs);
        anchoredEnd.setHours(endPart.hour, endPart.minute, endPart.sec, 0);
        endTs = anchoredEnd.getTime();
      }

      if (startPart.kind === "time" && endPart.kind === "time") {
        if (endTs < startTs) endTs += 24 * 60 * 60 * 1000;
        if (endTs < nowMs - graceMs) {
          startTs += 24 * 60 * 60 * 1000;
          endTs += 24 * 60 * 60 * 1000;
        }
      } else if (startPart.kind === "day") {
        if (endTs < startTs) {
          if (endPart.kind === "time") endTs += 24 * 60 * 60 * 1000;
          else throw new Error(`时间区间无效: ${raw}`);
        }
        if (endTs < nowMs - graceMs) {
          const nextStart = new Date(now.getFullYear(), now.getMonth() + 1, startPart.day, startPart.hour, startPart.minute, startPart.sec, 0);
          if (nextStart.getDate() !== startPart.day) throw new Error(`日期或时间无效: ${raw}`);
          const spanMs = endTs - startTs;
          startTs = nextStart.getTime();
          endTs = startTs + spanMs;
        }
      } else if (endTs < startTs) {
        if (startPart.kind === "full" && endPart.kind === "time" && startPart.hour >= 18 && endPart.hour <= 6) {
          endTs += 24 * 60 * 60 * 1000;
        } else {
          throw new Error(`时间区间无效: ${raw}`);
        }
      }

      const effectiveTs = (nowMs > startTs && nowMs <= endTs) ? nowMs : startTs;
      return { ts: effectiveTs, startTs, endTs, isRange: true, text: new Date(effectiveTs).toLocaleString() };
    }

    const single = parseSingleDateTimePart(raw, now, raw);
    if (single) {
      let ts = single.ts;
      if (single.kind === "day" && ts < nowMs - graceMs) {
        const rolled = new Date(now.getFullYear(), now.getMonth() + 1, single.day, single.hour, single.minute, single.sec, 0);
        if (rolled.getDate() !== single.day) throw new Error(`日期或时间无效: ${raw}`);
        ts = rolled.getTime();
      } else if (single.kind === "time" && ts < nowMs - graceMs) {
        const rolled = new Date(ts);
        rolled.setDate(rolled.getDate() + 1);
        ts = rolled.getTime();
      }
      return { ts, text: new Date(ts).toLocaleString() };
    }

    const fallback = nowMs + 15 * 60 * 1000;
    return { ts: fallback, text: new Date(fallback).toLocaleTimeString() };
  }

  // ── 9. 定时管理与批量排程控制器 ──
  // 9.1 分类过滤芯片切换
  schedFilterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      schedFilterChips.forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      currentSchedFilter = chip.dataset.filter || "all";
      refreshScheduleQueue();
    });
  });

  // 9.2 来源文档与关键词筛选切换
  if (schedDocFilter) {
    schedDocFilter.addEventListener("change", (e) => {
      currentSchedDoc = e.target.value || "all";
      refreshScheduleQueue();
    });
  }

  if (btnOpenSchedDoc) {
    btnOpenSchedDoc.addEventListener("click", () => {
      const targetUrl = sanitizeHttpUrl(currentSchedDoc !== "all" ? currentSchedDoc : "");
      if (!targetUrl) return;
      if (chrome?.tabs?.create) {
        chrome.tabs.create({ url: targetUrl });
      } else {
        window.open(targetUrl, "_blank", "noopener,noreferrer");
      }
    });
  }

  if (btnClearSchedDoc) {
    btnClearSchedDoc.addEventListener("click", async () => {
      if (currentSchedDoc === "all") return;
      const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
      const docTasks = scheduledTasks.filter((t) => String(t?.docUrl || "").trim() === currentSchedDoc);
      const deletable = docTasks.filter((t) => t.status !== "firing");
      if (!deletable.length) {
        appendLog(docTasks.length ? "当前文档的任务正在发布中，暂不能清理" : "当前筛选文档下没有可清理的定时任务", "warn");
        return;
      }
      const docName = deletable[0]?.docName || "当前文档";
      const firingCount = docTasks.length - deletable.length;
      const tip = firingCount > 0 ? `\n（将跳过 ${firingCount} 条正在发布中的任务）` : "";
      if (!confirm(`确认清理「${docName}」下的 ${deletable.length} 条定时任务吗？${tip}`)) return;

      btnClearSchedDoc.disabled = true;
      try {
        const resp = await chrome.runtime.sendMessage({
          action: "BATCH_CANCEL_SCHEDULE",
          taskIds: deletable.map((t) => t.id),
        });
        if (resp && resp.ok) {
          deletable.forEach((t) => selectedSchedIds.delete(t.id));
          if (firingCount === 0) currentSchedDoc = "all";
          appendLog(`已清理「${docName}」的 ${deletable.length} 条定时任务`, "success");
          refreshScheduleQueue();
        } else {
          appendLog(`清理文档定时失败: ${resp?.error || "未知异常"}`, "error");
        }
      } catch (err) {
        appendLog(`清理文档定时异常: ${err.message}`, "error");
      } finally {
        btnClearSchedDoc.disabled = false;
      }
    });
  }

  const btnToggleSchedSearch = document.getElementById("btnToggleSchedSearch");
  const schedSearchDrawer = document.getElementById("schedSearchDrawer");
  const syncSchedSearchToggleState = () => {
    if (!btnToggleSchedSearch) return;
    const isOpen = Boolean(schedSearchDrawer && schedSearchDrawer.style.display !== "none");
    const hasQuery = Boolean(String(schedSearchInput?.value || "").trim());
    btnToggleSchedSearch.classList?.toggle("is-active", isOpen || hasQuery);
  };
  btnToggleSchedSearch?.addEventListener("click", () => {
    if (!schedSearchDrawer) return;
    const nextOpen = schedSearchDrawer.style.display === "none";
    schedSearchDrawer.style.display = nextOpen ? "flex" : "none";
    syncSchedSearchToggleState();
    if (nextOpen) schedSearchInput?.focus?.();
  });

  if (schedSearchInput) {
    schedSearchInput.addEventListener("input", debounceInBrowser(() => {
      syncSchedSearchToggleState();
      if (Array.isArray(cachedScheduledTasks) && cachedScheduledTasks.length > 0) {
        refreshScheduleQueue({
          scheduledTasks: cachedScheduledTasks,
          schedulePaused: Boolean(schedulePauseToggle?.checked),
        });
      } else {
        refreshScheduleQueue();
      }
    }, 120));
  }

  // 9.3 批量全选与反选
  let schedVisibleLimit = 40;
  let editModalExtraPollOptions = [];
  let editModalCustomPollDays = null;

  if (schedSelectAllCb) {
    schedSelectAllCb.addEventListener("change", (e) => {
      const isChecked = e.target.checked;
      const visibleCbs = schedListContainer.querySelectorAll(".sched-item-cb");
      visibleCbs.forEach((cb) => {
        if (cb.disabled) return;
        cb.checked = isChecked;
        const id = cb.dataset.id;
        if (isChecked) selectedSchedIds.add(id);
        else selectedSchedIds.delete(id);
        const card = document.getElementById(`sched-card-${id}`);
        if (card) card.classList.toggle("is-selected", isChecked);
      });
      updateBatchToolbarUI();
    });
  }

  if (btnSchedInvertSelect) {
    btnSchedInvertSelect.addEventListener("click", () => {
      const visibleCbs = schedListContainer.querySelectorAll(".sched-item-cb");
      visibleCbs.forEach((cb) => {
        if (cb.disabled) return;
        cb.checked = !cb.checked;
        const id = cb.dataset.id;
        if (cb.checked) selectedSchedIds.add(id);
        else selectedSchedIds.delete(id);
        const card = document.getElementById(`sched-card-${id}`);
        if (card) card.classList.toggle("is-selected", cb.checked);
      });
      updateBatchToolbarUI();
    });
  }

  // 9.4 批量立即发布
  if (btnBatchFireSched) {
    btnBatchFireSched.addEventListener("click", async () => {
      const targetIds = Array.from(selectedSchedIds);
      if (!targetIds.length) return;

      const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
      const targets = scheduledTasks.filter((t) => targetIds.includes(t.id) && t.status !== "done" && t.status !== "firing");
      if (!targets.length) {
        appendLog("所选任务均已发布完成或正在发布中", "warn");
        return;
      }

      const realCount = targets.filter((t) => t.dryRun === false).length;
      const dryCount = targets.length - realCount;
      const modeTip = realCount > 0
        ? `（含 ${realCount} 条【真实发博】${dryCount > 0 ? `、${dryCount} 条【安全演练】` : ""}）`
        : "（全部为安全演练）";
      if (!confirm(`确认要将已选中的 ${targets.length} 个定时任务执行【立即发布】吗？\n${modeTip}`)) return;

      btnBatchFireSched.disabled = true;
      btnBatchFireSched.title = "正在批量发布...";
      try {
        const resp = await chrome.runtime.sendMessage({
          action: "BATCH_FIRE_SCHEDULE",
          taskIds: targets.map((t) => t.id),
        });
        if (resp && resp.ok) {
          if (resp.res?.deferred) {
            appendLog(`当前有任务执行中，已将 ${targets.length} 条任务加入排队队列（第 ${resp.res.queuePosition || 1} 位），完成后将自动发布！`, "info");
          } else {
            appendLog(`已成功触发 ${targets.length} 条任务批量立即发布！`, "success");
          }
          selectedSchedIds.clear();
          refreshScheduleQueue();
        } else {
          appendLog(`批量发布失败: ${resp?.error || "未知异常"}`, "error");
        }
      } catch (err) {
        appendLog(`批量发布通讯异常: ${err.message}`, "error");
      } finally {
        btnBatchFireSched.disabled = false;
        btnBatchFireSched.title = "";
        refreshScheduleQueue();
      }
    });
  }

  // 9.5 批量取消/删除
  if (btnBatchDeleteSched) {
    btnBatchDeleteSched.addEventListener("click", async () => {
      const targetIds = Array.from(selectedSchedIds);
      if (!targetIds.length) return;

      if (!confirm(`确定要批量取消/删除选中的 ${targetIds.length} 项定时任务吗？`)) return;

      btnBatchDeleteSched.disabled = true;
      btnBatchDeleteSched.title = "正在删除...";
      try {
        const resp = await chrome.runtime.sendMessage({
          action: "BATCH_CANCEL_SCHEDULE",
          taskIds: targetIds,
        });
        if (resp && resp.ok) {
          appendLog(`已成功批量取消/删除 ${targetIds.length} 项任务！`, "success");
          selectedSchedIds.clear();
          refreshScheduleQueue();
        } else {
          appendLog(`批量删除失败: ${resp?.error || "未知异常"}`, "error");
        }
      } catch (err) {
        appendLog(`批量删除异常: ${err.message}`, "error");
      } finally {
        btnBatchDeleteSched.disabled = false;
        btnBatchDeleteSched.title = "";
        refreshScheduleQueue();
      }
    });
  }

  // 9.5b 批量顺延推迟
  async function handleBatchDelay(delayMinutes) {
    const targetIds = Array.from(selectedSchedIds);
    if (!targetIds.length) return;
    const allTasks = cachedScheduledTasks || [];
    const editable = allTasks.filter((t) => targetIds.includes(t.id) && (t.status === "pending" || t.status === "error"));
    if (!editable.length) {
      appendLog("所选任务均为发布中或已完成状态，无法推迟", "warn");
      return;
    }
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "BATCH_RESCHEDULE_TASKS",
        taskIds: editable.map((t) => t.id),
        options: { delayMinutes },
      });
      if (resp && resp.ok) {
        appendLog(`已将 ${editable.length} 条任务顺延 +${delayMinutes} 分钟！`, "success");
        selectedSchedIds.clear();
        refreshScheduleQueue();
      } else {
        appendLog(`批量推迟失败: ${resp?.error || "未知异常"}`, "error");
      }
    } catch (err) {
      appendLog(`批量推迟通讯异常: ${err.message}`, "error");
    }
  }

  btnBatchDelay15?.addEventListener("click", () => handleBatchDelay(15));
  btnBatchDelay30?.addEventListener("click", () => handleBatchDelay(30));

  // 9.6 更新批量操作栏 UI
  function updateBatchToolbarUI() {
    const allTasks = cachedScheduledTasks || [];
    const totalSelected = selectedSchedIds.size;
    if (schedSelectedCount) schedSelectedCount.textContent = totalSelected;
    if (schedBatchActions) {
      schedBatchActions.style.display = totalSelected > 0 ? "flex" : "none";
    }

    const visibleCbs = Array.from(schedListContainer.querySelectorAll(".sched-item-cb"));
    const selectableCbs = visibleCbs.filter((cb) => !cb.disabled);

    if (schedSelectAllCb) {
      if (selectableCbs.length > 0 && selectableCbs.every((cb) => cb.checked)) {
        schedSelectAllCb.checked = true;
        schedSelectAllCb.indeterminate = false;
      } else if (selectableCbs.some((cb) => cb.checked)) {
        schedSelectAllCb.checked = false;
        schedSelectAllCb.indeterminate = true;
      } else {
        schedSelectAllCb.checked = false;
        schedSelectAllCb.indeterminate = false;
      }
    }

    // 检查已选中有多少是可立即发布/改期的（非 done 且非 firing）
    const fireable = allTasks.filter((t) => selectedSchedIds.has(t.id) && t.status !== "done" && t.status !== "firing");

    if (btnBatchDelay15) btnBatchDelay15.disabled = fireable.length === 0;
    if (btnBatchDelay30) btnBatchDelay30.disabled = fireable.length === 0;

    if (btnBatchFireSched) {
      if (fireable.length > 0) {
        btnBatchFireSched.disabled = false;
        if (batchFireCount) batchFireCount.textContent = fireable.length;
      } else {
        btnBatchFireSched.disabled = true;
        if (batchFireCount) batchFireCount.textContent = "0";
      }
    }

    if (btnBatchDeleteSched) {
      if (totalSelected > 0) {
        btnBatchDeleteSched.disabled = false;
        if (batchDelCount) batchDelCount.textContent = totalSelected;
      } else {
        btnBatchDeleteSched.disabled = true;
        if (batchDelCount) batchDelCount.textContent = "0";
      }
    }
  }

  // 9.7 刷新排程列表
  btnRefreshSched.addEventListener("click", refreshScheduleQueue);

  if (btnClearDoneSched) {
    btnClearDoneSched.addEventListener("click", async () => {
      try {
        const resp = await chrome.runtime.sendMessage({ action: "CLEAR_DONE_SCHEDULE" });
        if (resp && resp.ok) {
          const cleared = resp.res?.cleared || 0;
          const kept = resp.res?.keptWriteBackFailed || 0;
          if (cleared === 0 && kept === 0) {
            appendLog("当前没有可清理的已完成记录", "info");
          } else {
            appendLog(`已清理 ${cleared} 条已完成记录${kept > 0 ? `（保留 ${kept} 条待补写文档条目）` : ""}`, "success");
          }
          selectedSchedIds.clear();
          refreshScheduleQueue();
        } else {
          appendLog(`清理已完成失败: ${resp?.error || "未知异常"}`, "error");
        }
      } catch (err) {
        appendLog(`清理已完成异常: ${err.message}`, "error");
      }
    });
  }

  if (btnClearAllSched) {
    btnClearAllSched.addEventListener("click", async () => {
      if (!confirm("⚠️ 确定要清空全部定时任务及后台闹钟吗？此操作不可逆！")) return;
      try {
        const resp = await chrome.runtime.sendMessage({ action: "CLEAR_ALL_SCHEDULE" });
        if (resp && resp.ok) {
          selectedSchedIds.clear();
          refreshScheduleQueue();
        } else {
          appendLog(`清空定时队列失败: ${resp?.error || "未知异常"}`, "error");
        }
      } catch (err) {
        appendLog(`清空定时队列异常: ${err.message}`, "error");
      }
    });
  }

  let scheduleRenderSeq = 0;
  async function refreshScheduleQueue(preloaded = null) {
    const seq = ++scheduleRenderSeq;
    if (!preloaded) {
      scheduleDirty = false;
      preloadedScheduleData = null;
    }
    const { scheduledTasks = [], schedulePaused = false } = (preloaded && Array.isArray(preloaded.scheduledTasks))
      ? preloaded
      : await chrome.storage.local.get(["scheduledTasks", "schedulePaused"]);
    if (seq !== scheduleRenderSeq) return;
    cachedScheduledTasks = scheduledTasks;
    const validSelectableIds = new Set(
      scheduledTasks.filter((t) => t && (t.status === "pending" || t.status === "error" || t.status === "done")).map((t) => t.id)
    );
    for (const sid of Array.from(selectedSchedIds)) {
      if (!validSelectableIds.has(sid)) selectedSchedIds.delete(sid);
    }
    updateBatchToolbarUI();
    schedQueueCount.textContent = `${scheduledTasks.length} 条`;

    // 若发现已到期的 pending 任务或残留 firing 任务且未暂停，主动唤醒后台扫描/自愈
    if (!schedulePaused) {
      const hasDuePending = scheduledTasks.some((t) => t.status === "pending" && Number(t.fireAtTimestamp || 0) <= Date.now() + 2000);
      const hasFiring = scheduledTasks.some((t) => t.status === "firing");
      if (hasDuePending || hasFiring) {
        try {
          chrome.runtime.sendMessage({ action: "SWEEP_DUE_SCHEDULES" }, () => {
            if (chrome.runtime.lastError) {}
          });
        } catch (_) {}
      }
    }

    // 统计各状态数量（将「已提交缺回执」及「真实发布写回失败」归入异常视图，避免藏在已完成里遗漏）
    const isScheduleTaskAbnormal = (t) => {
      if (!t) return false;
      if (t.status === "error") return true;
      if (t.submittedWithoutReceipt && !t.postUrl && !t.scatterPublish) return true;
      if (t.status === "done" && !t.dryRun && !t.preparedOnly && !t.scatterPublish && t.writeBackOk === false && Boolean(t.writeBackError)) {
        return true;
      }
      return false;
    };
    const countAll = scheduledTasks.length;
    const countPending = scheduledTasks.filter((t) => t.status === "pending" || t.status === "firing").length;
    const countDone = scheduledTasks.filter((t) => t.status === "done").length;
    const countError = scheduledTasks.filter((t) => isScheduleTaskAbnormal(t)).length;

    schedFilterChips.forEach((chip) => {
      const f = chip.dataset.filter;
      if (f === "all") chip.textContent = `全部 (${countAll})`;
      if (f === "pending") chip.textContent = `待触发 (${countPending})`;
      if (f === "done") chip.textContent = `已完成 (${countDone})`;
      if (f === "error") chip.textContent = `异常 (${countError})`;
    });

    const recentAbnormalList = scheduledTasks.filter(
      (t) => isScheduleTaskAbnormal(t) && isWithinNavErrorWindow(t.executedAt || t.updatedAt || t.fireAtTimestamp || t.createdAt)
    );
    const latestSchedErrTs = recentAbnormalList.reduce(
      (mx, t) => Math.max(mx, Number(t.executedAt || t.updatedAt || t.fireAtTimestamp || t.createdAt || 0)),
      0
    );
    updateNavBadge(schedBadge, countPending, recentAbnormalList.length, { asString: false, latestErrorTs: latestSchedErrTs });

    // 更新来源文档下拉选项 (精简文案防挤压)
    if (schedDocFilter) {
      const docMap = new Map();
      scheduledTasks.forEach((t) => {
        const u = String(t.docUrl || "").trim();
        const name = t.docName || "未知文档";
        if (u) {
          docMap.set(u, { name, count: (docMap.get(u)?.count || 0) + 1 });
        }
      });

      let optsHtml = `<option value="all">全部文档 (${countAll})</option>`;
      docMap.forEach((val, url) => {
        optsHtml += `<option value="${escapeHtml(url)}">${escapeHtml(val.name)} (${val.count})</option>`;
      });
      schedDocFilter.innerHTML = optsHtml;
      if (currentSchedDoc !== "all" && !docMap.has(currentSchedDoc)) {
        currentSchedDoc = "all";
      }
      schedDocFilter.value = currentSchedDoc;
      if (btnOpenSchedDoc) {
        const activeDocUrl = currentSchedDoc !== "all" ? sanitizeHttpUrl(currentSchedDoc) : "";
        btnOpenSchedDoc.style.display = activeDocUrl ? "inline-flex" : "none";
      }
      if (btnClearSchedDoc) {
        btnClearSchedDoc.style.display = currentSchedDoc !== "all" && docMap.has(currentSchedDoc) ? "inline-flex" : "none";
      }

      // 渲染横向文档胶囊条（有来源文档即展示，零隐藏一键直切与快捷操作）
      const docPillRail = document.getElementById("schedDocPillRail");
      if (docPillRail) {
        const shouldShowRail = docMap.size >= 1 || currentSchedDoc !== "all";
        if (!shouldShowRail) {
          docPillRail.style.display = "none";
          docPillRail.innerHTML = "";
        } else {
          const getDocBadge = (u) => {
            const s = String(u || "").toLowerCase();
            if (s.includes("docs.qq.com")) return `<span class="doc-platform-dot is-qq" aria-hidden="true">腾</span>`;
            if (s.includes("dingtalk.com") || s.includes("alidocs")) return `<span class="doc-platform-dot is-ding" aria-hidden="true">钉</span>`;
            return `<span class="doc-platform-dot is-generic" aria-hidden="true">表</span>`;
          };
          let railHtml = `<button type="button" class="sched-doc-pill${currentSchedDoc === "all" ? " active" : ""}" data-doc-url="all">全部文档 <span class="sched-doc-pill-cnt">${countAll}</span></button>`;
          docMap.forEach((val, url) => {
            const isAct = currentSchedDoc === url;
            railHtml += `<button type="button" class="sched-doc-pill${isAct ? " active" : ""}" data-doc-url="${escapeHtml(url)}" title="${escapeHtml(val.name)}">${getDocBadge(url)}<span class="sched-doc-pill-name">${escapeHtml(val.name)}</span><span class="sched-doc-pill-cnt">${val.count}</span></button>`;
          });
          docPillRail.innerHTML = railHtml;
          docPillRail.style.display = "flex";
          docPillRail.querySelectorAll(".sched-doc-pill").forEach((pillBtn) => {
            pillBtn.addEventListener("click", () => {
              const targetDoc = pillBtn.dataset.docUrl || "all";
              if (targetDoc === currentSchedDoc) return;
              currentSchedDoc = targetDoc;
              if (schedDocFilter) schedDocFilter.value = currentSchedDoc;
              refreshScheduleQueue({ scheduledTasks, schedulePaused });
            });
          });
        }
      }
    }

    // 过滤任务并按紧迫度排序：发布中 -> 异常 -> 待触发（时间升序） -> 已完成（时间降序）
    const schedQuery = String(schedSearchInput?.value || "").trim().toLowerCase();
    const statusOrder = { firing: 0, error: 1, pending: 2, done: 3 };
    const filteredTasks = scheduledTasks
      .filter((t) => {
        if (currentSchedFilter === "pending" && t.status !== "pending" && t.status !== "firing") return false;
        if (currentSchedFilter === "done" && t.status !== "done") return false;
        if (currentSchedFilter === "error" && !isScheduleTaskAbnormal(t)) return false;

        if (currentSchedDoc !== "all" && String(t.docUrl || "").trim() !== currentSchedDoc) return false;
        if (schedQuery) {
          const hitAcct = String(t.account || "").toLowerCase().includes(schedQuery);
          const hitContent = String(t.content || "").toLowerCase().includes(schedQuery);
          const hitDoc = String(t.docName || "").toLowerCase().includes(schedQuery);
          if (!hitAcct && !hitContent && !hitDoc) return false;
        }
        return true;
      })
      .slice()
      .sort((a, b) => {
        const oa = statusOrder[a.status] ?? 9;
        const ob = statusOrder[b.status] ?? 9;
        if (oa !== ob) return oa - ob;
        const ta = Number(a.fireAtTimestamp || a.createdAt || 0);
        const tb = Number(b.fireAtTimestamp || b.createdAt || 0);
        return a.status === "done" ? tb - ta : ta - tb;
      });

    schedListContainer.innerHTML = "";
    if (filteredTasks.length === 0) {
      schedListContainer.innerHTML = `<div class="empty-placeholder">${scheduledTasks.length === 0 ? "暂无定时任务，可在【文档发布】或【任务解析】中加入" : "当前筛选条件下无任务"}</div>`;
      updateBatchToolbarUI(scheduledTasks);
      return;
    }

    const schedFrag = typeof document.createDocumentFragment === "function" ? document.createDocumentFragment() : null;
    const schedTarget = schedFrag || schedListContainer;
    if (typeof schedVisibleLimit !== "number" || schedVisibleLimit < 40) {
      schedVisibleLimit = 40;
    }
    const visibleSchedTasks = (isBrowserPaint && filteredTasks.length > schedVisibleLimit)
      ? filteredTasks.slice(0, schedVisibleLimit)
      : filteredTasks;
    visibleSchedTasks.forEach((t, index) => {
      const card = document.createElement("div");
      card.className = "sched-item-card";
      card.id = `sched-card-${t.id}`;
      if (t.status === "pending") card.classList.add("is-pending");
      if (t.status === "firing") card.classList.add("is-firing");
      if (t.status === "done") card.classList.add("is-done");
      if (t.status === "error") card.classList.add("is-error");
      if (selectedSchedIds.has(t.id)) card.classList.add("is-selected");

      const docName = t.docName || `文档 ${t.docIndex || 1}`;
      const remainingSecs = Math.max(0, Math.round((t.fireAtTimestamp - Date.now()) / 1000));
      if (t.status === "pending" && remainingSecs <= 300) card.classList.add("is-soon");

      let statusClass = "pending";
      let statusText = "待触发";
      let countdownHtml = `<span class="sched-countdown" data-fire-at="${Number(t.fireAtTimestamp || 0)}">${formatRemaining(remainingSecs)}</span>`;

      if (t.status === "done") {
        const pendingReceipt = Boolean(t.submittedWithoutReceipt && !t.postUrl && !t.scatterPublish);
        const asyncWbPending = Boolean(t.writeBackPending && !t.writeBackOk && !t.writeBackError);
        statusClass = t.preparedOnly || t.dryRun !== false
          ? "pending"
          : (t.scatterPublish || t.writeBackOk ? "done" : asyncWbPending ? "firing" : (pendingReceipt || t.writeBackError) ? "error" : "done");
        statusText = t.preparedOnly
          ? "待人工发送"
          : t.dryRun !== false
            ? "演练完成"
            : t.scatterPublish
              ? "散列已提交"
              : (t.writeBackOk ? "已发布" : asyncWbPending ? "已发布（回写中...）" : pendingReceipt ? "待核对回执" : t.writeBackError ? "发布成功（回写失败）" : "已发布");
        countdownHtml = "";
      } else if (t.status === "firing") {
        statusClass = "firing";
        statusText = "发布中...";
        countdownHtml = "";
      } else if ((t.status === "pending" || t.status === "error") && t.queuedImmediate) {
        statusClass = "firing";
        statusText = "排队中...";
        countdownHtml = "";
      } else if (t.status === "error") {
        statusClass = "error";
        statusText = "异常";
        countdownHtml = "";
      }

      const cellHint = t.targetCell && t.targetCell !== "-" ? ` · ${escapeHtml(t.targetCell)}` : "";
      const rowHint = t.row && t.row !== "-" ? ` · #行${t.row}` : "";
      const pollMeta = t.poll ? `<span class="sched-sub-meta is-poll">📊 投票</span>` : "";
      const safeTaskId = escapeHtml(t.id);
      const safePostUrl = sanitizeHttpUrl(t.postUrl);
      const safeDocUrl = sanitizeHttpUrl(t.docUrl);
      const schedImgList = Array.isArray(t.imgUrls) ? t.imgUrls.filter(Boolean).slice(0, 9) : [];
      const imgMeta = schedImgList.length > 0
        ? `<span class="sched-sub-meta is-img btn-sched-img-preview" data-id="${safeTaskId}" title="点击放大预览全部配图">🖼️ ${schedImgList.length}图</span>`
        : "";
      const schedThumbsHtml = schedImgList.length > 0
        ? `<div class="task-images-row">${schedImgList.map((u, imgIdx) => {
            const needsFetch = (u.includes("alidocs.dingtalk.com") || isLocalImgUrl(u)) && !previewImageCache.has(u);
            const srcAttr = needsFetch ? "" : `src="${escapeHtml(getPreviewImageSrc(u))}" `;
            return `<img ${srcAttr}class="task-thumb-img" referrerpolicy="no-referrer" data-task-index="${index}" data-img-index="${imgIdx}" data-raw-url="${escapeHtml(u)}" data-needs-fetch="${needsFetch ? "1" : "0"}" title="点击放大预览配图 ${imgIdx + 1}">`;
          }).join("")}</div>`
        : "";

      const isChecked = selectedSchedIds.has(t.id);

      const isFiring = t.status === "firing";
      const localEditedMeta = (t.localOverrides && (t.localOverrides.account || t.localOverrides.content || t.localOverrides.imgUrls))
        ? `<span class="sched-sub-meta" style="color:#B45309;background:#FEF3C7;border:1px solid #FDE68A;padding:1px 5px;border-radius:4px;font-size:10px;font-weight:600;" title="已在插件中修改，发布将以插件内容为准（不改动云文档原文，仅回写链接）">已本地修改</span>`
        : "";
      const fullFireTime = String(t.fireAtTime || "").trim();
      const shortFireTime = fullFireTime.replace(/^\d{4}[/-]/, "").replace(/:\d{2}$/, "");
      const timeParts = shortFireTime.split(/\s+/);
      const tlDate = timeParts.length >= 2 ? timeParts[0] : "";
      const tlClock = timeParts.length >= 2 ? timeParts[1] : (shortFireTime || "--:--");
      card.innerHTML = `
        <div class="sched-timeline-gutter" title="${escapeHtml(fullFireTime)}">
          <span class="sched-tl-clock">${escapeHtml(tlClock)}</span>
          ${countdownHtml || (tlDate ? `<span class="sched-tl-date">${escapeHtml(tlDate)}</span>` : "")}
        </div>
        <input type="checkbox" class="task-item-cb sched-item-cb" data-id="${safeTaskId}" ${isChecked && !isFiring ? "checked" : ""} ${isFiring ? "disabled title=\"发布中不可勾选\"" : ""} style="margin-top: 5px;">
        <div class="sched-card-body">
          <div class="sched-card-header">
            <div class="sched-card-left-meta">
              <span class="sched-acct-name">${escapeHtml(t.account || "默认账号")}</span>
              ${localEditedMeta}
              ${pollMeta}
              ${imgMeta}
            </div>
            <div class="sched-card-right-status">
              <span class="sched-status-pill ledger-status-dot-pill ${statusClass}" title="${escapeHtml(t.error || t.writeBackError || "")}">${statusText}</span>
            </div>
          </div>

          <div class="sched-card-content" title="${escapeHtml(t.content)}">${escapeHtml(t.content)}</div>
          ${schedThumbsHtml}

          ${t.status === "error" && t.error ? `
            <div style="font-size:11px;color:#991B1B;background:#FEF2F2;padding:4px 8px;border-radius:4px;border:1px solid #FECACA;">
              异常原因: ${escapeHtml(t.error)}
            </div>
          ` : ""}
          ${t.status === "done" && !t.writeBackOk && t.writeBackError ? `
            <div style="font-size:11px;color:#92400E;background:#FFFBEB;padding:4px 8px;border-radius:4px;border:1px solid #FDE68A;">
              ${t.submittedWithoutReceipt && !t.postUrl ? "待核对" : "回写失败原因"}: ${escapeHtml(t.writeBackError)}
            </div>
          ` : ""}

          <div class="sched-card-footer">
            <div class="sched-card-tags">
              ${safeDocUrl
                ? `<a href="${escapeHtml(safeDocUrl)}" target="_blank" rel="noopener noreferrer" class="sched-sub-meta sched-doc-link" title="打开原文档: ${escapeHtml(safeDocUrl)}" style="color:var(--primary);text-decoration:none;font-weight:500;">${escapeHtml(docName)} ↗</a>`
                : `<span class="sched-sub-meta" title="${escapeHtml(docName)}">${escapeHtml(docName)}</span>`}
              ${t.dryRun !== false
                ? `<span class="sched-mode-dot is-dry">演练</span>`
                : `<span class="sched-sub-meta">写入 ${escapeHtml(t.targetCell && t.targetCell !== "-" ? t.targetCell : "无")}</span>`}
              ${safePostUrl ? `<a href="${escapeHtml(safePostUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--primary);text-decoration:none;font-weight:600;">微博直链 ↗</a>` : ""}
            </div>
            <div class="sched-card-actions">
              ${(t.status === "pending" || t.status === "error") ? `
                ${t.queuedImmediate
                  ? `<button type="button" class="sched-btn-clean btn-fire-now" data-id="${safeTaskId}" disabled title="已在排队队列中，前序任务完成后自动执行">排队中</button>`
                  : `<button type="button" class="sched-btn-clean primary btn-fire-now" data-id="${safeTaskId}">立即发布</button>`}
                <button type="button" class="sched-btn-clean btn-delay-10" data-id="${safeTaskId}" title="顺延10分钟">+10分</button>
                <button type="button" class="sched-btn-clean btn-edit-task" data-id="${safeTaskId}">编辑</button>
                <button type="button" class="sched-btn-clean danger btn-cancel-sched" data-id="${safeTaskId}">取消</button>
              ` : ""}
              ${(t.status === "done" && t.postUrl && !t.writeBackOk && !t.writeBackPending && t.dryRun === false && !t.preparedOnly && t.targetCell && t.targetCell !== "-" && t.docUrl) ? `
                <button type="button" class="sched-btn-clean primary btn-retry-writeback" data-id="${safeTaskId}">补写文档</button>
              ` : ""}
              ${t.status === "done" ? `
                <button type="button" class="sched-btn-clean btn-cancel-sched" data-id="${safeTaskId}">删除</button>
              ` : ""}
            </div>
          </div>
        </div>
      `;

      schedTarget.appendChild(card);
    });
    if (visibleSchedTasks.length < filteredTasks.length) {
      const moreSchedBtn = document.createElement("button");
      moreSchedBtn.type = "button";
      moreSchedBtn.className = "btn-sm btn-outline";
      moreSchedBtn.style.cssText = "width:100%;margin-top:6px;";
      moreSchedBtn.textContent = `🔽 显示更多定时记录（已显示 ${visibleSchedTasks.length} / ${filteredTasks.length} 条）`;
      moreSchedBtn.addEventListener("click", () => {
        schedVisibleLimit = (schedVisibleLimit || 40) + 40;
        refreshScheduleQueue({ scheduledTasks, schedulePaused });
      });
      schedTarget.appendChild(moreSchedBtn);
    }
    if (schedFrag) schedListContainer.appendChild(schedFrag);

    // 绑定卡片复选框
    schedListContainer.querySelectorAll(".sched-item-cb").forEach((cb) => {
      cb.addEventListener("change", (e) => {
        const id = e.target.dataset.id;
        if (e.target.checked) selectedSchedIds.add(id);
        else selectedSchedIds.delete(id);
        const card = document.getElementById(`sched-card-${id}`);
        if (card) card.classList.toggle("is-selected", e.target.checked);
        updateBatchToolbarUI();
      });
    });

    // 绑定单条操作
    schedListContainer.querySelectorAll(".btn-sched-img-preview").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const target = cachedScheduledTasks.find((t) => t.id === el.dataset.id);
        const imgs = Array.isArray(target?.imgUrls) ? target.imgUrls.filter(Boolean).slice(0, 9) : [];
        if (imgs.length > 0) {
          openImagePreview(imgs, 0, target.docUrl || "");
        }
      });
    });

    bindThumbImages(
      schedListContainer,
      (taskIdx) => (filteredTasks[taskIdx]?.imgUrls || []).filter(Boolean).slice(0, 9),
      (taskIdx) => filteredTasks[taskIdx]?.docUrl || ""
    );

    const schedLocalUrls = filteredTasks.flatMap((t) => (Array.isArray(t?.imgUrls) ? t.imgUrls : [])).filter((u) => isLocalImgUrl(u) && !previewImageCache.has(u));
    if (schedLocalUrls.length > 0) {
      hydrateLocalImagePreviews(schedLocalUrls).then(() => {
        schedListContainer.querySelectorAll(".task-thumb-img").forEach((img) => {
          const rawUrl = img.dataset?.rawUrl || "";
          if (isLocalImgUrl(rawUrl) && previewImageCache.has(rawUrl)) {
            img.src = previewImageCache.get(rawUrl);
            img.style.display = "";
          }
        });
      }).catch(() => {});
    }

    schedListContainer.querySelectorAll(".sched-card-content").forEach((el) => {
      el.addEventListener("click", () => {
        el.classList.toggle("is-expanded");
      });
    });

    schedListContainer.querySelectorAll(".btn-delay-10").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        try {
          const resp = await chrome.runtime.sendMessage({
            action: "BATCH_RESCHEDULE_TASKS",
            taskIds: [id],
            options: { delayMinutes: 10 },
          });
          if (!resp?.ok) throw new Error(resp?.error || "顺延失败");
          appendLog(`任务 [${id}] 已顺延 +10 分钟`, "success");
          await refreshScheduleQueue();
        } catch (err) {
          appendLog(`顺延失败: ${err.message}`, "error");
        }
      });
    });

    schedListContainer.querySelectorAll(".btn-fire-now").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const id = btn.dataset.id;
        btn.disabled = true;
        appendLog(`准备立即触发任务: [${id}]`, "info");
        try {
          const resp = await chrome.runtime.sendMessage({ action: "FIRE_SCHEDULE_NOW", taskId: id });
          if (!resp?.ok) throw new Error(resp?.error || "触发立即发布失败");
          if (resp.res?.deferred) {
            appendLog(`当前有任务执行中，任务 [${id}] 已加入排队队列（第 ${resp.res.queuePosition || 1} 位），完成后自动发布`, "info");
          }
          await refreshScheduleQueue();
        } catch (err) {
          appendLog(`立即发布失败: ${err.message}`, "error");
        } finally {
          btn.disabled = false;
        }
      });
    });

    schedListContainer.querySelectorAll(".btn-edit-task").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        openEditScheduleModal(id);
      });
    });

    schedListContainer.querySelectorAll(".btn-cancel-sched").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const id = btn.dataset.id;
        btn.disabled = true;
        try {
          const resp = await chrome.runtime.sendMessage({ action: "CANCEL_SCHEDULE_TASK", taskId: id });
          if (resp && resp.ok === false) {
            appendLog(`取消定时任务失败: ${resp.error || "未知异常"}`, "error");
            return;
          }
          selectedSchedIds.delete(id);
          refreshScheduleQueue();
        } catch (err) {
          appendLog(`取消定时任务异常: ${err?.message || err}`, "error");
        } finally {
          btn.disabled = false;
        }
      });
    });

    schedListContainer.querySelectorAll(".btn-retry-writeback").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        const target = cachedScheduledTasks.find((t) => t.id === id);
        if (!target) return;
        btn.disabled = true;
        btn.textContent = "⏳ 补写中...";
        try {
          const resp = await chrome.runtime.sendMessage({
            action: "RETRY_WRITE_BACK",
            payload: {
              scheduleId: target.id,
              docUrl: target.docUrl,
              docName: target.docName,
              row: target.row,
              targetCell: target.targetCell,
              targetSheetId: target.targetSheetId,
              postUrl: target.postUrl,
            },
          });
          if (!resp?.ok) {
            appendLog(`补写失败: ${resp?.error || "未知异常"}`, "error");
          }
        } catch (err) {
          appendLog(`补写通信异常: ${err?.message || String(err)}`, "error");
        } finally {
          refreshScheduleQueue();
        }
      });
    });

    updateBatchToolbarUI();
  }

  // 定时管理面板可见时，每秒局部刷新待触发倒计时，不重绘列表
  if (typeof setInterval === "function") {
    setInterval(() => {
      if (!panelSchedule || panelSchedule.style.display === "none" || !schedListContainer) return;
      const now = Date.now();
      schedListContainer.querySelectorAll(".sched-countdown[data-fire-at]").forEach((el) => {
        const fireAt = Number(el.dataset.fireAt || 0);
        if (!fireAt) return;
        const secs = Math.max(0, Math.round((fireAt - now) / 1000));
        el.textContent = formatRemaining(secs);
      });
    }, 1000);
  }

  // ── 9.8 编辑定时博文模态弹窗逻辑 ──
  async function openEditScheduleModal(taskId) {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    const task = scheduledTasks.find((t) => t.id === taskId);
    if (!task) return;

    editModalTaskId.value = task.id;
    editModalAccount.value = task.account || "";
    editModalContent.value = task.content || "";
    updateEditModalCharCount();

    editModalDateTime.value = task.fireAtTimestamp && Number.isFinite(new Date(task.fireAtTimestamp).getTime())
      ? formatDateTimeLocal(new Date(task.fireAtTimestamp))
      : "";

    const dryRadio = document.querySelector(`input[name="editModalDryRun"][value="${task.dryRun !== false ? "true" : "false"}"]`);
    if (dryRadio) dryRadio.checked = true;

    // 渲染配图（无云文档来源的任务支持增删本地配图）
    editModalImagesEditable = !String(task.docUrl || "").trim();
    editModalImages = sanitizeImgUrlsList(task.imgUrls);
    renderEditModalImages(task.docUrl || "");

    // 渲染投票配置（保留第 5~20 个选项及非标准有效期，防止保存时静默丢失）
    editModalExtraPollOptions = [];
    editModalCustomPollDays = null;
    if (task.poll) {
      if (editModalPollTitle) editModalPollTitle.value = task.poll.title || "";
      if (editModalPollOpt1) editModalPollOpt1.value = task.poll.options?.[0] || "";
      if (editModalPollOpt2) editModalPollOpt2.value = task.poll.options?.[1] || "";
      if (editModalPollOpt3) editModalPollOpt3.value = task.poll.options?.[2] || "";
      if (editModalPollOpt4) editModalPollOpt4.value = task.poll.options?.[3] || "";
      editModalExtraPollOptions = Array.isArray(task.poll.options) ? task.poll.options.slice(4).filter(Boolean) : [];
      const days = task.poll.days || 30;
      const dRadio = document.querySelector(`input[name="editPollDays"][value="${days}"]`);
      if (dRadio) {
        dRadio.checked = true;
      } else {
        document.querySelectorAll('input[name="editPollDays"]').forEach((r) => { r.checked = false; });
        editModalCustomPollDays = days;
      }
    } else {
      if (editModalPollTitle) editModalPollTitle.value = "";
      if (editModalPollOpt1) editModalPollOpt1.value = "";
      if (editModalPollOpt2) editModalPollOpt2.value = "";
      if (editModalPollOpt3) editModalPollOpt3.value = "";
      if (editModalPollOpt4) editModalPollOpt4.value = "";
      const defaultDayRadio = document.querySelector('input[name="editPollDays"][value="30"]');
      if (defaultDayRadio) defaultDayRadio.checked = true;
    }

    scheduleEditModal.style.display = "flex";
  }

  function renderEditModalImages(docUrl = "") {
    if (!editModalImagesGroup || !editModalImagesList) return;
    const modalImgs = sanitizeImgUrlsList(editModalImages);
    editModalImages = modalImgs;
    if (!editModalImagesEditable && modalImgs.length === 0) {
      editModalImagesGroup.style.display = "none";
      editModalImagesList.innerHTML = "";
      if (btnEditModalAddImages) btnEditModalAddImages.style.display = "none";
      return;
    }
    editModalImagesGroup.style.display = "block";
    if (editModalImagesLabel) {
      editModalImagesLabel.textContent = editModalImagesEditable
        ? `任务配图 (${modalImgs.length}/${MAX_WEIBO_IMAGES})`
        : "已绑定的素材图片";
    }
    if (btnEditModalAddImages) {
      btnEditModalAddImages.style.display = editModalImagesEditable && modalImgs.length < MAX_WEIBO_IMAGES ? "inline-flex" : "none";
    }
    if (!modalImgs.length) {
      editModalImagesList.innerHTML = `<span style="font-size:11px;color:var(--text-sub);">暂未绑定配图，可点击右上角添加（最多 9 张）</span>`;
      return;
    }
    editModalImagesList.innerHTML = modalImgs.map((u, imgIdx) => {
      const needsFetch = (u.includes("alidocs.dingtalk.com") || isLocalImgUrl(u)) && !previewImageCache.has(u);
      const srcAttr = needsFetch ? "" : `src="${escapeHtml(getPreviewImageSrc(u))}" `;
      const imgTag = `<img ${srcAttr}class="modal-thumb-img" referrerpolicy="no-referrer" data-img-index="${imgIdx}" data-raw-url="${escapeHtml(u)}" data-needs-fetch="${needsFetch ? "1" : "0"}" title="点击放大预览配图 ${imgIdx + 1}">`;
      if (!editModalImagesEditable) return imgTag;
      return `<div class="modal-thumb-wrap">${imgTag}<button type="button" class="hs-thumb-remove btn-del-modal-img" data-img-idx="${imgIdx}" title="移除该配图">✕</button></div>`;
    }).join("");
    bindThumbImages(editModalImagesList, modalImgs, docUrl);
    if (editModalImagesEditable) {
      editModalImagesList.querySelectorAll(".btn-del-modal-img").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const imgIdx = parseInt(btn.dataset.imgIdx, 10);
          if (Number.isInteger(imgIdx) && imgIdx >= 0 && imgIdx < editModalImages.length) {
            editModalImages.splice(imgIdx, 1);
            renderEditModalImages(docUrl);
          }
        });
      });
    }
    const uncachedLocal = modalImgs.filter((u) => isLocalImgUrl(u) && !previewImageCache.has(u));
    if (uncachedLocal.length > 0) {
      hydrateLocalImagePreviews(uncachedLocal).then(() => {
        patchHydratedImagesInContainer(editModalImagesList);
      }).catch(() => {});
    }
  }

  btnEditModalAddImages?.addEventListener("click", () => {
    editModalImageFileInput?.click();
  });

  editModalImageFileInput?.addEventListener("change", async (e) => {
    const files = Array.from(e.target?.files || []);
    if (e.target) e.target.value = "";
    if (!files.length || !editModalImagesEditable) return;
    const remain = Math.max(0, MAX_WEIBO_IMAGES - editModalImages.length);
    if (remain <= 0) {
      const msg = "单条微博最多支持上传 9 张配图！";
      showToast(msg, "warn");
      appendLog(msg, "warn");
      return;
    }
    try {
      const saved = await saveLocalImageAssets(files.slice(0, remain));
      if (!saved.length) return;
      editModalImages = sanitizeImgUrlsList([...editModalImages, ...saved.map((it) => it.url)]);
      renderEditModalImages("");
    } catch (err) {
      appendLog(`定时任务添加配图失败: ${err?.message || err}`, "error");
    }
  });

  function closeEditScheduleModal() {
    scheduleEditModal.style.display = "none";
  }

  if (btnEditModalClose) btnEditModalClose.addEventListener("click", closeEditScheduleModal);
  if (btnEditModalCancel) btnEditModalCancel.addEventListener("click", closeEditScheduleModal);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (imagePreviewModal && imagePreviewModal.style.display === "flex") {
      closeImagePreview();
    } else if (enqueueScheduleModal && enqueueScheduleModal.style.display === "flex") {
      closeEnqueueScheduleModal();
    } else if (scheduleEditModal && scheduleEditModal.style.display === "flex") {
      closeEditScheduleModal();
    }
  });

  // 弹窗快捷推迟芯片
  document.querySelectorAll("[data-edit-min]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const min = parseInt(btn.dataset.editMin, 10);
      const targetDate = new Date(Date.now() + min * 60 * 1000);
      editModalDateTime.value = formatDateTimeLocal(targetDate);
    });
  });

  document.querySelectorAll("[data-edit-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.editPreset;
      const targetDate = new Date();
      targetDate.setDate(targetDate.getDate() + 1);
      if (preset === "tomorrow-10") targetDate.setHours(10, 0, 0, 0);
      if (preset === "tomorrow-15") targetDate.setHours(15, 0, 0, 0);
      editModalDateTime.value = formatDateTimeLocal(targetDate);
    });
  });

  function updateEditModalCharCount() {
    const len = (editModalContent.value || "").length;
    if (editModalCharCount) editModalCharCount.textContent = `${len} 字`;
  }
  if (editModalContent) editModalContent.addEventListener("input", updateEditModalCharCount);

  // 保存修改
  if (btnEditModalSave) {
    btnEditModalSave.addEventListener("click", async () => {
      if (btnEditModalSave.disabled) return;
      const taskId = editModalTaskId.value;
      const newAccount = editModalAccount.value.trim();
      const newContent = editModalContent.value.trim();
      const newDateVal = editModalDateTime.value;

      if (!newContent) {
        const msg = "博文内容不能为空！";
        showToast(msg, "warn");
        appendLog(msg, "warn");
        return;
      }

      let fireTs = 0;
      let fireStr = "";
      if (newDateVal) {
        fireTs = new Date(newDateVal).getTime();
        if (!Number.isFinite(fireTs) || fireTs <= 0) {
          const msg = "计划发布时间格式无效！";
          showToast(msg, "warn");
          appendLog(msg, "warn");
          return;
        }
        fireStr = newDateVal.replace("T", " ");
      }

      // 提取附加投票配置
      let pollData = null;
      const pTitle = editModalPollTitle?.value.trim() || "";
      const pOpt1 = editModalPollOpt1?.value.trim() || "";
      const pOpt2 = editModalPollOpt2?.value.trim() || "";
      const pOpt3 = editModalPollOpt3?.value.trim() || "";
      const pOpt4 = editModalPollOpt4?.value.trim() || "";
      const extraOpts = Array.isArray(editModalExtraPollOptions) ? editModalExtraPollOptions : [];
      const hasVisiblePollInput = Boolean(pTitle || pOpt1 || pOpt2 || pOpt3 || pOpt4);
      const pollOpts = hasVisiblePollInput ? [pOpt1, pOpt2, pOpt3, pOpt4, ...extraOpts].filter(Boolean) : [];
      if ((pTitle || pollOpts.length > 0) && pollOpts.length < 2) {
        const msg = "附加投票至少需要 2 个有效选项（如需移除投票请清空投票标题和全部选项）！";
        showToast(msg, "warn");
        appendLog(msg, "warn");
        return;
      }
      if (pollOpts.length >= 2) {
        const checkedDayRadio = document.querySelector('input[name="editPollDays"]:checked');
        const days = checkedDayRadio ? parseInt(checkedDayRadio.value, 10) : (editModalCustomPollDays || 30);
        pollData = {
          title: pTitle || "投票",
          options: pollOpts,
          days: days,
        };
      }

      const editDryVal = document.querySelector('input[name="editModalDryRun"]:checked')?.value;
      const editDryUpdates = editDryVal != null ? { dryRun: editDryVal === "true" } : {};

      btnEditModalSave.disabled = true;
      try {
        const resp = await chrome.runtime.sendMessage({
          action: "UPDATE_SCHEDULE_TASK",
          taskId: taskId,
          updates: {
            account: newAccount,
            content: newContent,
            fireAtTimestamp: fireTs || null,
            fireAtTime: fireStr || null,
            poll: pollData,
            ...(editModalImagesEditable ? { imgUrls: sanitizeImgUrlsList(editModalImages) } : {}),
            ...editDryUpdates,
          },
        });
        if (resp && resp.ok) {
          appendLog(`定时任务 [${taskId}] 已成功保存修改！`, "success");
          closeEditScheduleModal();
          refreshScheduleQueue();
        } else {
          appendLog(`保存修改失败: ${resp?.error || "未知异常"}`, "error");
        }
      } catch (err) {
        appendLog(`保存修改通讯异常: ${err.message}`, "error");
      } finally {
        btnEditModalSave.disabled = false;
      }
    });
  }

  // 弹窗内立即发布
  if (btnEditModalFireNow) {
    btnEditModalFireNow.addEventListener("click", async () => {
      if (btnEditModalFireNow.disabled) return;
      const taskId = editModalTaskId.value;
      const newAccount = editModalAccount.value.trim();
      const newContent = editModalContent.value.trim();

      if (!newContent) {
        const msg = "博文内容不能为空！";
        showToast(msg, "warn");
        appendLog(msg, "warn");
        return;
      }

      // 提取附加投票配置
      let pollData = null;
      const pTitle = editModalPollTitle?.value.trim() || "";
      const pOpt1 = editModalPollOpt1?.value.trim() || "";
      const pOpt2 = editModalPollOpt2?.value.trim() || "";
      const pOpt3 = editModalPollOpt3?.value.trim() || "";
      const pOpt4 = editModalPollOpt4?.value.trim() || "";
      const extraOpts = Array.isArray(editModalExtraPollOptions) ? editModalExtraPollOptions : [];
      const hasVisiblePollInput = Boolean(pTitle || pOpt1 || pOpt2 || pOpt3 || pOpt4);
      const pollOpts = hasVisiblePollInput ? [pOpt1, pOpt2, pOpt3, pOpt4, ...extraOpts].filter(Boolean) : [];
      if ((pTitle || pollOpts.length > 0) && pollOpts.length < 2) {
        const msg = "附加投票至少需要 2 个有效选项（如需移除投票请清空投票标题和全部选项）！";
        showToast(msg, "warn");
        appendLog(msg, "warn");
        return;
      }
      if (pollOpts.length >= 2) {
        const checkedDayRadio = document.querySelector('input[name="editPollDays"]:checked');
        const days = checkedDayRadio ? parseInt(checkedDayRadio.value, 10) : (editModalCustomPollDays || 30);
        pollData = {
          title: pTitle || "投票",
          options: pollOpts,
          days: days,
        };
      }

      if (!confirm("确认对该任务执行【立即发布】吗？")) return;

      const editDryVal = document.querySelector('input[name="editModalDryRun"]:checked')?.value;
      const editDryUpdates = editDryVal != null ? { dryRun: editDryVal === "true" } : {};

      btnEditModalFireNow.disabled = true;
      try {
        const saved = await chrome.runtime.sendMessage({
          action: "UPDATE_SCHEDULE_TASK",
          taskId: taskId,
          updates: {
            account: newAccount,
            content: newContent,
            poll: pollData,
            ...(editModalImagesEditable ? { imgUrls: sanitizeImgUrlsList(editModalImages) } : {}),
            ...editDryUpdates,
          },
        });
        if (!saved?.ok) throw new Error(saved?.error || "保存任务失败，已取消立即发布");

        const fired = await chrome.runtime.sendMessage({ action: "FIRE_SCHEDULE_NOW", taskId: taskId });
        if (!fired?.ok) throw new Error(fired?.error || "触发立即发布失败");
        closeEditScheduleModal();
        appendLog(
          fired.res?.deferred
            ? `任务 [${taskId}] 已加入排队队列（第 ${fired.res.queuePosition || 1} 位），前序任务完成后自动发布`
            : `已触发任务: [${taskId}]`,
          "info"
        );
        refreshScheduleQueue();
      } catch (err) {
        appendLog(`触发立即发布异常: ${err.message}`, "error");
      } finally {
        btnEditModalFireNow.disabled = false;
      }
    });
  }

  function formatRemaining(secs) {
    if (secs <= 0) return "即将触发";
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    if (m >= 60) {
      const h = Math.floor(m / 60);
      return `${h}小时${m % 60}分后`;
    }
    return `${m}分${s}秒后`;
  }

  // ── 10. 日志与全局通信 ──
  function formatLogTime(ts = Date.now()) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function updateFooterStatusDot(level = "info") {
    if (!footerStatusDot) return;
    footerStatusDot.classList?.remove("is-success", "is-warn", "is-error");
    if (level === "error") footerStatusDot.classList?.add("is-error");
    else if (level === "warn") footerStatusDot.classList?.add("is-warn");
    else if (level === "success") footerStatusDot.classList?.add("is-success");
  }

  function updateErrorLogBadge() {
    const count = persistedErrorLogs.length;
    if (btnLogFilterError) {
      btnLogFilterError.textContent = `仅异常 (${count})`;
      btnLogFilterError.classList?.toggle("has-errors", count > 0);
    }
    if (headerLogErrorBadge) {
      headerLogErrorBadge.textContent = count > 99 ? "99+" : String(count);
      headerLogErrorBadge.style.display = count > 0 ? "inline-flex" : "none";
    }
    tabNavLogs?.classList?.toggle("has-errors", count > 0);
  }

  function buildLogItemElement(msg, type = "info", timeStr = null) {
    const time = timeStr || formatLogTime();
    const item = document.createElement("div");
    item.className = `log-item ${type}`;
    item.textContent = `[${time}] ${msg}`;
    return item;
  }

  function renderLogsByFilter() {
    if (!logWindow) return;
    const list = currentLogFilter === "error" ? persistedErrorLogs : allRunLogs;
    if (logStatusPeek && list.length > 0) {
      const latest = list[list.length - 1];
      if (latest) {
        logStatusPeek.textContent = String(latest.detail || "").substring(0, 48);
        updateFooterStatusDot(latest.level);
      }
    }
    const isLogHidden = (panelLogs && panelLogs.style.display === "none") || logWindow.classList?.contains("collapsed");
    if (isBrowserPaint && isLogHidden) {
      logsRenderDirty = true;
      return;
    }
    logsRenderDirty = false;
    logWindow.innerHTML = "";
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "log-item info";
      empty.textContent = currentLogFilter === "error" ? "最近 7 天暂无异常错误日志" : "暂无运行日志";
      logWindow.appendChild(empty);
      return;
    }
    const frag = typeof document.createDocumentFragment === "function" ? document.createDocumentFragment() : null;
    const target = frag || logWindow;
    for (let idx = list.length - 1; idx >= 0; idx--) {
      const entry = list[idx];
      if (!entry) continue;
      target.appendChild(buildLogItemElement(entry.detail, entry.level, entry.time));
    }
    if (frag) logWindow.appendChild(frag);
    logWindow.scrollTop = 0;
  }

  function setLogFilter(mode) {
    currentLogFilter = mode === "error" ? "error" : "all";
    btnLogFilterAll?.classList?.toggle("active", currentLogFilter === "all");
    btnLogFilterError?.classList?.toggle("active", currentLogFilter === "error");
    if (currentLogFilter === "error" && logWindow?.classList?.contains("collapsed")) {
      logWindow.classList.remove("collapsed");
      logArrow?.classList?.remove("collapsed");
    }
    renderLogsByFilter();
  }

  btnLogFilterAll?.addEventListener("click", (e) => {
    e?.stopPropagation?.();
    setLogFilter("all");
  });

  btnLogFilterError?.addEventListener("click", (e) => {
    e?.stopPropagation?.();
    setLogFilter("error");
  });

  function renderLogItem(msg, type = "info", timeStr = null, options = {}) {
    const time = timeStr || formatLogTime();
    if (!options.skipBuffer) {
      const entry = { time, detail: msg, level: type };
      allRunLogs.push(entry);
      if (allRunLogs.length > 400) allRunLogs.shift();
      if (type === "error") {
        persistedErrorLogs.push(entry);
        if (persistedErrorLogs.length > 500) persistedErrorLogs.shift();
        updateErrorLogBadge();
      }
    }
    if (logStatusPeek) logStatusPeek.textContent = String(msg || "").substring(0, 48);
    updateFooterStatusDot(type);
    if (currentLogFilter === "error" && type !== "error") {
      return;
    }
    const isNearTop = logWindow ? (logWindow.scrollTop < 32) : true;
    const item = buildLogItemElement(msg, type, time);
    if (typeof logWindow.prepend === "function") {
      logWindow.prepend(item);
    } else {
      logWindow.insertBefore(item, logWindow.firstChild || null);
    }
    if (isNearTop) {
      logWindow.scrollTop = 0;
    }
    if (type === "error" && logWindow?.classList.contains("collapsed")) {
      logWindow.classList.remove("collapsed");
      logArrow?.classList.remove("collapsed");
      if (logsRenderDirty) {
        renderLogsByFilter();
      }
    }
  }

  function showToast(msg, type = "info") {
    if (typeof document === "undefined" || typeof document.createElement !== "function") return;
    const container = document.getElementById("uiToastContainer");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = `ui-toast is-${type}`;
    toast.textContent = String(msg || "").slice(0, 120);
    container.appendChild(toast);
    while (container.children.length > 3) {
      container.removeChild(container.firstChild);
    }
    setTimeout(() => toast.classList.add("is-visible"), 10);
    setTimeout(() => {
      toast.classList.remove("is-visible");
      setTimeout(() => toast.remove(), 220);
    }, type === "error" ? 3600 : 2400);
  }

  function appendLog(msg, type = "info", options = {}) {
    const timeStr = formatLogTime();
    renderLogItem(msg, type, timeStr);
    if (type === "error") {
      chrome.runtime.sendMessage?.({ action: "RECORD_ERROR_LOG", detail: msg, level: "error", time: timeStr })?.catch?.(() => {});
    }
    if ((type === "success" || type === "error") && !options.silentToast) {
      showToast(msg, type);
    }
  }

  btnCopyLog?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const fallbackLines = Array.from(logWindow?.children || []).map((node) => node.textContent || "").filter(Boolean).join("\n");
    const text = String(logWindow?.innerText || logWindow?.textContent || fallbackLines || "").trim();
    if (!text) {
      appendLog("当前暂无日志可复制", "warn");
      return;
    }
    const ok = await writeTextToClipboard(text);
    if (ok) {
      const orig = btnCopyLog.textContent;
      btnCopyLog.textContent = "✅ 已复制";
      setTimeout(() => { btnCopyLog.textContent = orig; }, 1500);
    } else {
      appendLog("复制日志失败，请检查剪贴板权限", "error");
    }
  });

  btnClearLog.addEventListener("click", () => {
    if (currentLogFilter === "error") {
      persistedErrorLogs = [];
      updateErrorLogBadge();
      renderLogsByFilter();
      chrome.runtime.sendMessage({ action: "CLEAR_LOGS", scope: "error" }).catch(() => {});
    } else {
      allRunLogs = [];
      logWindow.innerHTML = "";
      chrome.runtime.sendMessage({ action: "CLEAR_LOGS", scope: "run" }).catch(() => {});
    }
  });

  let onHotsearchBatchProgress = null;
  const PENDING_BANNER_DISMISS_KEY = "__pendingActionCenterDismissed__";
  let pendingCenterSeq = 0;
  let pendingCenterTimer = null;
  function scheduleRefreshPendingActionCenter(delayMs = 200) {
    if (pendingCenterTimer) {
      clearTimeout(pendingCenterTimer);
      pendingCenterTimer = null;
    }
    if (delayMs > 0) {
      pendingCenterTimer = setTimeout(() => {
        pendingCenterTimer = null;
        refreshPendingActionCenter();
      }, delayMs);
    } else {
      refreshPendingActionCenter();
    }
  }

  chrome.runtime.onMessage.addListener((request) => {
    if (request.action === "HOTSEARCH_BATCH_PROGRESS" && typeof onHotsearchBatchProgress === "function") {
      onHotsearchBatchProgress(request);
    }
    if (request.action === "PLATFORM_LOGIN_STATUS_CHANGED") {
      refreshPlatformLoginBanner(request.state || null).catch(() => {});
    }
    if (request.action === "SCHEDULE_UPDATED") {
      scheduleDirty = false;
      preloadedScheduleData = null;
      refreshScheduleQueue().then(() => {
        if (scannedTasks.length > 0) renderTaskList(scannedTasks);
      });
      scheduleRefreshPendingActionCenter(isBrowserPaint ? 200 : 0);
    }

    if (request.action === "LEDGER_UPDATED") {
      if (panelLedger && panelLedger.style.display !== "none") {
        renderLedgerList();
      }
      scheduleRefreshPendingActionCenter(isBrowserPaint ? 200 : 0);
    }

    if (request.action === "TOPIC_PIN_UPDATED") {
      refreshTopicPinState({ tasksOnly: true });
      scheduleRefreshPendingActionCenter(isBrowserPaint ? 200 : 0);
    }

    if (request.action === "QUICK_POST_DRAFT_CLEARED") {
      const payload = request.payload || {};
      const expText = String(payload.content || "").trim();
      const expRepost = String(payload.repostUrl || "").trim();
      const curText = String(qpContentInput?.value || "").trim();
      const curRepost = String(qpRepostUrl?.value || "").trim();
      if (curText === expText && curRepost === expRepost && (curText || curRepost || qpImages.length > 0)) {
        clearQuickPostComposer({ clearAccounts: false });
      }
      if (payload.scatterPublish && btnQpScatterSend) {
        btnQpScatterSend.disabled = false;
      }
    }

    if (request.action === "QUICK_POST_DRAFT_UPDATED") {
      const payload = request.payload || {};
      const draft = payload.draft;
      const incomingImages = Array.isArray(payload.images) ? payload.images : [];
      for (const item of incomingImages) {
        if (item?.url && item.dataUrl) {
          setPreviewImageCache(item.url, item.dataUrl);
        }
        if (item?.url) {
          localImageMetaCache.set(item.url, {
            filename: item.filename || "weibo.jpg",
            mime: item.mime || "image/jpeg",
          });
        }
      }
      if (draft && typeof draft === "object") {
        quickPostLoaded = true;
        qpImageGen += 1;
        qpTopicStateMap = {};
        qpComfyManualOverride = null;
        if (Array.isArray(draft.accounts)) {
          qpSelectedAccounts = new Set(draft.accounts.map((a) => String(a || "").trim()).filter(Boolean));
        }
        if (qpContentInput && typeof draft.content === "string") {
          qpContentInput.value = draft.content;
        }
        if (qpRepostUrl && typeof draft.repostUrl === "string") {
          qpRepostUrl.value = draft.repostUrl;
        }
        if (qpCommentOriginal) {
          qpCommentOriginal.checked = Boolean(draft.commentOriginal);
        }
        qpImages = sanitizeParsedSharedImagesForStorage(draft.imgUrls);
        renderQuickPostAccounts();
        renderQuickPostImages();
        syncQuickPostRepostVisibility(Boolean(String(qpRepostUrl?.value || "").trim()));
        notifyQuickPostContentChanged({ saveDraft: false });
        if (qpDraftHint) {
          qpDraftHint.textContent = "已从微博页直发导入";
        }
      }
      if (payload.switchToQuickPost && activeTabName !== "quickPost" && !isMainTabHidden("quickPost")) {
        switchTab("quickPost");
      }
    }

    if (request.action === "TASK_PARSER_INPUT_UPDATED") {
      const payload = request.payload || {};
      const incomingImages = Array.isArray(payload.images) ? payload.images : [];
      for (const item of incomingImages) {
        if (item?.url && item.dataUrl) {
          setPreviewImageCache(item.url, item.dataUrl);
        }
        if (item?.url) {
          localImageMetaCache.set(item.url, {
            filename: item.filename || "weibo.jpg",
            mime: item.mime || "image/jpeg",
          });
        }
      }
      parsedDraftLoaded = true;
      parserImageGen += 1;
      const incomingTasks = Array.isArray(payload.parsedTasks) ? sanitizeParsedTasksForStorage(payload.parsedTasks) : [];
      parsedTaskGroups = incomingTasks;
      parserSharedImages = sanitizeParsedSharedImagesForStorage(incomingImages);
      if (taskParserInput) {
        taskParserInput.value = String(payload.inputText || "");
        taskParserInput.style.display = incomingTasks.length > 0 ? "none" : "block";
      }
      if (btnToggleParserInput) {
        btnToggleParserInput.textContent = incomingTasks.length > 0 ? "展开原文" : "收起原文";
      }
      renderParserSharedImages();
      renderParsedTasksPreview();
      if (payload.switchToParser && activeTabName !== "parser" && !isMainTabHidden("parser")) {
        switchTab("parser");
      }
      if (incomingTasks.length > 0 && payload.pollParsed) {
        const pTitle = String(payload.pollTitle || incomingTasks[0]?.poll?.title || "参与投票");
        const pCount = Number(payload.pollOptionCount || incomingTasks[0]?.poll?.options?.length || 0);
        appendLog(`🎉 已从微博页直发自动解析投票：【${pTitle}】（${pCount} 个选项）`, "success", { silentToast: true });
      } else {
        taskParserInput?.focus?.();
      }
    }

    if (request.action === "TASK_ITEM_COMPLETED") {
      const result = request.payload || {};
      const published = !result.dryRun && !result.preparedOnly;
      const card = document.getElementById(getTaskCardId(result));
      if (card) {
        card.classList.toggle("is-completed", published);
        const meta = card.querySelector(".sched-card-left-meta, .task-item-meta");
        if (meta) {
          let doneTag = meta.querySelector(".task-done-badge");
          if (!doneTag) {
            doneTag = document.createElement("span");
            meta.appendChild(doneTag);
          }
          doneTag.className = `sched-status-pill ${published ? "done" : "pending"} task-done-badge`;
          doneTag.textContent = result.preparedOnly
            ? (result.manualImagesRequired ? "📝 投票已装配，配图需人工补传" : "📝 投票已装配，待人工发送")
            : result.dryRun ? "🛡️ 演练完成，未发布或写回"
            : result.writeBackOk ? `✅ ${result.targetCell} 已写回`
            : result.writeBackPending ? "⏳ 已发布，异步回写中..."
            : result.writeBackError ? "⚠️ 已发布，回写失败"
            : "✅ 已发布，未写回";
          if (result.writeBackError) doneTag.title = result.writeBackError;
        }
      }
      if (published && result.writeBackOk) {
        const doneKey = getTaskCardId(result);
        const removed = removeScannedTasksByIds(new Set([doneKey]));
        if (removed > 0 || card) {
          renderTaskList(scannedTasks);
        }
      }
    }

    if (request.action === "PIPELINE_LOG") {
      const { detail, level, time } = request.payload;
      renderLogItem(detail, level, time);
    }

    if (request.action === "PIPELINE_PROGRESS") {
      const { stage, percentage, isRunning, activeJobs } = request.payload;
      if (typeof isRunning === "boolean") updatePipelineControls(isRunning);
      syncProgressUI(stage, percentage, !!isRunning, activeJobs);
    }
  });

  // ── 11. 开始即时发布 ──
  btnStart.addEventListener("click", async () => {
    if (btnStart.disabled) return;
    const validSlots = docSlots.filter((s) => s.url && s.url.trim().startsWith("http"));
    if (validSlots.length === 0) {
      appendLog("请先填入至少一个云文档链接！", "error");
      return;
    }

    const selectedTasks = getSelectedTasks();
    if (scannedTasks.length > 0 && selectedTasks.length === 0) {
      appendLog("当前未勾选任何任务行！", "warn");
      return;
    }

    saveSlotsConfig();

    const wasAlreadyRunning = pipelineRunning;
    btnStart.disabled = true;
    if (!wasAlreadyRunning) {
      updatePipelineControls(true);
      btnStart.disabled = true;
      syncProgressUI("正在启动多文档同步流水线...", 5, true);
    }

    try {
      const resp = await chrome.runtime.sendMessage({
        action: "START_PIPELINE",
        config: {
          docs: validSlots.map((s, idx) => ({
            id: s.id,
            name: s.name || `文档 ${idx + 1}`,
            url: s.url.trim(),
            linkCol: (s.linkCol || "H").trim().toUpperCase(),
            manualLinkCol: !!s.manualLinkCol,
          })),
          dryRun: dryRunToggle.checked,
          silentMode: silentModeToggle ? silentModeToggle.checked : true,
          selectedTasks: selectedTasks.length > 0 ? selectedTasks : null,
        },
      });

      if (resp && resp.ok) {
        if (resp.queued) {
          appendLog(`已加入排队队列（第 ${resp.queuePosition || 1} 位），前序任务完成后将自动开始发布`, "info");
        } else {
          appendLog(`处理完成: ${formatPipelineSummary(resp.summary)}`, "success");
        }
      } else {
        appendLog(`流水线报错: ${resp?.error || "未知异常"}`, "error");
      }
    } catch (err) {
      appendLog(`通讯异常: ${err.message}`, "error");
    } finally {
      await refreshPipelineControls();
    }
  });

  async function handleStopPipelineClick() {
    if (btnStop) btnStop.textContent = "⏳ 停止中...";
    if (btnGlobalStop) btnGlobalStop.textContent = "⏳ 停止中...";
    try {
      const resp = await chrome.runtime.sendMessage({ action: "STOP_PIPELINE" });
      appendLog(resp?.message || "已向后台发送停止指令", "warn");
    } catch (err) {
      appendLog(`停止失败: ${err.message}`, "error");
    } finally {
      await refreshPipelineControls();
    }
  }

  btnStop.addEventListener("click", handleStopPipelineClick);
  btnGlobalStop?.addEventListener("click", handleStopPipelineClick);

  // ── 12. 定时队列全局一键暂停 / 恢复控制器 ──
  async function updateSchedulePauseUI(pausedOverride = null) {
    const schedulePaused = typeof pausedOverride === "boolean"
      ? pausedOverride
      : Boolean((await chrome.storage.local.get(["schedulePaused"]))?.schedulePaused);
    initialSchedulePausedFlag = schedulePaused;
    if (btnTogglePauseSched) {
      if (schedulePaused) {
        btnTogglePauseSched.textContent = "恢复定时";
        btnTogglePauseSched.style.color = "#059669";
        btnTogglePauseSched.style.borderColor = "#6EE7B7";
      } else {
        btnTogglePauseSched.textContent = "暂停定时";
        btnTogglePauseSched.style.color = "#D97706";
        btnTogglePauseSched.style.borderColor = "#FCD34D";
      }
    }
    if (schedulePauseToggle) {
      schedulePauseToggle.checked = schedulePaused;
    }
    if (schedPausedBanner) {
      schedPausedBanner.style.display = schedulePaused ? "flex" : "none";
    }
    refreshPlatformLoginBanner().catch(() => {});
  }

  async function refreshPlatformLoginBanner(preloadedState = null) {
    const banner = document.getElementById("schedLoginExpiredBanner");
    const textEl = document.getElementById("schedLoginExpiredText");
    if (!banner) return;
    try {
      let loginState = preloadedState;
      if (!loginState) {
        const stored = await chrome.storage.local.get(["__platformLoginPrecheckState__"]).catch(() => ({}));
        loginState = stored?.__platformLoginPrecheckState__ || null;
      }
      const isExpired = loginState && loginState.status === "expired" && (Date.now() - Number(loginState.checkedAt || 0) < 60 * 60 * 1000);
      banner.style.display = isExpired ? "flex" : "none";
      if (isExpired && textEl) {
        const minsLeft = loginState.nextFireAt > Date.now()
          ? Math.max(1, Math.round((loginState.nextFireAt - Date.now()) / 60000))
          : 0;
        const hint = loginState.upcomingCount > 0 && minsLeft > 0
          ? `约 ${minsLeft} 分钟后有 ${loginState.upcomingCount} 条定时任务，请先重新登录`
          : `检测到登录凭证已失效（${loginState.reason || "未登录"}），请尽快重新登录`;
        textEl.innerHTML = `<b>发稿中台登录已失效</b>：${escapeHtml(hint)}`;
      }
    } catch (_) {}
  }

  document.getElementById("btnOpenPlatformLogin")?.addEventListener("click", () => {
    chrome.tabs?.create?.({ url: "https://ai-publish-platform.weibo.com/#/post", active: true });
  });

  document.getElementById("btnRecheckPlatformLogin")?.addEventListener("click", async () => {
    const btn = document.getElementById("btnRecheckPlatformLogin");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "检测中...";
    }
    try {
      const resp = await chrome.runtime.sendMessage({ action: "CHECK_PLATFORM_LOGIN_NOW" });
      if (resp?.status === "ok") {
        await refreshPlatformLoginBanner(resp);
        showToast("发稿中台登录态正常", "success");
      } else if (resp?.status === "expired") {
        await refreshPlatformLoginBanner(resp);
        showToast(`中台登录已失效（${resp.reason || "未登录"}），请重新登录`, "error");
      } else {
        showToast("尚未获取到中台登录凭证，请先打开一次发稿中台页", "info");
      }
    } catch (err) {
      showToast(`检测失败: ${err?.message || err}`, "error");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "重新检测";
      }
    }
  });

  schedulePauseToggle?.addEventListener("change", async () => {
    const newPaused = !!schedulePauseToggle.checked;
    await chrome.storage.local.set({ schedulePaused: newPaused });
    updateSchedulePauseUI();
    if (!newPaused) {
      chrome.runtime.sendMessage({ action: "SWEEP_DUE_SCHEDULES" }, () => { if (chrome.runtime.lastError) {} });
    }
    appendLog(newPaused ? "⏸️ 定时队列已全局暂停挂起" : "▶️ 定时队列已恢复正常触发", newPaused ? "warn" : "success");
  });

  allowDuplicateBypassToggle?.addEventListener("change", async () => {
    const enabled = !!allowDuplicateBypassToggle.checked;
    await chrome.storage.local.set({ allowDuplicateBypass: enabled });
    appendLog(
      enabled ? "🔓 已开启【临时放行同文案重发】：将跳过 15 分钟防重锁与 12 小时同文案拦截" : "🔒 已关闭【临时放行同文案重发】，恢复防重发保护",
      enabled ? "warn" : "info"
    );
  });

  btnTogglePauseSched?.addEventListener("click", async () => {
    const { schedulePaused = false } = await chrome.storage.local.get(["schedulePaused"]);
    const newPaused = !schedulePaused;
    await chrome.storage.local.set({ schedulePaused: newPaused });
    updateSchedulePauseUI();
    if (!newPaused) {
      chrome.runtime.sendMessage({ action: "SWEEP_DUE_SCHEDULES" }, () => { if (chrome.runtime.lastError) {} });
    }
    appendLog(newPaused ? "⏸️ 定时队列已全局暂停挂起，到期任务将不会自动触发" : "▶️ 定时队列已恢复正常，到期将准时自动触发发博", newPaused ? "warn" : "success");
  });

  btnResumeSchedQuick?.addEventListener("click", async () => {
    await chrome.storage.local.set({ schedulePaused: false });
    updateSchedulePauseUI();
    chrome.runtime.sendMessage({ action: "SWEEP_DUE_SCHEDULES" }, () => { if (chrome.runtime.lastError) {} });
    appendLog("▶️ 定时队列已恢复正常触发", "success");
  });

  // ── 13. 发博流水账本控制器 (Publish Ledger) ──
  async function writeTextToClipboard(text) {
    const content = String(text || "");
    if (!content) return false;
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(content);
        return true;
      } catch (_) {}
    }
    if (typeof document.createElement === "function" && document.body && typeof document.execCommand === "function") {
      try {
        const ta = document.createElement("textarea");
        ta.value = content;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select?.();
        const ok = document.execCommand("copy");
        ta.remove?.();
        return !!ok;
      } catch (_) {}
    }
    return false;
  }

  function formatLedgerCopyLine(item) {
    const acct = String(item?.account || "").trim();
    const url = String(item?.postUrl || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) return "";
    return acct ? `${acct} ${url}` : url;
  }

  function isLedgerDocSource(item) {
    return Boolean(item?.docUrl || (item?.docName && item.docName !== "任务解析" && item.docName !== "自由文本解析"));
  }

  function isLedgerPendingIssue(item) {
    if (!item || item.mode !== "真实发布") return false;
    if (item.submittedWithoutReceipt && !item.postUrl) return true;
    const needsDocWriteBack = Boolean(item.docUrl && item.targetCell && item.targetCell !== "-");
    if (item.writeBackPending && !item.writeBackError) return false;
    return Boolean(needsDocWriteBack && item.postUrl && !item.writeBackOk);
  }

  function formatLedgerDateGroupLabel(item) {
    const ts = Number(item?.timestamp || 0);
    if (!ts) {
      const timeStr = String(item?.time || "").trim();
      const dateMatch = timeStr.match(/^(\d{4}[-/]\d{1,2}[-/]\d{1,2})/);
      return dateMatch ? dateMatch[1] : "较早记录";
    }
    const d = new Date(ts);
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfItem = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((startOfToday - startOfItem) / 86400000);
    if (diffDays === 0) return "今天";
    if (diffDays === 1) return "昨天";
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  }

  function filterLedgerItems(publishLedger) {
    const query = (ledgerSearchInput?.value || "").trim().toLowerCase();
    const docFilter = ledgerDocFilter?.value || "all";
    const acctFilter = ledgerAccountFilter?.value || "all";
    return (publishLedger || []).filter((item) => {
      if (currentLedgerFilter === "doc" && !isLedgerDocSource(item)) return false;
      if (currentLedgerFilter === "parser" && isLedgerDocSource(item)) return false;
      if (currentLedgerFilter === "writeback_fail" && !isLedgerPendingIssue(item)) return false;
      if (currentLedgerFilter === "dry_draft" && (item.mode === "真实发布" || item.mode === "散列发布")) return false;
      if (docFilter !== "all" && (item.docName || "任务解析") !== docFilter) return false;
      if (acctFilter !== "all" && (item.account || "默认账号") !== acctFilter) return false;
      if (query) {
        const mAcct = String(item.account || "").toLowerCase().includes(query);
        const mContent = String(item.fullContent || item.contentSummary || "").toLowerCase().includes(query);
        const mDoc = String(item.docName || "").toLowerCase().includes(query);
        if (!mAcct && !mContent && !mDoc) return false;
      }
      return true;
    });
  }

  let ledgerVisibleLimit = 60;
  ledgerFilterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      ledgerVisibleLimit = 60;
      ledgerFilterChips.forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      currentLedgerFilter = chip.dataset.ledgerFilter || "all";
      renderLedgerList();
    });
  });

  async function getVisibleLedger() {
    const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
    const seen = new Set();
    return [...publishLedger, ...__unwrittenReceipts__].filter((item) => {
      if (!item) return false;
      if (!item.id) return true;
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }

  let ledgerRenderSeq = 0;
  async function renderLedgerList() {
    if (!ledgerListContainer) return;
    const seq = ++ledgerRenderSeq;
    const publishLedger = await getVisibleLedger();
    if (seq !== ledgerRenderSeq) return;

    // 保留用户正在输入的补录链接/单元格草稿，避免后台广播重绘冲掉输入内容
    const savedManualUrls = new Map();
    const savedRetryCells = new Map();
    ledgerListContainer.querySelectorAll(".ledger-manual-url[data-ledger-id]").forEach((inp) => {
      if (inp.value) savedManualUrls.set(inp.dataset.ledgerId, inp.value);
    });
    ledgerListContainer.querySelectorAll(".ledger-retry-cell[data-ledger-id]").forEach((inp) => {
      if (inp.value) savedRetryCells.set(inp.dataset.ledgerId, inp.value);
    });

    // 填充文档筛选下拉框
    if (ledgerDocFilter) {
      const docCounts = new Map();
      publishLedger.forEach((i) => {
        const name = i.docName || "任务解析";
        docCounts.set(name, (docCounts.get(name) || 0) + 1);
      });
      const curVal = ledgerDocFilter.value;
      const docOpts = [`<option value="all">全部来源文档 (${publishLedger.length})</option>`];
      docCounts.forEach((count, name) => {
        docOpts.push(`<option value="${escapeHtml(name)}">${escapeHtml(name)} (${count})</option>`);
      });
      ledgerDocFilter.innerHTML = docOpts.join("");
      ledgerDocFilter.value = (curVal && docCounts.has(curVal)) ? curVal : "all";
    }

    // 填充账号筛选下拉框
    if (ledgerAccountFilter) {
      const acctCounts = new Map();
      publishLedger.forEach((i) => {
        const name = i.account || "默认账号";
        acctCounts.set(name, (acctCounts.get(name) || 0) + 1);
      });
      const curAcct = ledgerAccountFilter.value;
      const acctOpts = [`<option value="all">全部账号 (${acctCounts.size})</option>`];
      acctCounts.forEach((count, name) => {
        acctOpts.push(`<option value="${escapeHtml(name)}">${escapeHtml(name)} (${count})</option>`);
      });
      ledgerAccountFilter.innerHTML = acctOpts.join("");
      ledgerAccountFilter.value = (curAcct && acctCounts.has(curAcct)) ? curAcct : "all";
    }

    // 更新“待处理”芯片角标数量与一键清空按钮
    const pendingIssueCount = publishLedger.filter(isLedgerPendingIssue).length;
    ledgerFilterChips.forEach((chip) => {
      if (chip.dataset?.ledgerFilter === "writeback_fail") {
        chip.textContent = pendingIssueCount > 0 ? `待处理 (${pendingIssueCount})` : "待处理";
      }
    });
    if (btnClearPendingLedger) {
      btnClearPendingLedger.style.display = pendingIssueCount > 0 ? "inline-flex" : "none";
      btnClearPendingLedger.textContent = pendingIssueCount > 0 ? `清空待处理 (${pendingIssueCount})` : "清空待处理";
    }
    const btnToggleLedgerAdv = document.getElementById("btnToggleLedgerAdvFilter");
    if (btnToggleLedgerAdv) {
      const hasAdvActive = (ledgerDocFilter?.value || "all") !== "all"
        || (ledgerAccountFilter?.value || "all") !== "all"
        || (ledgerGroupMode?.value || "time") !== "time";
      btnToggleLedgerAdv.classList.toggle("has-active-filter", hasAdvActive);
    }

    const filtered = filterLedgerItems(publishLedger);

    if (ledgerCountBadge) {
      ledgerCountBadge.textContent = `${filtered.length} / ${publishLedger.length} 条`;
    }

    ledgerListContainer.innerHTML = "";
    if (filtered.length === 0) {
      ledgerListContainer.innerHTML = `<div class="empty-placeholder">${publishLedger.length === 0 ? "暂无历史发博流水记录。每次成功发博后，此处将自动记录" : "未找到匹配的历史发博记录"}</div>`;
      return;
    }

    const buildLedgerCard = (item, idx) => {
      const card = document.createElement("div");
      card.className = "ledger-item-card";
      const copyLine = formatLedgerCopyLine(item);
      const cleanPostUrl = sanitizeHttpUrl(item.postUrl);
      const copyUrlBtnHtml = cleanPostUrl
        ? `<button type="button" class="sched-btn-clean btn-copy-ledger-url" data-idx="${idx}" title="仅复制博文链接">复制链接</button>`
        : "";
      const copyBtnHtml = copyLine
        ? `<button type="button" class="sched-btn-clean btn-copy-ledger-item" data-idx="${idx}" title="复制账号名和博文链接">账号+链接</button>`
        : "";
      const canRetryWriteBack = item.mode === "真实发布" && item.postUrl && !item.writeBackOk && !(item.writeBackPending && !item.writeBackError) && item.targetCell && item.targetCell !== "-" && item.docUrl;
      const retryCellVal = (item.id && savedRetryCells.has(item.id)) ? savedRetryCells.get(item.id) : item.targetCell;
      const retryWriteBackBtnHtml = canRetryWriteBack
        ? `<input type="text" class="doc-slot-col-input ledger-retry-cell" data-idx="${idx}" data-ledger-id="${escapeHtml(item.id || "")}" maxlength="8" value="${escapeHtml(retryCellVal)}" title="可修改补写单元格（如 H9）" style="width:40px;"><button type="button" class="sched-btn-clean primary btn-retry-ledger-writeback" data-idx="${idx}">补写文档</button>`
        : "";
      const hasDocTargetForManual = Boolean(item.docUrl && item.targetCell && item.targetCell !== "-");
      const savedManualVal = (item.id && savedManualUrls.has(item.id)) ? savedManualUrls.get(item.id) : "";
      const manualReceiptHtml = item.id && item.mode === "真实发布" && item.submittedWithoutReceipt && !item.postUrl
        ? `<div style="display:flex;gap:6px;margin:8px 0;"><input class="ledger-manual-url" data-ledger-id="${escapeHtml(item.id)}" type="url" value="${escapeHtml(savedManualVal)}" placeholder="粘贴已发布微博链接" aria-label="微博链接" style="flex:1;min-width:0;"><button type="button" class="sched-btn-clean primary btn-manual-receipt" data-idx="${idx}">${hasDocTargetForManual ? "保存并补写" : "保存链接"}</button></div>`
        : "";
      const resolvePendingHtml = item.id && item.mode === "真实发布" && item.submittedWithoutReceipt && !item.postUrl
        ? `<button type="button" class="sched-btn-clean btn-resolve-pending" data-idx="${idx}" title="仅在你已到中台确认该账号确实没有发布成功时使用">已核实未发布，解除阻断</button>`
        : "";
      const writeBackWarnHtml = (!item.writeBackOk && item.writeBackError)
        ? `<div style="font-size:11px;color:#92400E;background:#FFFBEB;padding:4px 8px;border-radius:4px;border:1px solid #FDE68A;">回写失败原因: ${escapeHtml(item.writeBackError)}</div>`
        : (!item.writeBackOk && item.writeBackPending)
          ? `<div style="font-size:11px;color:#1D4ED8;background:#EFF6FF;padding:4px 8px;border-radius:4px;border:1px solid #BFDBFE;">⏳ 后台正在异步回写云文档 ${escapeHtml(item.targetCell || "")}...</div>`
          : "";
      const isDoc = isLedgerDocSource(item);
      const sourceBadgeHtml = `<span class="ledger-source-pill ${isDoc ? "is-doc" : "is-parser"}">${isDoc ? "云文档" : "任务解析"}</span>`;
      const rawDocName = String(item.docName || "").trim();
      const rowLabel = item.row ? `第 ${item.row} 行` : "";
      const subMetaParts = [];
      if (isDoc && rawDocName && rawDocName !== "云文档") subMetaParts.push(rawDocName);
      if (rowLabel) subMetaParts.push(rowLabel);
      const triggerTxt = String(item.trigger || "").trim();
      if (triggerTxt && triggerTxt !== "即时同步" && triggerTxt !== "即时") subMetaParts.push(triggerTxt);
      const subMetaStr = subMetaParts.join(" · ");
      const fullTimeStr = String(item.time || "").trim();
      const shortTimeStr = fullTimeStr.replace(/^\d{4}[/-]/, "").replace(/:\d{2}$/, "");
      const isLiveMode = item.mode === "真实发布" || item.mode === "散列发布";
      card.innerHTML = `
        <div class="ledger-item-body">
          <div class="sched-card-header">
            <div class="sched-card-left-meta">
              <span class="sched-acct-name">${escapeHtml(item.account || "默认账号")}</span>
              ${sourceBadgeHtml}
              ${subMetaStr ? `<span class="sched-sub-meta">${escapeHtml(subMetaStr)}</span>` : ""}
            </div>
            <div class="sched-card-right-status">
              <span class="sched-time-text" title="${escapeHtml(fullTimeStr)}">${escapeHtml(shortTimeStr || fullTimeStr)}</span>
              <span class="sched-status-pill ledger-status-dot-pill ${isLiveMode ? "done" : "pending"}">${escapeHtml(item.mode || "发布")}</span>
            </div>
          </div>
          <div class="sched-card-content ledger-content-toggle" data-idx="${idx}" title="点击切换完整正文">${escapeHtml(item.contentSummary || item.fullContent || item.content || "")}</div>
          ${item.submittedWithoutReceipt ? '<div style="color:#92400E;font-size:11px;">已提交但未取得回执，请核对账号和正文后补录链接</div>' : ""}
          ${manualReceiptHtml}
          ${resolvePendingHtml}
          ${writeBackWarnHtml}
          <div class="sched-card-footer" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div class="sched-card-tags">
              ${sanitizeHttpUrl(item.postUrl) ? `<a href="${escapeHtml(sanitizeHttpUrl(item.postUrl))}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(item.postUrl)}" style="color:var(--primary);text-decoration:none;font-weight:600;">查看微博 ↗</a>` : `<span style="color:var(--text-sub);font-size:11px;">${item.submittedWithoutReceipt ? "待人工核对链接" : item.mode === "散列发布" ? "散列发布（无需取链）" : "无链接（演练/草稿）"}</span>`}
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              ${retryWriteBackBtnHtml}
              ${copyUrlBtnHtml}
              ${copyBtnHtml}
            </div>
          </div>
        </div>
      `;
      return card;
    };

    const ledgerFrag = typeof document.createDocumentFragment === "function" ? document.createDocumentFragment() : null;
    const ledgerTarget = ledgerFrag || ledgerListContainer;
    const groupMode = ledgerGroupMode?.value || "time";
    if (groupMode === "doc" || groupMode === "date") {
      const groups = new Map();
      filtered.forEach((item, idx) => {
        const key = groupMode === "doc" ? (item.docName || "任务解析") : formatLedgerDateGroupLabel(item);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ item, idx });
      });

      groups.forEach((entries, groupKey) => {
        const groupId = `${groupMode}:${groupKey}`;
        const isCollapsed = collapsedLedgerGroups.has(groupId);
        const liveCount = entries.filter(({ item }) => item.mode === "真实发布").length;
        const issueCount = entries.filter(({ item }) => isLedgerPendingIssue(item)).length;
        const groupLines = entries
          .filter(({ item }) => item.mode === "真实发布")
          .map(({ item }) => formatLedgerCopyLine(item))
          .filter(Boolean);

        const wrap = document.createElement("div");
        wrap.className = "ledger-group-wrap";

        const header = document.createElement("div");
        header.className = "ledger-group-header";
        header.innerHTML = `
          <span>${isCollapsed ? "▶" : "▼"} ${groupMode === "doc" ? "📁" : "📅"} ${escapeHtml(groupKey)}</span>
          <div class="ledger-group-meta">
            <span>共 ${entries.length} 条${liveCount ? ` · 真实 ${liveCount}` : ""}${issueCount ? ` · ⚠️ 异常 ${issueCount}` : ""}</span>
            ${groupLines.length ? `<button type="button" class="sched-btn-clean btn-copy-ledger-group" title="复制本组全部账号与链接">📋 复制本组</button>` : ""}
          </div>
        `;

        const body = document.createElement("div");
        body.className = "ledger-group-body";
        if (isCollapsed) body.style.display = "none";

        entries.forEach(({ item, idx }) => {
          body.appendChild(buildLedgerCard(item, idx));
        });

        header.addEventListener("click", (e) => {
          if (e.target?.closest?.(".btn-copy-ledger-group")) return;
          if (collapsedLedgerGroups.has(groupId)) collapsedLedgerGroups.delete(groupId);
          else collapsedLedgerGroups.add(groupId);
          renderLedgerList();
        });

        const groupCopyBtn = header.querySelector?.(".btn-copy-ledger-group");
        if (groupCopyBtn) {
          groupCopyBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const ok = await writeTextToClipboard(groupLines.join("\n"));
            if (ok) {
              groupCopyBtn.textContent = "✅ 已复制";
              setTimeout(() => { groupCopyBtn.textContent = "📋 复制本组"; }, 1500);
              appendLog(`📋 已复制分组 [${groupKey}] 共 ${groupLines.length} 条账号与链接`, "success");
            }
          });
        }

        wrap.appendChild(header);
        wrap.appendChild(body);
        ledgerTarget.appendChild(wrap);
      });
    } else {
      const visibleSlice = isBrowserPaint && filtered.length > ledgerVisibleLimit
        ? filtered.slice(0, ledgerVisibleLimit)
        : filtered;
      visibleSlice.forEach((item, idx) => {
        ledgerTarget.appendChild(buildLedgerCard(item, idx));
      });
      if (visibleSlice.length < filtered.length) {
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "btn-sm btn-outline";
        moreBtn.style.cssText = "width:100%;margin-top:6px;";
        moreBtn.textContent = `🔽 显示更多记录（已显示 ${visibleSlice.length} / ${filtered.length} 条）`;
        moreBtn.addEventListener("click", () => {
          ledgerVisibleLimit += 120;
          renderLedgerList();
        });
        ledgerTarget.appendChild(moreBtn);
      }
    }
    if (ledgerFrag) ledgerListContainer.appendChild(ledgerFrag);

    ledgerListContainer.querySelectorAll(".ledger-content-toggle").forEach((el) => {
      el.addEventListener("click", () => {
        const idx = parseInt(el.dataset.idx, 10);
        const item = filtered[idx];
        if (!item) return;
        const expanded = el.classList.toggle("is-expanded");
        el.textContent = expanded ? (item.fullContent || item.content || item.contentSummary || "") : (item.contentSummary || item.fullContent || item.content || "");
      });
    });

    ledgerListContainer.querySelectorAll(".btn-resolve-pending").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const item = filtered[parseInt(btn.dataset.idx, 10)];
        if (!item) return;
        if (!confirm(`⚠️ 请先到中台确认账号【${item.account || "默认账号"}】确实没有发布成功。\n\n解除后将允许相同账号与正文重新发布；若实际已发布，将造成重复发博。\n\n确定已核实未发布并解除阻断吗？`)) return;
        btn.disabled = true;
        try {
          const resp = await chrome.runtime.sendMessage({ action: "RESOLVE_PENDING_SUBMISSION", payload: { ledgerId: item.id } });
          if (!resp?.ok) appendLog(`解除阻断失败: ${resp?.error || "未知异常"}`, "error");
          else appendLog("已解除待核对阻断，该账号与正文可重新发布", "success");
        } catch (err) {
          appendLog(`解除阻断通信异常: ${err?.message || String(err)}`, "error");
        } finally { await renderLedgerList(); }
      });
    });

    ledgerListContainer.querySelectorAll(".btn-manual-receipt").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const item = filtered[parseInt(btn.dataset.idx, 10)];
        const postUrl = btn.parentElement?.querySelector(".ledger-manual-url")?.value.trim();
        if (!item || !postUrl) { appendLog("请输入微博链接", "error"); return; }
        btn.disabled = true;
        try {
          const resp = await chrome.runtime.sendMessage({ action: "MANUAL_RECEIPT_WRITE_BACK", payload: { ledgerId: item.id, postUrl } });
          if (!resp?.ok) appendLog(`人工补录失败: ${resp?.error || "未知异常"}`, "error");
          else appendLog("微博链接已保存并补写成功", "success");
        } catch (err) {
          appendLog(`人工补录通信异常: ${err?.message || String(err)}`, "error");
        } finally { await renderLedgerList(); }
      });
    });

    ledgerListContainer.querySelectorAll(".btn-retry-ledger-writeback").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = parseInt(btn.dataset.idx, 10);
        const item = filtered[idx];
        if (!item) return;
        const cellInput = btn.parentElement?.querySelector?.(".ledger-retry-cell");
        const overrideTargetCell = String(cellInput?.value || "").trim().toUpperCase();
        if (overrideTargetCell && !/^[A-Z]+[1-9]\d*$/.test(overrideTargetCell)) {
          appendLog(`补写失败: 目标单元格坐标无效 (${overrideTargetCell})，示例格式为 H9`, "error");
          return;
        }
        btn.disabled = true;
        btn.textContent = "⏳ 补写中...";
        try {
          const resp = await chrome.runtime.sendMessage({
            action: "RETRY_WRITE_BACK",
            payload: {
              ledgerId: item.id,
              docUrl: item.docUrl,
              docName: item.docName,
              row: item.row,
              targetCell: item.targetCell,
              overrideTargetCell: overrideTargetCell && overrideTargetCell !== item.targetCell ? overrideTargetCell : "",
              targetSheetId: item.targetSheetId,
              postUrl: item.postUrl,
            },
          });
          if (!resp?.ok) {
            appendLog(`补写失败: ${resp?.error || "未知异常"}`, "error");
          }
        } catch (err) {
          appendLog(`补写通信异常: ${err?.message || String(err)}`, "error");
        } finally {
          renderLedgerList();
        }
      });
    });

    ledgerListContainer.querySelectorAll(".btn-copy-ledger-url").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = parseInt(btn.dataset.idx, 10);
        const url = sanitizeHttpUrl(filtered[idx]?.postUrl);
        if (!url) return;
        const ok = await writeTextToClipboard(url);
        if (ok) {
          btn.textContent = "✅ 已复制";
          setTimeout(() => { btn.textContent = "🔗 链接"; }, 1500);
          appendLog(`🔗 已复制链接: ${url}`, "success");
        } else {
          appendLog("复制到剪贴板失败，请检查浏览器权限", "error");
        }
      });
    });

    ledgerListContainer.querySelectorAll(".btn-copy-ledger-item").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = parseInt(btn.dataset.idx, 10);
        const line = formatLedgerCopyLine(filtered[idx]);
        if (!line) return;
        const ok = await writeTextToClipboard(line);
        if (ok) {
          btn.textContent = "✅ 已复制";
          setTimeout(() => { btn.textContent = "📋 账号+链接"; }, 1500);
          appendLog(`📋 已复制账号与链接: ${line}`, "success");
        } else {
          appendLog("复制到剪贴板失败，请检查浏览器权限", "error");
        }
      });
    });
  }

  btnCopyLedgerLinks?.addEventListener("click", async () => {
    const publishLedger = await getVisibleLedger();
    const filtered = filterLedgerItems(publishLedger);
    const lines = filtered
      .filter((item) => item && item.mode === "真实发布")
      .map(formatLedgerCopyLine)
      .filter(Boolean);
    if (lines.length === 0) {
      appendLog("当前筛选结果中没有已成功发布的账号与链接可复制", "warn");
      return;
    }
    const ok = await writeTextToClipboard(lines.join("\n"));
    if (ok) {
      const origText = btnCopyLedgerLinks.textContent;
      btnCopyLedgerLinks.textContent = `✅ 已复制 ${lines.length} 条`;
      setTimeout(() => { btnCopyLedgerLinks.textContent = origText; }, 1800);
      appendLog(`📋 已一键复制 ${lines.length} 条发布成功的账号与链接`, "success");
    } else {
      appendLog("批量复制到剪贴板失败，请检查浏览器权限", "error");
    }
  });

  let ledgerSearchTimer = null;
  ledgerSearchInput?.addEventListener("input", () => {
    if (typeof clearTimeout === "function") clearTimeout(ledgerSearchTimer);
    if (typeof setTimeout === "function") {
      ledgerSearchTimer = setTimeout(() => renderLedgerList(), 150);
    } else {
      renderLedgerList();
    }
  });
  ledgerDocFilter?.addEventListener("change", () => renderLedgerList());
  ledgerAccountFilter?.addEventListener("change", () => renderLedgerList());
  ledgerGroupMode?.addEventListener("change", () => renderLedgerList());
  document.getElementById("btnToggleLedgerAdvFilter")?.addEventListener("click", () => {
    const drawer = document.getElementById("ledgerAdvFilterRow");
    const btn = document.getElementById("btnToggleLedgerAdvFilter");
    if (!drawer) return;
    const isOpen = drawer.style.display !== "none";
    drawer.style.display = isOpen ? "none" : "flex";
    if (btn) btn.classList.toggle("is-open", !isOpen);
  });

  btnExportLedgerCsv?.addEventListener("click", async () => {
    const publishLedger = await getVisibleLedger();
    if (publishLedger.length === 0) {
      appendLog("当前发博记录为空，暂无可导出的数据", "warn");
      return;
    }
    const headers = ["时间", "来源文档", "行号", "目标单元格", "发博账号", "博文正文", "回写博文链接", "执行模式", "触发来源"];
    const rows = publishLedger.map((item) => [
      `"${String(item.time || "").replace(/"/g, '""')}"`,
      `"${String(item.docName || "").replace(/"/g, '""')}"`,
      `"${item.row || ""}"`,
      `"${item.targetCell || ""}"`,
      `"${String(item.account || "").replace(/"/g, '""')}"`,
      `"${String(item.fullContent || item.contentSummary || "").replace(/"/g, '""')}"`,
      `"${String(item.postUrl || "").replace(/"/g, '""')}"`,
      `"${item.mode || ""}"`,
      `"${item.trigger || ""}"`,
    ]);
    const csvContent = "﻿" + [headers.join(","), ...rows.map((r) => r.join(","))].join("\r\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `weibo_publish_ledger_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    appendLog(`✅ 发博记录已成功导出为 CSV (共 ${publishLedger.length} 条记录)`, "success");
  });

  btnClearPublishClaims?.addEventListener("click", async () => {
    try {
      const response = await chrome.runtime.sendMessage({ action: "CLEAR_PUBLISH_CLAIMS" });
      if (!response?.ok) throw new Error(response?.error || "清除防重锁失败");
      appendLog(`🔓 已清除 ${response.cleared || 0} 条残留发博防重锁，可重新发起发布`, "success");
    } catch (error) {
      appendLog(`清除防重锁失败: ${error?.message || String(error)}`, "error");
    }
  });

  btnClearLedger?.addEventListener("click", async () => {
    if (!confirm("确定要清空全部历史发博记录吗？清空后无法恢复。")) return;
    try {
      const response = await chrome.runtime.sendMessage({ action: "CLEAR_PUBLISH_LEDGER" });
      if (!response?.ok) throw new Error(response?.error || "清空发博记录失败");
      await renderLedgerList();
      appendLog(`已清空历史发博记录界面，保留 ${response.retained} 条待核对或未回写记录`, "info");
    } catch (error) {
      appendLog(`清空发博记录失败: ${error?.message || String(error)}`, "error");
    }
  });

  btnClearPendingLedger?.addEventListener("click", async () => {
    if (!confirm("确定要一键清空全部待处理记录（含待核对回执与未回写记录）吗？\n清空后将同时解除对应防重阻断且无法恢复，请确保已自行核对。")) return;
    btnClearPendingLedger.disabled = true;
    try {
      const response = await chrome.runtime.sendMessage({ action: "CLEAR_PENDING_RECEIPTS" });
      if (!response?.ok) throw new Error(response?.error || "清空待处理记录失败");
      await renderLedgerList();
      scheduleRefreshPendingActionCenter(0);
      const skippedNote = response.skippedActive > 0 ? `（保留 ${response.skippedActive} 条正在发布中记录）` : "";
      appendLog(`🧹 已一键清空 ${response.cleared || 0} 条待处理记录${skippedNote}`, "info");
    } catch (error) {
      appendLog(`清空待处理记录失败: ${error?.message || String(error)}`, "error");
    } finally {
      btnClearPendingLedger.disabled = false;
    }
  });

  // ── 14. 账号别名智能映射字典控制器 (Alias Dictionary) ──
  const DEFAULT_ALIASES = {
    "BOOM": "BOOM视频",
    "对焦": "对焦Focus",
    "军事": "新浪军事",
    "健康派": "新浪健康派",
    "手机": "新浪手机",
    "出行": "新浪出行",
    "文旅": "新浪文旅",
    "AI": "新浪AI",
    "新浪 AI": "新浪AI",
    "锐视频": "锐视频RAYVIDEO",
    "时刻": "时刻TIMEVIDEO",
    "时刻视频": "时刻TIMEVIDEO",
    "头条": "手机头条",
    "资讯": "微资讯",
  };

  async function getAccountAliases() {
    const { accountAliases } = await chrome.storage.local.get(["accountAliases"]);
    if (accountAliases && typeof accountAliases === "object" && !Array.isArray(accountAliases)) {
      return accountAliases;
    }
    await chrome.storage.local.set({ accountAliases: DEFAULT_ALIASES });
    return DEFAULT_ALIASES;
  }

  async function saveAccountAliases(aliases) {
    await chrome.storage.local.set({ accountAliases: aliases });
    if (aliasCountBadge) {
      aliasCountBadge.textContent = `${Object.keys(aliases).length} 个映射`;
    }
  }

  async function renderAliasList() {
    if (!aliasListContainer) return;
    const aliases = await getAccountAliases();
    const entries = Object.entries(aliases);

    if (aliasCountBadge) {
      aliasCountBadge.textContent = `${entries.length} 个映射`;
    }

    aliasListContainer.innerHTML = "";
    if (entries.length === 0) {
      aliasListContainer.innerHTML = `<div class="empty-placeholder">暂无别名映射，可点击上方【恢复默认】或【新增映射】</div>`;
      return;
    }

    entries.forEach(([fromAcct, toAcct]) => {
      const row = document.createElement("div");
      row.className = "alias-item-row";
      row.innerHTML = `
        <input type="text" class="alias-input alias-from-input" value="${escapeHtml(fromAcct)}" placeholder="文档简写 (如: BOOM)">
        <span class="alias-arrow">➔</span>
        <input type="text" class="alias-input alias-to-input" value="${escapeHtml(toAcct)}" placeholder="中台全称 (如: BOOM视频)">
        <button type="button" class="btn-xs btn-outline danger-text btn-del-alias">✕</button>
      `;
      aliasListContainer.appendChild(row);
    });

    // 绑定行输入自动保存与删除
    aliasListContainer.querySelectorAll(".alias-item-row").forEach((row) => {
      const fromInput = row.querySelector(".alias-from-input");
      const toInput = row.querySelector(".alias-to-input");
      const delBtn = row.querySelector(".btn-del-alias");

      const handleSave = () => {
        const updated = {};
        aliasListContainer.querySelectorAll(".alias-item-row").forEach((r) => {
          const f = r.querySelector(".alias-from-input").value.trim();
          const t = r.querySelector(".alias-to-input").value.trim();
          if (f && t) updated[f] = t;
        });
        saveAccountAliases(updated);
      };

      fromInput.addEventListener("change", handleSave);
      toInput.addEventListener("change", handleSave);

      delBtn.addEventListener("click", () => {
        row.remove();
        handleSave();
      });
    });
  }

  btnAddAliasRow?.addEventListener("click", () => {
    const row = document.createElement("div");
    row.className = "alias-item-row";
    row.innerHTML = `
      <input type="text" class="alias-input alias-from-input" placeholder="文档简写 (如: 对焦)">
      <span class="alias-arrow">➔</span>
      <input type="text" class="alias-input alias-to-input" placeholder="中台全称 (如: 对焦Focus)">
      <button type="button" class="btn-xs btn-outline danger-text btn-del-alias">✕</button>
    `;
    aliasListContainer.appendChild(row);
    row.querySelector(".alias-from-input").focus();

    const handleSave = () => {
      const updated = {};
      aliasListContainer.querySelectorAll(".alias-item-row").forEach((r) => {
        const f = r.querySelector(".alias-from-input").value.trim();
        const t = r.querySelector(".alias-to-input").value.trim();
        if (f && t) updated[f] = t;
      });
      saveAccountAliases(updated);
    };

    row.querySelector(".alias-from-input").addEventListener("change", handleSave);
    row.querySelector(".alias-to-input").addEventListener("change", handleSave);
    row.querySelector(".btn-del-alias").addEventListener("click", () => {
      row.remove();
      handleSave();
    });
  });

  btnResetDefaultAliases?.addEventListener("click", async () => {
    if (!confirm("确定要恢复默认的官方别名字典吗？自定义映射将被重置。")) return;
    await saveAccountAliases(DEFAULT_ALIASES);
    renderAliasList();
    appendLog("已恢复官方推荐的账号别名字典", "success");
  });

  quickAliasChips?.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const fromAcct = btn.dataset.aliasFrom;
      const toAcct = btn.dataset.aliasTo;
      if (!fromAcct || !toAcct) return;
      const aliases = await getAccountAliases();
      aliases[fromAcct] = toAcct;
      await saveAccountAliases(aliases);
      renderAliasList();
      appendLog(`已添加别名映射: [${fromAcct}] ➔ [${toAcct}]`, "success");
    });
  });

  // ── 15. 智能任务解析独立功能区 (完全对齐原系统 instant.html 任务解析引擎) ──

  const KNOWN_OFFICIAL_ACCOUNTS = [
    "新浪新闻滚动",
    "时刻TIMEVIDEO",
    "锐视频RAYVIDEO",
    "新浪健康派",
    "民生温度计",
    "新浪非遗",
    "新浪颜选",
    "新浪科普",
    "新浪生活",
    "新浪民生",
    "新浪文旅",
    "新浪手机",
    "新浪天文",
    "新浪出行",
    "新浪军事",
    "新浪热点",
    "硬核大脑",
    "美食头条",
    "瑞峰财经",
    "对焦Focus",
    "BOOM视频",
    "手机头条",
    "新浪AI",
    "微资讯",
    "汽车君",
    "苹果君",
  ];

  const BUILTIN_OFFICIAL_ALIASES = {
    "新浪军事（军事）": "新浪军事",
    "新浪军事(军事)": "新浪军事",
    "军事": "新浪军事",
    "对焦": "对焦Focus",
    "对焦 Focus": "对焦Focus",
    "新浪 AI": "新浪AI",
    "锐视频": "锐视频RAYVIDEO",
    "时刻": "时刻TIMEVIDEO",
    "时刻视频": "时刻TIMEVIDEO",
    "boom 视频": "BOOM视频",
    "BOOM 视频": "BOOM视频",
    "boom视频": "BOOM视频",
    "Boom视频": "BOOM视频",
    "boom": "BOOM视频",
    "BOOM": "BOOM视频",
  };

  function normalizeUnicodeSpaces(str) {
    return String(str || "").replace(/[ -‏ 　﻿]/g, " ");
  }

  function escapeRegExpStr(str) {
    return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function isValidCachedPlatformAccount(name) {
    const clean = typeof name === "string" ? name.trim() : "";
    if (!clean || clean.length < 2 || clean.length > 32) return false;
    if (/^(全选|全不选|反选|取消|确认|确定|发布|保存并发布|定时发布|仅看已选)$/.test(clean)) return false;
    if (/(?:仅蓝v|仅视频|同时评论|评论给原微博|仅自己可见)/i.test(clean)) return false;
    if (["新浪运动", "新浪航天", "新浪医典"].includes(clean)) return false;
    return true;
  }

  function getDisabledAccountSet() {
    return new Set(
      (Array.isArray(disabledAccounts) ? disabledAccounts : [])
        .map((n) => String(n || "").trim().toLowerCase())
        .filter(Boolean)
    );
  }

  function getActiveOfficialAccounts() {
    const cleanedCached = (Array.isArray(cachedPlatformAccounts) && cachedPlatformAccounts.length >= 2)
      ? Array.from(new Set(cachedPlatformAccounts.map((n) => String(n || "").trim()).filter(isValidCachedPlatformAccount)))
      : [];
    const baseList = cleanedCached.length >= 2 ? cleanedCached : KNOWN_OFFICIAL_ACCOUNTS;
    const disabledSet = getDisabledAccountSet();
    const result = [];
    const seen = new Set();
    for (const raw of [...baseList, ...(Array.isArray(customAccounts) ? customAccounts : [])]) {
      const name = String(raw || "").trim();
      if (!name || !isValidCachedPlatformAccount(name)) continue;
      const lower = name.toLowerCase();
      if (disabledSet.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      result.push(name);
    }
    return result;
  }

  async function saveSupportedAccountsState() {
    await chrome.storage.local.set({
      customAccounts: Array.isArray(customAccounts) ? customAccounts : [],
      disabledAccounts: Array.isArray(disabledAccounts) ? disabledAccounts : [],
    });
  }

  function renderSupportedAccountsList() {
    if (!supportedAccountsListContainer) return;
    const activeAccounts = getActiveOfficialAccounts();
    const customSet = new Set((customAccounts || []).map((n) => String(n || "").trim().toLowerCase()));
    if (supportedAccountsCountBadge) {
      supportedAccountsCountBadge.textContent = `${activeAccounts.length} 个账号`;
    }
    if (typeof renderQuickPostAccounts === "function" && quickPostLoaded) {
      renderQuickPostAccounts();
    }

    supportedAccountsListContainer.innerHTML = "";
    if (activeAccounts.length === 0) {
      supportedAccountsListContainer.innerHTML = `<div class="empty-placeholder" style="width:100%;padding:10px 0;">暂无可用发布账号，请新增或点击【恢复默认】</div>`;
    } else {
      activeAccounts.forEach((acct) => {
        const pill = document.createElement("span");
        const isCustom = customSet.has(acct.toLowerCase());
        pill.className = `account-tag-pill${isCustom ? " is-custom" : ""}`;
        const labelSpan = document.createElement("span");
        labelSpan.textContent = acct;
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "account-tag-del";
        delBtn.dataset.acct = acct;
        delBtn.title = "移除该发布账号";
        delBtn.textContent = "✕";
        delBtn.addEventListener("click", async () => {
          const lower = acct.toLowerCase();
          customAccounts = (customAccounts || []).filter((n) => String(n || "").trim().toLowerCase() !== lower);
          if (!disabledAccounts.some((n) => String(n || "").trim().toLowerCase() === lower)) {
            disabledAccounts = [...disabledAccounts, acct];
          }
          await saveSupportedAccountsState();
          renderSupportedAccountsList();
          appendLog(`已移除发布账号 [${acct}]（解析抽号与写回均将跳过）`, "info");
        });
        pill.appendChild(labelSpan);
        pill.appendChild(delBtn);
        supportedAccountsListContainer.appendChild(pill);
      });
    }

    if (disabledAccountsWrap) {
      const removed = (disabledAccounts || []).filter(Boolean);
      if (removed.length === 0) {
        disabledAccountsWrap.style.display = "none";
        disabledAccountsWrap.innerHTML = "";
      } else {
        disabledAccountsWrap.style.display = "flex";
        disabledAccountsWrap.innerHTML = `<span>已移除（点击恢复）：</span>`;
        removed.forEach((acct) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "disabled-account-chip";
          chip.textContent = `＋ ${acct}`;
          chip.title = `点击恢复发布账号 [${acct}]`;
          chip.addEventListener("click", async () => {
            const lower = acct.toLowerCase();
            disabledAccounts = disabledAccounts.filter((n) => String(n || "").trim().toLowerCase() !== lower);
            const activeLower = new Set(getActiveOfficialAccounts().map((n) => n.toLowerCase()));
            if (!activeLower.has(lower)) {
              customAccounts = [...customAccounts, acct];
            }
            await saveSupportedAccountsState();
            renderSupportedAccountsList();
            appendLog(`已恢复发布账号 [${acct}]`, "success");
          });
          disabledAccountsWrap.appendChild(chip);
        });
      }
    }
  }

  async function handleAddSupportedAccount() {
    const raw = (newSupportedAccountInput?.value || "").trim().replace(/^@+/, "");
    if (!raw) {
      appendLog("请输入要新增的发布账号名称", "warn");
      return;
    }
    if (!isValidCachedPlatformAccount(raw)) {
      appendLog(`账号名称 [${raw}] 格式无效或属于系统保留选项`, "warn");
      return;
    }
    const lower = raw.toLowerCase();
    disabledAccounts = (disabledAccounts || []).filter((n) => String(n || "").trim().toLowerCase() !== lower);
    const activeLower = new Set(getActiveOfficialAccounts().map((n) => n.toLowerCase()));
    if (!activeLower.has(lower)) {
      customAccounts = [...(customAccounts || []), raw];
    }
    await saveSupportedAccountsState();
    if (newSupportedAccountInput) newSupportedAccountInput.value = "";
    renderSupportedAccountsList();
    appendLog(`已添加支持发布账号: [${raw}]`, "success");
  }

  btnAddSupportedAccount?.addEventListener("click", handleAddSupportedAccount);
  newSupportedAccountInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAddSupportedAccount();
    }
  });
  btnResetDefaultAccounts?.addEventListener("click", async () => {
    customAccounts = [];
    disabledAccounts = [];
    await saveSupportedAccountsState();
    renderSupportedAccountsList();
    appendLog("已恢复默认支持的发布账号列表", "success");
  });

  function buildKnownAccountLookup(aliases) {
    const disabledSet = getDisabledAccountSet();
    const map = new Map();
    for (const name of getActiveOfficialAccounts()) {
      map.set(name.toLowerCase(), name);
    }
    for (const [k, v] of Object.entries(BUILTIN_OFFICIAL_ALIASES)) {
      if (!disabledSet.has(String(v || "").trim().toLowerCase())) {
        map.set(k.toLowerCase(), v);
      }
    }
    for (const [k, v] of Object.entries(aliases || {})) {
      const key = String(k || "").trim();
      const val = String(v || "").trim();
      if (!val || disabledSet.has(val.toLowerCase())) continue;
      map.set(val.toLowerCase(), val);
      if (key) map.set(key.toLowerCase(), val);
    }
    const keysSorted = Array.from(map.keys()).sort((a, b) => b.length - a.length);
    return { map, keysSorted };
  }

  function resolveSingleAccountName(rawName, aliases) {
    const clean = String(rawName || "").replace(/值班$/, "").trim();
    if (!clean) return "";
    const disabledSet = getDisabledAccountSet();
    const resolveIfEnabled = (candidate) => {
      const val = String(candidate || "").trim();
      if (!val || disabledSet.has(val.toLowerCase())) return "";
      return val;
    };
    if (aliases && aliases[clean]) {
      return resolveIfEnabled(aliases[clean]);
    }
    const lower = clean.toLowerCase();
    for (const [k, v] of Object.entries(aliases || {})) {
      if (lower === k.toLowerCase()) {
        return resolveIfEnabled(v);
      }
    }
    for (const [k, v] of Object.entries(BUILTIN_OFFICIAL_ALIASES)) {
      if (lower === k.toLowerCase()) {
        return resolveIfEnabled(v);
      }
    }
    for (const official of getActiveOfficialAccounts()) {
      if (lower === official.toLowerCase()) return official;
    }
    return disabledSet.has(lower) ? "" : clean;
  }

  taskParserStripKeywords?.addEventListener("change", () => {
    chrome.storage.local.set({ stripKeywords: taskParserStripKeywords.value || "" });
  });

  function getStripKeywordsList() {
    const raw = (taskParserStripKeywords?.value || "").trim();
    if (!raw) return [];
    return raw
      .split(/\r?\n|[,，]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
  }

  function applyStripKeywords(text, keywords) {
    let result = normalizeUnicodeSpaces(text);
    for (const kw of keywords) {
      if (!kw) continue;
      result = result.split(kw).join("");
    }
    return result.trim();
  }

  function parseLeadingAccountDirective(line, aliases) {
    const text = normalizeUnicodeSpaces(line).trim();
    if (!text) return null;

    // 1. 显式标签开头：位置：@xxx / 账号：xxx / 发布账号：xxx
    const prefixM = text.match(/^(?:位置|账号|发稿账号|发博账号|微博账号|发布账号|账户)[：:]\s*(.+)$/i);
    if (prefixM) {
      const rest = prefixM[1].trim();
      const accts = extractAccountsFromLine(rest, aliases);
      if (accts.length > 0) return { accounts: accts, content: "" };
      const rawNames = rest
        .replace(/@/g, "")
        .split(/[、，,\s]+/)
        .filter((s) => s && !/(辛苦|发下|发一下|发布)/.test(s))
        .map((s) => resolveSingleAccountName(s, aliases))
        .filter(Boolean);
      if (rawNames.length > 0) return { accounts: rawNames, content: "" };
    }

    // 2. 纯 @账号 开头（如 "@BOOM视频、@对焦Focus 辛苦发下" 或 "@BOOM视频 #话题# 正文..."）
    if (text.startsWith("@")) {
      const m = text.match(/^((?:@\s*[^\s、，,：:]+[、，,\s]*)+)(.*)$/);
      if (m) {
        const mentionPart = m[1];
        let remain = (m[2] || "").trim();
        remain = remain.replace(/^(?:[:：]\s*|值班|老师|辛苦了|辛苦|请|麻烦|发下|发一下|发布|发微博|发稿|发这条|安排下|安排|~|！)+/g, "").trim();
        const accts = extractAccountsFromLine(mentionPart, aliases);
        if (accts.length > 0) {
          return { accounts: accts, content: remain };
        }
      }
    }

    // 3. 已知账号/别名直写开头（对齐原系统 instant.html:6111-6170，支持无 @ 的 "账号名：正文" / "账号名 正文" / 多账号顿号连接）
    const { map, keysSorted } = buildKnownAccountLookup(aliases);
    for (const key of keysSorted) {
      const targetAcct = map.get(key);
      const escaped = escapeRegExpStr(key);

      // 3a. 多账号连写开头，如 "瑞峰财经、新浪科普：正文"
      const multiPat = new RegExp(`^@?\\s*${escaped}((?:\\s*[、，,]\\s*@?[^\\s、，,：:]+)+)\\s*[:：]\\s*(.*)$`, "i");
      const multiM = text.match(multiPat);
      if (multiM) {
        const extraAccts = [targetAcct];
        const extraParts = multiM[1].split(/[、，,]+/).map((s) => s.replace(/^@/, "").trim()).filter(Boolean);
        for (const ep of extraParts) {
          const resolved = resolveSingleAccountName(ep, aliases);
          if (resolved && !extraAccts.includes(resolved)) extraAccts.push(resolved);
        }
        return { accounts: extraAccts, content: (multiM[2] || "").trim() };
      }

      // 3b. 单账号 6 种形态（带冒号 / 带空格 / 独占一行，有无 @ 均可）
      const patterns = [
        new RegExp(`^@?\\s*${escaped}\\s*[:：]\\s*(.*)$`, "i"),
        new RegExp(`^@?\\s*${escaped}(?=\\s+)\\s*(.*)$`, "i"),
        new RegExp(`^@?\\s*${escaped}\\s*$`, "i"),
      ];
      for (const pat of patterns) {
        const m = text.match(pat);
        if (!m) continue;
        return { accounts: [targetAcct], content: (m[1] || "").trim() };
      }
    }

    return null;
  }

  function parseSmallAccountCountToken(token) {
    const raw = String(token || "").trim();
    if (!raw) return 0;
    if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10) || 0;
    const digitMap = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    if (raw === "十") return 10;
    if (raw.includes("十")) {
      const [tensPart, onesPart] = raw.split("十");
      const tens = tensPart ? (digitMap[tensPart] ?? 0) : 1;
      const ones = onesPart ? (digitMap[onesPart] ?? 0) : 0;
      return tens > 0 ? tens * 10 + ones : 0;
    }
    if (raw.length === 1 && digitMap[raw] !== undefined) {
      return digitMap[raw];
    }
    return 0;
  }

  const SMALL_ALL_RE = /(?:其他所有|其余所有|其他全部|全部|所有|其余|剩下的?)\s*[中小]号/;
  const SMALL_COUNT_BEFORE_RE = /(\d+|[一二两三四五六七八九十]+)(?![0-9一二两三四五六七八九十点分时秒月日号年])\s*(?:个|家|名)?\s*[中小]号/;
  const SMALL_COUNT_AFTER_RE = /[中小]号(?:[^0-9一二两三四五六七八九十\n]{0,4})?(\d+|[一二两三四五六七八九十]+)(?![0-9一二两三四五六七八九十点分时秒月日号年])\s*(?:个|家|名|条)?/;
  const DISPATCH_DUTY_MENTION_RE = /@\s*[^\s、，,：:。！!~～)）；;]*值班(?:老师)?/;
  const DISPATCH_ACTION_CUE_RE = /(?:辛苦|麻烦|劳驾|拜托|帮忙|帮我|谢谢|感谢|值班|老师|安排|散列|错峰|分批|分散|轮流|批量|原发|直发|主发|转评|评转|仅转发|仅原发|转发博文|转发微博|转发评论|转发并评论|发布投票|发投票|补发|加发|多发|同步发|带图发|配图发|图文发|视频发|定时发|直接发|切一下|换一下|切换|切|换|挑|选|抽|推一下|推一波|走一波|发一下|发下|发吧|发这条|发微博|发稿|发布|转发)/;
  const DISPATCH_STRONG_CUE_RE = /(?:辛苦|麻烦|劳驾|拜托|帮忙|帮我|谢谢|感谢|老师|安排|散列|错峰|分批|原发|直发|转评|评转|仅转发|仅原发|发布投票|发投票|发一下|发下|发吧|发这条|发微博|发稿|转发博文|转发微博|转发评论|转发并评论|切换|带图|配图|补发|加发|推一下|推一波|走一波)/;

  function extractAccountsFromLine(line, aliases) {
    const text = normalizeUnicodeSpaces(line);
    const found = [];
    const numPat = "(?:\\d+|[一二两三四五六七八九十]+)";
    const hasSmallAccountsIntent =
      SMALL_COUNT_BEFORE_RE.test(text) ||
      SMALL_COUNT_AFTER_RE.test(text) ||
      SMALL_ALL_RE.test(text);
    // 剔除 “2中号+3小号” 这类小号/中号内部相加，避免误判成 “大号+小号”
    const textWithoutPoolAddition = text.replace(
      new RegExp(`[中小]号\\s*(?:[+＋]|和|与|跟|及|加上|以及|还有)\\s*(?=(?:${numPat}\\s*(?:个|家|名)?|其他所有|全部)?\\s*[中小]号)`, "g"),
      " "
    );
    const hasSmallAccountsOnly =
      hasSmallAccountsIntent &&
      !/大号/.test(text) &&
      !new RegExp(`[+＋]\\s*(?:${numPat}\\s*(?:个|家|名)?|其他所有|全部)?\\s*[中小]号`).test(textWithoutPoolAddition) &&
      !new RegExp(`(?:和|与|跟|及|加上|带着|以及|还有|另外)\\s*(?:${numPat}\\s*(?:个|家|名)?|其他所有|全部)?\\s*[中小]号`).test(textWithoutPoolAddition);

    // 1. 先按最长完整账号/别名匹配（支持 "@BOOM 视频" 这类中间带空格的账号写法），并按文本出现顺序排列
    const { map, keysSorted } = buildKnownAccountLookup(aliases);
    let textForAtScan = text;
    const matchedWithPos = [];
    for (const key of keysSorted) {
      if (key.length < 2) continue;
      const re = new RegExp(`@\\s*${escapeRegExpStr(key)}(?=$|[\\s、，,：:！!~])`, "i");
      const mPos = textForAtScan.match(re);
      if (mPos) {
        const target = map.get(key);
        if (target) matchedWithPos.push({ index: mPos.index ?? 0, target });
        textForAtScan = textForAtScan.replace(new RegExp(`@\\s*${escapeRegExpStr(key)}(?=$|[\\s、，,：:！!~])`, "ig"), " ");
      }
    }
    matchedWithPos.sort((a, b) => a.index - b.index);
    for (const item of matchedWithPos) {
      if (!found.includes(item.target)) found.push(item.target);
    }

    // 2. 提取普通 @ 用户名（仅扫描未被已知含空格别名消费的 @ 片段，避免 "@新浪 AI" 误拆出 "新浪"）
    //    若整行仅指定 N小号/全部小号 且无“大号/+小号/和小号”意图，则 @xxx值班 仅视为群内呼叫，不计入发布账号
    for (const m of textForAtScan.matchAll(/@\s*([^\s、，,：:。！!~～)）；;]+)/g)) {
      if (hasSmallAccountsOnly && /值班(?:老师)?$/.test(m[1])) continue;
      const name = resolveSingleAccountName(m[1], aliases);
      if (name && !found.includes(name)) found.push(name);
    }

    // 3. 支持“大号”关键词映射（纯小号指令中的“@新浪热点值班”不触发大号）
    if ((/大号/.test(text) || (!hasSmallAccountsOnly && /新浪热点值班/.test(text))) && !found.includes("新浪热点") && !getDisabledAccountSet().has("新浪热点")) {
      found.push("新浪热点");
    }

    // 4. 如果行中含已知账号名且带有账号指令/标签语境，补充匹配（最长优先并消费已匹配片段，避免子串误命中）
    if (/^(?:位置|账号|发稿账号|发博账号|转发账号|微博账号|发布账号|账户)[：:]/i.test(text) || found.length === 0) {
      let scanLower = (hasSmallAccountsOnly ? text.replace(/@?\s*[^\s、，,：:。！!~～)）；;]*值班(?:老师)?/g, " ") : text).toLowerCase();
      for (const key of keysSorted) {
        if (key.length < 2) continue;
        if (scanLower.includes(key)) {
          const target = map.get(key);
          if (target && !found.includes(target)) found.push(target);
          scanLower = scanLower.split(key).join(" ");
        }
      }
    }

    // 4. 支持 "+其他所有小号" / "+全部小号" / "N个小号" / "N个中号" / "2中号+3小号" / "小号切N个" 随机抽号（中号默认等同小号）
    const pool = getActiveOfficialAccounts().filter((n) => n !== "新浪热点" && n !== "新浪军事" && !found.includes(n));
    if (new RegExp(`(?:[+＋]\\s*)?${SMALL_ALL_RE.source}`).test(text)) {
      for (const n of pool) {
        if (!found.includes(n)) found.push(n);
      }
    } else {
      let smallCount = 0;
      const beforeGlobalRe = new RegExp(SMALL_COUNT_BEFORE_RE.source, "g");
      const afterGlobalRe = new RegExp(SMALL_COUNT_AFTER_RE.source, "g");
      const consumedText = text.replace(beforeGlobalRe, (_full, token) => {
        smallCount += parseSmallAccountCountToken(token);
        return " ";
      });
      for (const m of consumedText.matchAll(afterGlobalRe)) {
        smallCount += parseSmallAccountCountToken(m[1]);
      }
      if (smallCount > 0 && pool.length > 0) {
        const shuffled = [...pool];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        for (const n of shuffled.slice(0, smallCount)) {
          if (!found.includes(n)) found.push(n);
        }
      }
    }

    // 5. 如果行中有“账号：A、B”但未命中已知账号词典，按分隔符兜底提取
    if (found.length === 0 && /^(?:位置|账号|发稿账号|发博账号|微博账号|发布账号|账户)[：:]/i.test(text)) {
      const body = text.replace(/^(?:位置|账号|发稿账号|发博账号|微博账号|发布账号|账户)[：:]/i, "").trim();
      const parts = body.split(/[、，,\s]+/).filter(Boolean);
      for (const p of parts) {
        if (!/(辛苦|老师|发布|发稿|发下)/.test(p)) {
          const name = resolveSingleAccountName(p, aliases);
          if (name && !found.includes(name)) found.push(name);
        }
      }
    }

    const skippedAccounts = new Set(["新浪运动"]);
    return found.filter((n) => !skippedAccounts.has(String(n || "").trim()));
  }

  function isPureDirectiveLine(line, aliases) {
    const text = normalizeUnicodeSpaces(line).trim();
    if (!text) return false;
    if (/#.+?#/.test(text) || /https?:\/\/\S+/i.test(text)) return false;

    const hasAccountHint = /(?:@|大号|中号|小号|^(?:位置|账号|发稿账号|发博账号|微博账号|发布账号|账户)[：:])/i.test(text);
    const { keysSorted } = buildKnownAccountLookup(aliases);
    let residue = text;
    let matchedKnownAccount = false;
    for (const k of keysSorted) {
      const keyRe = new RegExp(`@?\\s*${escapeRegExpStr(k)}`, "gi");
      if (keyRe.test(residue)) {
        matchedKnownAccount = true;
        residue = residue.replace(new RegExp(`@?\\s*${escapeRegExpStr(k)}`, "gi"), " ");
      }
    }
    residue = residue
      .replace(/@\s*[^\s、，,：:]+/g, (m) => (hasAccountHint && /值班(?:老师)?$/.test(m) ? " " : m))
      .replace(new RegExp(`[+＋]?\\s*${SMALL_COUNT_BEFORE_RE.source}`, "g"), " ")
      .replace(new RegExp(SMALL_COUNT_AFTER_RE.source, "g"), " ")
      .replace(new RegExp(`[+＋]?\\s*${SMALL_ALL_RE.source}`, "g"), " ")
      .replace(/[+＋]?\s*[中小]号/g, " ")
      .replace(/[+＋]?\s*大号/g, " ")
      .replace(/\d{1,2}\s*[点时:：]\s*\d{0,2}\s*分?|今天|明天|今晚|今早|上午|中午|下午|晚上|晚点|马上|尽快|抓紧|立即|现在|稍后|待会|一会/g, " ")
      .replace(/\b\d+\b/g, " ")
      .replace(/值班老师|值班|辛苦了|辛苦|老师|以上|麻烦|请|谢谢|感谢|劳驾|拜托|帮忙|帮我|查收|一起|各自|分别|同步|随机|散列|分批|分散|错峰|轮流|批量|同时|全矩阵|矩阵|另外|以及|还有|加上|带着|顺便|切一下|换一下|切换|切|换|挑|选|抽|用|上|来|带图|配图|图文|视频|推一下|推一波|走一波|补发|加发|多发|定时|直接|各位|两位|几位|这条|这个|一下|发布投票|发投票|投票|原发|直发|主发|发布|发稿吧|发稿|发微博|发一下|发下|发吧|发这条|安排下|安排|账号|仅转发|仅原发|转发评论|转发并评论|转发博文|转发微博|转发|转评|评转|评论|博文|微博|和|与|跟|及|再|并|都|仅|发|下|了|吧|个|家|条|哈|呀|哦|啦|呢|呗|亲|宝/g, " ")
      .replace(/[、，,\s:：;；。.!！？?~\-—_+＋()（）[\]【】]/g, "")
      .trim();

    const hasAnyAccountSignal = hasAccountHint || matchedKnownAccount;

    // 1. 精确零残留
    if (!residue && hasAnyAccountSignal) return true;

    // 2. 含 @值班 / @值班老师 的群内派单呼叫行（天然对口语表达免疫）
    if (DISPATCH_DUTY_MENTION_RE.test(text) && text.length <= 80) return true;

    // 3. 显式号池指令（如 “切换3小号发”、“挑3个小号推一波”、“大号+换2中号发”）
    const hasExplicitSmallPool =
      SMALL_COUNT_BEFORE_RE.test(text) ||
      SMALL_COUNT_AFTER_RE.test(text) ||
      SMALL_ALL_RE.test(text) ||
      /[+＋]\s*[中小]号/.test(text);
    const hasBigWithDispatch = /大号/.test(text) && (DISPATCH_ACTION_CUE_RE.test(text) || /[+＋@]/.test(text));
    if (
      (hasExplicitSmallPool || hasBigWithDispatch) &&
      text.length <= 65 &&
      ((DISPATCH_ACTION_CUE_RE.test(text) && residue.length <= 10) || residue.length <= 4)
    ) {
      return true;
    }

    // 4. 显式 @账号 或已知账号 + 强派单动作词，允许少量未收录口语词残留
    if (hasAnyAccountSignal && DISPATCH_STRONG_CUE_RE.test(text) && text.length <= 55 && residue.length <= 6) {
      return true;
    }

    // 5. 纯账号前导且无剩余正文
    const leading = parseLeadingAccountDirective(text, aliases);
    if (leading && !leading.content) return true;

    // 6. 无账号的客套/动作结尾行（如“辛苦老师帮忙切换发布~”）
    return (
      text.length <= 35 &&
      /^(?:辛苦|麻烦|劳驾|拜托|帮忙|谢谢|感谢|请(?:老师|各位|帮忙|发|转|安排)|安排|发一下|发下|发这条|转发评论)/.test(text) &&
      /(?:辛苦|老师|发布|发稿|发吧|发下|发一下|安排下|安排|发微博|发这条|转发评论|转发|切换|推一下|走一波|谢谢|感谢|劳驾|哈|呀|哦|啦|呢|呗|发)[~～！!：:。]*$/.test(text)
    );
  }

  function splitDirectiveSuffixFromContentLine(line, aliases) {
    const text = normalizeUnicodeSpaces(line).trim();
    if (!text) return null;
    if (isPureDirectiveLine(text, aliases)) return null;

    if (/https?:\/\/\S+/i.test(text)) {
      const urlMatches = [...text.matchAll(/https?:\/\/\S+/ig)];
      const last = urlMatches[urlMatches.length - 1];
      const suffixStart = (last.index || 0) + last[0].length;
      const suffix = text.slice(suffixStart).trim();
      const content = text.slice(0, suffixStart).trim();
      if (suffix && isPureDirectiveLine(suffix, aliases) && content) {
        return { content, directive: suffix };
      }
    }

    const firstAt = text.indexOf("@");
    if (firstAt > 0) {
      const content = text.slice(0, firstAt).trim();
      const directive = text.slice(firstAt).trim();
      const accts = extractAccountsFromLine(directive, aliases);
      if (content && directive && accts.length > 0 && isPureDirectiveLine(directive, aliases)) {
        return { content, directive };
      }
    }
    return null;
  }

  // ── 投票智能识别与选项拆解 (100% 对齐原系统 instant.html:11745-11920) ──
  function normalizePollOptionLine(line) {
    return String(line || "")
      .trim()
      .replace(/^(?:[A-Za-z][.、:：]\s*|\d+[.、:：]\s*|[①②③④⑤⑥⑦⑧⑨⑩]\s*|[一二三四五六七八九十]+[、.．]\s*|[-•●]\s*)/, "")
      .trim();
  }

  function looksLikePollQuestionLine(line) {
    const text = String(line || "").trim();
    if (!text) return false;
    const withoutTags = stripPollHashTitle(text);
    return /[？?]$/.test(text) || /[？?]$/.test(withoutTags) || /投票/.test(text) || /(哪一个|哪个|你最|你会选|你更|评论区聊聊|你心中的|你支持)/.test(text);
  }

  function splitTrailingPollQuestion(text) {
    const src = stripPollHashTitle(text) || String(text || "").trim();
    if (!src) return null;
    const candidates = [];
    const punct = /[。！？!?；;]/g;
    let m;
    while ((m = punct.exec(src)) !== null) {
      const tail = src.slice(m.index + m[0].length).trim();
      if (!tail) continue;
      if (looksLikePollQuestionLine(tail)) {
        candidates.push(tail);
      }
    }
    if (looksLikePollQuestionLine(src)) {
      candidates.push(src);
    }
    const question = candidates.sort((a, b) => a.length - b.length)[0] || "";
    if (!question) return null;
    return { content: src, question };
  }

  function stripPollHashTitle(title) {
    return String(title || "").replace(/【#.*?#】/g, "").replace(/#.*?#/g, "").trim();
  }

  function extractPollOptionBlock(lines, startIndex) {
    const options = [];
    for (let i = startIndex; i < lines.length; i++) {
      const raw = String(lines[i] || "").trim();
      if (!raw) continue;
      const normalized = normalizePollOptionLine(raw);
      if (!normalized || /https?:\/\/\S+/i.test(normalized) || normalized.length > 60) {
        return [];
      }
      options.push(normalized);
    }
    return options.length >= 2 ? options.slice(0, 6) : [];
  }

  function detectPollFromLines(lines, forcePollMode = false) {
    if (!lines || lines.length < 3) return null;

    // 1. 强特征匹配：独立问句行 + 后续至少 2 个选项
    for (let i = 0; i < lines.length - 2; i++) {
      if (looksLikePollQuestionLine(lines[i])) {
        const opts = extractPollOptionBlock(lines, i + 1);
        if (opts.length >= 2) {
          const splitQ = splitTrailingPollQuestion(lines[i]);
          const title = stripPollHashTitle((splitQ && splitQ.question) || lines[i]) || "参与投票";
          // 把正文中末尾的选项行剥离，只保留问题及之前的正文（防止选项重复贴入微博正文中）
          const contentText = lines.slice(0, i + 1).join("\n").trim();
          return {
            title,
            options: opts,
            days: 30,
            cleanContent: contentText,
          };
        }
      }
    }

    // 2. 段落结尾带问句匹配 (如第一段末尾有问句，后面紧跟选项1、选项2...)
    for (let i = 1; i < lines.length; i++) {
      const split = splitTrailingPollQuestion(lines[i - 1]);
      if (split) {
        const opts = extractPollOptionBlock(lines, i);
        if (opts.length >= 2) {
          const title = stripPollHashTitle(split.question) || "参与投票";
          const contentText = lines.slice(0, i).join("\n").trim();
          return {
            title,
            options: opts,
            days: 30,
            cleanContent: contentText,
          };
        }
      }
    }

    // 无问句时仅由显式强制模式识别投票，避免截断普通短文或编号列表。
    let optionStart = -1;
    for (let i = lines.length - 1; i >= 1; i--) {
      const raw = lines[i];
      const hasBullet = /^(?:[A-Za-z][.、:：]|\d+[.、:：]|[①②③④⑤⑥⑦⑧⑨⑩]|[一二三四五六七八九十]+[、.．]|[-•●])/.test(raw);
      const norm = normalizePollOptionLine(raw);
      if (norm && norm.length <= 32 && (hasBullet || forcePollMode)) {
        optionStart = i;
      } else {
        break;
      }
    }

    if (optionStart >= 1) {
      const opts = extractPollOptionBlock(lines, optionStart);
      if (opts.length >= 2 && (forcePollMode || looksLikePollQuestionLine(lines[optionStart - 1]))) {
        const titleLine = lines[optionStart - 1];
        const split = splitTrailingPollQuestion(titleLine);
        const title = stripPollHashTitle((split && split.question) || titleLine) || "参与投票";
        const contentText = lines.slice(0, optionStart).join("\n").trim();
        return {
          title,
          options: opts,
          days: 30,
          cleanContent: contentText,
        };
      }
    }

    // 4. 强制投票模式兜底（用户勾选了“优先作为投票任务解析”）
    if (forcePollMode && lines.length >= 3) {
      const opts = extractPollOptionBlock(lines, 1);
      if (opts.length >= 2) {
        const split = splitTrailingPollQuestion(lines[0]);
        const title = stripPollHashTitle((split && split.question) || lines[0]) || "参与投票";
        return {
          title,
          options: opts,
          days: 30,
          cleanContent: lines[0],
        };
      }
    }

    return null;
  }

  function enrichScannedTaskPoll(task) {
    if (!task || task.poll || task.repostUrl) return task;
    const lines = normalizeUnicodeSpaces(String(task.content || ""))
      .replace(/[\u2028\u2029\u000b]/g, "\n")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const detected = detectPollFromLines(lines, false);
    if (!detected || !Array.isArray(detected.options) || detected.options.length < 2) {
      return task;
    }
    return {
      ...task,
      content: detected.cleanContent || task.content,
      poll: {
        title: detected.title || "参与投票",
        options: detected.options,
        days: detected.days || 30,
      },
    };
  }

  async function parseBatchTaskText(rawText) {
    const stripKws = getStripKeywordsList();
    const aliases = await getAccountAliases();
    const forcePollMode = !!(taskParserPollToggle && taskParserPollToggle.checked);
    const cleanedRaw = applyStripKeywords(String(rawText || "").replace(/\r/g, "").trim(), stripKws);
    if (!cleanedRaw) throw new Error("请先粘贴需要解析的派单任务文本！");

    // 对齐原系统 instant.html:7197-7228：优先识别转发链接及转发评论意图，剥离头部推广说明
    let repostUrl = "";
    let commentOriginal = false;
    let leadingRepostAccounts = [];
    let effectiveText = cleanedRaw;
    let repostMatch = cleanedRaw.match(/(?:转发链接|微博链接|原博链接|原微博链接|转发)[：:]\s*(https?:\/\/\S+)/i);
    if (repostMatch) {
      repostUrl = repostMatch[1].trim();
      const prefixBeforeRepost = cleanedRaw.slice(0, repostMatch.index).trim();
      if (prefixBeforeRepost) {
        for (const pLine of prefixBeforeRepost.split("\n").map((l) => l.trim()).filter(Boolean)) {
          for (const a of extractAccountsFromLine(pLine, aliases)) {
            if (!leadingRepostAccounts.includes(a)) leadingRepostAccounts.push(a);
          }
        }
      }
      const markerMatch = cleanedRaw.match(/(?:转发文案|转发内容|转发理由|文案)[：:]/);
      effectiveText = markerMatch
        ? cleanedRaw.slice(markerMatch.index + markerMatch[0].length).trim()
        : cleanedRaw.slice(repostMatch.index + repostMatch[0].length).trim();
    } else {
      const linesCheck = cleanedRaw.split("\n").map((l) => l.trim()).filter(Boolean);
      if (linesCheck.length > 1) {
        const urlMatch = cleanedRaw.match(/https?:\/\/(?:(?:www\.)?weibo\.com\/(?:\d+|[a-zA-Z0-9_-]+)\/[0-9a-zA-Z]+|m\.weibo\.cn\/(?:status|detail)\/[0-9a-zA-Z]+)(?:[?#][^\s\r\n一-龥]+)?/i);
        if (urlMatch && !urlMatch[0].includes("video.weibo.com")) {
          const isRepostIntent = /转发|转评|评转|评论给原微博|同时评论/.test(linesCheck.slice(0, 3).join("\n"));
          const isUrlAtStart = linesCheck[0].includes(urlMatch[0]) || (linesCheck.length > 1 && linesCheck[1].includes(urlMatch[0]));
          if (isUrlAtStart || (isRepostIntent && linesCheck.slice(0, 3).some((l) => l.includes(urlMatch[0])))) {
            repostUrl = urlMatch[0].trim();
            const prefixBeforeUrl = cleanedRaw.slice(0, urlMatch.index).trim();
            if (prefixBeforeUrl) {
              for (const pLine of prefixBeforeUrl.split("\n").map((l) => l.trim()).filter(Boolean)) {
                for (const a of extractAccountsFromLine(pLine, aliases)) {
                  if (!leadingRepostAccounts.includes(a)) leadingRepostAccounts.push(a);
                }
              }
            }
            effectiveText = cleanedRaw.slice(urlMatch.index + urlMatch[0].length).trim();
          }
        }
      }
    }
    if (repostUrl) {
      commentOriginal = /评论按钮|同时评论给原微博|转发评论|转发并评论|评转|转评/.test(cleanedRaw);
      effectiveText = effectiveText.replace(/^\s*(?:同时评论给原微博|评论按钮|转发评论|转发并评论|评转|转评)\s*$/gm, "").trim();
    }

    const lines = effectiveText.split("\n").map((l) => l.trim());
    const groups = [];
    let current = null;

    for (const line of lines) {
      if (!line) {
        if (current && current.contentLines.length > 0 && !current.closedByDirective) {
          current.contentLines.push("");
        }
        continue;
      }

      // 1. 优先识别纯派单指令行（如 "@xxx值班 辛苦大号+3小号发" 或 "@手机头条 @新浪新闻滚动"）
      if (isPureDirectiveLine(line, aliases)) {
        const accts = extractAccountsFromLine(line, aliases);
        const lineScatter = /散列/.test(line);
        const hasContent = current && current.contentLines.some((l) => l.length > 0);
        if (hasContent && current.accounts.length === 0) {
          // 情况 A：前文尚无账号（如正文在上方、派单指令在末尾），将账号归属到当前正文并闭环
          if (accts.length > 0) {
            current.accounts = Array.from(new Set([...current.accounts, ...accts]));
          }
          if (lineScatter) current.scatterPublish = true;
          current.closedByDirective = true;
          continue;
        }
        if (hasContent && current.accounts.length > 0) {
          // 情况 B：前文已有账号且已有正文，说明该指令行是下一组新任务的起点
          groups.push(current);
          current = { accounts: accts, contentLines: [], closedByDirective: false, scatterPublish: lineScatter };
          continue;
        }
        if (current) {
          // 情况 C：当前组尚无正文（连续多行派单指令），合并账号
          if (accts.length > 0) {
            current.accounts = Array.from(new Set([...current.accounts, ...accts]));
          }
          if (lineScatter) current.scatterPublish = true;
          continue;
        }
        if (accts.length > 0) {
          current = { accounts: accts, contentLines: [], closedByDirective: false, scatterPublish: lineScatter };
          continue;
        }
      }

      // 2. 检查是否为新的任务起点（带账号前缀 + 正文，如 "瑞峰财经：正文..." 或 "@BOOM视频 #话题# 正文..."）
      const leading = parseLeadingAccountDirective(line, aliases);
      if (leading) {
        if (current && current.contentLines.some((l) => l.length > 0)) {
          groups.push(current);
        }
        let accts = [...leading.accounts];
        let bodyLine = leading.content || "";
        let closed = false;
        let lineScatter = /散列/.test(line) && !bodyLine;
        if (bodyLine) {
          const tailSplit = splitDirectiveSuffixFromContentLine(bodyLine, aliases);
          if (tailSplit) {
            const tailAccts = extractAccountsFromLine(tailSplit.directive, aliases);
            if (tailAccts.length > 0) {
              accts = Array.from(new Set([...accts, ...tailAccts]));
              if (/散列/.test(tailSplit.directive)) lineScatter = true;
              bodyLine = tailSplit.content;
              closed = true;
            }
          }
        }
        current = {
          accounts: accts,
          contentLines: bodyLine ? [bodyLine] : [],
          closedByDirective: closed,
          scatterPublish: lineScatter,
        };
        continue;
      }

      // 3. 检查行尾附带指令/账号（如 "正文... https://video.weibo.com/... @BOOM视频 辛苦发下"）
      const suffixSplit = splitDirectiveSuffixFromContentLine(line, aliases);
      if (suffixSplit) {
        const accts = extractAccountsFromLine(suffixSplit.directive, aliases);
        if (accts.length > 0) {
          if (current && current.closedByDirective) {
            groups.push(current);
            current = null;
          }
          if (!current) current = { accounts: accts, contentLines: [], closedByDirective: false, scatterPublish: false };
          else current.accounts = Array.from(new Set([...current.accounts, ...accts]));
          if (/散列/.test(suffixSplit.directive)) current.scatterPublish = true;
          current.contentLines.push(suffixSplit.content);
          current.closedByDirective = true;
          continue;
        }
      }

      // 4. 普通正文行（若上一组已由结尾指令闭环，则开启新一组）
      if (current && current.closedByDirective) {
        groups.push(current);
        current = null;
      }
      if (!current) {
        current = { accounts: [], contentLines: [], closedByDirective: false };
      }
      current.contentLines.push(line);
    }

    if (current && current.contentLines.some((l) => l.length > 0)) {
      groups.push(current);
    }

    // 整理为结构化独立任务（若一组内有多个账号，则展开为多条精准任务）
    const finalTasks = [];
    groups.forEach((grp) => {
      const nonEmptyLines = grp.contentLines.map((l) => l.trim()).filter(Boolean);
      if (nonEmptyLines.length === 0) return;

      const poll = detectPollFromLines(nonEmptyLines, forcePollMode);
      // 如果识别出了投票，且正文中剥离了选项行，正文就用干净的主体文案，选项交给中台投票控件装配
      const body = poll && poll.cleanContent ? poll.cleanContent : grp.contentLines.join("\n").trim();
      if (!body) return;

      const acctList = grp.accounts.length > 0
        ? grp.accounts
        : (leadingRepostAccounts.length > 0 ? leadingRepostAccounts : [""]);
      acctList.forEach((acct) => {
        finalTasks.push({
          id: `parsed_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          account: acct,
          content: body,
          poll: poll ? { title: poll.title, options: [...poll.options], days: poll.days } : null,
          repostUrl: repostUrl || "",
          commentOriginal: !!commentOriginal,
          scatterPublish: !!grp.scatterPublish,
          docName: repostUrl ? "转发解析" : "任务解析",
          row: "-",
          targetCell: "-",
        });
      });
    });

    if (finalTasks.length === 0) {
      throw new Error("未能从输入文本中识别出有效微博正文，请检查粘贴格式");
    }

    return finalTasks;
  }

  let parsedDraftSaveTimer = null;

  function isSupportedUploadImageFile(file) {
    if (!file) return false;
    const mime = String(file.type || "").toLowerCase();
    if (mime) {
      if (mime === "image/svg+xml") return false;
      if (/^image\/(?:png|jpeg|jpg|webp|gif|bmp|x-ms-bmp)$/i.test(mime)) return true;
      return false;
    }
    return /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(String(file.name || ""));
  }

  function guessMimeFromFile(file) {
    if (file && /^image\/[a-z0-9.+-]+$/i.test(file.type || "")) return file.type.toLowerCase();
    const name = String(file?.name || "").toLowerCase();
    if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
    if (name.endsWith(".webp")) return "image/webp";
    if (name.endsWith(".gif")) return "image/gif";
    if (name.endsWith(".bmp")) return "image/bmp";
    return "image/png";
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve) => {
      if (typeof FileReader !== "function") {
        resolve("");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => resolve("");
      reader.readAsDataURL(file);
    });
  }

  async function normalizeUploadImageFile(file) {
    const rawDataUrl = await readFileAsDataUrl(file);
    if (!rawDataUrl || !/^data:image\//i.test(rawDataUrl)) return null;
    const rawMime = rawDataUrl.match(/^data:(image\/[a-z0-9.+-]+);/i)?.[1]?.toLowerCase() || guessMimeFromFile(file);
    if (rawMime === "image/svg+xml") return null;
    const filename = String(file?.name || "").trim() || `image_${Date.now()}.png`;
    const isBmp = rawMime === "image/bmp" || rawMime === "image/x-ms-bmp";
    if (
      rawMime === "image/gif" ||
      (!isBmp && Number(file?.size || 0) <= 1.5 * 1024 * 1024) ||
      typeof createImageBitmap !== "function" ||
      typeof document?.createElement !== "function"
    ) {
      return { dataUrl: rawDataUrl, mime: rawMime, filename };
    }
    try {
      const bitmap = await createImageBitmap(file);
      const maxDim = 2048;
      const scale = Math.min(1, maxDim / Math.max(bitmap.width || 1, bitmap.height || 1));
      if (!isBmp && scale >= 1 && Number(file?.size || 0) <= 3.5 * 1024 * 1024) {
        bitmap.close?.();
        return { dataUrl: rawDataUrl, mime: rawMime, filename };
      }
      const canvas = document.createElement("canvas");
      const ctx = canvas?.getContext?.("2d");
      if (!ctx) {
        bitmap.close?.();
        return { dataUrl: rawDataUrl, mime: rawMime, filename };
      }
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const outDataUrl = canvas.toDataURL("image/jpeg", 0.9);
      if (outDataUrl && outDataUrl.startsWith("data:image/") && (isBmp || outDataUrl.length < rawDataUrl.length)) {
        const nextName = filename.replace(/\.[^.]+$/, "") + ".jpg";
        return { dataUrl: outDataUrl, mime: "image/jpeg", filename: nextName };
      }
    } catch (_) {}
    return { dataUrl: rawDataUrl, mime: rawMime, filename };
  }

  async function saveLocalImageAssets(files) {
    const validFiles = Array.from(files || []).filter(isSupportedUploadImageFile);
    if (!validFiles.length) return [];
    const savedItems = [];
    const storagePayload = {};
    const newIndexEntries = [];
    const now = Date.now();
    for (let i = 0; i < validFiles.length; i++) {
      const file = validFiles[i];
      const normalized = await normalizeUploadImageFile(file);
      if (!normalized || !normalized.dataUrl) continue;
      const id = `img_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`;
      const url = `${LOCAL_IMG_URI_PREFIX}${id}`;
      const storageKey = `${LOCAL_IMG_STORAGE_PREFIX}${id}`;
      storagePayload[storageKey] = {
        id,
        filename: normalized.filename,
        mime: normalized.mime,
        dataUrl: normalized.dataUrl,
        createdAt: now,
      };
      newIndexEntries.push({ id, createdAt: now });
      setPreviewImageCache(url, normalized.dataUrl);
      localImageMetaCache.set(url, { filename: normalized.filename, mime: normalized.mime });
      savedItems.push({
        url,
        filename: normalized.filename,
        mime: normalized.mime,
        size: Number(file.size || 0),
        lastModified: Number(file.lastModified || 0),
      });
    }
    if (!savedItems.length) return [];
    const commitPromise = localImageStorageQueue.then(async () => {
      const existingRes = await chrome.storage.local.get([LOCAL_IMG_INDEX_KEY]).catch(() => ({}));
      const existingIndex = Array.isArray(existingRes?.[LOCAL_IMG_INDEX_KEY]) ? existingRes[LOCAL_IMG_INDEX_KEY] : [];
      const seenIds = new Set(existingIndex.map((it) => it?.id).filter(Boolean));
      const mergedIndex = [...existingIndex, ...newIndexEntries.filter((it) => !seenIds.has(it.id))];
      storagePayload[LOCAL_IMG_INDEX_KEY] = mergedIndex;
      await chrome.storage.local.set(storagePayload);
    });
    localImageStorageQueue = commitPromise.catch(() => {});
    await commitPromise;
    return savedItems;
  }

  function sanitizeParsedSharedImagesForStorage(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const url = String(typeof item === "string" ? item : item?.url || "").trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        filename: String(typeof item === "object" && item?.filename ? item.filename : "配图"),
        mime: String(typeof item === "object" && item?.mime ? item.mime : "image/png"),
      });
      if (out.length >= MAX_WEIBO_IMAGES) break;
    }
    return out;
  }

  function sanitizeParsedTasksForStorage(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((t) => t && typeof t === "object")
      .map((t, idx) => ({
        id: String(t.id || `parsed_saved_${idx}`),
        account: String(t.account || "").trim(),
        content: String(t.content || ""),
        poll: t.poll && typeof t.poll === "object"
          ? {
              title: String(t.poll.title || "").trim() || "参与投票",
              options: Array.isArray(t.poll.options) ? t.poll.options.map((o) => String(o || "")) : [],
              days: Number(t.poll.days) || 30,
            }
          : null,
        repostUrl: String(t.repostUrl || ""),
        commentOriginal: !!t.commentOriginal,
        scatterPublish: !!t.scatterPublish,
        imgUrls: sanitizeImgUrlsList(t.imgUrls),
        docName: String(t.docName || "任务解析"),
        row: String(t.row || `${idx + 1}`),
        targetCell: String(t.targetCell || "-"),
      }));
  }

  function clearParsedTasksDraftStorage() {
    if (parsedDraftSaveTimer) {
      clearTimeout(parsedDraftSaveTimer);
      parsedDraftSaveTimer = null;
    }
    try {
      Promise.resolve(
        chrome.storage.local.set({
          cachedParsedTasks: [],
          cachedParsedSharedImages: [],
          cachedParsedInput: "",
          cachedParsedAt: 0,
        })
      ).catch(() => {});
    } catch (_) {}
  }

  function saveParsedTasksDraft() {
    if (parsedDraftSaveTimer) {
      clearTimeout(parsedDraftSaveTimer);
      parsedDraftSaveTimer = null;
    }
    const rawInput = String(taskParserInput?.value || "");
    const safeTasks = sanitizeParsedTasksForStorage(parsedTaskGroups);
    const safeShared = sanitizeParsedSharedImagesForStorage(parserSharedImages);
    const hasContent = safeTasks.length > 0 || safeShared.length > 0 || rawInput.trim().length > 0;
    try {
      Promise.resolve(
        chrome.storage.local.set({
          cachedParsedTasks: safeTasks,
          cachedParsedSharedImages: safeShared,
          cachedParsedInput: rawInput,
          cachedParsedAt: hasContent ? Date.now() : 0,
        })
      ).catch(() => {});
    } catch (_) {}
  }

  function scheduleSaveParsedTasksDraft() {
    if (parsedDraftSaveTimer) clearTimeout(parsedDraftSaveTimer);
    parsedDraftSaveTimer = setTimeout(() => {
      parsedDraftSaveTimer = null;
      saveParsedTasksDraft();
    }, 180);
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      if (parsedDraftSaveTimer) saveParsedTasksDraft();
    });
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && parsedDraftSaveTimer) {
        saveParsedTasksDraft();
      }
    });
  }

  function renderParserSharedImages() {
    if (parserImagesHint) {
      parserImagesHint.textContent = parserSharedImages.length > 0
        ? `已上传 ${parserSharedImages.length}/${MAX_WEIBO_IMAGES} 张 · 自动同步到全部解析任务`
        : "支持多选、拖拽或 Ctrl+V 粘贴（最多 9 张，自动同步到全部任务）";
    }
    if (btnParserApplySharedImages) {
      btnParserApplySharedImages.style.display = parserSharedImages.length > 0 && parsedTaskGroups.length > 0 ? "inline-flex" : "none";
    }
    if (btnParserClearSharedImages) {
      btnParserClearSharedImages.style.display = parserSharedImages.length > 0 ? "inline-flex" : "none";
    }
    if (!parserSharedThumbsList) return;
    if (!parserSharedImages.length) {
      parserSharedThumbsList.style.display = "none";
      parserSharedThumbsList.innerHTML = "";
      return;
    }
    parserSharedThumbsList.style.display = "flex";
    parserSharedThumbsList.innerHTML = parserSharedImages.map((item, idx) => {
      const needsFetch = isLocalImgUrl(item.url) && !previewImageCache.has(item.url);
      const srcAttr = needsFetch ? "" : `src="${escapeHtml(getPreviewImageSrc(item.url))}" `;
      return `
        <div class="hs-thumb-card" title="${escapeHtml(item.filename || `配图 ${idx + 1}`)}（点击放大预览）">
          <img ${srcAttr}class="task-thumb-img" data-img-index="${idx}" data-raw-url="${escapeHtml(item.url)}" data-needs-fetch="${needsFetch ? "1" : "0"}" alt="${escapeHtml(item.filename || `配图 ${idx + 1}`)}">
          <span class="parsed-thumb-order">${idx + 1}</span>
          <button type="button" class="hs-thumb-remove btn-del-shared-img" data-img-url="${escapeHtml(item.url)}" title="移除此通用配图">✕</button>
        </div>
      `;
    }).join("");

    const urls = parserSharedImages.map((it) => it.url).filter(Boolean);
    bindThumbImages(parserSharedThumbsList, urls, "");
    parserSharedThumbsList.querySelectorAll(".btn-del-shared-img").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const url = btn.dataset?.imgUrl || "";
        if (url) removeParserSharedImage(url);
      });
    });
  }

  async function addParserSharedImages(files) {
    const imageFiles = Array.from(files || []).filter(isSupportedUploadImageFile);
    if (!imageFiles.length) return [];
    const dedupFiles = imageFiles.filter((f) => !(
      f.name && Number(f.size) > 0 && Number(f.lastModified) > 0 &&
      parserSharedImages.some((it) => it.filename === f.name && it.size === f.size && it.lastModified === f.lastModified)
    ));
    if (!dedupFiles.length) return [];
    const remain = Math.max(0, MAX_WEIBO_IMAGES - parserSharedImages.length);
    if (remain <= 0) {
      appendLog("通用配图最多支持 9 张，已达上限", "warn");
      return [];
    }
    const toProcess = dedupFiles.slice(0, remain);
    if (dedupFiles.length > remain) {
      appendLog(`单条微博最多 9 张配图，已截取前 ${remain} 张`, "warn");
    }
    const gen = parserImageGen;
    if (parserImagesHint) parserImagesHint.textContent = "⏳ 正在处理配图...";
    try {
      const saved = await saveLocalImageAssets(toProcess);
      if (gen !== parserImageGen) return [];
      if (!saved.length) return [];
      parserSharedImages.push(...saved);
      const addedUrls = saved.map((it) => it.url);
      if (parsedTaskGroups.length > 0) {
        parsedTaskGroups.forEach((t) => {
          t.imgUrls = sanitizeImgUrlsList([...(Array.isArray(t.imgUrls) ? t.imgUrls : []), ...addedUrls]);
        });
      }
      renderParserSharedImages();
      renderParsedTasksPreview();
      saveParsedTasksDraft();
      appendLog(`🖼️ 已上传 ${saved.length} 张配图${parsedTaskGroups.length > 0 ? `并自动同步至全部 ${parsedTaskGroups.length} 条任务` : ""}`, "success");
      return saved;
    } catch (err) {
      appendLog(`配图上传失败: ${err?.message || err}`, "error");
      return [];
    } finally {
      renderParserSharedImages();
    }
  }

  function removeParserSharedImage(url) {
    const targetUrl = String(url || "").trim();
    if (!targetUrl) return;
    parserSharedImages = parserSharedImages.filter((it) => it.url !== targetUrl);
    parsedTaskGroups.forEach((t) => {
      if (Array.isArray(t.imgUrls)) {
        t.imgUrls = t.imgUrls.filter((u) => u !== targetUrl);
      }
    });
    renderParserSharedImages();
    renderParsedTasksPreview();
    saveParsedTasksDraft();
  }

  function clearParserSharedImages() {
    parserImageGen += 1;
    const removedSet = new Set(parserSharedImages.map((it) => it.url));
    parserSharedImages = [];
    if (removedSet.size > 0) {
      parsedTaskGroups.forEach((t) => {
        if (Array.isArray(t.imgUrls)) {
          t.imgUrls = t.imgUrls.filter((u) => !removedSet.has(u));
        }
      });
    }
    renderParserSharedImages();
    renderParsedTasksPreview();
    saveParsedTasksDraft();
  }

  function applySharedImagesToAllParsedTasks() {
    if (!parserSharedImages.length || !parsedTaskGroups.length) return;
    const sharedUrls = parserSharedImages.map((it) => it.url).filter(Boolean).slice(0, MAX_WEIBO_IMAGES);
    parsedTaskGroups.forEach((t) => {
      t.imgUrls = [...sharedUrls];
    });
    renderParsedTasksPreview();
    saveParsedTasksDraft();
    appendLog(`📌 已将 ${sharedUrls.length} 张通用配图同步覆盖到全部 ${parsedTaskGroups.length} 条任务`, "success");
  }

  async function addImagesToParsedTask(idx, files) {
    const task = parsedTaskGroups[idx];
    if (!task) return [];
    const imageFiles = Array.from(files || []).filter(isSupportedUploadImageFile);
    if (!imageFiles.length) return [];
    const currentUrls = sanitizeImgUrlsList(task.imgUrls);
    const remain = Math.max(0, MAX_WEIBO_IMAGES - currentUrls.length);
    if (remain <= 0) {
      appendLog(`第 ${idx + 1} 组任务配图已达 9 张上限`, "warn");
      return [];
    }
    const toProcess = imageFiles.slice(0, remain);
    if (imageFiles.length > remain) {
      appendLog(`第 ${idx + 1} 组最多还能添加 ${remain} 张配图，已自动截取`, "warn");
    }
    const gen = parserImageGen;
    try {
      const saved = await saveLocalImageAssets(toProcess);
      if (gen !== parserImageGen || !parsedTaskGroups.includes(task)) return [];
      if (!saved.length) return [];
      task.imgUrls = sanitizeImgUrlsList([...currentUrls, ...saved.map((it) => it.url)]);
      renderParsedTasksPreview();
      saveParsedTasksDraft();
      appendLog(`🖼️ 已为第 ${idx + 1} 组任务添加 ${saved.length} 张配图`, "success");
      return saved;
    } catch (err) {
      appendLog(`为第 ${idx + 1} 组添加配图失败: ${err?.message || err}`, "error");
      return [];
    }
  }

  function renderParsedTasksPreview() {
    if (!parsedTasksPreviewContainer) return;
    if (parserCountBadge) {
      parserCountBadge.textContent = parsedTaskGroups.length > 0 ? `已解析 ${parsedTaskGroups.length} 条任务` : "尚未解析";
      if (parsedTaskGroups.length === 0) parserCountBadge.title = "";
    }
    if (btnParserToSchedule) btnParserToSchedule.disabled = parsedTaskGroups.length === 0;
    if (btnParserRunNow) btnParserRunNow.disabled = parsedTaskGroups.length === 0;
    if (btnParserApplySharedImages) {
      btnParserApplySharedImages.style.display = parserSharedImages.length > 0 && parsedTaskGroups.length > 0 ? "inline-flex" : "none";
    }

    parsedTasksPreviewContainer.innerHTML = "";
    if (parsedTaskGroups.length === 0) {
      parsedTasksPreviewContainer.innerHTML = `<div class="empty-placeholder">粘贴任务文本或微博投票链接后，点击「智能解析预览」</div>`;
      return;
    }

    const parsedFrag = typeof document.createDocumentFragment === "function" ? document.createDocumentFragment() : null;
    const parsedTarget = parsedFrag || parsedTasksPreviewContainer;
    parsedTaskGroups.forEach((t, idx) => {
      const card = document.createElement("div");
      card.className = "sched-item-card";
      const imgList = sanitizeImgUrlsList(t.imgUrls);
      const pollTag = t.poll ? `<span class="sched-sub-meta" style="color:var(--primary);border-color:#C7D2FE;">📊 投票(${t.poll.options.length}项)</span>` : "";
      const repostTag = t.repostUrl ? `<span class="sched-sub-meta" style="color:#B45309;border-color:#FDE68A;background:#FEF3C7;">🔁 ${t.commentOriginal ? "转评原博" : "转发原博"}</span>` : "";
      const scatterTag = t.scatterPublish ? `<span class="sched-sub-meta" style="color:#0369A1;border-color:#BAE6FD;background:#E0F2FE;">🔀 散列发布</span>` : "";
      const imgTag = imgList.length > 0 ? `<span class="sched-sub-meta is-img">${imgList.length}图</span>` : "";
      const addImgBtnHtml = imgList.length < MAX_WEIBO_IMAGES
        ? `<button type="button" class="sched-btn-clean btn-add-parsed-img" data-idx="${idx}" title="为该任务添加本地配图（最多9张）">${imgList.length > 0 ? "+图" : "+配图"}</button>`
        : "";
      const parsedImagesHtml = imgList.length > 0 ? `
        <div class="parsed-task-images-row">
          ${imgList.map((u, imgIdx) => {
            const needsFetch = (u.includes("alidocs.dingtalk.com") || isLocalImgUrl(u)) && !previewImageCache.has(u);
            const srcAttr = needsFetch ? "" : `src="${escapeHtml(getPreviewImageSrc(u))}" `;
            return `
              <div class="parsed-thumb-card" title="点击放大预览配图 ${imgIdx + 1}">
                <img ${srcAttr}class="task-thumb-img" referrerpolicy="no-referrer" data-task-index="${idx}" data-img-index="${imgIdx}" data-raw-url="${escapeHtml(u)}" data-needs-fetch="${needsFetch ? "1" : "0"}">
                <span class="parsed-thumb-order">${imgIdx + 1}</span>
                <button type="button" class="hs-thumb-remove btn-del-parsed-img" data-idx="${idx}" data-img-idx="${imgIdx}" title="移除该配图">✕</button>
              </div>
            `;
          }).join("")}
          ${parsedTaskGroups.length > 1 ? `<button type="button" class="sched-btn-clean btn-sync-parsed-img-all" data-idx="${idx}" title="把这组任务的配图同步应用到全部任务">同步全部</button>` : ""}
        </div>
      ` : "";

      const pollDetailHtml = t.poll ? `
        <div class="collapsible-box" style="margin: 4px 0 0 0; padding: 6px 8px;">
          <div style="display:flex; align-items:center; gap:6px; margin-bottom:4px;">
            <span style="font-weight: 600; color: var(--primary); font-size: 11px; white-space:nowrap;">📊 投票标题：</span>
            <input type="text" class="ui-input parsed-poll-title-input" data-idx="${idx}" value="${escapeHtml(t.poll.title)}" style="flex:1; height:22px; font-size:11px; padding:0 6px;">
            <button type="button" class="sched-btn-clean btn-add-parsed-opt" data-idx="${idx}" title="手动补加一个投票选项" style="font-size:11px; padding:2px 6px;">+ 补加选项</button>
          </div>
          <div style="display:flex; flex-direction:column; gap:3px;">
            ${t.poll.options.map((o, i) => `
              <div style="display:flex; align-items:center; gap:4px;">
                <span style="color: var(--text-muted); font-size: 11px; min-width:16px;">${i + 1}.</span>
                <input type="text" class="ui-input parsed-poll-opt-input" data-idx="${idx}" data-opt-idx="${i}" value="${escapeHtml(o)}" style="flex:1; height:22px; font-size:11px; padding:0 6px;">
                ${t.poll.options.length > 2 ? `<button type="button" class="sched-btn-clean danger btn-del-parsed-opt" data-idx="${idx}" data-opt-idx="${i}" title="移除该选项" style="padding:0 5px; height:20px; font-size:10px;">✕</button>` : ""}
              </div>
            `).join("")}
          </div>
        </div>
      ` : "";

      const repostDetailHtml = t.repostUrl ? `
        <div class="collapsible-box" style="margin: 4px 0 0 0; padding: 6px 8px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
          <span style="font-weight: 600; color: #B45309; font-size: 11px; white-space:nowrap;">🔁 转发链接：</span>
          <input type="text" class="ui-input parsed-repost-url-input" data-idx="${idx}" value="${escapeHtml(t.repostUrl)}" placeholder="原微博链接 (https://weibo.com/...)" style="flex:1; min-width:160px; height:22px; font-size:11px; padding:0 6px;">
          <label style="display:flex; align-items:center; gap:3px; font-size:11px; color:var(--text-muted); cursor:pointer; white-space:nowrap;">
            <input type="checkbox" class="parsed-comment-orig-input" data-idx="${idx}" ${t.commentOriginal ? "checked" : ""}> 同时评论原微博
          </label>
        </div>
      ` : "";

      card.innerHTML = `
        <div class="sched-card-body">
          <div class="sched-card-header">
            <div class="sched-card-left-meta">
              <span class="sched-sub-meta">第 ${idx + 1} 组</span>
              <input type="text" class="ui-input parsed-acct-input" data-idx="${idx}" value="${escapeHtml(t.account || "")}" placeholder="填写账号 (留空默认)" style="width: 140px; height: 22px; font-size: 11px; padding: 0 6px;">
              ${pollTag}${repostTag}${scatterTag}${imgTag}
            </div>
            <div class="sched-card-right-status">
              ${addImgBtnHtml}
              <span class="sched-time-text parsed-char-count" data-idx="${idx}">${t.content.length} 字</span>
              <button type="button" class="sched-btn-clean danger btn-del-parsed" data-idx="${idx}" title="移除此条">✕</button>
            </div>
          </div>
          <textarea class="ui-textarea parsed-content-input" data-idx="${idx}" rows="4">${escapeHtml(t.content)}</textarea>
          ${parsedImagesHtml}
          ${repostDetailHtml}
          ${pollDetailHtml}
        </div>
      `;
      parsedTarget.appendChild(card);
    });
    if (parsedFrag) parsedTasksPreviewContainer.appendChild(parsedFrag);

    bindThumbImages(
      parsedTasksPreviewContainer,
      (taskIdx) => sanitizeImgUrlsList(parsedTaskGroups[taskIdx]?.imgUrls),
      ""
    );

    parsedTasksPreviewContainer.querySelectorAll(".btn-add-parsed-img").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.dataset.idx, 10);
        if (!Number.isInteger(idx) || !parsedTaskGroups[idx]) return;
        pendingParserTaskImageIdx = idx;
        parserTaskFileInput?.click();
      });
    });

    parsedTasksPreviewContainer.querySelectorAll(".btn-del-parsed-img").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.idx, 10);
        const imgIdx = parseInt(btn.dataset.imgIdx, 10);
        if (parsedTaskGroups[idx] && Array.isArray(parsedTaskGroups[idx].imgUrls) && Number.isInteger(imgIdx)) {
          parsedTaskGroups[idx].imgUrls.splice(imgIdx, 1);
          renderParsedTasksPreview();
          saveParsedTasksDraft();
        }
      });
    });

    parsedTasksPreviewContainer.querySelectorAll(".btn-sync-parsed-img-all").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.dataset.idx, 10);
        const srcImgs = sanitizeImgUrlsList(parsedTaskGroups[idx]?.imgUrls);
        parsedTaskGroups.forEach((t) => {
          t.imgUrls = [...srcImgs];
        });
        parserSharedImages = srcImgs.map((u, imgIdx) => {
          const meta = localImageMetaCache.get(u);
          return {
            url: u,
            filename: meta?.filename || `配图 ${imgIdx + 1}`,
            mime: meta?.mime || "image/png",
          };
        });
        renderParserSharedImages();
        renderParsedTasksPreview();
        saveParsedTasksDraft();
        appendLog(`📌 已将第 ${idx + 1} 组的 ${srcImgs.length} 张配图同步到全部 ${parsedTaskGroups.length} 条任务`, "success");
      });
    });

    parsedTasksPreviewContainer.querySelectorAll(".parsed-acct-input").forEach((input) => {
      const syncAcct = (immediate = false) => {
        const idx = parseInt(input.dataset.idx, 10);
        if (parsedTaskGroups[idx]) {
          parsedTaskGroups[idx].account = input.value.trim();
          if (immediate) saveParsedTasksDraft();
          else scheduleSaveParsedTasksDraft();
        }
      };
      input.addEventListener("input", () => syncAcct(false));
      input.addEventListener("change", () => syncAcct(true));
    });

    parsedTasksPreviewContainer.querySelectorAll(".parsed-content-input").forEach((textarea) => {
      textarea.addEventListener("input", () => {
        const idx = parseInt(textarea.dataset.idx, 10);
        if (parsedTaskGroups[idx]) {
          parsedTaskGroups[idx].content = textarea.value;
          const countEl = parsedTasksPreviewContainer.querySelector(`.parsed-char-count[data-idx="${idx}"]`);
          if (countEl) countEl.textContent = `${textarea.value.length} 字`;
          scheduleSaveParsedTasksDraft();
        }
      });
      textarea.addEventListener("change", () => {
        const idx = parseInt(textarea.dataset.idx, 10);
        if (parsedTaskGroups[idx]) {
          parsedTaskGroups[idx].content = textarea.value.trim();
          saveParsedTasksDraft();
        }
      });
    });

    parsedTasksPreviewContainer.querySelectorAll(".parsed-repost-url-input").forEach((input) => {
      const syncRepost = (immediate = false) => {
        const idx = parseInt(input.dataset.idx, 10);
        if (parsedTaskGroups[idx]) {
          parsedTaskGroups[idx].repostUrl = input.value.trim();
          if (immediate) saveParsedTasksDraft();
          else scheduleSaveParsedTasksDraft();
        }
      };
      input.addEventListener("input", () => syncRepost(false));
      input.addEventListener("change", () => syncRepost(true));
    });

    parsedTasksPreviewContainer.querySelectorAll(".parsed-comment-orig-input").forEach((cb) => {
      cb.addEventListener("change", () => {
        const idx = parseInt(cb.dataset.idx, 10);
        if (parsedTaskGroups[idx]) {
          parsedTaskGroups[idx].commentOriginal = !!cb.checked;
          saveParsedTasksDraft();
        }
      });
    });

    parsedTasksPreviewContainer.querySelectorAll(".parsed-poll-title-input").forEach((input) => {
      const syncTitle = (immediate = false) => {
        const idx = parseInt(input.dataset.idx, 10);
        if (parsedTaskGroups[idx]?.poll) {
          parsedTaskGroups[idx].poll.title = input.value.trim() || "参与投票";
          if (immediate) saveParsedTasksDraft();
          else scheduleSaveParsedTasksDraft();
        }
      };
      input.addEventListener("input", () => syncTitle(false));
      input.addEventListener("change", () => syncTitle(true));
    });

    parsedTasksPreviewContainer.querySelectorAll(".parsed-poll-opt-input").forEach((input) => {
      const syncOpt = (immediate = false) => {
        const idx = parseInt(input.dataset.idx, 10);
        const optIdx = parseInt(input.dataset.optIdx, 10);
        if (parsedTaskGroups[idx]?.poll && Number.isInteger(optIdx)) {
          parsedTaskGroups[idx].poll.options[optIdx] = input.value.trim();
          if (immediate) saveParsedTasksDraft();
          else scheduleSaveParsedTasksDraft();
        }
      };
      input.addEventListener("input", () => syncOpt(false));
      input.addEventListener("change", () => syncOpt(true));
    });

    parsedTasksPreviewContainer.querySelectorAll(".btn-add-parsed-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.dataset.idx, 10);
        if (parsedTaskGroups[idx]?.poll) {
          if (parsedTaskGroups[idx].poll.options.length >= 20) {
            alert("单条投票最多支持 20 个选项！");
            return;
          }
          parsedTaskGroups[idx].poll.options.push("");
          renderParsedTasksPreview();
          saveParsedTasksDraft();
        }
      });
    });

    parsedTasksPreviewContainer.querySelectorAll(".btn-del-parsed-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.dataset.idx, 10);
        const optIdx = parseInt(btn.dataset.optIdx, 10);
        if (parsedTaskGroups[idx]?.poll && parsedTaskGroups[idx].poll.options.length > 2) {
          parsedTaskGroups[idx].poll.options.splice(optIdx, 1);
          renderParsedTasksPreview();
          saveParsedTasksDraft();
        }
      });
    });

    parsedTasksPreviewContainer.querySelectorAll(".btn-del-parsed").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.dataset.idx, 10);
        parsedTaskGroups.splice(idx, 1);
        renderParsedTasksPreview();
        saveParsedTasksDraft();
      });
    });
  }

  async function runParseTasksPreview() {
    const raw = (taskParserInput?.value || "").trim();
    if (!raw) {
      alert("请先粘贴需要解析的任务文本或单条微博链接！");
      return;
    }

    // 0. 第一优先级 (对齐原系统 instant.html:7031-7050)：单行微博 URL 自动克隆原微博投票任务！
    const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    const isSingleWeiboUrl =
      lines.length === 1 && /^https?:\/\/(?:www\.|m\.)?(?:weibo\.com|weibo\.cn)\/\S+$/i.test(lines[0]);

    if (isSingleWeiboUrl) {
      const weiboUrl = lines[0];
      if (btnParseTasks) {
        btnParseTasks.disabled = true;
        btnParseTasks.textContent = "⏳ 正在读取原博投票活动与正文...";
      }
      appendLog(`检测到单条微博链接，正在克隆提取原博正文与投票活动: ${weiboUrl.substring(0, 42)}...`, "info");

      try {
        const resp = await chrome.runtime.sendMessage({
          action: "CLONE_WEIBO_POLL",
          weiboUrl: weiboUrl,
        });

        if (resp && resp.ok && resp.data) {
          const d = resp.data;
          const sharedImgUrls = parserSharedImages.map((it) => it.url).filter(Boolean).slice(0, MAX_WEIBO_IMAGES);
          parsedTaskGroups = [
            {
              id: `parsed_${Date.now()}_clone`,
              account: "",
              content: d.content || weiboUrl,
              poll: {
                title: d.pollTitle || "参与投票",
                options: d.pollOptions || [],
                days: 30,
              },
              imgUrls: [...sharedImgUrls],
              docName: "投票克隆",
              row: "1",
              targetCell: "-",
            },
          ];
          renderParsedTasksPreview();
          saveParsedTasksDraft();
          if (parsedTaskGroups.length > 0 && taskParserInput) {
            taskParserInput.style.display = "none";
            if (btnToggleParserInput) btnToggleParserInput.textContent = "展开原文";
          }
          appendLog(
            `🎉 成功克隆原博投票活动！【${d.pollTitle}】(含 ${d.pollOptions.length} 个选项)，正文已就绪`,
            "success",
            { silentToast: true }
          );
          return;
        } else {
          appendLog(`克隆原博投票提示: ${resp?.error || "未识别到投票"}，已转为常规解析`, "warn");
        }
      } catch (cloneErr) {
        console.warn("克隆投票通信异常:", cloneErr);
      } finally {
        if (btnParseTasks) {
          btnParseTasks.disabled = false;
          btnParseTasks.textContent = "智能解析预览";
        }
      }
    }

    if (btnParseTasks) btnParseTasks.disabled = true;
    try {
      const nextTasks = await parseBatchTaskText(raw);
      const sharedImgUrls = parserSharedImages.map((it) => it.url).filter(Boolean).slice(0, MAX_WEIBO_IMAGES);
      parsedTaskGroups = nextTasks.map((t) => ({
        ...t,
        imgUrls: sharedImgUrls.length > 0 ? [...sharedImgUrls] : sanitizeImgUrlsList(t.imgUrls),
      }));
      renderParserSharedImages();
      renderParsedTasksPreview();
      saveParsedTasksDraft();
      if (parsedTaskGroups.length > 0 && taskParserInput) {
        taskParserInput.style.display = "none";
        if (btnToggleParserInput) btnToggleParserInput.textContent = "展开原文";
      }
      const imgSuffix = sharedImgUrls.length > 0 ? `（已自动附带 ${sharedImgUrls.length} 张通用配图）` : "";
      appendLog(`✨ 任务智能解析完成，共拆分出 ${parsedTaskGroups.length} 条独立发博任务${imgSuffix}`, "success");
    } catch (err) {
      parsedTaskGroups = [];
      renderParsedTasksPreview();
      saveParsedTasksDraft();
      appendLog(`任务解析失败: ${err.message}`, "warn");
      showToast(err.message, "warn");
    } finally {
      if (btnParseTasks) btnParseTasks.disabled = false;
    }
  }

  btnParseTasks?.addEventListener("click", runParseTasksPreview);
  taskParserInput?.addEventListener("input", scheduleSaveParsedTasksDraft);
  taskParserInput?.addEventListener("change", saveParsedTasksDraft);

  btnParserPickImages?.addEventListener("click", () => {
    parserSharedFileInput?.click();
  });
  parserSharedFileInput?.addEventListener("change", async (e) => {
    const files = Array.from(e.target?.files || []);
    if (e.target) e.target.value = "";
    await addParserSharedImages(files);
  });
  parserTaskFileInput?.addEventListener("change", async (e) => {
    const files = Array.from(e.target?.files || []);
    const idx = pendingParserTaskImageIdx;
    pendingParserTaskImageIdx = -1;
    if (e.target) e.target.value = "";
    if (Number.isInteger(idx) && idx >= 0) {
      await addImagesToParsedTask(idx, files);
    }
  });
  btnParserApplySharedImages?.addEventListener("click", applySharedImagesToAllParsedTasks);
  btnParserClearSharedImages?.addEventListener("click", clearParserSharedImages);

  const bindImageDropTarget = (el, onDropFiles) => {
    if (!el) return;
    el.addEventListener("dragover", (e) => {
      const hasFiles = Array.from(e.dataTransfer?.types || []).includes("Files") || (e.dataTransfer?.files?.length || 0) > 0;
      if (!hasFiles) return;
      e.preventDefault?.();
      el.classList?.add("is-dragover");
    });
    el.addEventListener("dragleave", () => {
      el.classList?.remove("is-dragover");
    });
    el.addEventListener("drop", (e) => {
      el.classList?.remove("is-dragover");
      const files = Array.from(e.dataTransfer?.files || []).filter(isSupportedUploadImageFile);
      if (!files.length) return;
      e.preventDefault?.();
      onDropFiles(files);
    });
  };
  bindImageDropTarget(parserImagesDropzone, addParserSharedImages);
  bindImageDropTarget(taskParserInput, addParserSharedImages);

  btnPasteParser?.addEventListener("click", async () => {
    if (!taskParserInput) return;
    try {
      let text = "";
      let readErr = null;
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        try {
          text = await navigator.clipboard.readText();
        } catch (err) {
          readErr = err;
        }
      }
      if (!text && typeof document !== "undefined" && typeof document.execCommand === "function") {
        if (taskParserInput.style.display === "none") {
          taskParserInput.style.display = "block";
          if (btnToggleParserInput) btnToggleParserInput.textContent = "收起原文";
        }
        const prevValue = taskParserInput.value || "";
        taskParserInput.value = "";
        taskParserInput.focus?.();
        const pasted = document.execCommand("paste");
        if (pasted || taskParserInput.value) {
          text = taskParserInput.value || "";
          readErr = null;
        } else {
          taskParserInput.value = prevValue;
        }
      }
      if (readErr && !text) throw readErr;
      if (!String(text || "").trim()) {
        appendLog("剪贴板为空或未包含可粘贴的文本", "warn");
        return;
      }
      if (taskParserInput.style.display === "none") {
        taskParserInput.style.display = "block";
        if (btnToggleParserInput) btnToggleParserInput.textContent = "收起原文";
      }
      taskParserInput.value = text;
      taskParserInput.focus?.();
      btnPasteParser.textContent = "✅ 已粘贴并解析";
      setTimeout(() => {
        btnPasteParser.textContent = "一键粘贴解析";
      }, 1500);
      await tryImportWeiboCopyBridgeImagesToParser(text);
      await runParseTasksPreview();
    } catch (err) {
      appendLog(`读取剪贴板失败: ${err.message || "请检查浏览器剪贴板权限"}`, "warn");
    }
  });

  btnClearParser?.addEventListener("click", () => {
    parserImageGen += 1;
    if (taskParserInput) {
      taskParserInput.value = "";
      taskParserInput.style.display = "block";
    }
    if (btnToggleParserInput) btnToggleParserInput.textContent = "收起原文";
    parsedTaskGroups = [];
    parserSharedImages = [];
    clearParsedTasksDraftStorage();
    renderParserSharedImages();
    renderParsedTasksPreview();
  });

  btnToggleParserInput?.addEventListener("click", () => {
    if (!taskParserInput) return;
    const isHidden = taskParserInput.style.display === "none";
    taskParserInput.style.display = isHidden ? "block" : "none";
    btnToggleParserInput.textContent = isHidden ? "收起原文" : "展开原文";
  });

  btnParserToSchedule?.addEventListener("click", () => {
    openEnqueueScheduleModal("parser");
  });

  btnParserRunNow?.addEventListener("click", async () => {
    if (btnParserRunNow.disabled || parsedTaskGroups.length === 0) return;
    for (let i = 0; i < parsedTaskGroups.length; i++) {
      const item = parsedTaskGroups[i];
      if (!String(item?.content || "").trim()) {
        appendLog(`第 ${i + 1} 组任务正文为空，请补充后再执行！`, "warn");
        return;
      }
      if (item?.poll) {
        const validOpts = (item.poll.options || []).map((o) => String(o || "").trim()).filter(Boolean);
        if (validOpts.length < 2) {
          appendLog(`第 ${i + 1} 组投票任务有效选项不足 2 个，请补充后再执行！`, "warn");
          return;
        }
      }
    }
    const isDryRun = dryRunToggle.checked;
    const allowDupOnce = Boolean(parserAllowDuplicateOnceToggle?.checked);
    const allowDuplicateBypass = Boolean(allowDupOnce || allowDuplicateBypassToggle?.checked);

    const buildSelectedTasksPayload = (list) => list.map((t, idx) => ({
      docName: t.docName || "任务解析",
      row: `${idx + 1}`,
      targetCell: "-",
      account: String(t.account || "").trim(),
      content: String(t.content || "").trim(),
      poll: t.poll
        ? {
            ...t.poll,
            title: String(t.poll.title || "").trim() || "参与投票",
            options: (t.poll.options || []).map((o) => String(o || "").trim()).filter(Boolean),
          }
        : null,
      repostUrl: t.repostUrl || "",
      commentOriginal: !!t.commentOriginal,
      scatterPublish: !!t.scatterPublish,
      imgUrls: sanitizeImgUrlsList(t.imgUrls),
    }));

    const wasAlreadyRunning = pipelineRunning;
    btnParserRunNow.disabled = true;
    if (!wasAlreadyRunning) {
      updatePipelineControls(true);
      btnParserRunNow.disabled = true;
      syncProgressUI(`正在启动任务解析发布 (${parsedTaskGroups.length} 条)...`, 5, true);
    }
    appendLog(`🚀 开始批量执行任务解析生成的 ${parsedTaskGroups.length} 条任务 [${isDryRun ? "安全演练" : "真实发布"}${allowDupOnce ? " | 本次放行重发" : ""}]...`, "info");

    try {
      let resp = await chrome.runtime.sendMessage({
        action: "START_PIPELINE",
        config: {
          docs: [],
          dryRun: isDryRun,
          silentMode: silentModeToggle ? silentModeToggle.checked : true,
          allowDuplicateBypass,
          clearParserCacheOnSuccess: !isDryRun,
          selectedTasks: buildSelectedTasksPayload(parsedTaskGroups),
        },
      });

      if (resp && resp.ok) {
        if (!isDryRun) {
          clearParsedTasksDraftStorage();
          parserSharedImages = [];
          renderParserSharedImages();
          parsedTaskGroups = [];
          if (taskParserInput) {
            taskParserInput.value = "";
            taskParserInput.style.display = "block";
          }
          if (btnToggleParserInput) btnToggleParserInput.textContent = "收起原文";
          renderParsedTasksPreview();
        }
        if (resp.queued) {
          appendLog(`任务解析批次已加入排队队列（第 ${resp.queuePosition || 1} 位），前序任务完成后将自动发布！`, "info");
        } else {
          appendLog(`任务解析批量执行完成！${formatPipelineSummary(resp.summary)}`, "success");
        }
      } else {
        const errMsg = String(resp?.error || "未知异常");
        const dupMatch = errMsg.match(/账号 \[([^\]]+)\] 12小时内已发布过相同文案/);
        if (dupMatch && typeof confirm === "function") {
          const { publishLedger = [] } = await chrome.storage.local.get(["publishLedger"]);
          const aliases = await getAccountAliases().catch(() => ({}));
          const nowTs = Date.now();
          const isRecentDupTask = (t) => {
            const acctRaw = String(t?.account || "").trim();
            const acctResolved = acctRaw ? resolveSingleAccountName(acctRaw, aliases) : "";
            const body = String(t?.content || "").trim();
            return publishLedger.some((item) => {
              if (!item || item.mode !== "真实发布" || !item.postUrl) return false;
              const itemAcct = String(item.resolvedAccount || item.account || "").trim();
              const acctMatch = item.resolvedAccount === acctRaw || item.account === acctRaw ||
                (acctResolved && (itemAcct === acctResolved || resolveSingleAccountName(itemAcct, aliases) === acctResolved));
              return acctMatch &&
                String(item.fullContent || "").trim() === body &&
                (!item.timestamp || (nowTs - item.timestamp < 12 * 60 * 60 * 1000));
            });
          };
          const remaining = parsedTaskGroups.filter((t) => !isRecentDupTask(t));
          const skippedCount = parsedTaskGroups.length - remaining.length;
          if (skippedCount > 0 && remaining.length > 0 && confirm(`账号 [${dupMatch[1]}] 12小时内已发布过相同文案。\n\n点击【确定】自动跳过 12 小时内已发过的 ${skippedCount} 条任务并继续发送其余 ${remaining.length} 条；\n点击【取消】停止（如需强制重发，请勾选【🔓 本次放行重发】后再点执行）。`)) {
            appendLog(`已自动跳过 ${skippedCount} 条 12 小时内已发布任务，继续执行其余 ${remaining.length} 条...`, "warn");
            resp = await chrome.runtime.sendMessage({
              action: "START_PIPELINE",
              config: {
                docs: [],
                dryRun: isDryRun,
                silentMode: silentModeToggle ? silentModeToggle.checked : true,
                allowDuplicateBypass,
                clearParserCacheOnSuccess: !isDryRun,
                selectedTasks: buildSelectedTasksPayload(remaining),
              },
            });
            if (resp && resp.ok) {
              if (!isDryRun) {
                clearParsedTasksDraftStorage();
                parserSharedImages = [];
                renderParserSharedImages();
                parsedTaskGroups = [];
                if (taskParserInput) {
                  taskParserInput.value = "";
                  taskParserInput.style.display = "block";
                }
                if (btnToggleParserInput) btnToggleParserInput.textContent = "收起原文";
                renderParsedTasksPreview();
              }
              appendLog(`任务解析批量执行完成！${formatPipelineSummary(resp.summary)}`, "success");
            } else {
              appendLog(`批量执行报错: ${resp?.error || "未知异常"}`, "error");
            }
          } else {
            appendLog(`批量执行报错: ${errMsg}`, "error");
          }
        } else {
          appendLog(`批量执行报错: ${errMsg}`, "error");
        }
      }
    } catch (err) {
      appendLog(`通讯异常: ${err.message}`, "error");
    } finally {
      if (parserAllowDuplicateOnceToggle) parserAllowDuplicateOnceToggle.checked = false;
      await refreshPipelineControls();
    }
  });

  function formatPipelineSummary(summary = {}) {
    const asyncNote = Number(summary.queuedWriteBacks) > 0 ? `（后台异步回写中 ${summary.queuedWriteBacks} 条）` : "";
    return `已处理 ${summary.processed ?? summary.published ?? 0} 条：真实发布 ${summary.published || 0} 条，演练 ${summary.rehearsed || 0} 条，投票待人工发送 ${summary.prepared || 0} 条，文档写回 ${summary.writtenBack || 0} 条${asyncNote}`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeHttpUrl(url) {
    const raw = String(url || "").trim();
    return /^https?:\/\//i.test(raw) ? raw : "";
  }

  // ── 话题置顶与主持人申请面板控制器 ──
  let cachedTopicPinConfig = null;
  let cachedTopicPinTasks = [];
  let currentTopicPinFilter = "all";

  function updateTopicMonitorStatusDisplay(monitorStatus) {
    const monStatusEl = document.getElementById("topicMonitorStatusText");
    if (!monStatusEl) return;
    const parts = [];
    const fmtTime = (ms) => new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
    if (cachedTopicPinConfig.autoMonitorEnabled) {
      parts.push(monitorStatus?.alarmActive ? "巡检运行中" : "巡检已开启(待恢复闹钟)");
    } else if (cachedTopicPinConfig.schedule?.enabled && cachedTopicPinConfig.schedule?.mode === "window") {
      parts.push("按时间窗口计划待机中");
    } else {
      parts.push("定时巡检未开启");
    }
    if (monitorStatus?.nextRunAt && monitorStatus.nextRunAt > Date.now() - 60000) {
      parts.push(`下次: ${fmtTime(monitorStatus.nextRunAt)}`);
    }
    if (monitorStatus?.lastRunAt) {
      const outcomeTxt = monitorStatus.ok === false
        ? `异常: ${monitorStatus.reason || "未知"}`
        : monitorStatus.skippedBySchedule
          ? (monitorStatus.reason || "窗口外跳过")
          : monitorStatus.newPost
            ? "发现新微博"
            : "无新微博";
      parts.push(`上次: ${fmtTime(monitorStatus.lastRunAt)} (${outcomeTxt})`);
    }
    monStatusEl.textContent = parts.join(" · ");
    monStatusEl.classList.remove("is-running", "is-error");
    if (monitorStatus?.ok === false) {
      monStatusEl.classList.add("is-error");
    } else if (cachedTopicPinConfig.autoMonitorEnabled && monitorStatus?.alarmActive) {
      monStatusEl.classList.add("is-running");
    }
  }

  function applyTopicPinStateToUI(config, tasks, monitorStatus, { tasksOnly = false } = {}) {
      cachedTopicPinConfig = config || {};
      const list = Array.isArray(tasks) ? tasks : [];
      cachedTopicPinTasks = list;

      const activeCount = list.filter((t) => ["pending", "running", "waiting_review"].includes(t.status)).length;
      updateNavBadge(topicPinBadge, activeCount, 0);

      if (tasksOnly) {
        const autoPub = document.getElementById("topicAutoPublishToggle");
        const autoMon = document.getElementById("topicAutoMonitorToggle");
        const schedPill = document.getElementById("topicScheduleStatusPill");
        if (autoPub) autoPub.checked = Boolean(cachedTopicPinConfig.autoPinOnPublish);
        if (autoMon) autoMon.checked = Boolean(cachedTopicPinConfig.autoMonitorEnabled);
        if (schedPill) schedPill.textContent = cachedTopicPinConfig.schedule?.enabled ? "已启用" : "未启用";
        renderTopicPinList(list);
        updateTopicMonitorStatusDisplay(monitorStatus);
        return;
      }

      const autoPub = document.getElementById("topicAutoPublishToggle");
      const autoMon = document.getElementById("topicAutoMonitorToggle");
      const monUid = document.getElementById("topicMonitorUidInput");
      const monInt = document.getElementById("topicMonitorIntervalSec");
      const schedEnabled = document.getElementById("topicSchedEnabled");
      const schedMode = document.getElementById("topicSchedMode");
      const schedStart = document.getElementById("topicSchedStart");
      const schedEnd = document.getElementById("topicSchedEnd");
      const schedDur = document.getElementById("topicSchedDuration");
      const hostName = document.getElementById("topicHostAccountName");
      const hostCat = document.getElementById("topicHostCategory");
      const hostReg = document.getElementById("topicHostRegion");
      const avatarStatus = document.getElementById("topicHostAvatarStatus");
      const skipVotes = document.getElementById("topicSkipVotes");
      const skipThird = document.getElementById("topicSkipThird");
      const skipTopics = document.getElementById("topicSkipTopicsInput");
      const skipKw = document.getElementById("topicSkipKeywordsInput");
      const minWait = document.getElementById("topicMinWaitSec");
      const pollInt = document.getElementById("topicPollIntervalSec");
      const maxWait = document.getElementById("topicMaxWaitSec");

      if (autoPub) autoPub.checked = Boolean(cachedTopicPinConfig.autoPinOnPublish);
      if (autoMon) autoMon.checked = Boolean(cachedTopicPinConfig.autoMonitorEnabled);
      if (monUid && document.activeElement !== monUid) monUid.value = cachedTopicPinConfig.monitorUid || "";
      if (monInt && document.activeElement !== monInt) monInt.value = String(cachedTopicPinConfig.monitorIntervalSec || 150);

      const sched = cachedTopicPinConfig.schedule || {};
      if (schedEnabled) schedEnabled.checked = Boolean(sched.enabled);
      const schedPill = document.getElementById("topicScheduleStatusPill");
      if (schedPill) {
        schedPill.textContent = sched.enabled ? "已启用" : "未启用";
      }
      if (schedMode) schedMode.value = sched.mode === "duration" ? "duration" : "window";
      if (schedStart && document.activeElement !== schedStart) schedStart.value = sched.start || "07:00";
      if (schedEnd && document.activeElement !== schedEnd) schedEnd.value = sched.end || "22:59";
      if (schedDur && document.activeElement !== schedDur) schedDur.value = String(sched.durationHours ?? 8);
      const wdSet = new Set(Array.isArray(sched.weekdays) ? sched.weekdays : [0, 1, 2, 3, 4, 5, 6]);
      document.querySelectorAll(".topic-wd-cb").forEach((cb) => {
        cb.checked = wdSet.has(Number(cb.dataset.day));
      });
      syncTopicScheduleModeFields();
      if (hostName && document.activeElement !== hostName) hostName.value = cachedTopicPinConfig.hostAccountName || "新浪热点";
      if (hostCat && document.activeElement !== hostCat) hostCat.value = cachedTopicPinConfig.hostApply?.category || "社会";
      if (hostReg && document.activeElement !== hostReg) hostReg.value = cachedTopicPinConfig.hostApply?.region || "全国";
      if (avatarStatus) {
        avatarStatus.textContent = cachedTopicPinConfig.hostApply?.imageDataUrl
          ? `已自定义 (${cachedTopicPinConfig.hostApply?.imageName || "头像"})`
          : "已内置默认 (主持人.png)";
      }
      if (skipVotes) skipVotes.checked = cachedTopicPinConfig.skipVotes !== false;
      if (skipThird) skipThird.checked = cachedTopicPinConfig.skipThirdTopic !== false;
      if (skipTopics && document.activeElement !== skipTopics) skipTopics.value = (cachedTopicPinConfig.skipTopics || []).join("\n");
      if (skipKw && document.activeElement !== skipKw) skipKw.value = (cachedTopicPinConfig.skipKeywords || []).join("\n");
      if (minWait && document.activeElement !== minWait) minWait.value = String(cachedTopicPinConfig.minWaitSec || 120);
      if (pollInt && document.activeElement !== pollInt) pollInt.value = String(cachedTopicPinConfig.pollIntervalSec || 60);
      if (maxWait && document.activeElement !== maxWait) maxWait.value = String(cachedTopicPinConfig.maxWaitSec || 600);

      renderTopicPinList(list);
      updateTopicMonitorStatusDisplay(monitorStatus);
  }

  let topicPinRenderSeq = 0;
  async function refreshTopicPinState({ tasksOnly = false } = {}) {
    const seq = ++topicPinRenderSeq;
    try {
      // 浏览器模式下先直读本地 storage 秒渲染，避免傻等冷启动的 SW
      if (isBrowserPaint && !cachedTopicPinConfig) {
        const localData = await chrome.storage.local.get(["topicPinConfig", "topicPinTasks", "topicMonitorStatus"]).catch(() => null);
        if (seq !== topicPinRenderSeq) return;
        if (localData && (localData.topicPinConfig || Array.isArray(localData.topicPinTasks))) {
          applyTopicPinStateToUI(localData.topicPinConfig || {}, localData.topicPinTasks || [], localData.topicMonitorStatus || null, { tasksOnly: false });
        }
      }
      const resp = await chrome.runtime.sendMessage({ action: "GET_TOPIC_PIN_STATE" });
      if (seq !== topicPinRenderSeq || !resp?.ok) return;
      applyTopicPinStateToUI(resp.config || {}, resp.tasks || [], resp.monitorStatus || null, { tasksOnly });
    } catch {
      // ignore in test environments without background
    }
  }

  function renderTopicPinList(tasks = []) {
    const container = document.getElementById("topicPinListContainer");
    const countPill = document.getElementById("topicPinQueueCount");
    const retryAllBtn = document.getElementById("btnRetryAllErrorTopicPins");
    const filterChipsWrap = document.getElementById("topicPinFilterChips");
    const searchInput = document.getElementById("topicPinSearchInput");

    const isActiveStatus = (s) => ["pending", "running", "waiting_review"].includes(s);
    const isDoneStatus = (s) => ["done", "skipped"].includes(s);
    const isErrorStatus = (s) => s === "error" || s === "timeout";
    const counts = {
      all: tasks.length,
      active: tasks.filter((t) => isActiveStatus(t.status)).length,
      done: tasks.filter((t) => isDoneStatus(t.status)).length,
      error: tasks.filter((t) => isErrorStatus(t.status)).length,
    };

    if (countPill) countPill.textContent = `${tasks.length} 条`;
    const kpiActive = document.getElementById("topicKpiActive");
    const kpiDone = document.getElementById("topicKpiDone");
    const kpiError = document.getElementById("topicKpiError");
    const kpiTotal = document.getElementById("topicKpiTotal");
    if (kpiActive) kpiActive.textContent = String(counts.active);
    if (kpiDone) kpiDone.textContent = String(counts.done);
    if (kpiError) kpiError.textContent = String(counts.error);
    if (kpiTotal) kpiTotal.textContent = String(counts.all);
    document.querySelectorAll(".topic-kpi-card").forEach((card) => {
      card.classList.toggle("is-selected", card.dataset.kpiFilter === currentTopicPinFilter);
    });
    if (retryAllBtn) {
      retryAllBtn.style.display = counts.error > 0 ? "inline-flex" : "none";
      retryAllBtn.textContent = `🔁 重试异常 (${counts.error})`;
    }
    if (filterChipsWrap) {
      const labelMap = {
        all: `全部 (${counts.all})`,
        active: `进行中 (${counts.active})`,
        done: `已完成 (${counts.done})`,
        error: `异常 (${counts.error})`,
      };
      filterChipsWrap.querySelectorAll(".filter-chip").forEach((chip) => {
        const key = chip.dataset.topicFilter;
        if (labelMap[key]) chip.textContent = labelMap[key];
        chip.classList.toggle("active", key === currentTopicPinFilter);
      });
    }
    if (!container) return;

    const query = (searchInput?.value || "").trim().toLowerCase();
    const filtered = tasks.filter((t) => {
      if (currentTopicPinFilter === "active" && !isActiveStatus(t.status)) return false;
      if (currentTopicPinFilter === "done" && !isDoneStatus(t.status)) return false;
      if (currentTopicPinFilter === "error" && !isErrorStatus(t.status)) return false;
      if (query) {
        const topicsText = (t.topics || []).map((tp) => `#${tp.hashtag}# ${tp.note || ""}`).join(" ").toLowerCase();
        const hay = `${t.postUrl || ""} ${t.text || ""} ${t.error || ""} ${topicsText}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    if (tasks.length === 0) {
      container.innerHTML = `<div class="empty-placeholder">暂无话题置顶任务</div>`;
      return;
    }
    if (filtered.length === 0) {
      container.innerHTML = `<div class="empty-placeholder">当前筛选条件下无匹配任务</div>`;
      return;
    }

    const statusBadgeMap = {
      pending: ["pending", "待处理"],
      running: ["firing", "执行中"],
      waiting_review: ["pending", "审核等待中"],
      done: ["done", "已完成"],
      error: ["error", "异常"],
      timeout: ["error", "超时"],
      skipped: ["done", "已跳过"],
    };
    const modeLabelMap = {
      auto_publish: "发后自动",
      auto_monitor: "主页巡检",
      manual_pin: "手动置顶",
      manual_apply: "手动申请",
      manual_quit_host: "退出主持人",
    };

    container.innerHTML = filtered.map((task) => {
      const [cls, label] = statusBadgeMap[task.status] || ["pending", task.status];
      const modeLabel = modeLabelMap[task.mode] || task.mode;
      const topicsHtml = (task.topics || []).map((tp) => {
        const tpStatus = tp.status;
        const tpCls = tpStatus === "pinned" || tpStatus === "applied_done" || tpStatus === "quit_done" || tpStatus === "quit_skipped"
          ? "done"
          : tpStatus === "error" || tpStatus === "timeout"
            ? "error"
            : "pending";
        const tpIcon = tpCls === "done" ? "✅" : tpCls === "error" ? "❌" : "⏳";
        return `<span class="sched-status-pill ${tpCls}" style="margin-right:4px;margin-top:3px;display:inline-block;" title="${escapeHtml(tp.note || "")}">${tpIcon} #${escapeHtml(tp.hashtag)}# · ${escapeHtml(tp.note || tp.status)}</span>`;
      }).join("");
      const timeStamp = task.updatedAt || task.createdAt;
      const timeStr = timeStamp ? new Date(timeStamp).toLocaleTimeString("zh-CN", { hour12: false }) : "";
      const timeMeta = timeStr ? `<span class="sched-sub-meta">${timeStr}</span>` : "";
      const safeTopicPostUrl = sanitizeHttpUrl(task.postUrl);
      const postTitleHtml = safeTopicPostUrl
        ? `<a href="${escapeHtml(safeTopicPostUrl)}" target="_blank" rel="noopener noreferrer" class="topic-post-link" title="点击在新标签页打开微博">${escapeHtml(task.postUrl)}</a>`
        : `<span style="font-size:11px;color:var(--text-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(task.text || task.postUrl || "")}</span>`;
      const textSnippet = task.postUrl && task.text
        ? `<div style="font-size:11px;color:var(--text-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(task.text)}</div>`
        : "";
      const waitHint = task.status === "waiting_review" && task.nextCheckAt
        ? `<div style="font-size:10.5px;color:var(--text-sub);margin-top:2px;">下次复检: ${new Date(task.nextCheckAt).toLocaleTimeString("zh-CN", { hour12: false })}</div>`
        : "";
      const errHint = task.error
        ? `<div style="font-size:11px;color:#DC2626;margin-top:2px;">${escapeHtml(task.error)}</div>`
        : "";
      const actionBtnHtml = (task.status === "error" || task.status === "timeout")
        ? `<button type="button" class="btn-xs btn-outline btn-topic-retry" data-task-id="${escapeHtml(task.id)}">重试</button>`
        : task.status === "waiting_review"
          ? `<button type="button" class="btn-xs btn-outline btn-topic-retry" data-task-id="${escapeHtml(task.id)}" title="立即触发一次复检">立即复检</button>`
          : "";

      const cardStateCls = (task.status === "error" || task.status === "timeout")
        ? "is-error"
        : task.status === "waiting_review"
          ? "is-waiting"
          : isActiveStatus(task.status)
            ? "is-active"
            : "is-done";

      return `
        <div class="task-item topic-task-card ${cardStateCls}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;">
              <span class="sched-status-pill ${escapeHtml(cls)}">${escapeHtml(label)}</span>
              <span class="count-pill">${escapeHtml(modeLabel)}</span>
              ${timeMeta}
              ${postTitleHtml}
            </div>
            <div style="display:flex;gap:4px;flex-shrink:0;">
              ${actionBtnHtml}
              <button type="button" class="btn-xs btn-outline btn-topic-remove" data-task-id="${escapeHtml(task.id)}">删除</button>
            </div>
          </div>
          ${textSnippet}
          <div>${topicsHtml}</div>
          ${waitHint}${errHint}
        </div>
      `;
    }).join("");

    container.querySelectorAll(".btn-topic-retry").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const resp = await chrome.runtime.sendMessage({ action: "RETRY_TOPIC_PIN_TASK", taskId: btn.dataset.taskId });
          if (resp && resp.ok === false) {
            appendLog(`[话题置顶] 重试失败: ${resp.error || "未知错误"}`, "error");
          }
          refreshTopicPinState();
        } catch (err) {
          appendLog(`[话题置顶] 重试异常: ${err?.message || err}`, "error");
        } finally {
          btn.disabled = false;
        }
      });
    });
    container.querySelectorAll(".btn-topic-remove").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const resp = await chrome.runtime.sendMessage({ action: "REMOVE_TOPIC_PIN_TASK", taskId: btn.dataset.taskId });
          if (resp && resp.ok === false) {
            appendLog(`[话题置顶] 删除失败: ${resp.error || "未知错误"}`, "error");
          }
          refreshTopicPinState();
        } catch (err) {
          appendLog(`[话题置顶] 删除异常: ${err?.message || err}`, "error");
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  function syncTopicScheduleModeFields() {
    const mode = document.getElementById("topicSchedMode")?.value || "window";
    const winEl = document.getElementById("topicSchedWindowFields");
    const durEl = document.getElementById("topicSchedDurationFields");
    if (winEl) winEl.style.display = mode === "window" ? "flex" : "none";
    if (durEl) durEl.style.display = mode === "duration" ? "flex" : "none";
  }

  function collectTopicPinConfigFromUI(extra = {}) {
    const base = cachedTopicPinConfig || {};
    const { hostApply: extraHostApply, schedule: extraSchedule, ...restExtra } = extra || {};
    const weekdays = Array.from(document.querySelectorAll(".topic-wd-cb"))
      .filter((cb) => cb.checked)
      .map((cb) => Number(cb.dataset.day));
    return {
      ...base,
      ...restExtra,
      autoPinOnPublish: document.getElementById("topicAutoPublishToggle")?.checked ?? base.autoPinOnPublish,
      autoMonitorEnabled: document.getElementById("topicAutoMonitorToggle")?.checked ?? base.autoMonitorEnabled,
      monitorUid: document.getElementById("topicMonitorUidInput")?.value.trim() ?? base.monitorUid,
      monitorIntervalSec: Number(document.getElementById("topicMonitorIntervalSec")?.value || base.monitorIntervalSec || 150),
      hostAccountName: document.getElementById("topicHostAccountName")?.value.trim() || "新浪热点",
      skipVotes: document.getElementById("topicSkipVotes")?.checked ?? true,
      skipThirdTopic: document.getElementById("topicSkipThird")?.checked ?? true,
      skipTopics: document.getElementById("topicSkipTopicsInput")?.value ?? base.skipTopics,
      skipKeywords: document.getElementById("topicSkipKeywordsInput")?.value ?? base.skipKeywords,
      minWaitSec: Number(document.getElementById("topicMinWaitSec")?.value || 120),
      pollIntervalSec: Number(document.getElementById("topicPollIntervalSec")?.value || 60),
      maxWaitSec: Number(document.getElementById("topicMaxWaitSec")?.value || 600),
      hostApply: {
        ...(base.hostApply || {}),
        category: document.getElementById("topicHostCategory")?.value.trim() || "社会",
        region: document.getElementById("topicHostRegion")?.value.trim() || "全国",
        ...(extraHostApply || {}),
      },
      schedule: {
        ...(base.schedule || {}),
        enabled: document.getElementById("topicSchedEnabled")?.checked ?? Boolean(base.schedule?.enabled),
        mode: document.getElementById("topicSchedMode")?.value === "duration" ? "duration" : "window",
        start: document.getElementById("topicSchedStart")?.value || "07:00",
        end: document.getElementById("topicSchedEnd")?.value || "22:59",
        durationHours: Number(document.getElementById("topicSchedDuration")?.value || 8),
        weekdays: document.querySelectorAll(".topic-wd-cb").length > 0 ? weekdays : (base.schedule?.weekdays || [0, 1, 2, 3, 4, 5, 6]),
        ...(extraSchedule || {}),
      },
    };
  }

  async function saveTopicPinConfigFromUI(extra = {}) {
    if (!cachedTopicPinConfig) {
      const stored = await chrome.storage.local.get(["topicPinConfig"]).catch(() => ({}));
      if (stored?.topicPinConfig) cachedTopicPinConfig = stored.topicPinConfig;
    }
    const cfg = collectTopicPinConfigFromUI(extra);
    try {
      const resp = await chrome.runtime.sendMessage({ action: "SAVE_TOPIC_PIN_CONFIG", config: cfg });
      if (resp?.ok) {
        cachedTopicPinConfig = resp.config;
        appendLog("[话题置顶] 配置已保存", "success");
        refreshTopicPinState();
      } else {
        appendLog(`[话题置顶] 保存失败: ${resp?.error || "未知错误"}`, "error");
      }
    } catch (err) {
      appendLog(`[话题置顶] 保存失败: ${err?.message || err}`, "error");
    }
  }

  document.getElementById("topicAutoPublishToggle")?.addEventListener("change", () => saveTopicPinConfigFromUI());
  document.getElementById("topicAutoMonitorToggle")?.addEventListener("change", () => saveTopicPinConfigFromUI());
  document.getElementById("btnSaveTopicMonitorUid")?.addEventListener("click", () => saveTopicPinConfigFromUI());
  document.getElementById("topicSchedMode")?.addEventListener("change", syncTopicScheduleModeFields);
  document.getElementById("topicSchedEnabled")?.addEventListener("change", () => saveTopicPinConfigFromUI());
  document.getElementById("btnSaveTopicSchedule")?.addEventListener("click", () => saveTopicPinConfigFromUI());
  document.getElementById("btnSaveTopicPinConfig")?.addEventListener("click", () => saveTopicPinConfigFromUI());

  document.getElementById("btnRunTopicMonitorNow")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget || document.getElementById("btnRunTopicMonitorNow");
    if (btn) btn.disabled = true;
    try {
      await saveTopicPinConfigFromUI();
      const resp = await chrome.runtime.sendMessage({ action: "RUN_TOPIC_MONITOR_NOW" });
      if (resp?.ok && resp.res?.ok !== false) {
        const msg = resp.res?.newPost
          ? "[话题置顶] 巡检发现新微博，已入队"
          : resp.res?.skippedBySchedule
            ? `[话题置顶] 巡检跳过: ${resp.res.reason || "不在运行窗口"}`
            : "[话题置顶] 巡检完成，暂无新微博";
        appendLog(msg, "info");
        refreshTopicPinState();
      } else {
        appendLog(`[话题置顶] 巡检失败: ${resp?.res?.reason || resp?.error || "未知错误"}`, "error");
        refreshTopicPinState();
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  let manualTopicPinInFlight = false;
  async function submitManualPinUrls() {
    if (manualTopicPinInFlight) return;
    const inp = document.getElementById("manualPinUrlInput");
    const raw = inp?.value.trim() || "";
    if (!raw) {
      appendLog("[话题置顶] 请输入微博链接", "warn");
      return;
    }
    const urls = Array.from(new Set(
      raw.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean)
    ));
    const btn = document.getElementById("btnManualPinSubmit");
    manualTopicPinInFlight = true;
    if (btn) btn.disabled = true;
    try {
      let okCount = 0;
      const errors = [];
      const failedUrls = [];
      for (const url of urls) {
        const resp = await chrome.runtime.sendMessage({ action: "MANUAL_TOPIC_PIN", url });
        if (resp?.ok) {
          okCount += 1;
        } else {
          errors.push(resp?.error || "未知错误");
          failedUrls.push(url);
        }
      }
      if (okCount > 0) {
        if (inp) inp.value = failedUrls.join(" ");
        appendLog(`[话题置顶] 已加入 ${okCount} 条手动置顶任务`, "success");
        refreshTopicPinState();
      }
      if (errors.length > 0) {
        appendLog(`[话题置顶] 手动置顶失败(${errors.length}条): ${errors[0]}`, "error");
      }
    } catch (err) {
      appendLog(`[话题置顶] 手动置顶通信失败: ${err.message || String(err)}`, "error");
    } finally {
      manualTopicPinInFlight = false;
      if (btn) btn.disabled = false;
    }
  }

  document.getElementById("btnManualPinSubmit")?.addEventListener("click", submitManualPinUrls);
  document.getElementById("manualPinUrlInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitManualPinUrls();
    }
  });
  document.getElementById("btnPasteManualPinUrl")?.addEventListener("click", async () => {
    const inp = document.getElementById("manualPinUrlInput");
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!text || !text.trim()) {
        appendLog("[话题置顶] 剪贴板为空，请先复制微博链接", "warn");
        return;
      }
      if (inp) {
        inp.value = text.trim();
        inp.focus();
      }
      appendLog("[话题置顶] 已粘贴剪贴板链接", "info");
    } catch (err) {
      appendLog(`[话题置顶] 读取剪贴板失败: ${err?.message || err}`, "error");
    }
  });

  document.getElementById("btnPasteManualApplyInput")?.addEventListener("click", async () => {
    const inp = document.getElementById("manualApplyInput");
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!text || !text.trim()) {
        appendLog("[话题置顶] 剪贴板为空，请先复制话题名称或微博链接", "warn");
        return;
      }
      if (inp) {
        inp.value = text.trim();
        inp.focus();
      }
      appendLog("[话题置顶] 已粘贴剪贴板内容", "info");
    } catch (err) {
      appendLog(`[话题置顶] 读取剪贴板失败: ${err?.message || err}`, "error");
    }
  });

  let manualApplyHostInFlight = false;
  async function submitManualApplyHost() {
    if (manualApplyHostInFlight) return;
    const inp = document.getElementById("manualApplyInput");
    const input = inp?.value.trim() || "";
    const fastMode = true;
    const autoPin = Boolean(document.getElementById("manualApplyAutoPin")?.checked);
    if (!input) {
      appendLog("[话题置顶] 请输入话题名称或微博链接", "warn");
      return;
    }
    const btn = document.getElementById("btnManualApplySubmit");
    manualApplyHostInFlight = true;
    if (btn) btn.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "MANUAL_APPLY_HOST",
        payload: { input, fastMode, autoPin },
      });
      if (resp?.ok) {
        if (inp) inp.value = "";
        appendLog("[话题置顶] 已加入主持人申请队列", "success");
        refreshTopicPinState();
      } else {
        appendLog(`[话题置顶] 手动申请失败: ${resp?.error || "未知错误"}`, "error");
      }
    } catch (err) {
      appendLog(`[话题置顶] 手动申请通信失败: ${err?.message || err}`, "error");
    } finally {
      manualApplyHostInFlight = false;
      if (btn) btn.disabled = false;
    }
  }

  document.getElementById("btnManualApplySubmit")?.addEventListener("click", submitManualApplyHost);
  document.getElementById("manualApplyInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitManualApplyHost();
    }
  });

  // ── 按关键词搜索主页话题并批量退出主持人 ──
  let quitHostSearchInFlight = false;
  let quitHostSubmitInFlight = false;
  let quitHostLastSearchResult = null;
  let quitHostSelectedSet = new Set();

  function getDisplayedQuitHostTopics() {
    if (!quitHostLastSearchResult) return [];
    const onlyMatched = Boolean(document.getElementById("quitHostOnlyMatched")?.checked);
    const all = Array.isArray(quitHostLastSearchResult.allTopics)
      ? quitHostLastSearchResult.allTopics
      : (Array.isArray(quitHostLastSearchResult.topics) ? quitHostLastSearchResult.topics : []);
    return onlyMatched ? all.filter((t) => t.matchedKeyword) : all;
  }

  function renderQuitHostTopicList() {
    const box = document.getElementById("quitHostResultBox");
    const listEl = document.getElementById("quitHostTopicList");
    const summaryEl = document.getElementById("quitHostSummaryText");
    const submitBtn = document.getElementById("btnQuitHostSubmit");
    if (!box || !listEl || !summaryEl) return;

    if (!quitHostLastSearchResult) {
      box.style.display = "none";
      return;
    }

    const displayed = getDisplayedQuitHostTopics();
    const selectedCount = displayed.filter((t) => quitHostSelectedSet.has(t.hashtag)).length;
    box.style.display = "block";
    if (quitHostLastSearchResult.directMode) {
      summaryEl.textContent = `已识别 ${displayed.length} 个话题（已选 ${selectedCount}）`;
    } else {
      summaryEl.textContent = `UID ${quitHostLastSearchResult.uid} 命中 ${quitHostLastSearchResult.postCount || 0} 条微博，显示 ${displayed.length} 个话题（已选 ${selectedCount}）`;
    }
    if (submitBtn) {
      submitBtn.textContent = `🚪 批量退出主持人 (${selectedCount})`;
      submitBtn.disabled = selectedCount === 0 || quitHostSubmitInFlight;
    }

    if (displayed.length === 0) {
      listEl.innerHTML = `<div class="empty-placeholder" style="padding:8px 0;">未匹配到相关 #话题#（可取消勾选“仅筛选含关键词的话题”查看全部关联话题）</div>`;
      return;
    }

    listEl.innerHTML = displayed.map((item) => {
      const checked = quitHostSelectedSet.has(item.hashtag) ? "checked" : "";
      const tagBadge = item.matchedKeyword ? "" : `<span style="font-size:10px; color:var(--text-muted); margin-left:4px;">关联话题</span>`;
      return `
        <label style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 6px; border-radius:6px; background:var(--surface-card); border:1px solid var(--border-subtle); font-size:12px; cursor:pointer;">
          <span style="display:flex; align-items:center; gap:6px; min-width:0; flex:1;">
            <input type="checkbox" class="quit-host-topic-cb" data-hashtag="${escapeHtml(item.hashtag)}" ${checked}>
            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="#${escapeHtml(item.hashtag)}#">#${escapeHtml(item.hashtag)}#${tagBadge}</span>
          </span>
          <span style="font-size:11px; color:var(--text-muted); white-space:nowrap;">${item.count || 1} 条</span>
        </label>
      `;
    }).join("");

    listEl.querySelectorAll(".quit-host-topic-cb").forEach((cb) => {
      cb.addEventListener("change", () => {
        const tag = cb.dataset.hashtag || "";
        if (!tag) return;
        if (cb.checked) quitHostSelectedSet.add(tag);
        else quitHostSelectedSet.delete(tag);
        renderQuitHostTopicList();
      });
    });
  }

  async function searchQuitHostTopics() {
    if (quitHostSearchInFlight) return;
    const inp = document.getElementById("quitHostKeywordInput");
    const keyword = inp?.value.trim() || "";
    if (!keyword) {
      appendLog("[话题置顶] 请输入要搜索的关键词（如 梁杰财）或 #话题#", "warn");
      return;
    }
    const uid = document.getElementById("topicMonitorUidInput")?.value.trim() || cachedTopicPinConfig?.monitorUid || "";
    const onlyKeywordMatched = Boolean(document.getElementById("quitHostOnlyMatched")?.checked);
    const btn = document.getElementById("btnSearchQuitTopics");
    quitHostSearchInFlight = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "🔍 搜索中...";
    }
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "SEARCH_PROFILE_TOPICS",
        payload: { keyword, uid, onlyKeywordMatched },
      });
      if (resp?.ok) {
        quitHostLastSearchResult = resp;
        const displayed = getDisplayedQuitHostTopics();
        quitHostSelectedSet = new Set(displayed.map((t) => t.hashtag));
        renderQuitHostTopicList();
        appendLog(`[话题置顶] 主页搜索「${keyword}」完成，找到 ${displayed.length} 个候选话题`, "success");
      } else {
        appendLog(`[话题置顶] 搜索主页话题失败: ${resp?.error || "未知错误"}`, "error");
      }
    } catch (err) {
      appendLog(`[话题置顶] 搜索主页话题通信失败: ${err?.message || err}`, "error");
    } finally {
      quitHostSearchInFlight = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = "🔍 搜索话题";
      }
    }
  }

  async function submitBatchQuitHost() {
    if (quitHostSubmitInFlight) return;
    const displayed = getDisplayedQuitHostTopics();
    const selectedTopics = displayed.filter((t) => quitHostSelectedSet.has(t.hashtag)).map((t) => t.hashtag);
    if (selectedTopics.length === 0) {
      appendLog("[话题置顶] 请先勾选至少一个要退出主持人的话题", "warn");
      return;
    }
    const preview = selectedTopics.slice(0, 6).map((t) => `#${t}#`).join("、") + (selectedTopics.length > 6 ? ` 等 ${selectedTopics.length} 个` : "");
    if (!confirm(`确定要批量退出以下 ${selectedTopics.length} 个话题的主持人吗？\n\n${preview}\n\n退出认领后如需恢复须重新申请。`)) {
      return;
    }
    const btn = document.getElementById("btnQuitHostSubmit");
    quitHostSubmitInFlight = true;
    if (btn) btn.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "MANUAL_QUIT_HOST",
        payload: {
          topics: selectedTopics,
          keyword: quitHostLastSearchResult?.keyword || document.getElementById("quitHostKeywordInput")?.value.trim() || "",
        },
      });
      if (resp?.ok) {
        appendLog(`[话题置顶] 已提交 ${selectedTopics.length} 个话题的批量退出主持人队列`, "success");
        refreshTopicPinState();
      } else {
        appendLog(`[话题置顶] 提交批量退出失败: ${resp?.error || "未知错误"}`, "error");
      }
    } catch (err) {
      appendLog(`[话题置顶] 提交批量退出通信失败: ${err?.message || err}`, "error");
    } finally {
      quitHostSubmitInFlight = false;
      renderQuitHostTopicList();
    }
  }

  document.getElementById("btnSearchQuitTopics")?.addEventListener("click", searchQuitHostTopics);
  document.getElementById("quitHostKeywordInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      searchQuitHostTopics();
    }
  });
  document.getElementById("quitHostOnlyMatched")?.addEventListener("change", () => {
    const displayed = getDisplayedQuitHostTopics();
    quitHostSelectedSet = new Set(displayed.map((t) => t.hashtag));
    renderQuitHostTopicList();
  });
  document.getElementById("btnQuitHostToggleAll")?.addEventListener("click", () => {
    const displayed = getDisplayedQuitHostTopics();
    const allSelected = displayed.length > 0 && displayed.every((t) => quitHostSelectedSet.has(t.hashtag));
    if (allSelected) {
      displayed.forEach((t) => quitHostSelectedSet.delete(t.hashtag));
    } else {
      displayed.forEach((t) => quitHostSelectedSet.add(t.hashtag));
    }
    renderQuitHostTopicList();
  });
  document.getElementById("btnQuitHostSubmit")?.addEventListener("click", submitBatchQuitHost);

  document.getElementById("topicPinFilterChips")?.querySelectorAll(".filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      currentTopicPinFilter = chip.dataset.topicFilter || "all";
      renderTopicPinList(cachedTopicPinTasks);
    });
  });

  // 手动操作区 3 合 1 分段切换（链接置顶 / 申请主持人 / 退出主持人）
  const topicManualTabsWrap = document.getElementById("topicManualTabs");
  if (topicManualTabsWrap) {
    const manualTabBtns = topicManualTabsWrap.querySelectorAll("[data-topic-manual-tab]");
    const manualPanes = document.querySelectorAll("#panelTopicPin [data-topic-manual-pane]");
    const switchTopicManualTab = (tabKey) => {
      manualTabBtns.forEach((btn) => {
        const isActive = btn.dataset.topicManualTab === tabKey;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
      });
      manualPanes.forEach((pane) => {
        pane.style.display = pane.dataset.topicManualPane === tabKey ? "" : "none";
      });
    };
    manualTabBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        switchTopicManualTab(btn.dataset.topicManualTab || "apply");
      });
    });
  }

  document.querySelectorAll(".topic-kpi-card").forEach((card) => {
    card.addEventListener("click", () => {
      currentTopicPinFilter = card.dataset.kpiFilter || "all";
      renderTopicPinList(cachedTopicPinTasks);
    });
  });

  document.getElementById("topicPinSearchInput")?.addEventListener("input", debounceInBrowser(() => {
    renderTopicPinList(cachedTopicPinTasks);
  }, 120));

  document.getElementById("btnRefreshTopicPins")?.addEventListener("click", () => {
    refreshTopicPinState();
  });

  document.getElementById("btnRetryAllErrorTopicPins")?.addEventListener("click", async () => {
    try {
      const resp = await chrome.runtime.sendMessage({ action: "RETRY_ALL_ERROR_TOPIC_PIN_TASKS" });
      if (resp?.ok) {
        appendLog(`[话题置顶] 已将 ${resp.retriedCount || 0} 条异常任务重新加入队列`, "success");
        refreshTopicPinState();
      } else {
        appendLog(`[话题置顶] 批量重试失败: ${resp?.error || "未知错误"}`, "error");
      }
    } catch (err) {
      appendLog(`[话题置顶] 批量重试异常: ${err?.message || err}`, "error");
    }
  });

  document.getElementById("btnClearDoneTopicPins")?.addEventListener("click", async () => {
    try {
      const resp = await chrome.runtime.sendMessage({ action: "CLEAR_DONE_TOPIC_PIN_TASKS" });
      if (resp?.ok === false) {
        appendLog(`[话题置顶] 清理失败: ${resp.error || "未知错误"}`, "error");
        return;
      }
      refreshTopicPinState();
    } catch (err) {
      appendLog(`[话题置顶] 清理异常: ${err?.message || err}`, "error");
    }
  });

  document.getElementById("topicHostAvatarInput")?.addEventListener("change", (e) => {
    const file = e.target?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      await saveTopicPinConfigFromUI({
        hostApply: {
          imageDataUrl: String(reader.result || ""),
          imageName: file.name,
        },
      });
    };
    reader.readAsDataURL(file);
  });

  if (isBrowserPaint) {
    // 浏览器模式下仅在空闲时轻量读取 topicPinTasks 更新导航角标，不再无条件唤醒 SW 或传输含 Base64 头像的完整配置
    setTimeout(() => {
      if (topicPinLoaded || !topicPinBadge) return;
      chrome.storage.local.get(["topicPinTasks", "hotsearchHistory"]).then((res) => {
        if (!topicPinLoaded) {
          const tasks = Array.isArray(res?.topicPinTasks) ? res.topicPinTasks : [];
          const activeCount = tasks.filter((t) => t && ["pending", "running", "waiting_review"].includes(t.status)).length;
          updateNavBadge(topicPinBadge, activeCount, 0);
        }
        if (hotsearchBadge) {
          const hsHist = Array.isArray(res?.hotsearchHistory) ? res.hotsearchHistory : [];
          const recentHsErrs = hsHist.filter((h) => h && h.status === "error" && isWithinNavErrorWindow(h.updatedAt || h.createdAt));
          const latestHsErrTs = recentHsErrs.reduce((mx, h) => Math.max(mx, Number(h.updatedAt || h.createdAt || 0)), 0);
          updateNavBadge(hotsearchBadge, 0, recentHsErrs.length, { latestErrorTs: latestHsErrTs });
        }
      }).catch(() => {});
    }, 220);
  } else {
    refreshTopicPinState();
  }

  // ── 热搜截图识别写入视图 ──
  let cachedHotsearchConfig = null;
  let cachedHotsearchHistory = [];
  let hsHistoryFilter = "all";
  const pendingHotsearchItems = [];
  const hotsearchRetryPayloads = new Map();
  const MAX_HOTSEARCH_RETRY_PAYLOADS = 15;
  function rememberHotsearchRetryPayload(id, payload) {
    if (!id || !payload) return;
    if (hotsearchRetryPayloads.has(id)) hotsearchRetryPayloads.delete(id);
    hotsearchRetryPayloads.set(id, payload);
    while (hotsearchRetryPayloads.size > MAX_HOTSEARCH_RETRY_PAYLOADS) {
      const oldestKey = hotsearchRetryPayloads.keys().next().value;
      hotsearchRetryPayloads.delete(oldestKey);
    }
  }
  const hotsearchFullPreviews = new Map();
  function rememberHotsearchFullPreview(id, imageDataUrl) {
    if (!id || !imageDataUrl) return;
    if (hotsearchFullPreviews.has(id)) hotsearchFullPreviews.delete(id);
    hotsearchFullPreviews.set(id, imageDataUrl);
    while (hotsearchFullPreviews.size > 20) {
      const oldestKey = hotsearchFullPreviews.keys().next().value;
      hotsearchFullPreviews.delete(oldestKey);
    }
  }

  function syncHotsearchBusinessPill() {
    const toggle = document.getElementById("hsBusinessToggle");
    const pill = document.getElementById("hsBusinessPill");
    const tag = document.getElementById("hsBusinessTag");
    const checked = Boolean(toggle?.checked);
    if (pill) pill.classList.toggle("is-active", checked);
    if (tag) tag.textContent = checked ? "商业" : "热点";
  }

  function renderHotsearchSummary(cfg) {
    const pill = document.getElementById("hsModelSummaryPill");
    const docText = document.getElementById("hsDocSummaryText");
    if (pill) {
      const mode = cfg?.ocrMode || "local_only";
      if (mode === "local_only") {
        pill.textContent = "🔒 仅本地离线 OCR (0费用)";
      } else if (mode === "local_first") {
        pill.textContent = "🏠 本地 OCR 优先 (PP-OCRv4)";
      } else {
        const pModel = cfg?.primary?.model || "未配置模型";
        const fb = cfg?.fallback?.enabled && cfg?.fallback?.model ? ` · 兜底 ${cfg.fallback.model}` : "";
        pill.textContent = `${pModel}${fb}`;
      }
    }
    if (docText) {
      const url = cfg?.docUrl || "";
      const sheetId = cfg?.sheetId ? ` [${cfg.sheetId}]` : "";
      docText.textContent = url ? `目标表：${url.replace(/^https?:\/\//, "")}${sheetId}` : "目标表：未配置";
      docText.title = url;
    }
  }

  function applyHotsearchConfigToForm(cfg) {
    if (!cfg) return;
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? "";
    };
    setVal("hsOcrMode", cfg.ocrMode || "local_only");
    setVal("hsPrimaryName", cfg.primary?.name || "");
    setVal("hsPrimaryBase", cfg.primary?.apiBase || "");
    setVal("hsPrimaryKey", cfg.primary?.apiKey || "");
    setVal("hsPrimaryModel", cfg.primary?.model || "");
    setVal("hsFallbackName", cfg.fallback?.name || "");
    setVal("hsFallbackBase", cfg.fallback?.apiBase || "");
    setVal("hsFallbackKey", cfg.fallback?.apiKey || "");
    setVal("hsFallbackModel", cfg.fallback?.model || "");
    setVal("hsDocUrl", cfg.docUrl || "");
    setVal("hsSheetId", cfg.sheetId || "");

    const fbToggle = document.getElementById("hsFallbackEnabled");
    if (fbToggle) fbToggle.checked = Boolean(cfg.fallback?.enabled);
    const bwToggle = document.getElementById("hsAutoBoardWatchEnabled");
    if (bwToggle) bwToggle.checked = Boolean(cfg.autoBoardWatch?.enabled);
    const bwMode = document.getElementById("hsAutoBoardWatchMode");
    if (bwMode) bwMode.value = cfg.autoBoardWatch?.mode === "auto" ? "auto" : "review";
    const bizToggle = document.getElementById("hsBusinessToggle");
    if (bizToggle) bizToggle.checked = Boolean(cfg.businessDefault);
    syncHotsearchBusinessPill();

    renderHotsearchSummary(cfg);
  }

  function readHotsearchConfigFromForm() {
    const getVal = (id) => String(document.getElementById(id)?.value || "").trim();
    return {
      docUrl: getVal("hsDocUrl"),
      sheetId: getVal("hsSheetId"),
      ocrMode: getVal("hsOcrMode") || "local_only",
      businessDefault: Boolean(document.getElementById("hsBusinessToggle")?.checked),
      autoBoardWatch: {
        ...(cachedHotsearchConfig?.autoBoardWatch || {}),
        enabled: Boolean(document.getElementById("hsAutoBoardWatchEnabled")?.checked),
        mode: document.getElementById("hsAutoBoardWatchMode")?.value === "auto" ? "auto" : "review",
      },
      primary: {
        name: getVal("hsPrimaryName"),
        apiBase: getVal("hsPrimaryBase"),
        apiKey: getVal("hsPrimaryKey"),
        model: getVal("hsPrimaryModel"),
      },
      fallback: {
        enabled: Boolean(document.getElementById("hsFallbackEnabled")?.checked),
        name: getVal("hsFallbackName"),
        apiBase: getVal("hsFallbackBase"),
        apiKey: getVal("hsFallbackKey"),
        model: getVal("hsFallbackModel"),
      },
    };
  }

  const expandedHotsearchEditIds = new Set();
  const HS_BOARD_OPTIONS = ["", "主榜", "文娱", "体育", "社会", "生活", "ACG", "科技"];
  const HS_TOPIC_TYPE_OPTIONS = ["热点", "商业", "策划", "伴随策划", "站外"];
  const HS_LIST_TYPE_OPTIONS = ["热搜", "实时", "热议"];
  const HS_HOST_PRESETS = ["新浪热点", "赛博对话", "BOOM视频", "硬核大脑", "新浪ai", "微资讯"];

  function renderHotsearchHistory() {
    const container = document.getElementById("hsHistoryList");
    const countEl = document.getElementById("hsHistoryCount");
    if (!container) return;

    const savedReviewDrafts = new Map();
    container.querySelectorAll(".hs-review-editor[data-review-id]").forEach((editor) => {
      const rid = editor.getAttribute("data-review-id");
      if (!rid) return;
      savedReviewDrafts.set(rid, {
        topic: editor.querySelector(".hs-rev-topic")?.value ?? "",
        host: editor.querySelector(".hs-rev-host")?.value ?? "",
        board: editor.querySelector(".hs-rev-board")?.value ?? "",
        topicType: editor.querySelector(".hs-rev-topictype")?.value ?? "",
        listType: editor.querySelector(".hs-rev-listtype")?.value ?? "",
      });
    });
    const savedEditDrafts = new Map();
    container.querySelectorAll(".hs-review-editor[data-edit-id]").forEach((editor) => {
      const eid = editor.getAttribute("data-edit-id");
      if (!eid) return;
      savedEditDrafts.set(eid, {
        topic: editor.querySelector(".hs-edit-topic")?.value ?? "",
        host: editor.querySelector(".hs-edit-host")?.value ?? "",
        board: editor.querySelector(".hs-edit-board")?.value ?? "",
        topicType: editor.querySelector(".hs-edit-topictype")?.value ?? "",
        listType: editor.querySelector(".hs-edit-listtype")?.value ?? "",
      });
    });

    const merged = [
      ...pendingHotsearchItems,
      ...cachedHotsearchHistory.filter((h) => h && !pendingHotsearchItems.some((p) => p.id === h.id)),
    ];
    if (countEl) countEl.textContent = `${merged.length} 条`;

    const isSuccessStatus = (st) => st === "written" || st === "updated";
    const counts = {
      all: merged.length,
      success: merged.filter((m) => isSuccessStatus(m.status)).length,
      skipped: merged.filter((m) => m.status === "skipped").length,
      error: merged.filter((m) => m.status === "error").length,
    };
    const recentHsErrs = merged.filter((m) => m && m.status === "error" && isWithinNavErrorWindow(m.updatedAt || m.createdAt));
    const latestHsErrTs = recentHsErrs.reduce((mx, m) => Math.max(mx, Number(m.updatedAt || m.createdAt || 0)), 0);
    updateNavBadge(hotsearchBadge, 0, recentHsErrs.length, { latestErrorTs: latestHsErrTs });
    document.querySelectorAll("#hsFilterChips .filter-chip").forEach((chip) => {
      const f = chip.getAttribute("data-hs-filter") || "all";
      const labelMap = { all: "全部", success: "成功", skipped: "跳过", error: "失败" };
      chip.textContent = `${labelMap[f] || f} (${counts[f] ?? 0})`;
      chip.classList.toggle("active", f === hsHistoryFilter);
    });

    const filtered = merged.filter((item) => {
      if (hsHistoryFilter === "success") return isSuccessStatus(item.status);
      if (hsHistoryFilter === "skipped") return item.status === "skipped";
      if (hsHistoryFilter === "error") return item.status === "error";
      return true;
    });

    const retryableErrors = merged.filter(
      (item) => item.status === "error" && (item.kind === "text" ? item.sourceText : hotsearchRetryPayloads.has(item.id))
    );
    const retryAllBtn = document.getElementById("btnHsRetryAllFailed");
    if (retryAllBtn) {
      retryAllBtn.style.display = retryableErrors.length > 0 ? "inline-flex" : "none";
      retryAllBtn.textContent = `🔁 重试失败 (${retryableErrors.length})`;
    }

    if (!filtered.length) {
      container.innerHTML = `<div class="empty-placeholder">${merged.length ? "当前筛选条件下暂无记录" : "暂无热搜写入记录，上传、多选或粘贴截图即可自动识别写入"}</div>`;
      return;
    }

    const statusMap = {
      pending: { cls: "is-pending", text: "⏳ 识别写入中" },
      review: { cls: "is-review", text: "📝 待确认写入" },
      written: { cls: "is-written", text: "✅ 新增写入" },
      updated: { cls: "is-updated", text: "🔄 更新已有" },
      skipped: { cls: "is-skipped", text: "⏭️ 已跳过" },
      error: { cls: "is-error", text: "❌ 失败" },
    };

    const prevScrollTop = container.scrollTop || 0;
    const hsLimit = 20;
    const visibleHs = (isBrowserPaint && filtered.length > hsLimit) ? filtered.slice(0, hsLimit) : filtered;
    const renderHsCardHtml = (item) => {
      const st = statusMap[item.status] || statusMap.error;
      const rowBadge = item.rowNum ? `第 ${item.rowNum} 行` : "";
      const title = item.topic || item.fileName || "未命名任务";
      const thumbHtml = item.previewDataUrl
        ? `<img class="hs-history-thumb is-clickable" loading="lazy" decoding="async" data-hs-preview-id="${escapeHtml(item.id)}" src="${escapeHtml(item.previewDataUrl)}" alt="截图" title="点击放大查看">`
        : `<div class="hs-history-thumb">${item.kind === "text" ? "📝" : "🖼️"}</div>`;

      const metaParts = [];
      if (rowBadge) metaParts.push(`<span>📍 ${escapeHtml(rowBadge)}</span>`);
      if (item.duplicate) metaParts.push(`<span>♻️ 防重复用</span>`);
      if (item.host) metaParts.push(`<span>👤 ${escapeHtml(item.host)}</span>`);
      if (item.boardType) metaParts.push(`<span>🏷️ ${escapeHtml(item.boardType)}</span>`);
      if (item.topicType) {
        const cls = item.topicType === "商业" ? "is-biz" : (item.topicType === "热点" ? "is-hot" : "is-topic-other");
        const canQuickToggleBiz = (item.status === "written" || item.status === "updated") && Boolean(item.topic);
        if (canQuickToggleBiz) {
          const nextType = item.topicType === "商业" ? "热点" : "商业";
          metaParts.push(
            `<button type="button" class="hs-tag-pill ${cls} hs-toggle-biz-btn" data-hs-id="${escapeHtml(item.id)}" data-target-type="${nextType}" title="点击一键在腾讯文档中将此行 H 列改为「${nextType}」">${escapeHtml(item.topicType)} ⇄</button>`
          );
        } else {
          metaParts.push(`<span class="hs-tag-pill ${cls}">${escapeHtml(item.topicType)}</span>`);
        }
      }
      if (item.listType) {
        const cls = item.listType === "实时" ? "is-realtime" : "is-hotsearch";
        metaParts.push(`<span class="hs-tag-pill ${cls}">${escapeHtml(item.listType)}</span>`);
      }
      if (item.model) {
        metaParts.push(`<span>🤖 ${escapeHtml(item.model)}${item.usedFallback ? "(兜底)" : ""}</span>`);
      }
      if (item.suspectWarning) {
        metaParts.push(`<span class="hs-tag-pill" style="color:#92400E;background:#FEF3C7;border:1px solid #FDE68A;" title="${escapeHtml(item.suspectWarning)}">⚠️ 疑似漏字/请核对</span>`);
      }
      if (item.elapsedMs) metaParts.push(`<span>${(item.elapsedMs / 1000).toFixed(1)}s</span>`);

      const canRetry = item.status === "error" && (item.kind === "text" ? item.sourceText : hotsearchRetryPayloads.has(item.id));
      const retryBtn = canRetry
        ? `<button type="button" class="btn-xs btn-outline hs-retry-btn" data-hs-id="${escapeHtml(item.id)}">🔁 重试</button>`
        : "";
      const confirmBtn = item.status === "review"
        ? `<button type="button" class="btn-xs btn-primary hs-confirm-btn" data-hs-id="${escapeHtml(item.id)}">✅ 确认写表</button>`
        : "";
      const canEditWritten = (item.status === "written" || item.status === "updated") && Boolean(item.topic);
      const isEditingThis = canEditWritten && expandedHotsearchEditIds.has(item.id);
      const editToggleBtn = canEditWritten
        ? `<button type="button" class="btn-xs btn-outline hs-edit-toggle-btn" data-hs-id="${escapeHtml(item.id)}" title="在插件内直接修改话题词/主持人/榜单/话题类型/类型并原位同步腾讯文档">${isEditingThis ? "收起" : "✏️ 修改"}</button>`
        : "";
      const buildOptionsHtml = (opts, curVal, emptyLabel = "") => {
        const cur = String(curVal || "").trim();
        const list = cur && !opts.includes(cur) ? [...opts, cur] : opts;
        return list.map((o) => `<option value="${escapeHtml(o)}" ${o === cur ? "selected" : ""}>${escapeHtml(o || emptyLabel)}</option>`).join("");
      };
      const errHtml = item.error ? `<div class="hs-history-error">${escapeHtml(item.error)}</div>` : "";
      const reviewEditorHtml = item.status === "review" && Array.isArray(item.row) ? `
        <div class="hs-review-editor" data-review-id="${escapeHtml(item.id)}">
          <input type="text" class="ui-input hs-rev-topic" value="${escapeHtml(item.row[1] || "")}" placeholder="#话题词#">
          <input type="text" class="ui-input hs-rev-host" list="hsHostPresetList" value="${escapeHtml(item.row[2] || "")}" placeholder="主持人">
          <select class="ui-select hs-rev-board" title="榜单类型">${buildOptionsHtml(HS_BOARD_OPTIONS, item.row[3] || "", "榜单(空)")}</select>
          <select class="ui-select hs-rev-topictype" title="话题类型">${buildOptionsHtml(HS_TOPIC_TYPE_OPTIONS, item.row[7] || "热点")}</select>
          <select class="ui-select hs-rev-listtype" title="类型">${buildOptionsHtml(HS_LIST_TYPE_OPTIONS, item.row[8] || "热搜")}</select>
        </div>
      ` : "";
      const writtenEditorHtml = isEditingThis ? `
        <div class="hs-review-editor" data-edit-id="${escapeHtml(item.id)}">
          <input type="text" class="ui-input hs-edit-topic" value="${escapeHtml(item.topic || item.row?.[1] || "")}" placeholder="#话题词#">
          <input type="text" class="ui-input hs-edit-host" list="hsHostPresetList" value="${escapeHtml(item.host ?? item.row?.[2] ?? "")}" placeholder="主持人">
          <select class="ui-select hs-edit-board" title="榜单类型">${buildOptionsHtml(HS_BOARD_OPTIONS, item.boardType ?? item.row?.[3] ?? "", "榜单(空)")}</select>
          <select class="ui-select hs-edit-topictype" title="话题类型">${buildOptionsHtml(HS_TOPIC_TYPE_OPTIONS, item.topicType || item.row?.[7] || "热点")}</select>
          <select class="ui-select hs-edit-listtype" title="类型">${buildOptionsHtml(HS_LIST_TYPE_OPTIONS, item.listType || item.row?.[8] || "热搜")}</select>
          <div class="hs-edit-actions">
            <button type="button" class="btn-xs btn-primary hs-edit-save-btn" data-hs-id="${escapeHtml(item.id)}">保存写表</button>
            <button type="button" class="btn-xs btn-outline hs-edit-cancel-btn" data-hs-id="${escapeHtml(item.id)}">取消</button>
          </div>
        </div>
      ` : "";

      return `
        <div class="hs-history-item">
          ${thumbHtml}
          <div class="hs-history-body">
            <div class="hs-history-top">
              <span class="hs-history-topic" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
              <div style="display:flex;align-items:center;gap:4px;">
                ${confirmBtn}
                ${editToggleBtn}
                ${retryBtn}
                <span class="hs-status-pill ${st.cls}">${st.text}</span>
              </div>
            </div>
            <div class="hs-history-meta">${metaParts.join("")}</div>
            ${reviewEditorHtml}
            ${writtenEditorHtml}
            ${errHtml}
          </div>
        </div>
      `;
    };
    const hostDatalistHtml = `<datalist id="hsHostPresetList">${HS_HOST_PRESETS.map((h) => `<option value="${escapeHtml(h)}"></option>`).join("")}</datalist>`;
    container.innerHTML = hostDatalistHtml + visibleHs.map(renderHsCardHtml).join("") + (
      visibleHs.length < filtered.length
        ? `<button type="button" class="btn-sm btn-outline" id="btnHsShowMoreHistory" style="width:100%;margin-top:6px;">🔽 显示其余 ${filtered.length - visibleHs.length} 条识别记录</button>`
        : ""
    );
    if (savedReviewDrafts.size > 0) {
      container.querySelectorAll(".hs-review-editor[data-review-id]").forEach((editor) => {
        const rid = editor.getAttribute("data-review-id");
        const draft = rid ? savedReviewDrafts.get(rid) : null;
        if (!draft) return;
        const topicEl = editor.querySelector(".hs-rev-topic");
        const hostEl = editor.querySelector(".hs-rev-host");
        const boardEl = editor.querySelector(".hs-rev-board");
        const topicTypeEl = editor.querySelector(".hs-rev-topictype");
        const listTypeEl = editor.querySelector(".hs-rev-listtype");
        if (topicEl) topicEl.value = draft.topic;
        if (hostEl) hostEl.value = draft.host;
        if (boardEl) boardEl.value = draft.board;
        if (topicTypeEl && draft.topicType) topicTypeEl.value = draft.topicType;
        if (listTypeEl && draft.listType) listTypeEl.value = draft.listType;
      });
    }
    if (savedEditDrafts.size > 0) {
      container.querySelectorAll(".hs-review-editor[data-edit-id]").forEach((editor) => {
        const eid = editor.getAttribute("data-edit-id");
        const draft = eid ? savedEditDrafts.get(eid) : null;
        if (!draft) return;
        const topicEl = editor.querySelector(".hs-edit-topic");
        const hostEl = editor.querySelector(".hs-edit-host");
        const boardEl = editor.querySelector(".hs-edit-board");
        const topicTypeEl = editor.querySelector(".hs-edit-topictype");
        const listTypeEl = editor.querySelector(".hs-edit-listtype");
        if (topicEl) topicEl.value = draft.topic;
        if (hostEl) hostEl.value = draft.host;
        if (boardEl) boardEl.value = draft.board;
        if (topicTypeEl && draft.topicType) topicTypeEl.value = draft.topicType;
        if (listTypeEl && draft.listType) listTypeEl.value = draft.listType;
      });
    }
    const bindHsHistoryHandlers = () => {
      container.querySelectorAll(".hs-history-thumb.is-clickable").forEach((img) => {
        if (img.dataset.boundPreview) return;
        img.dataset.boundPreview = "1";
        img.addEventListener("click", () => {
          const id = img.getAttribute("data-hs-preview-id");
          const full = id && (hotsearchFullPreviews.get(id) || hotsearchRetryPayloads.get(id)?.imageDataUrl);
          const src = full || img.getAttribute("src");
          if (src && typeof openImagePreview === "function") {
            openImagePreview([src], 0);
          }
        });
      });

      container.querySelectorAll(".hs-confirm-btn").forEach((btn) => {
        if (btn.dataset.boundConfirm) return;
        btn.dataset.boundConfirm = "1";
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-hs-id");
          const item = cachedHotsearchHistory.find((h) => h.id === id);
          const escapedId = (typeof CSS !== "undefined" && typeof CSS.escape === "function") ? CSS.escape(String(id || "")) : String(id || "").replace(/"/g, '\\"');
          const editor = container.querySelector(`.hs-review-editor[data-review-id="${escapedId}"]`);
          if (!item || !Array.isArray(item.row)) return;
          const nextRow = [...item.row];
          if (editor) {
            nextRow[1] = String(editor.querySelector(".hs-rev-topic")?.value || nextRow[1]).trim();
            nextRow[2] = String(editor.querySelector(".hs-rev-host")?.value || "").trim();
            nextRow[3] = String(editor.querySelector(".hs-rev-board")?.value || "").trim();
            nextRow[7] = String(editor.querySelector(".hs-rev-topictype")?.value || "热点").trim();
            nextRow[8] = String(editor.querySelector(".hs-rev-listtype")?.value || "热搜").trim();
          }
          btn.disabled = true;
          btn.textContent = "⏳ 写入中...";
          let confirmed = false;
          let errMsg = "";
          try {
            const resp = await chrome.runtime.sendMessage({
              action: "WRITE_HOTSEARCH_PREPARED_ROW",
              payload: {
                id,
                kind: item.kind || "image",
                sourceText: item.sourceText || "",
                row: nextRow,
                fileName: item.fileName,
                previewDataUrl: item.previewDataUrl || "",
                model: item.model || "",
                providerName: item.providerName || "",
                usedFallback: Boolean(item.usedFallback),
              },
            });
            if (resp?.record) {
              confirmed = resp.ok !== false && resp.record.status !== "error";
              cachedHotsearchHistory = [
                resp.record,
                ...cachedHotsearchHistory.filter((h) => h && h.id !== resp.record.id),
              ].slice(0, 50);
              renderHotsearchHistory();
            } else if (!resp?.ok) {
              errMsg = resp?.error || "写表失败";
            }
          } catch (err) {
            errMsg = err?.message || String(err);
          } finally {
            if (!confirmed) {
              if (errMsg) {
                item.row = nextRow;
                item.error = errMsg;
                appendLog(`[热搜写入] 确认写表失败: ${errMsg}`, "error");
                renderHotsearchHistory();
              } else {
                btn.disabled = false;
                btn.textContent = "✅ 确认写表";
              }
            }
          }
        });
      });

      container.querySelectorAll(".hs-edit-toggle-btn").forEach((btn) => {
        if (btn.dataset.boundEditToggle) return;
        btn.dataset.boundEditToggle = "1";
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-hs-id");
          if (!id) return;
          if (expandedHotsearchEditIds.has(id)) expandedHotsearchEditIds.delete(id);
          else expandedHotsearchEditIds.add(id);
          renderHotsearchHistory();
        });
      });

      container.querySelectorAll(".hs-edit-cancel-btn").forEach((btn) => {
        if (btn.dataset.boundEditCancel) return;
        btn.dataset.boundEditCancel = "1";
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-hs-id");
          if (id) expandedHotsearchEditIds.delete(id);
          renderHotsearchHistory();
        });
      });

      container.querySelectorAll(".hs-edit-save-btn").forEach((btn) => {
        if (btn.dataset.boundEditSave) return;
        btn.dataset.boundEditSave = "1";
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-hs-id");
          const item = cachedHotsearchHistory.find((h) => h && h.id === id);
          const escapedId = (typeof CSS !== "undefined" && typeof CSS.escape === "function")
            ? CSS.escape(String(id || ""))
            : String(id || "").replace(/"/g, '\\"');
          const editor = container.querySelector(`.hs-review-editor[data-edit-id="${escapedId}"]`);
          if (!item || !editor) return;
          const topic = String(editor.querySelector(".hs-edit-topic")?.value || "").trim();
          const host = String(editor.querySelector(".hs-edit-host")?.value || "").trim();
          const boardType = String(editor.querySelector(".hs-edit-board")?.value || "").trim();
          const topicType = String(editor.querySelector(".hs-edit-topictype")?.value || "热点").trim();
          const listType = String(editor.querySelector(".hs-edit-listtype")?.value || "热搜").trim();
          if (!topic) {
            showToast("话题词不能为空", "warn");
            return;
          }
          btn.disabled = true;
          btn.textContent = "⏳ 保存中...";
          try {
            const resp = await chrome.runtime.sendMessage({
              action: "UPDATE_HOTSEARCH_RECORD_FIELDS",
              payload: { id, topic, host, boardType, topicType, listType, row: item.row, prevTopic: item.topic },
            });
            if (resp?.ok && resp.record) {
              expandedHotsearchEditIds.delete(id);
              cachedHotsearchHistory = cachedHotsearchHistory.map((h) => (h && h.id === resp.record.id ? resp.record : h));
              renderHotsearchHistory();
              showToast(resp.unchanged ? "未检测到字段变化" : `已原位更新第 ${resp.record.rowNum || "?"} 行`, resp.unchanged ? "info" : "success");
            } else {
              const errMsg = resp?.error || "保存失败";
              btn.disabled = false;
              btn.textContent = "保存写表";
              appendLog(`[热搜写入] 原位修改失败: ${errMsg}`, "error");
              showToast(`修改失败: ${errMsg}`, "error");
            }
          } catch (err) {
            const errMsg = err?.message || String(err);
            btn.disabled = false;
            btn.textContent = "保存写表";
            appendLog(`[热搜写入] 原位修改异常: ${errMsg}`, "error");
            showToast(`修改异常: ${errMsg}`, "error");
          }
        });
      });

      container.querySelectorAll(".hs-toggle-biz-btn").forEach((btn) => {
        if (btn.dataset.boundToggleBiz) return;
        btn.dataset.boundToggleBiz = "1";
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-hs-id");
          const targetType = btn.getAttribute("data-target-type") === "商业" ? "商业" : "热点";
          const item = cachedHotsearchHistory.find((h) => h && h.id === id);
          if (!item) return;
          const prevText = btn.textContent;
          btn.disabled = true;
          btn.textContent = "⏳ 改标中...";
          try {
            const resp = await chrome.runtime.sendMessage({
              action: "TOGGLE_HOTSEARCH_TOPIC_TYPE",
              payload: { id, topicType: targetType, topic: item.topic, row: item.row },
            });
            if (resp?.ok && resp.record) {
              cachedHotsearchHistory = cachedHotsearchHistory.map((h) => (h && h.id === resp.record.id ? resp.record : h));
              renderHotsearchHistory();
              showToast(`已将第 ${resp.record.rowNum || "?"} 行改为「${targetType}」`, "success");
            } else {
              const errMsg = resp?.error || "改标失败";
              btn.disabled = false;
              btn.textContent = prevText;
              appendLog(`[热搜写入] 切换话题类型失败: ${errMsg}`, "error");
              showToast(`改标失败: ${errMsg}`, "error");
            }
          } catch (err) {
            const errMsg = err?.message || String(err);
            btn.disabled = false;
            btn.textContent = prevText;
            appendLog(`[热搜写入] 切换话题类型异常: ${errMsg}`, "error");
            showToast(`改标异常: ${errMsg}`, "error");
          }
        });
      });

      container.querySelectorAll(".hs-retry-btn").forEach((btn) => {
        if (btn.dataset.boundRetry) return;
        btn.dataset.boundRetry = "1";
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-hs-id");
          const item = cachedHotsearchHistory.find((h) => h.id === id);
          if (!item) return;
          if (item.kind === "text" && item.sourceText) {
            await submitHotsearchText(item.sourceText, id);
          } else if (hotsearchRetryPayloads.has(id)) {
            const savedPayload = hotsearchRetryPayloads.get(id);
            await submitHotsearchImagePayload({ ...savedPayload, id });
          }
        });
      });
    };

    container.querySelector("#btnHsShowMoreHistory")?.addEventListener("click", (e) => {
      e.target.outerHTML = filtered.slice(visibleHs.length).map(renderHsCardHtml).join("");
      bindHsHistoryHandlers();
    });

    bindHsHistoryHandlers();

    if (prevScrollTop > 0) {
      container.scrollTop = prevScrollTop;
    }
  }

  function renderHotsearchBatchProgress(batchState) {
    const progressWrap = document.getElementById("hsBatchProgressWrap");
    const progressText = document.getElementById("hsBatchProgressText");
    const progressPct = document.getElementById("hsBatchProgressPct");
    const progressBar = document.getElementById("hsBatchProgressBar");
    if (!progressWrap || !batchState || !batchState.total) return;

    const total = Number(batchState.total) || 0;
    const completed = Number(batchState.completed) || 0;
    const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
    progressWrap.style.display = "block";
    if (progressPct) progressPct.textContent = `${pct}%`;
    if (progressBar) progressBar.style.width = `${pct}%`;
    if (progressText) {
      if (batchState.isRunning) {
        progressText.textContent = `⏳ 后台并发处理中 (${completed}/${total})，关闭弹窗也不会中断...`;
      } else {
        progressText.textContent = `✅ 本批 ${total} 项处理完成：成功 ${batchState.written || 0} · 跳过 ${batchState.skipped || 0} · 失败 ${batchState.error || 0}`;
      }
    }
  }

  const HOTSEARCH_DRAFT_KEY = "hotsearchComposerDraft";
  const HOTSEARCH_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
  let hsDraftRestored = false;
  let hsDraftSaveTimer = null;

  async function persistHotsearchDraftNow() {
    if (hsDraftSaveTimer) {
      clearTimeout(hsDraftSaveTimer);
      hsDraftSaveTimer = null;
    }
    if (!chrome?.storage?.local?.set) return;
    const text = String(document.getElementById("hsTextInput")?.value || "");
    const hasText = Boolean(text.trim());
    const business = Boolean(document.getElementById("hsBusinessToggle")?.checked);
    const serializableImages = hsStagedImages
      .filter((it) => it && typeof it.imageDataUrl === "string" && it.imageDataUrl.startsWith("data:image/"))
      .slice(0, 12)
      .map((it) => ({
        id: it.id,
        fileName: it.fileName || "截图.jpg",
        imageDataUrl: it.imageDataUrl,
        previewDataUrl: it.previewDataUrl || "",
      }));

    if (!hasText && serializableImages.length === 0) {
      try {
        await chrome.storage.local.remove?.(HOTSEARCH_DRAFT_KEY);
      } catch (_) {}
      return;
    }

    const payload = {
      text,
      business,
      images: serializableImages,
      updatedAt: Date.now(),
    };
    try {
      await chrome.storage.local.set({ [HOTSEARCH_DRAFT_KEY]: payload });
    } catch (_) {
      // 超出本地存储配额时逐步裁剪图片数量，确保至少文字草稿不丢
      for (let keep = Math.max(0, serializableImages.length - 2); keep >= 0; keep -= 2) {
        try {
          await chrome.storage.local.set({
            [HOTSEARCH_DRAFT_KEY]: { ...payload, images: serializableImages.slice(0, keep) },
          });
          break;
        } catch (__) {}
      }
    }
  }

  function saveHotsearchDraft(immediate = false) {
    if (immediate) {
      persistHotsearchDraftNow();
      return;
    }
    if (hsDraftSaveTimer) clearTimeout(hsDraftSaveTimer);
    hsDraftSaveTimer = setTimeout(() => {
      hsDraftSaveTimer = null;
      persistHotsearchDraftNow();
    }, 200);
  }

  async function restoreHotsearchDraft() {
    if (hsDraftRestored || !chrome?.storage?.local?.get) return;
    hsDraftRestored = true;
    try {
      const res = await chrome.storage.local.get([HOTSEARCH_DRAFT_KEY]);
      const draft = res?.[HOTSEARCH_DRAFT_KEY];
      if (!draft || typeof draft !== "object") return;
      const age = Date.now() - Number(draft.updatedAt || 0);
      if (draft.updatedAt && age > HOTSEARCH_DRAFT_TTL_MS) {
        await chrome.storage.local.remove?.(HOTSEARCH_DRAFT_KEY).catch?.(() => {});
        return;
      }
      const input = document.getElementById("hsTextInput");
      let restoredAnything = false;
      if (input && !String(input.value || "").trim() && typeof draft.text === "string" && draft.text.trim()) {
        input.value = draft.text;
        restoredAnything = true;
      }
      if (hsStagedImages.length === 0 && Array.isArray(draft.images) && draft.images.length > 0) {
        for (const img of draft.images.slice(0, 12)) {
          if (!img || typeof img.imageDataUrl !== "string" || !img.imageDataUrl.startsWith("data:image/")) continue;
          hsStagedImages.push({
            id: img.id || `stg_restored_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            file: null,
            fileName: img.fileName || `截图_${hsStagedImages.length + 1}.jpg`,
            previewUrl: img.previewDataUrl || img.imageDataUrl,
            isObjectUrl: false,
            imageDataUrl: img.imageDataUrl,
            previewDataUrl: img.previewDataUrl || "",
          });
          restoredAnything = true;
        }
      }
      if (restoredAnything && typeof draft.business === "boolean") {
        const bizEl = document.getElementById("hsBusinessToggle");
        if (bizEl) {
          bizEl.checked = draft.business;
          syncHotsearchBusinessPill();
        }
      }
      if (restoredAnything) {
        renderHotsearchStaged();
      }
    } catch (_) {}
  }

  let hotsearchRenderSeq = 0;
  async function refreshHotsearchState() {
    const seq = ++hotsearchRenderSeq;
    restoreHotsearchDraft();
    try {
      // 浏览器模式下先直读本地 storage 秒渲染，避免傻等冷启动的 SW
      if (isBrowserPaint && !cachedHotsearchConfig) {
        const localData = await chrome.storage.local.get(["hotsearchConfig", "hotsearchHistory"]).catch(() => null);
        if (seq !== hotsearchRenderSeq) return;
        if (localData && (localData.hotsearchConfig || Array.isArray(localData.hotsearchHistory))) {
          if (localData.hotsearchConfig) cachedHotsearchConfig = localData.hotsearchConfig;
          if (Array.isArray(localData.hotsearchHistory)) cachedHotsearchHistory = localData.hotsearchHistory;
          applyHotsearchConfigToForm(cachedHotsearchConfig);
          renderHotsearchHistory();
        }
      }
      const resp = await chrome.runtime.sendMessage({ action: "GET_HOTSEARCH_STATE" });
      if (seq !== hotsearchRenderSeq) return;
      if (resp?.ok) {
        cachedHotsearchConfig = resp.config || null;
        cachedHotsearchHistory = Array.isArray(resp.history) ? resp.history : [];
        if (resp.batchState && resp.batchState.isRunning) {
          pendingHotsearchItems.length = 0;
          pendingHotsearchItems.push(...(resp.batchState.pendingItems || []));
          renderHotsearchBatchProgress(resp.batchState);
        } else {
          pendingHotsearchItems.length = 0;
          if (resp.batchState && resp.batchState.total > 0) {
            renderHotsearchBatchProgress(resp.batchState);
          }
        }
        const drawer = document.getElementById("hsConfigDrawer");
        const isEditingConfigDrawer = Boolean(
          drawer && drawer.style.display !== "none" && document.activeElement && drawer.contains(document.activeElement)
        );
        if (!isEditingConfigDrawer) {
          applyHotsearchConfigToForm(cachedHotsearchConfig);
        }
        renderHotsearchHistory();
      }
    } catch (err) {
      appendLog(`[热搜写入] 读取状态失败: ${err?.message || err}`, "error");
    }
  }

  async function compressHotsearchImageFile(file) {
    const rawUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取图片文件失败"));
      reader.readAsDataURL(file);
    });

    if (typeof Image === "undefined" || typeof document === "undefined") {
      return { imageDataUrl: rawUrl, previewDataUrl: rawUrl };
    }

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const maxW = 1280;
          const scale = img.width > maxW ? maxW / img.width : 1;
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#FFFFFF";
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const imageDataUrl = canvas.toDataURL("image/jpeg", 0.85);

          const thumbMax = 600;
          const tScale = Math.min(1, thumbMax / Math.max(img.width, img.height));
          const tw = Math.max(1, Math.round(img.width * tScale));
          const th = Math.max(1, Math.round(img.height * tScale));
          const tCanvas = document.createElement("canvas");
          tCanvas.width = tw;
          tCanvas.height = th;
          const tCtx = tCanvas.getContext("2d");
          tCtx.fillStyle = "#FFFFFF";
          tCtx.fillRect(0, 0, tw, th);
          tCtx.drawImage(img, 0, 0, tw, th);
          const previewDataUrl = tCanvas.toDataURL("image/jpeg", 0.72);

          resolve({ imageDataUrl, previewDataUrl });
        } catch (_) {
          resolve({ imageDataUrl: rawUrl, previewDataUrl: "" });
        }
      };
      img.onerror = () => resolve({ imageDataUrl: rawUrl, previewDataUrl: "" });
      img.src = rawUrl;
    });
  }

  async function submitHotsearchImagePayload(payload) {
    const id = payload.id || `hs_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const autoWriteEl = document.getElementById("hsAutoWriteToggle");
    const autoWrite = autoWriteEl ? Boolean(autoWriteEl.checked) : (payload.autoWrite !== false);
    const businessToggle = document.getElementById("hsBusinessToggle");
    const business = businessToggle ? Boolean(businessToggle.checked) : Boolean(payload.business);
    const effectivePayload = { ...payload, id, autoWrite, business };
    rememberHotsearchRetryPayload(id, effectivePayload);
    rememberHotsearchFullPreview(id, effectivePayload.imageDataUrl);
    const pendingItem = {
      id,
      kind: "image",
      fileName: effectivePayload.fileName || "截图.png",
      previewDataUrl: effectivePayload.previewDataUrl || "",
      status: "pending",
      topic: effectivePayload.fileName || "正在识图...",
      createdAt: Date.now(),
    };
    const existingIdx = pendingHotsearchItems.findIndex((p) => p.id === id);
    if (existingIdx >= 0) pendingHotsearchItems[existingIdx] = pendingItem;
    else pendingHotsearchItems.unshift(pendingItem);
    renderHotsearchHistory();

    try {
      const resp = await chrome.runtime.sendMessage({
        action: "PROCESS_HOTSEARCH_IMAGE",
        payload: effectivePayload,
      });
      const doneIdx = pendingHotsearchItems.findIndex((p) => p.id === id);
      if (doneIdx >= 0) pendingHotsearchItems.splice(doneIdx, 1);

      if (resp?.record) {
        cachedHotsearchHistory = [
          resp.record,
          ...cachedHotsearchHistory.filter((h) => h && h.id !== resp.record.id),
        ].slice(0, 50);
        if (resp.record.status !== "error") {
          hotsearchRetryPayloads.delete(id);
        }
      } else if (resp && resp.ok === false) {
        const errMsg = resp.error || "识别写入失败";
        appendLog(`[热搜写入] 截图处理失败: ${errMsg}`, "error");
        cachedHotsearchHistory = [
          {
            id,
            kind: "image",
            fileName: effectivePayload.fileName,
            previewDataUrl: effectivePayload.previewDataUrl || "",
            status: "error",
            error: errMsg,
            createdAt: Date.now(),
          },
          ...cachedHotsearchHistory.filter((h) => h && h.id !== id),
        ].slice(0, 50);
      }
      renderHotsearchHistory();
    } catch (err) {
      const doneIdx = pendingHotsearchItems.findIndex((p) => p.id === id);
      if (doneIdx >= 0) pendingHotsearchItems.splice(doneIdx, 1);
      const errMsg = err?.message || String(err);
      appendLog(`[热搜写入] 截图处理异常: ${errMsg}`, "error");
      cachedHotsearchHistory = [
        {
          id,
          kind: "image",
          fileName: effectivePayload.fileName,
          previewDataUrl: effectivePayload.previewDataUrl || "",
          status: "error",
          error: errMsg,
          createdAt: Date.now(),
        },
        ...cachedHotsearchHistory.filter((h) => h && h.id !== id),
      ].slice(0, 50);
      renderHotsearchHistory();
    }
  }

  const hsStagedImages = [];

  function updateHotsearchSubmitBtn() {
    const btn = document.getElementById("btnHsProcessText");
    if (!btn || btn.disabled) return;
    const imgCount = hsStagedImages.length;
    const hasText = Boolean(String(document.getElementById("hsTextInput")?.value || "").trim());
    if (imgCount > 0 && hasText) {
      btn.textContent = `🚀 写入 (${imgCount}图+文字)`;
    } else if (imgCount > 0) {
      btn.textContent = `🚀 写入 (${imgCount}张)`;
    } else {
      btn.textContent = "🚀 立即写入";
    }
  }

  function renderHotsearchStaged() {
    const wrap = document.getElementById("hsPendingWrap");
    const countEl = document.getElementById("hsStagedCount");
    const listEl = document.getElementById("hsThumbsList");
    if (!wrap || !listEl) return;

    if (!hsStagedImages.length) {
      wrap.style.display = "none";
      listEl.innerHTML = "";
      if (countEl) countEl.textContent = "0";
      updateHotsearchSubmitBtn();
      return;
    }

    wrap.style.display = "block";
    if (countEl) countEl.textContent = String(hsStagedImages.length);
    listEl.innerHTML = hsStagedImages.map((item, idx) => `
      <div class="hs-thumb-card" title="${escapeHtml(item.fileName)}（点击放大预览）">
        <img src="${escapeHtml(item.previewUrl)}" data-stage-idx="${idx}" alt="${escapeHtml(item.fileName)}">
        <button type="button" class="hs-thumb-remove" data-stage-id="${escapeHtml(item.id)}" title="移除这张截图">✕</button>
      </div>
    `).join("");

    listEl.querySelectorAll("img[data-stage-idx]").forEach((img) => {
      img.addEventListener("click", () => {
        const idx = Number(img.getAttribute("data-stage-idx")) || 0;
        const urls = hsStagedImages.map((it) => it.previewUrl).filter(Boolean);
        if (urls.length && typeof openImagePreview === "function") {
          openImagePreview(urls, idx);
        }
      });
    });

    listEl.querySelectorAll(".hs-thumb-remove").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const sid = btn.getAttribute("data-stage-id");
        const idx = hsStagedImages.findIndex((it) => it.id === sid);
        if (idx >= 0) {
          const removed = hsStagedImages[idx];
          if (removed?.isObjectUrl && removed.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
            try { URL.revokeObjectURL(removed.previewUrl); } catch (_) {}
          }
          hsStagedImages.splice(idx, 1);
          renderHotsearchStaged();
          saveHotsearchDraft(true);
        }
      });
    });

    updateHotsearchSubmitBtn();
  }

  async function stageHotsearchFiles(files) {
    const imageFiles = Array.from(files || []).filter((f) => f && /^image\//i.test(f.type || ""));
    if (!imageFiles.length) return;

    const addedItems = [];
    for (let i = 0; i < imageFiles.length; i++) {
      const f = imageFiles[i];
      const isFileDup = f.name && f.size > 0 && f.lastModified > 0 && hsStagedImages.some(
        (q) => q.file && q.fileName === f.name && q.file.size === f.size && q.file.lastModified === f.lastModified
      );
      if (isFileDup) continue;

      let previewUrl = "";
      let isObjectUrl = false;
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        try {
          previewUrl = URL.createObjectURL(f);
          isObjectUrl = Boolean(previewUrl);
        } catch (_) {}
      }
      if (!previewUrl) {
        previewUrl = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => resolve("");
          reader.readAsDataURL(f);
        });
      }
      if (!previewUrl) continue;

      const stagedItem = {
        id: `stg_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
        file: f,
        fileName: f.name || `截图_${hsStagedImages.length + 1}.png`,
        previewUrl,
        isObjectUrl,
        imageDataUrl: "",
        previewDataUrl: "",
      };
      hsStagedImages.push(stagedItem);
      addedItems.push(stagedItem);
    }
    renderHotsearchStaged();

    // 异步压缩并持久化未发送截图草稿，防止弹窗失焦关闭后丢失
    if (addedItems.length > 0) {
      await Promise.all(
        addedItems.map(async (item) => {
          try {
            const compressed = await compressHotsearchImageFile(item.file);
            if (compressed?.imageDataUrl) {
              item.imageDataUrl = compressed.imageDataUrl;
              item.previewDataUrl = compressed.previewDataUrl || "";
            }
          } catch (_) {}
        })
      );
      saveHotsearchDraft(true);
    }
  }

  async function handleHotsearchFiles(files) {
    const imageFiles = Array.from(files || []).filter((f) => f && /^image\//i.test(f.type || ""));
    if (!imageFiles.length) return;
    const business = Boolean(document.getElementById("hsBusinessToggle")?.checked);

    const progressWrap = document.getElementById("hsBatchProgressWrap");
    const progressText = document.getElementById("hsBatchProgressText");
    const progressPct = document.getElementById("hsBatchProgressPct");
    const progressBar = document.getElementById("hsBatchProgressBar");

    const total = imageFiles.length;
    if (progressWrap) progressWrap.style.display = "block";
    if (progressText) progressText.textContent = `⏳ 正在准备 ${total} 张截图...`;
    if (progressPct) progressPct.textContent = "0%";
    if (progressBar) progressBar.style.width = "0%";

    const prepared = await Promise.all(
      imageFiles.map(async (file, idx) => {
        const { imageDataUrl, previewDataUrl } = await compressHotsearchImageFile(file);
        const id = `hs_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
        return {
          id,
          fileName: file.name || `截图_${idx + 1}.jpg`,
          imageDataUrl,
          previewDataUrl,
          business,
        };
      })
    );

    // 全部压缩完成后立即在列表中占位显示，随后并发识图写入
    for (const item of prepared) {
      rememberHotsearchRetryPayload(item.id, item);
      pendingHotsearchItems.unshift({
        id: item.id,
        kind: "image",
        fileName: item.fileName,
        previewDataUrl: item.previewDataUrl || "",
        status: "pending",
        topic: item.fileName,
        createdAt: Date.now(),
      });
    }
    renderHotsearchHistory();

    let completed = 0;
    let writtenCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    const updateBatchProgress = () => {
      const pct = Math.round((completed / total) * 100);
      if (progressPct) progressPct.textContent = `${pct}%`;
      if (progressBar) progressBar.style.width = `${pct}%`;
      if (progressText) {
        if (completed < total) {
          progressText.textContent = `⏳ 正在并发识图与写表 (${completed}/${total})...`;
        } else {
          progressText.textContent = `✅ 本批 ${total} 张处理完成：成功 ${writtenCount} · 跳过 ${skippedCount} · 失败 ${errorCount}`;
        }
      }
    };
    updateBatchProgress();

    const concurrency = Math.min(3, prepared.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < prepared.length) {
        const current = prepared[cursor++];
        try {
          const resp = await chrome.runtime.sendMessage({
            action: "PROCESS_HOTSEARCH_IMAGE",
            payload: current,
          });
          const doneIdx = pendingHotsearchItems.findIndex((p) => p.id === current.id);
          if (doneIdx >= 0) pendingHotsearchItems.splice(doneIdx, 1);

          if (resp?.record) {
            cachedHotsearchHistory = [
              resp.record,
              ...cachedHotsearchHistory.filter((h) => h && h.id !== resp.record.id),
            ].slice(0, 50);
            if (resp.record.status === "written" || resp.record.status === "updated") {
              writtenCount += 1;
              hotsearchRetryPayloads.delete(current.id);
            } else if (resp.record.status === "skipped") {
              skippedCount += 1;
              hotsearchRetryPayloads.delete(current.id);
            } else {
              errorCount += 1;
            }
          } else {
            errorCount += 1;
          }
        } catch (err) {
          errorCount += 1;
          const doneIdx = pendingHotsearchItems.findIndex((p) => p.id === current.id);
          if (doneIdx >= 0) pendingHotsearchItems.splice(doneIdx, 1);
          cachedHotsearchHistory = [
            {
              id: current.id,
              kind: "image",
              fileName: current.fileName,
              previewDataUrl: current.previewDataUrl || "",
              status: "error",
              error: err?.message || String(err),
              createdAt: Date.now(),
            },
            ...cachedHotsearchHistory.filter((h) => h && h.id !== current.id),
          ].slice(0, 50);
        }
        completed += 1;
        updateBatchProgress();
        renderHotsearchHistory();
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  async function submitHotsearchText(text, customId = "") {
    const clean = String(text || "").trim();
    if (!clean) return;
    const business = Boolean(document.getElementById("hsBusinessToggle")?.checked);
    const autoWrite = document.getElementById("hsAutoWriteToggle")
      ? Boolean(document.getElementById("hsAutoWriteToggle").checked)
      : true;
    const id = customId || `hs_txt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "PROCESS_HOTSEARCH_TEXT",
        payload: { id, text: clean, business, autoWrite },
      });
      if (resp?.record) {
        cachedHotsearchHistory = [
          resp.record,
          ...cachedHotsearchHistory.filter((h) => h && h.id !== resp.record.id),
        ].slice(0, 50);
        renderHotsearchHistory();
      } else if (resp && resp.ok === false) {
        appendLog(`[热搜写入] 文字提交失败: ${resp.error || "未知错误"}`, "error");
      }
      return resp;
    } catch (err) {
      appendLog(`[热搜写入] 文字提交异常: ${err?.message || err}`, "error");
      return { ok: false, error: err?.message || String(err) };
    }
  }

  document.getElementById("btnHsToggleConfig")?.addEventListener("click", () => {
    const drawer = document.getElementById("hsConfigDrawer");
    if (!drawer) return;
    drawer.style.display = drawer.style.display === "none" ? "block" : "none";
  });

  document.getElementById("btnHsOpenDoc")?.addEventListener("click", () => {
    let url = String(document.getElementById("hsDocUrl")?.value || cachedHotsearchConfig?.docUrl || "").trim();
    const sheetId = String(document.getElementById("hsSheetId")?.value || cachedHotsearchConfig?.sheetId || "").trim();
    if (url.startsWith("http")) {
      if (sheetId && !/[?&]tab=/.test(url)) {
        url += `${url.includes("?") ? "&" : "?"}tab=${encodeURIComponent(sheetId)}`;
      }
      chrome.tabs.create({ url });
    }
  });

  const setHsDocEditorOpen = (open) => {
    const editor = document.getElementById("hsDocEditor");
    const editBtn = document.getElementById("btnHsEditDoc");
    if (!editor) return;
    editor.style.display = open ? "flex" : "none";
    if (editBtn) editBtn.textContent = open ? "收起" : "修改";
    if (open) {
      const urlInput = document.getElementById("hsDocUrl");
      const sheetInput = document.getElementById("hsSheetId");
      if (urlInput && cachedHotsearchConfig) urlInput.value = cachedHotsearchConfig.docUrl || "";
      if (sheetInput && cachedHotsearchConfig) sheetInput.value = cachedHotsearchConfig.sheetId || "";
      urlInput?.focus();
    }
  };

  document.getElementById("btnHsEditDoc")?.addEventListener("click", () => {
    const editor = document.getElementById("hsDocEditor");
    const isOpen = editor && editor.style.display !== "none";
    setHsDocEditorOpen(!isOpen);
  });

  document.getElementById("hsDocSummaryText")?.addEventListener("click", () => {
    const editor = document.getElementById("hsDocEditor");
    const isOpen = editor && editor.style.display !== "none";
    if (!isOpen) setHsDocEditorOpen(true);
  });

  document.getElementById("btnHsCancelDocEdit")?.addEventListener("click", () => {
    setHsDocEditorOpen(false);
  });

  document.getElementById("hsDocUrl")?.addEventListener("input", (e) => {
    const raw = String(e.target?.value || "").trim();
    const m = raw.match(/[?&]tab=([^&#]+)/i);
    const sheetInput = document.getElementById("hsSheetId");
    if (m && m[1] && sheetInput) {
      try {
        sheetInput.value = decodeURIComponent(m[1]).trim();
      } catch (_) {
        sheetInput.value = m[1].trim();
      }
    }
  });

  const saveHotsearchDocQuick = async () => {
    const docUrl = String(document.getElementById("hsDocUrl")?.value || "").trim();
    let sheetId = String(document.getElementById("hsSheetId")?.value || "").trim();
    if (!docUrl || !/^https?:\/\//i.test(docUrl)) {
      showToast("表格链接必须以 http:// 或 https:// 开头", "warn");
      appendLog("[热搜写入] 表格链接必须以 http:// 或 https:// 开头", "warn");
      return;
    }
    if (!sheetId) {
      const m = docUrl.match(/[?&]tab=([^&#]+)/i);
      if (m && m[1]) {
        try { sheetId = decodeURIComponent(m[1]).trim(); } catch (_) { sheetId = m[1].trim(); }
      }
    }
    const saveBtn = document.getElementById("btnHsSaveDoc");
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = "保存中...";
    }
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "SAVE_HOTSEARCH_CONFIG",
        config: { docUrl, sheetId },
      });
      if (resp?.ok) {
        cachedHotsearchConfig = resp.config;
        applyHotsearchConfigToForm(resp.config);
        setHsDocEditorOpen(false);
        showToast("目标表格已保存", "success");
        appendLog(`[热搜写入] 目标表格已更新：${resp.config.docUrl}${resp.config.sheetId ? ` [${resp.config.sheetId}]` : ""}`, "success");
      } else {
        const msg = resp?.error || "未知错误";
        showToast(`保存目标表格失败: ${msg}`, "error");
        appendLog(`[热搜写入] 保存目标表格失败: ${msg}`, "error");
      }
    } catch (err) {
      const msg = err?.message || String(err);
      showToast(`保存目标表格异常: ${msg}`, "error");
      appendLog(`[热搜写入] 保存目标表格异常: ${msg}`, "error");
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = "保存表格";
      }
    }
  };

  document.getElementById("btnHsSaveDoc")?.addEventListener("click", saveHotsearchDocQuick);
  ["hsDocUrl", "hsSheetId"].forEach((id) => {
    document.getElementById(id)?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        saveHotsearchDocQuick();
      } else if (e.key === "Escape") {
        e.preventDefault();
        setHsDocEditorOpen(false);
      }
    });
  });

  document.querySelectorAll(".hs-toggle-eye").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-target");
      const input = targetId ? document.getElementById(targetId) : null;
      if (!input) return;
      input.type = input.type === "password" ? "text" : "password";
    });
  });

  document.getElementById("btnHsSaveConfig")?.addEventListener("click", async () => {
    if (!cachedHotsearchConfig) {
      appendLog("[热搜写入] 配置尚未加载完成，请稍候再保存", "warn");
      return;
    }
    const nextCfg = readHotsearchConfigFromForm();
    if (nextCfg.docUrl && !/^https?:\/\//i.test(nextCfg.docUrl)) {
      appendLog("[热搜写入] 表格链接必须以 http:// 或 https:// 开头", "warn");
      return;
    }
    if (nextCfg.ocrMode === "cloud_only" && (!nextCfg.primary?.apiBase || !nextCfg.primary?.apiKey || !nextCfg.primary?.model)) {
      appendLog("[热搜写入] 仅云端视觉模式下，请填写主模型的 API 地址、API Key 和模型名", "warn");
      return;
    }
    try {
      const resp = await chrome.runtime.sendMessage({ action: "SAVE_HOTSEARCH_CONFIG", config: nextCfg });
      if (resp?.ok) {
        cachedHotsearchConfig = resp.config;
        applyHotsearchConfigToForm(resp.config);
        appendLog("[热搜写入] 模型与表格配置已保存", "success");
      } else {
        appendLog(`[热搜写入] 保存配置失败: ${resp?.error || "未知错误"}`, "error");
      }
    } catch (err) {
      appendLog(`[热搜写入] 保存配置异常: ${err?.message || err}`, "error");
    }
  });

  const saveHotsearchBoardWatchQuick = async () => {
    const enabled = Boolean(document.getElementById("hsAutoBoardWatchEnabled")?.checked);
    const mode = document.getElementById("hsAutoBoardWatchMode")?.value === "auto" ? "auto" : "review";
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "SAVE_HOTSEARCH_CONFIG",
        config: { autoBoardWatch: { enabled, mode } },
      });
      if (resp?.ok) {
        cachedHotsearchConfig = resp.config;
        appendLog(
          enabled
            ? `[热搜写入] 自动抓榜已开启（${mode === "auto" ? "自动直写·护商业列" : "待确认模式"}）`
            : "[热搜写入] 自动抓榜已关闭",
          "info"
        );
      }
    } catch (err) {
      appendLog(`[热搜写入] 保存自动抓榜配置失败: ${err?.message || err}`, "error");
    }
  };
  document.getElementById("hsAutoBoardWatchEnabled")?.addEventListener("change", saveHotsearchBoardWatchQuick);
  document.getElementById("hsAutoBoardWatchMode")?.addEventListener("change", saveHotsearchBoardWatchQuick);

  document.getElementById("btnHsRunBoardWatchNow")?.addEventListener("click", async () => {
    const btn = document.getElementById("btnHsRunBoardWatchNow");
    const statusEl = document.getElementById("hsAutoBoardWatchStatus");
    const setWatchStatus = (text, tone = "info") => {
      if (!statusEl) return;
      statusEl.style.display = text ? "block" : "none";
      statusEl.textContent = text || "";
      const colorMap = {
        success: "#16A34A",
        warn: "#D97706",
        error: "#DC2626",
        info: "var(--text-muted, #71717A)",
      };
      statusEl.style.color = colorMap[tone] || colorMap.info;
    };
    const nowTime = () => new Date().toLocaleTimeString("zh-CN", { hour12: false });

    if (btn) {
      btn.disabled = true;
      btn.textContent = "抓榜中...";
    }
    setWatchStatus("正在扫描实时热搜并核验近期话题上榜记录...", "info");
    try {
      const resp = await chrome.runtime.sendMessage({ action: "RUN_HOTSEARCH_BOARD_WATCH_NOW" });
      if (resp?.busy) {
        setWatchStatus(`${nowTime()} 后台正在执行抓榜，请稍候...`, "info");
        showToast("后台正在执行抓榜，请稍候...", "info");
        return;
      }
      if (resp?.ok) {
        const written = Number(resp.written || 0);
        const reviewed = Number(resp.reviewed || 0);
        const skippedExisting = Number(resp.skippedExisting || 0);
        const failed = Number(resp.failed || 0);
        const matched = Number(resp.matched || 0);
        const scanned = Number(resp.scanned || 0);
        const topicChecked = Number(resp.topicChecked || 0);
        const skipPart = skippedExisting > 0 ? ` / 已在表跳过 ${skippedExisting}` : "";
        const failPart = failed > 0 ? ` / 失败 ${failed}` : "";
        appendLog(
          `[热搜写入] 立即抓榜完成：在榜扫描 ${scanned} 条 + 话题热搜记录核验 ${topicChecked} 个，命中 ${matched} 条（直写 ${written} / 待确认 ${reviewed}${skipPart}${failPart}）`,
          failed > 0 ? "warn" : (written > 0 || reviewed > 0 ? "success" : "info")
        );

        let toastMsg = "";
        let statusMsg = "";
        let tone = "info";
        if (failed > 0) {
          tone = "warn";
          toastMsg = `抓榜完成：写表 ${written} 条，失败 ${failed} 条`;
          statusMsg = `⚠ ${nowTime()} 抓榜完成：核验 ${topicChecked} 话题，命中 ${matched} 条（写表 ${written}${skipPart} · 失败 ${failed}）`;
        } else if (written > 0 || reviewed > 0) {
          tone = "success";
          const actionSummary = [
            written > 0 ? `写入/更新 ${written} 条` : "",
            reviewed > 0 ? `待确认 ${reviewed} 条` : "",
            skippedExisting > 0 ? `已在表跳过 ${skippedExisting} 条` : "",
          ].filter(Boolean).join("，");
          toastMsg = `抓榜完成：${actionSummary}`;
          statusMsg = `✓ ${nowTime()} 抓榜完成：核验 ${topicChecked} 话题，命中 ${matched} 条（${actionSummary}）`;
        } else if (skippedExisting > 0) {
          tone = "success";
          toastMsg = `抓榜完成：命中 ${matched} 条，均已在表中无需重复写入`;
          statusMsg = `✓ ${nowTime()} 抓榜完成：核验 ${topicChecked} 话题，命中 ${matched} 条（均已在表中）`;
        } else {
          tone = "info";
          toastMsg = `抓榜完成：核验 ${topicChecked} 个话题，暂无新上榜`;
          statusMsg = `✓ ${nowTime()} 抓榜完成：扫描 ${scanned} 条 + 核验 ${topicChecked} 话题，暂无新上榜`;
        }
        setWatchStatus(statusMsg, tone);
        showToast(toastMsg, tone);
        await refreshHotsearchState();
      } else {
        const errMsg = resp?.error || "未知错误";
        appendLog(`[热搜写入] 立即抓榜失败: ${errMsg}`, "warn");
        setWatchStatus(`✗ ${nowTime()} 抓榜失败：${errMsg}`, "error");
        showToast(`抓榜失败: ${errMsg}`, "error");
        await refreshHotsearchState();
      }
    } catch (err) {
      const errMsg = err?.message || String(err);
      appendLog(`[热搜写入] 立即抓榜异常: ${errMsg}`, "error");
      setWatchStatus(`✗ ${nowTime()} 抓榜异常：${errMsg}`, "error");
      showToast(`抓榜异常: ${errMsg}`, "error");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "立即抓榜";
      }
    }
  });

  document.getElementById("btnHsOrganizeToday")?.addEventListener("click", async () => {
    const btn = document.getElementById("btnHsOrganizeToday");
    const statusEl = document.getElementById("hsAutoBoardWatchStatus");
    const setStatus = (text, tone = "info") => {
      if (!statusEl) return;
      statusEl.style.display = text ? "block" : "none";
      statusEl.textContent = text || "";
      const colorMap = {
        success: "#16A34A",
        warn: "#D97706",
        error: "#DC2626",
        info: "var(--text-muted, #71717A)",
      };
      statusEl.style.color = colorMap[tone] || colorMap.info;
    };
    const nowTime = () => new Date().toLocaleTimeString("zh-CN", { hour12: false });

    if (btn) {
      btn.disabled = true;
      btn.textContent = "整理中...";
    }
    setStatus("正在按榜单类型整理当天热搜...", "info");
    try {
      const resp = await chrome.runtime.sendMessage({ action: "ORGANIZE_TODAY_HOTSEARCH_ROWS" });
      if (resp?.ok) {
        const total = Number(resp.totalRows || 0);
        const moved = Number(resp.movedCount || 0);
        let msg = "";
        let tone = "info";
        if (resp.skippedReason === "merged_cells") {
          tone = "warn";
          msg = `${resp.date || "今日"}区域存在合并单元格，已安全跳过整理`;
        } else if (resp.skippedReason === "no_today_rows" || total === 0) {
          tone = "info";
          msg = `表格末尾暂无${resp.date || "今日"}热搜记录，无需整理`;
        } else if (moved === 0) {
          tone = "success";
          msg = `${resp.date || "今日"}共 ${total} 条热搜已按榜单整齐排列，无需移动`;
        } else {
          tone = "success";
          const groups = Array.isArray(resp.groups) && resp.groups.length ? `（${resp.groups.join(" / ")}）` : "";
          msg = `整理完成：${resp.date || "今日"}共 ${total} 条，已归组移动 ${moved} 行${groups}`;
        }
        setStatus(`✓ ${nowTime()} ${msg}`, tone);
        showToast(msg, tone);
      } else {
        const errMsg = resp == null
          ? "后台服务尚未重载新版本，请先在 chrome://extensions/ 点击扩展「重新加载」"
          : (resp.error || "未知错误");
        setStatus(`✗ ${nowTime()} 整理今日失败: ${errMsg}`, "error");
        showToast(`整理今日失败: ${errMsg}`, "error");
      }
    } catch (err) {
      const errMsg = err?.message || String(err);
      setStatus(`✗ ${nowTime()} 整理今日异常: ${errMsg}`, "error");
      showToast(`整理今日异常: ${errMsg}`, "error");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "整理今日";
      }
    }
  });

  document.getElementById("btnHsResetConfig")?.addEventListener("click", async () => {
    if (typeof confirm === "function" && !confirm("确认恢复默认热搜写入配置吗？当前自定义的模型地址、API Key 和表格链接将被重置。")) {
      return;
    }
    try {
      const resp = await chrome.runtime.sendMessage({ action: "RESET_HOTSEARCH_CONFIG" });
      if (resp?.ok) {
        cachedHotsearchConfig = resp.config;
        applyHotsearchConfigToForm(resp.config);
        appendLog("[热搜写入] 已恢复默认大模型与表格配置", "info");
      }
    } catch (err) {
      appendLog(`[热搜写入] 恢复默认配置异常: ${err?.message || err}`, "error");
    }
  });

  document.getElementById("btnHsFetchPrimaryModels")?.addEventListener("click", async () => {
    const apiBase = String(document.getElementById("hsPrimaryBase")?.value || "").trim();
    const apiKey = String(document.getElementById("hsPrimaryKey")?.value || "").trim();
    const sel = document.getElementById("hsPrimaryModelSelect");
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "FETCH_HOTSEARCH_MODELS",
        endpoint: { apiBase, apiKey },
      });
      if (!resp?.ok || !Array.isArray(resp.models) || !resp.models.length) {
        appendLog(`[热搜写入] 拉取模型列表失败: ${resp?.error || "未返回模型"}`, "warn");
        return;
      }
      if (sel) {
        sel.innerHTML = `<option value="">-- 选择已拉取的模型 (${resp.models.length}) --</option>` +
          resp.models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join("");
        sel.style.display = "block";
      }
      appendLog(`[热搜写入] 已拉取 ${resp.models.length} 个可用模型`, "success");
    } catch (err) {
      appendLog(`[热搜写入] 拉取模型失败: ${err?.message || err}`, "error");
    }
  });

  document.getElementById("hsPrimaryModelSelect")?.addEventListener("change", (e) => {
    const val = String(e.target?.value || "").trim();
    const input = document.getElementById("hsPrimaryModel");
    if (val && input) input.value = val;
  });

  const hsDropzone = document.getElementById("hsDropzone");
  const hsFileInput = document.getElementById("hsFileInput");
  hsFileInput?.addEventListener("change", (e) => {
    stageHotsearchFiles(e.target?.files);
    e.target.value = "";
  });
  hsDropzone?.addEventListener("dragover", (e) => {
    e.preventDefault();
    hsDropzone.classList.add("is-dragover");
  });
  hsDropzone?.addEventListener("dragleave", () => {
    hsDropzone.classList.remove("is-dragover");
  });
  hsDropzone?.addEventListener("drop", (e) => {
    e.preventDefault();
    hsDropzone.classList.remove("is-dragover");
    stageHotsearchFiles(e.dataTransfer?.files);
  });

  document.addEventListener("paste", (e) => {
    if (activeTabName !== "hotsearch" && activeTabName !== "parser") return;
    const items = Array.from(e.clipboardData?.items || []);
    const imgFiles = items
      .filter((it) => it.kind === "file" && /^image\//i.test(it.type))
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (activeTabName === "parser") {
      const plainText = String(e.clipboardData?.getData?.("text/plain") || "").trim();
      const inDropzone = Boolean(
        parserImagesDropzone &&
        typeof parserImagesDropzone.contains === "function" &&
        e.target &&
        parserImagesDropzone.contains(e.target)
      );
      if (imgFiles.length > 0 && (!plainText || inDropzone)) {
        e.preventDefault?.();
        addParserSharedImages(imgFiles);
        return;
      }
      if (plainText && !imgFiles.length) {
        tryImportWeiboCopyBridgeImagesToParser(plainText);
      }
      return;
    }
    if (activeTabName === "quickPost") {
      const targetEl = e.target;
      const targetTag = String(targetEl?.tagName || "").toUpperCase();
      const isOtherField = (targetTag === "INPUT" || targetTag === "TEXTAREA" || targetTag === "SELECT") && targetEl !== qpContentInput;
      if (isOtherField && !imgFiles.length) return;
      const plainText = String(e.clipboardData?.getData?.("text/plain") || "");
      if (imgFiles.length > 0) {
        addQuickPostImages(imgFiles);
        if (!plainText.trim()) {
          e.preventDefault?.();
          return;
        }
      }
      if (plainText.trim() && !isOtherField && qpContentInput) {
        if (targetEl === qpContentInput) {
          const start = qpContentInput.selectionStart ?? (qpContentInput.value || "").length;
          const end = qpContentInput.selectionEnd ?? start;
          const nextValue = (qpContentInput.value || "").slice(0, start) + plainText + (qpContentInput.value || "").slice(end);
          const parsed = parseQuickPostLeadingAccountPrefix(nextValue);
          if (parsed) {
            e.preventDefault?.();
            qpSelectedAccounts.add(parsed.account);
            qpContentInput.value = parsed.content;
            if (typeof qpContentInput.setSelectionRange === "function") {
              qpContentInput.setSelectionRange(parsed.content.length, parsed.content.length);
            }
            renderQuickPostAccounts();
            renderQuickPostPresets();
            notifyQuickPostContentChanged();
            appendLog(`已自动识别并勾选账号 [${parsed.account}]`, "info");
            if (!imgFiles.length) tryImportWeiboCopyBridgeImages(parsed.content || plainText);
            return;
          }
          setTimeout(() => notifyQuickPostContentChanged(), 0);
          if (!imgFiles.length) tryImportWeiboCopyBridgeImages(plainText);
        } else {
          e.preventDefault?.();
          applyPastedTextToQuickPost(plainText, { replace: !String(qpContentInput.value || "").trim() });
          if (!imgFiles.length) tryImportWeiboCopyBridgeImages(plainText);
        }
      }
      return;
    }

    // 热搜写入页：排除配置抽屉和审核编辑框，其他区域（含无焦点）均直接接管图片或纯文本粘贴
    const targetEl = e.target;
    const hsConfigDrawer = document.getElementById("hsConfigDrawer");
    if (hsConfigDrawer && typeof hsConfigDrawer.contains === "function" && targetEl && hsConfigDrawer.contains(targetEl)) {
      return;
    }
    if (targetEl && typeof targetEl.closest === "function" && targetEl.closest(".hs-review-editor")) {
      return;
    }
    const hsTextInput = document.getElementById("hsTextInput");
    const targetTag = String(targetEl?.tagName || "").toUpperCase();
    const isOtherFormField =
      (targetTag === "INPUT" || targetTag === "TEXTAREA" || targetTag === "SELECT") && targetEl !== hsTextInput;
    if (isOtherFormField) return;

    if (imgFiles.length > 0) {
      e.preventDefault?.();
      stageHotsearchFiles(imgFiles);
      hsTextInput?.focus?.();
      return;
    }

    // 无焦点（不在 hsTextInput 内）粘贴纯文本时自动填入热搜输入框并聚焦
    if (targetEl !== hsTextInput && hsTextInput) {
      const plainText = String(e.clipboardData?.getData?.("text/plain") || "").trim();
      if (plainText) {
        e.preventDefault?.();
        hsTextInput.value = hsTextInput.value ? `${hsTextInput.value}\n${plainText}` : plainText;
        hsTextInput.focus?.();
        updateHotsearchSubmitBtn();
        saveHotsearchDraft(true);
      }
    }
  });

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("keydown", (e) => {
      if (activeTabName !== "hotsearch") return;
      if (!(e?.ctrlKey || e?.metaKey) || e?.key !== "Enter") return;
      const targetEl = e.target;
      const hsConfigDrawer = document.getElementById("hsConfigDrawer");
      if (hsConfigDrawer && typeof hsConfigDrawer.contains === "function" && targetEl && hsConfigDrawer.contains(targetEl)) {
        return;
      }
      if (targetEl && typeof targetEl.closest === "function" && targetEl.closest(".hs-review-editor")) {
        return;
      }
      const hsTextInput = document.getElementById("hsTextInput");
      if (targetEl === hsTextInput) return; // 已由 hsTextInput 自身 keydown 处理
      e.preventDefault?.();
      document.getElementById("btnHsProcessText")?.click();
    });
  }

  document.getElementById("btnHsClearStaged")?.addEventListener("click", () => {
    for (const item of hsStagedImages) {
      if (item?.isObjectUrl && item.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        try { URL.revokeObjectURL(item.previewUrl); } catch (_) {}
      }
    }
    hsStagedImages.length = 0;
    renderHotsearchStaged();
    saveHotsearchDraft(true);
  });

  document.getElementById("hsTextInput")?.addEventListener("input", () => {
    updateHotsearchSubmitBtn();
    saveHotsearchDraft(false);
  });
  document.getElementById("hsTextInput")?.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      document.getElementById("btnHsProcessText")?.click();
    }
  });

  document.getElementById("hsBusinessToggle")?.addEventListener("change", () => {
    syncHotsearchBusinessPill();
    if (hsStagedImages.length > 0 || String(document.getElementById("hsTextInput")?.value || "").trim()) {
      saveHotsearchDraft(true);
    }
  });

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      if (hsDraftSaveTimer) persistHotsearchDraftNow();
    });
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && hsDraftSaveTimer) {
        persistHotsearchDraftNow();
      }
    });
  }

  document.getElementById("btnHsPickImages")?.addEventListener("click", () => {
    hsFileInput?.click();
  });

  document.querySelectorAll("#hsFilterChips .filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      hsHistoryFilter = chip.getAttribute("data-hs-filter") || "all";
      renderHotsearchHistory();
    });
  });

  async function runHotsearchEndpointTest(prefix) {
    const resultEl = document.getElementById(`hs${prefix}TestResult`);
    const btn = document.getElementById(`btnHsTest${prefix}`);
    const apiBase = String(document.getElementById(`hs${prefix}Base`)?.value || "").trim();
    const apiKey = String(document.getElementById(`hs${prefix}Key`)?.value || "").trim();
    const model = String(document.getElementById(`hs${prefix}Model`)?.value || "").trim();
    if (resultEl) {
      resultEl.className = "hs-test-result";
      resultEl.textContent = "测试中...";
    }
    if (btn) btn.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "TEST_HOTSEARCH_ENDPOINT",
        endpoint: { apiBase, apiKey, model },
      });
      if (resp?.ok) {
        if (resultEl) {
          resultEl.className = "hs-test-result is-ok";
          resultEl.textContent = `✅ 连通 (${resp.latencyMs}ms)`;
        }
      } else {
        if (resultEl) {
          resultEl.className = "hs-test-result is-err";
          resultEl.textContent = `❌ ${resp?.error || "失败"}`.slice(0, 42);
        }
      }
    } catch (err) {
      if (resultEl) {
        resultEl.className = "hs-test-result is-err";
        resultEl.textContent = `❌ ${err?.message || err}`.slice(0, 42);
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  document.getElementById("btnHsTestPrimary")?.addEventListener("click", () => runHotsearchEndpointTest("Primary"));
  document.getElementById("btnHsTestFallback")?.addEventListener("click", () => runHotsearchEndpointTest("Fallback"));

  onHotsearchBatchProgress = (msg) => {
    if (msg.batchState) {
      pendingHotsearchItems.length = 0;
      pendingHotsearchItems.push(...(msg.batchState.pendingItems || []));
      renderHotsearchBatchProgress(msg.batchState);
    }
    if (msg.record) {
      cachedHotsearchHistory = [
        msg.record,
        ...cachedHotsearchHistory.filter((h) => h && h.id !== msg.record.id),
      ].slice(0, 50);
      if (msg.record.status !== "error") {
        hotsearchRetryPayloads.delete(msg.record.id);
      }
    }
    renderHotsearchHistory();
  };

  document.getElementById("btnHsProcessText")?.addEventListener("click", async () => {
    const input = document.getElementById("hsTextInput");
    const btn = document.getElementById("btnHsProcessText");
    const text = String(input?.value || "").trim();
    const stagedSnapshot = hsStagedImages.slice();
    const stagedItems = stagedSnapshot.filter((s) => s && (s.file || s.imageDataUrl));
    if (!text && !stagedItems.length) return;

    const business = Boolean(document.getElementById("hsBusinessToggle")?.checked);
    const autoWriteEl = document.getElementById("hsAutoWriteToggle");
    const autoWrite = autoWriteEl ? Boolean(autoWriteEl.checked) : true;

    hsStagedImages.length = 0;
    renderHotsearchStaged();
    if (input && text) input.value = "";
    saveHotsearchDraft(true);

    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ 提交中...";
    }
    let dispatched = false;
    try {
      if (stagedItems.length > 0) {
        const prepared = new Array(stagedItems.length);
        let prepCursor = 0;
        const prepConcurrency = Math.min(3, stagedItems.length);
        const prepWorker = async () => {
          while (prepCursor < stagedItems.length) {
            const idx = prepCursor++;
            const item = stagedItems[idx];
            const { imageDataUrl, previewDataUrl } = item.imageDataUrl
              ? { imageDataUrl: item.imageDataUrl, previewDataUrl: item.previewDataUrl || item.previewUrl || "" }
              : await compressHotsearchImageFile(item.file);
            const id = `hs_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
            const payload = {
              id,
              fileName: item.fileName || item.file?.name || `截图_${idx + 1}.jpg`,
              imageDataUrl,
              previewDataUrl,
              business,
            };
            rememberHotsearchRetryPayload(id, payload);
            rememberHotsearchFullPreview(id, imageDataUrl);
            prepared[idx] = payload;
          }
        };
        await Promise.all(Array.from({ length: prepConcurrency }, () => prepWorker()));
        const resp = await chrome.runtime.sendMessage({
          action: "PROCESS_HOTSEARCH_BATCH",
          payload: { items: prepared, text, business, autoWrite },
        });
        if (!resp?.ok) {
          appendLog(`[热搜写入] 批量提交失败: ${resp?.error || "未知错误"}`, "error");
        } else {
          dispatched = true;
        }
      } else if (text) {
        const resp = await submitHotsearchText(text);
        if (resp?.ok !== false) dispatched = true;
      }
    } catch (err) {
      appendLog(`[热搜写入] 提交异常: ${err?.message || err}`, "error");
    } finally {
      if (dispatched && stagedSnapshot.length > 0 && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        for (const item of stagedSnapshot) {
          if (item?.isObjectUrl && item.previewUrl) {
            try { URL.revokeObjectURL(item.previewUrl); } catch (_) {}
          }
        }
      }
      if (!dispatched) {
        if (stagedSnapshot.length > 0 && hsStagedImages.length === 0) {
          hsStagedImages.push(...stagedSnapshot);
          renderHotsearchStaged();
        }
        if (input && text && !input.value) input.value = text;
        saveHotsearchDraft(true);
      }
      if (btn) {
        btn.disabled = false;
      }
      updateHotsearchSubmitBtn();
    }
  });

  document.getElementById("btnHsRetryAllFailed")?.addEventListener("click", async () => {
    const retryable = cachedHotsearchHistory.filter(
      (item) => item && item.status === "error" && (item.kind === "text" ? item.sourceText : hotsearchRetryPayloads.has(item.id))
    );
    if (!retryable.length) return;
    const retryImages = [];
    const retryTexts = [];
    for (const item of retryable) {
      if (item.kind === "text" && item.sourceText) {
        retryTexts.push(item);
      } else {
        const savedPayload = hotsearchRetryPayloads.get(item.id);
        if (savedPayload) retryImages.push({ ...savedPayload, id: item.id });
      }
    }
    if (retryImages.length >= 2) {
      const autoWriteEl = document.getElementById("hsAutoWriteToggle");
      const autoWrite = autoWriteEl ? Boolean(autoWriteEl.checked) : true;
      const business = Boolean(document.getElementById("hsBusinessToggle")?.checked);
      const resp = await chrome.runtime.sendMessage({
        action: "PROCESS_HOTSEARCH_BATCH",
        payload: { items: retryImages, text: "", business, autoWrite },
      }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
      if (!resp?.ok) {
        appendLog(`[热搜写入] 批量重试失败: ${resp?.error || "未知错误"}`, "error");
      }
    } else if (retryImages.length === 1) {
      await submitHotsearchImagePayload(retryImages[0]);
    }
    for (const txtItem of retryTexts) {
      await submitHotsearchText(txtItem.sourceText, txtItem.id);
    }
  });

  document.getElementById("btnHsClearHistory")?.addEventListener("click", async () => {
    try {
      const resp = await chrome.runtime.sendMessage({ action: "CLEAR_HOTSEARCH_HISTORY" });
      if (resp?.ok) {
        hotsearchRenderSeq += 1;
        cachedHotsearchHistory = [];
        pendingHotsearchItems.length = 0;
        hotsearchRetryPayloads.clear();
        hotsearchFullPreviews.clear();
        renderHotsearchHistory();
      } else {
        appendLog(`[热搜写入] 清空历史失败: ${resp?.error || "未知错误"}`, "error");
      }
    } catch (err) {
      appendLog(`[热搜写入] 清空历史异常: ${err?.message || err}`, "error");
    }
  });

  // ── 全套配置导出与导入 ──
  const EXPORT_CONFIG_KEYS = [
    "docPresets",
    "docUrl",
    "linkCol",
    "dryRun",
    "silentMode",
    "customAccounts",
    "disabledAccounts",
    "accountAliases",
    "stripKeywords",
    "topicPinConfig",
    "hotsearchConfig",
    "navCustomConfig",
  ];
  const LEGACY_EXPORT_KEY_MAP = {
    docSlots: "docPresets",
    supportedAccounts: "customAccounts",
    taskParserStripKeywords: "stripKeywords",
  };

  async function buildAllConfigPayload() {
    const data = await chrome.storage.local.get(EXPORT_CONFIG_KEYS);
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      config: data,
    };
  }

  document.getElementById("btnExportAllConfig")?.addEventListener("click", async () => {
    const payload = await buildAllConfigPayload();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const d = new Date();
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    a.href = url;
    a.download = `weibo-sync-config-${ymd}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    appendLog("已导出全套配置 JSON", "success");
  });

  // ── 脱敏诊断包一键导出 ──
  document.getElementById("btnExportDiagnosticBundle")?.addEventListener("click", async () => {
    const btn = document.getElementById("btnExportDiagnosticBundle");
    if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({ action: "EXPORT_DIAGNOSTIC_BUNDLE" });
      if (!resp?.ok || !resp.bundle) {
        appendLog(`导出诊断包失败: ${resp?.error || "未知异常"}`, "error");
        return;
      }
      const blob = new Blob([JSON.stringify(resp.bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
      a.href = url;
      a.download = `weibo-sync-diag-${stamp}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      appendLog("已导出脱敏诊断包 JSON（已自动掩码所有 API Key 与敏感凭据）", "success");
    } catch (err) {
      appendLog(`导出诊断包异常: ${err?.message || err}`, "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // ── 全局待处理中心聚合横幅 ──
  function readDismissedPendingCounts() {
    try {
      const raw = typeof localStorage !== "undefined" ? localStorage.getItem(PENDING_BANNER_DISMISS_KEY) : "";
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  function saveDismissedPendingCounts(summary) {
    try {
      if (typeof localStorage === "undefined") return;
      if (!summary) {
        localStorage.removeItem(PENDING_BANNER_DISMISS_KEY);
      } else {
        localStorage.setItem(PENDING_BANNER_DISMISS_KEY, JSON.stringify({
          missingReceiptCount: Number(summary.missingReceiptCount || 0),
          writeBackFailCount: Number(summary.writeBackFailCount || 0),
          scheduleErrorCount: Number(summary.scheduleErrorCount || 0),
          topicPinErrorCount: Number(summary.topicPinErrorCount || 0),
        }));
      }
    } catch (_) {}
  }

  async function refreshPendingActionCenter() {
    const banner = document.getElementById("pendingActionCenterBanner");
    if (banner) {
      banner.style.display = "none";
      banner.innerHTML = "";
    }
  }

  document.getElementById("btnCopyAllConfig")?.addEventListener("click", async () => {
    const payload = await buildAllConfigPayload();
    const ok = await writeTextToClipboard(JSON.stringify(payload, null, 2));
    appendLog(ok ? "已复制全套配置 JSON 到剪贴板" : "复制配置失败，请检查剪贴板权限", ok ? "success" : "error");
  });

  const importAllInput = document.getElementById("importAllConfigInput");
  document.getElementById("btnImportAllConfig")?.addEventListener("click", () => {
    importAllInput?.click();
  });

  importAllInput?.addEventListener("change", async (e) => {
    const file = e.target?.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);
      const src = parsed && typeof parsed.config === "object" ? parsed.config : parsed;
      if (!src || typeof src !== "object") {
        throw new Error("配置文件格式无效");
      }
      const next = {};
      for (const key of EXPORT_CONFIG_KEYS) {
        if (src[key] !== undefined) next[key] = src[key];
      }
      for (const [legacyKey, targetKey] of Object.entries(LEGACY_EXPORT_KEY_MAP)) {
        if (next[targetKey] === undefined && src[legacyKey] !== undefined) {
          next[targetKey] = src[legacyKey];
        }
      }
      if (!Object.keys(next).length) {
        throw new Error("未在文件中找到可导入的配置项");
      }
      await chrome.storage.local.set(next);
      if (next.navCustomConfig) {
        applyNavCustomConfig(next.navCustomConfig, { persist: true, syncGlass: false });
      }
      if (next.topicPinConfig) {
        await chrome.runtime.sendMessage({ action: "SAVE_TOPIC_PIN_CONFIG", config: next.topicPinConfig }).catch(() => {});
      }
      if (next.hotsearchConfig) {
        await chrome.runtime.sendMessage({ action: "SAVE_HOTSEARCH_CONFIG", config: next.hotsearchConfig }).catch(() => {});
      }
      appendLog(`成功导入 ${Object.keys(next).length} 项配置，正在刷新界面...`, "success");
      setTimeout(() => {
        if (typeof location !== "undefined" && location.reload) location.reload();
      }, 600);
    } catch (err) {
      appendLog(`导入配置失败: ${err?.message || err}`, "error");
    }
  });

  // ── 现代化自定义下拉菜单（替换 Windows 原生直角 select 弹窗，保持原生 select 100% 同步） ──
  function initModernSelectPopovers() {
    if (
      typeof window === "undefined" ||
      typeof document === "undefined" ||
      typeof MutationObserver !== "function" ||
      typeof HTMLSelectElement === "undefined"
    ) {
      return;
    }
    const selects = Array.from(document.querySelectorAll("select.ui-select")).filter(
      (el) => el.id !== "hsPrimaryModelSelect" && el.id !== "schedDocFilter" && !el.dataset.modernEnhanced
    );
    if (!selects.length) return;

    let activePopover = null;
    let activeTrigger = null;

    const closeActivePopover = () => {
      if (activePopover) {
        activePopover.remove();
        activePopover = null;
      }
      if (activeTrigger) {
        activeTrigger.classList.remove("is-open");
        activeTrigger.setAttribute("aria-expanded", "false");
        activeTrigger = null;
      }
    };

    document.addEventListener("pointerdown", (e) => {
      if (!activePopover) return;
      if (activePopover.contains(e.target) || activeTrigger?.contains(e.target)) return;
      closeActivePopover();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && activePopover) closeActivePopover();
    });
    window.addEventListener("resize", closeActivePopover);
    window.addEventListener("scroll", (e) => {
      if (activePopover && (e.target === activePopover || activePopover.contains?.(e.target))) return;
      closeActivePopover();
    }, true);

    const nativeValDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");

    selects.forEach((sel) => {
      sel.dataset.modernEnhanced = "1";
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "ui-select-trigger";
      if (sel.classList.contains("sched-doc-select")) trigger.classList.add("sched-doc-select");
      if (sel.classList.contains("flex-1")) trigger.classList.add("flex-1");
      if (sel.style.flex) trigger.style.flex = sel.style.flex;
      if (sel.style.minWidth) trigger.style.minWidth = sel.style.minWidth;
      if (sel.style.width) trigger.style.width = sel.style.width;
      if (sel.style.height) trigger.style.height = sel.style.height;
      if (sel.title) trigger.title = sel.title;
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.setAttribute("aria-expanded", "false");

      const labelSpan = document.createElement("span");
      labelSpan.className = "ui-select-trigger-label";
      const chevron = document.createElement("span");
      chevron.className = "ui-select-trigger-arrow";
      chevron.setAttribute("aria-hidden", "true");
      chevron.innerHTML = `<svg viewBox="0 0 12 12" fill="none"><path d="M2.5 4.25 6 7.75l3.5-3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
      trigger.appendChild(labelSpan);
      trigger.appendChild(chevron);

      sel.classList.add("ui-select-native-hidden");
      sel.insertAdjacentElement("afterend", trigger);

      const syncLabel = () => {
        const opt = sel.options?.[sel.selectedIndex] || Array.from(sel.options || []).find((o) => o.value === sel.value);
        labelSpan.textContent = opt ? opt.textContent.trim() : "";
        trigger.disabled = Boolean(sel.disabled);
      };
      syncLabel();

      if (nativeValDesc && nativeValDesc.get && nativeValDesc.set) {
        try {
          Object.defineProperty(sel, "value", {
            configurable: true,
            get() {
              return nativeValDesc.get.call(this);
            },
            set(v) {
              nativeValDesc.set.call(this, v);
              syncLabel();
            },
          });
        } catch (_) {}
      }

      sel.addEventListener("change", syncLabel);
      const observer = new MutationObserver(syncLabel);
      observer.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });

      trigger.addEventListener("click", () => {
        if (activeTrigger === trigger) {
          closeActivePopover();
          return;
        }
        closeActivePopover();

        const pop = document.createElement("div");
        pop.className = "ui-select-popover";
        pop.setAttribute("role", "listbox");

        const opts = Array.from(sel.options || []);
        opts.forEach((opt) => {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "ui-select-option";
          item.setAttribute("role", "option");
          const isSelected = opt.value === sel.value;
          if (isSelected) {
            item.classList.add("is-selected");
            item.setAttribute("aria-selected", "true");
          }
          if (opt.disabled) item.disabled = true;

          const txt = document.createElement("span");
          txt.className = "ui-select-option-text";
          txt.textContent = opt.textContent.trim();
          const check = document.createElement("span");
          check.className = "ui-select-option-check";
          check.setAttribute("aria-hidden", "true");
          check.innerHTML = isSelected
            ? `<svg viewBox="0 0 14 14" fill="none"><path d="M3 7.3 5.7 10 11 4.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`
            : "";
          item.appendChild(txt);
          item.appendChild(check);

          item.addEventListener("click", () => {
            const changed = sel.value !== opt.value;
            sel.value = opt.value;
            syncLabel();
            closeActivePopover();
            if (changed) {
              sel.dispatchEvent(new Event("change", { bubbles: true }));
            }
          });
          pop.appendChild(item);
        });

        document.body.appendChild(pop);
        const rect = trigger.getBoundingClientRect();
        const minW = Math.max(rect.width, 148);
        const maxW = Math.min(window.innerWidth - 16, 300);
        pop.style.minWidth = `${minW}px`;
        pop.style.maxWidth = `${maxW}px`;

        const popRect = pop.getBoundingClientRect();
        let left = rect.left;
        if (left + popRect.width > window.innerWidth - 8) {
          left = Math.max(8, rect.right - popRect.width);
        }
        const spaceBelow = window.innerHeight - rect.bottom - 10;
        const spaceAbove = rect.top - 10;
        let top = rect.bottom + 5;
        if (spaceBelow < popRect.height && spaceAbove > spaceBelow) {
          top = Math.max(8, rect.top - Math.min(popRect.height, spaceAbove) - 5);
          pop.style.maxHeight = `${Math.max(120, spaceAbove)}px`;
        } else {
          pop.style.maxHeight = `${Math.max(120, Math.min(260, spaceBelow))}px`;
        }
        pop.style.left = `${left}px`;
        pop.style.top = `${top}px`;

        activePopover = pop;
        activeTrigger = trigger;
        trigger.classList.add("is-open");
        trigger.setAttribute("aria-expanded", "true");
      });
    });
  }
  initModernSelectPopovers();

  // ── 快捷发博面板（对齐 5000 端口账号直发输入框，复用插件排队与定时队列） ──
  const QP_COMFY_AUTO_ON_LENGTH = 180;
  const QP_COMFY_AUTO_OFF_LENGTH = 140;

  function syncQuickPostRepostVisibility(forceShow = null) {
    const hasVal = Boolean(String(qpRepostUrl?.value || "").trim());
    if (qpRepostRow) {
      if (forceShow === true || hasVal) qpRepostRow.style.display = "flex";
      else if (forceShow === false) qpRepostRow.style.display = "none";
    }
    if (btnQpToggleRepost) {
      btnQpToggleRepost.classList?.toggle("is-active", hasVal || qpRepostRow?.style?.display === "flex");
      btnQpToggleRepost.textContent = hasVal ? "转发 · 已填" : "转发";
    }
  }

  function syncQuickPostDryRunButtons(isDryRun) {
    const dry = typeof isDryRun === "boolean" ? isDryRun : Boolean(dryRunToggle?.checked);
    if (btnQpSendNow) btnQpSendNow.textContent = dry ? "🛡️ 演练发布" : "立即发布";
    if (btnQpScatterSend) btnQpScatterSend.textContent = dry ? "🛡️ 演练散列" : "散列发布";
  }

  function hasBalancedQuickPostTopicPairs(text) {
    const pairs = { "【": "】", "（": "）", "(": ")", "[": "]", "{": "}", "《": "》", "「": "」", "『": "』" };
    const closing = Object.values(pairs);
    const stack = [];
    for (const ch of String(text || "")) {
      if (pairs[ch]) {
        stack.push(pairs[ch]);
        continue;
      }
      if (closing.includes(ch)) {
        if (!stack.length || stack[stack.length - 1] !== ch) return false;
        stack.pop();
      }
    }
    return stack.length === 0;
  }

  function validateQuickPostTopicClosure(rawText) {
    const source = String(rawText || "").replace(/https?:\/\/\S+/gi, "");
    let idx = 0;
    while (idx < source.length) {
      if (source[idx] !== "#") {
        idx += 1;
        continue;
      }
      const end = source.indexOf("#", idx + 1);
      if (end < 0) return { ok: false, hardBlock: false, message: "检测到未闭合的 #话题# 标签，请检查是否漏写结尾 #" };
      const topic = source.slice(idx + 1, end);
      if (!topic.trim()) return { ok: false, hardBlock: false, message: "检测到空话题 ##，请检查正文话题格式" };
      if (/[\r\n]/.test(topic)) return { ok: false, hardBlock: false, message: "检测到跨行未闭合的 #话题#，请确保起止 # 在同一行" };
      if (!hasBalancedQuickPostTopicPairs(topic)) return { ok: false, hardBlock: false, message: `话题 #${topic}# 内部括号或书名号未配对` };
      idx = end + 1;
    }
    const uniqueTopics = [];
    for (const m of source.matchAll(/#([^#\r\n]+)#/g)) {
      const rawTopic = m[0];
      if (rawTopic && !uniqueTopics.includes(rawTopic)) uniqueTopics.push(rawTopic);
    }
    if (uniqueTopics.length === 4) {
      return { ok: false, hardBlock: true, message: "绝对禁止发布 4 个话题！请取消勾选 1 个话题或调整为 1~3 个" };
    }
    return { ok: true, hardBlock: false, message: "" };
  }

  function renderQuickPostHighlightHtml(value) {
    const escaped = escapeHtml(String(value || ""));
    const highlighted = escaped.replace(
      /https?:\/\/\S+|#([^#\n]+)#/g,
      (token) => (token.startsWith("http://") || token.startsWith("https://"))
        ? `<span class="qp-link-token">${token}</span>`
        : `<span class="qp-topic-token">${token}</span>`
    );
    return `<span>${highlighted || "&nbsp;"}</span>`;
  }

  function syncQuickPostHighlightLayout() {
    if (!qpContentInput || !qpContentHighlight) return;
    qpContentHighlight.scrollTop = qpContentInput.scrollTop || 0;
    qpContentHighlight.scrollLeft = qpContentInput.scrollLeft || 0;
    if (qpContentInput.style?.height) {
      qpContentHighlight.style.height = qpContentInput.style.height;
    }
  }

  function autoResizeQuickPostInput() {
    if (!qpContentInput || !isBrowserPaint) return;
    const comfyEnabled = Boolean(qpComfyToggle?.checked);
    const isWideScreen = typeof window !== "undefined" && Number(window.innerWidth || 0) >= 650;
    const vh = typeof window !== "undefined" ? Number(window.innerHeight || 0) : 0;
    const minHeight = isWideScreen
      ? Math.round(Math.max(200, Math.min(260, (vh > 0 ? vh : 860) * 0.25)))
      : 126;
    const maxHeight = comfyEnabled ? (isWideScreen ? 480 : 420) : (isWideScreen ? 380 : 300);
    qpContentInput.style.height = "auto";
    const sh = Number(qpContentInput.scrollHeight || 0);
    if (sh > 0) {
      qpContentInput.style.height = `${Math.min(Math.max(sh, minHeight), maxHeight)}px`;
    }
    syncQuickPostHighlightLayout();
  }

  function updateQuickPostHighlight() {
    if (!qpContentInput || !qpContentHighlight || !qpHighlightWrap) return;
    const text = String(qpContentInput.value || "");
    qpHighlightWrap.classList?.toggle("has-content", text.length > 0);
    qpContentHighlight.innerHTML = renderQuickPostHighlightHtml(text);
    syncQuickPostHighlightLayout();
  }

  function setQuickPostComfyMode(enabled, { reason = "manual" } = {}) {
    const on = Boolean(enabled);
    if (qpComfyToggle) qpComfyToggle.checked = on;
    qpHighlightWrap?.classList?.toggle("comfy-mode", on);
    if (qpComfyHint) {
      if (reason === "auto") {
        qpComfyHint.textContent = on
          ? `已根据字数自动开启舒适阅读（≥${QP_COMFY_AUTO_ON_LENGTH}字）`
          : `长文满 ${QP_COMFY_AUTO_ON_LENGTH} 字自动开启舒适阅读`;
      } else {
        qpComfyHint.textContent = on
          ? "已开启舒适阅读模式，适合查看长文"
          : `长文满 ${QP_COMFY_AUTO_ON_LENGTH} 字自动开启舒适阅读`;
      }
    }
    autoResizeQuickPostInput();
  }

  function applyAutomaticQuickPostComfyMode() {
    if (!qpContentInput || !qpComfyToggle) return;
    const len = String(qpContentInput.value || "").trim().length;
    if (!len) {
      qpComfyManualOverride = null;
      setQuickPostComfyMode(false, { reason: "auto" });
      return;
    }
    if (qpComfyManualOverride !== null) {
      setQuickPostComfyMode(Boolean(qpComfyManualOverride), { reason: "manual" });
      return;
    }
    const currentlyOn = Boolean(qpComfyToggle.checked);
    if (len >= QP_COMFY_AUTO_ON_LENGTH && !currentlyOn) {
      setQuickPostComfyMode(true, { reason: "auto" });
    } else if (len < QP_COMFY_AUTO_OFF_LENGTH && currentlyOn) {
      setQuickPostComfyMode(false, { reason: "auto" });
    }
  }

  function toggleQuickPostTopicInInput(topic, enable) {
    if (!qpContentInput || !topic) return;
    qpTopicStateMap[topic] = Boolean(enable);
    let text = String(qpContentInput.value || "");
    if (!enable) {
      const escTopic = topic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      text = text.replace(new RegExp(escTopic + "[ \\t\\u3000]?", "g"), "");
    } else if (!text.includes(topic)) {
      text = text.trim() ? `${text.trim()} ${topic}` : topic;
    }
    qpContentInput.value = text;
    notifyQuickPostContentChanged();
  }

  function updateQuickPostExtractedTopics() {
    if (!qpContentInput || !qpExtractedTopicsWrap) return;
    const text = String(qpContentInput.value || "");
    const currentTopics = [];
    for (const m of text.matchAll(/#([^#\r\n]+)#/g)) {
      const rawTopic = m[0];
      if (rawTopic && !currentTopics.includes(rawTopic)) {
        currentTopics.push(rawTopic);
      }
    }
    currentTopics.forEach((t) => {
      if (qpTopicStateMap[t] === undefined) qpTopicStateMap[t] = true;
    });
    const displayTopics = Object.keys(qpTopicStateMap).filter((t) => currentTopics.includes(t) || qpTopicStateMap[t] === false);
    if (!displayTopics.length) {
      qpExtractedTopicsWrap.innerHTML = "";
      qpExtractedTopicsWrap.style.display = "none";
      return;
    }
    qpExtractedTopicsWrap.style.display = "flex";
    qpExtractedTopicsWrap.innerHTML = "";
    displayTopics.forEach((topic) => {
      const isChecked = qpTopicStateMap[topic] !== false;
      const innerText = String(topic || "").replace(/^#+|#+$/g, "");
      const innerCount = innerText.length;
      const chip = document.createElement("label");
      chip.className = `qp-extracted-topic-chip${isChecked ? "" : " is-disabled"}`;
      chip.dataset.topic = topic;
      chip.title = isChecked ? "点击取消该话题（从正文移除）" : "点击恢复该话题到正文";

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = isChecked;
      cb.addEventListener("change", () => {
        toggleQuickPostTopicInInput(topic, cb.checked);
      });
      chip.appendChild(cb);

      const dotSpan = document.createElement("span");
      dotSpan.className = "qp-topic-dot";
      dotSpan.setAttribute?.("aria-hidden", "true");
      chip.appendChild(dotSpan);

      const textSpan = document.createElement("span");
      textSpan.className = "qp-topic-label";
      textSpan.textContent = topic;
      chip.appendChild(textSpan);

      const countSpan = document.createElement("span");
      countSpan.className = "qp-topic-char-count";
      countSpan.textContent = `${innerCount}字`;
      countSpan.title = `话题词字数（不含 #）：${innerCount} 字`;
      chip.appendChild(countSpan);

      qpExtractedTopicsWrap.appendChild(chip);
    });
  }

  function detectQuickPostDispatchHint(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return "";
    if (/https?:\/\/vote\.weibo\.com\/\S+/i.test(text)) {
      return "检测到微博投票链接，建议转到「任务解析」自动克隆投票";
    }
    if (/(?:大号|中号|小号)\s*[+＋]\s*\d+|(?:\d+\s*(?:个)?(?:大号|中号|小号))|辛苦[^\n]{0,12}(?:大号|中号|小号|散列)|@[^\s\n]{1,20}值班/.test(text)) {
      return "检测到多账号派单指令，可一键转到「任务解析」自动拆单";
    }
    return "";
  }

  function updateQuickPostContentMeta() {
    const text = String(qpContentInput?.value || "");
    if (qpCharCount) qpCharCount.textContent = `${text.length} 字`;
    const checkOn = qpTopicClosureToggle ? qpTopicClosureToggle.checked : true;
    const validation = checkOn ? validateQuickPostTopicClosure(text) : { ok: true, message: "" };
    if (qpTopicWarnBanner) {
      if (!validation.ok) {
        qpTopicWarnBanner.textContent = `⚠️ ${validation.message}`;
        qpTopicWarnBanner.style.display = "block";
      } else {
        qpTopicWarnBanner.textContent = "";
        qpTopicWarnBanner.style.display = "none";
      }
    }
    if (qpDispatchHintBanner) {
      const hintMsg = isMainTabHidden("parser") ? "" : detectQuickPostDispatchHint(text);
      if (hintMsg) {
        if (qpDispatchHintText) qpDispatchHintText.textContent = hintMsg;
        qpDispatchHintBanner.style.display = "flex";
      } else {
        qpDispatchHintBanner.style.display = "none";
      }
    }
  }

  function notifyQuickPostContentChanged({ saveDraft = true } = {}) {
    autoResizeQuickPostInput();
    updateQuickPostHighlight();
    applyAutomaticQuickPostComfyMode();
    updateQuickPostExtractedTopics();
    updateQuickPostContentMeta();
    if (saveDraft) saveQuickPostDraftDebounced();
  }

  function parseQuickPostLeadingAccountPrefix(rawText) {
    const source = String(rawText || "");
    if (!source.trim()) return null;
    const activeAccounts = getActiveOfficialAccounts();
    const activeMap = new Map(activeAccounts.map((a) => [a.toLowerCase(), a]));
    const escRe = (s) => String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tryMatch = (candidate, resolvedAcct) => {
      const esc = escRe(candidate);
      const patterns = [
        new RegExp(`^\\s*@\\s*${esc}\\s*[:：]\\s*`, "i"),
        new RegExp(`^\\s*${esc}\\s*[:：]\\s*`, "i"),
        new RegExp(`^\\s*@\\s*${esc}(?=\\s+)\\s*`, "i"),
        new RegExp(`^\\s*${esc}(?=\\s+)\\s*`, "i"),
      ];
      for (const re of patterns) {
        const m = source.match(re);
        if (m) {
          return { account: resolvedAcct, content: source.slice(m[0].length).replace(/^\s+/, "") };
        }
      }
      return null;
    };

    const aliasPairs = [
      ["新浪军事（军事）", "新浪军事"],
      ["新浪军事(军事)", "新浪军事"],
      ...Object.entries(typeof DEFAULT_ALIASES !== "undefined" && DEFAULT_ALIASES ? DEFAULT_ALIASES : {}),
    ];
    for (const [alias, target] of aliasPairs) {
      const resolved = activeMap.get(String(target || "").toLowerCase());
      if (!resolved) continue;
      const hit = tryMatch(alias, resolved);
      if (hit) return hit;
    }

    const sortedNames = activeAccounts.slice().sort((a, b) => b.length - a.length);
    for (const name of sortedNames) {
      const hit = tryMatch(name, name);
      if (hit) return hit;
    }
    return null;
  }

  function applyPastedTextToQuickPost(rawText, { replace = false } = {}) {
    if (!qpContentInput) return false;
    const text = String(rawText || "").trim();
    if (!text) return false;
    const parsed = parseQuickPostLeadingAccountPrefix(text);
    let nextBody = text;
    if (parsed) {
      qpSelectedAccounts.add(parsed.account);
      nextBody = parsed.content;
      renderQuickPostAccounts();
      renderQuickPostPresets();
      appendLog(`已自动识别并勾选账号 [${parsed.account}]`, "info");
    }
    if (replace || !String(qpContentInput.value || "").trim()) {
      qpContentInput.value = nextBody;
    } else {
      qpContentInput.value = `${qpContentInput.value}\n${nextBody}`;
    }
    notifyQuickPostContentChanged();
    return true;
  }

  async function tryImportWeiboCopyBridgeImagesToParser(pastedText) {
    const cleanText = String(pastedText || "").trim();
    if (!cleanText) return 0;
    const remain = Math.max(0, MAX_WEIBO_IMAGES - parserSharedImages.length);
    if (remain <= 0) return 0;
    const dedupeKey = `parser::${cleanText.slice(0, 120)}`;
    const now = Date.now();
    if (lastQpBridgeImport.key === dedupeKey && now - lastQpBridgeImport.at < 2500) return 0;
    lastQpBridgeImport = { key: dedupeKey, at: now };

    const gen = parserImageGen;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "MATCH_WEIBO_COPY_BRIDGE",
        pastedText: cleanText,
      });
      if (gen !== parserImageGen) return 0;
      if (!resp || !resp.matched || !resp.ok) return 0;
      const incoming = Array.isArray(resp.images) ? resp.images : [];
      if (!incoming.length) return 0;
      const space = Math.max(0, MAX_WEIBO_IMAGES - parserSharedImages.length);
      const toAdd = incoming.slice(0, space);
      const addedUrls = [];
      for (const item of toAdd) {
        if (!item?.url) continue;
        if (item.dataUrl) setPreviewImageCache(item.url, item.dataUrl);
        localImageMetaCache.set(item.url, { filename: item.filename || "weibo.jpg", mime: item.mime || "image/jpeg" });
        parserSharedImages.push({
          url: item.url,
          filename: item.filename || "weibo.jpg",
          mime: item.mime || "image/jpeg",
        });
        addedUrls.push(item.url);
      }
      if (addedUrls.length > 0) {
        if (parsedTaskGroups.length > 0) {
          parsedTaskGroups.forEach((t) => {
            t.imgUrls = sanitizeImgUrlsList([...(Array.isArray(t.imgUrls) ? t.imgUrls : []), ...addedUrls]);
          });
        }
        renderParserSharedImages();
        renderParsedTasksPreview();
        saveParsedTasksDraft();
        appendLog(`🖼️ 已自动同步微博「完整」复制的 ${addedUrls.length} 张原图到任务解析`, "success");
      }
      return addedUrls.length;
    } catch (_) {
      return 0;
    }
  }

  btnQpSendToParser?.addEventListener("click", async () => {
    const rawText = String(qpContentInput?.value || "").trim();
    if (!rawText) return;
    const carryImages = sanitizeParsedSharedImagesForStorage(qpImages);
    if (taskParserInput) {
      taskParserInput.value = rawText;
      taskParserInput.style.display = "block";
    }
    if (btnToggleParserInput) btnToggleParserInput.textContent = "收起原文";
    if (carryImages.length > 0) {
      const existingSet = new Set(parserSharedImages.map((it) => it.url));
      for (const item of carryImages) {
        if (parserSharedImages.length >= MAX_WEIBO_IMAGES) break;
        if (!existingSet.has(item.url)) {
          parserSharedImages.push(item);
          existingSet.add(item.url);
        }
      }
      renderParserSharedImages();
    }
    clearQuickPostComposer({ clearAccounts: false });
    switchTab("parser");
    await runParseTasksPreview();
    appendLog("已将内容与配图转入「任务解析」并完成自动预览", "info");
  });

  async function tryImportWeiboCopyBridgeImages(pastedText) {
    const cleanText = String(pastedText || "").trim();
    if (!cleanText) return 0;
    const remain = Math.max(0, MAX_WEIBO_IMAGES - qpImages.length);
    if (remain <= 0) return 0;
    const dedupeKey = cleanText.slice(0, 120);
    const now = Date.now();
    if (lastQpBridgeImport.key === dedupeKey && now - lastQpBridgeImport.at < 2500) {
      return 0;
    }
    lastQpBridgeImport = { key: dedupeKey, at: now };

    const gen = qpImageGen;
    const prevHint = qpImagesHint ? qpImagesHint.textContent : "";
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "MATCH_WEIBO_COPY_BRIDGE",
        pastedText: cleanText,
      });
      if (gen !== qpImageGen) return 0;
      if (!resp || !resp.matched) return 0;
      if (!resp.ok) {
        if (resp.error) appendLog(resp.error, "warn");
        return 0;
      }
      const incoming = Array.isArray(resp.images) ? resp.images : [];
      if (!incoming.length) return 0;
      if (qpImagesHint) qpImagesHint.textContent = `⏳ 正在载入 ${incoming.length} 张微博原图...`;
      const space = Math.max(0, MAX_WEIBO_IMAGES - qpImages.length);
      const toAdd = incoming.slice(0, space);
      for (const item of toAdd) {
        if (!item?.url) continue;
        if (item.dataUrl) setPreviewImageCache(item.url, item.dataUrl);
        localImageMetaCache.set(item.url, { filename: item.filename || "weibo.jpg", mime: item.mime || "image/jpeg" });
        qpImages.push({
          url: item.url,
          filename: item.filename || "weibo.jpg",
          mime: item.mime || "image/jpeg",
        });
      }
      if (toAdd.length > 0) {
        renderQuickPostImages();
        saveQuickPostDraftNow();
        appendLog(`🖼️ 已自动同步微博「完整」复制的 ${toAdd.length} 张原图`, "success");
      }
      return toAdd.length;
    } catch (_) {
      if (qpImagesHint && qpImages.length === 0 && prevHint) qpImagesHint.textContent = prevHint;
      return 0;
    }
  }

  async function pasteClipboardToQuickPost() {
    let pastedText = "";
    const pastedFiles = [];

    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.read === "function") {
      try {
        const clipItems = await navigator.clipboard.read();
        let imgIdx = 0;
        for (const item of clipItems || []) {
          const types = Array.isArray(item?.types) ? item.types : [];
          const imgType = types.find((t) => /^image\//i.test(t));
          if (imgType) {
            try {
              const blob = await item.getType(imgType);
              if (blob && blob.size > 0) {
                const ext = (imgType.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "") || "png";
                const file = typeof File === "function"
                  ? new File([blob], `clipboard_${Date.now()}_${++imgIdx}.${ext}`, { type: imgType })
                  : blob;
                pastedFiles.push(file);
              }
            } catch (_) {}
          }
          if (!pastedText && types.includes("text/plain")) {
            try {
              const textBlob = await item.getType("text/plain");
              const txt = textBlob && typeof textBlob.text === "function" ? await textBlob.text() : "";
              if (txt && txt.trim()) pastedText = txt;
            } catch (_) {}
          }
        }
      } catch (_) {}
    }

    if (!pastedText && typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.readText === "function") {
      try {
        pastedText = await navigator.clipboard.readText();
      } catch (_) {}
    }

    if (!pastedText && !pastedFiles.length && qpContentInput && typeof document !== "undefined" && typeof document.execCommand === "function") {
      try {
        qpContentInput.focus?.();
        document.execCommand("paste");
        pastedText = String(qpContentInput.value || "");
      } catch (_) {}
    }

    let didAnything = false;
    let bridgeAddedCount = 0;
    if (pastedFiles.length > 0) {
      const added = await addQuickPostImages(pastedFiles);
      if (added.length > 0) didAnything = true;
    }
    if (pastedText && pastedText.trim()) {
      const ok = applyPastedTextToQuickPost(pastedText, { replace: !String(qpContentInput?.value || "").trim() });
      if (ok) didAnything = true;
      if (pastedFiles.length === 0) {
        bridgeAddedCount = await tryImportWeiboCopyBridgeImages(pastedText);
      }
    }

    if (didAnything) {
      if (btnQpPasteClipboard) {
        const orig = btnQpPasteClipboard.textContent;
        btnQpPasteClipboard.textContent = "✅ 已粘贴";
        setTimeout(() => {
          if (btnQpPasteClipboard) btnQpPasteClipboard.textContent = orig || "一键粘贴";
        }, 1200);
      }
      const parts = [];
      if (pastedText.trim()) parts.push(`文字 (${pastedText.trim().length}字)`);
      const totalImgs = pastedFiles.length + bridgeAddedCount;
      if (totalImgs > 0) parts.push(`${totalImgs} 张图片`);
      appendLog(`📋 已一键粘贴：${parts.join(" + ")}`, "success");
    } else {
      appendLog("剪贴板中暂无可粘贴的文字或图片（若被浏览器限制，请直接在框内按 Ctrl+V）", "warn");
    }
  }

  function getFilteredQuickPostAccounts() {
    const all = getActiveOfficialAccounts();
    const q = String(qpAccountSearch?.value || "").trim().toLowerCase();
    if (!q) return all;
    return all.filter((name) => name.toLowerCase().includes(q));
  }

  function updateQuickPostSelectedBadge() {
    const activeSet = new Set(getActiveOfficialAccounts());
    for (const acct of Array.from(qpSelectedAccounts)) {
      if (!activeSet.has(acct)) qpSelectedAccounts.delete(acct);
    }
    if (qpSelectedCountBadge) {
      qpSelectedCountBadge.textContent = `已选 ${qpSelectedAccounts.size} 个`;
    }
  }

  function saveQuickPostDraftNow() {
    const draft = {
      accounts: Array.from(qpSelectedAccounts),
      content: String(qpContentInput?.value || ""),
      repostUrl: String(qpRepostUrl?.value || "").trim(),
      commentOriginal: Boolean(qpCommentOriginal?.checked),
      imgUrls: sanitizeParsedSharedImagesForStorage(qpImages),
      updatedAt: Date.now(),
    };
    const hasAnything = draft.accounts.length > 0 || draft.content.trim() || draft.repostUrl || draft.imgUrls.length > 0;
    chrome.storage.local.set({ quickPostDraft: hasAnything ? draft : null }).catch?.(() => {});
    if (qpDraftHint) {
      qpDraftHint.textContent = hasAnything ? "草稿已自动保存" : "草稿自动本地保存";
    }
  }
  const saveQuickPostDraftDebounced = debounceInBrowser(saveQuickPostDraftNow, 220);

  function renderQuickPostAccounts() {
    updateQuickPostSelectedBadge();
    if (!qpAccountGrid) return;
    const list = getFilteredQuickPostAccounts();
    qpAccountGrid.innerHTML = "";
    if (!list.length) {
      qpAccountGrid.innerHTML = `<div class="empty-placeholder" style="width:100%;padding:8px 0;">未找到匹配的启用账号（可在设置页管理账号）</div>`;
      return;
    }
    list.forEach((acct) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const isSelected = qpSelectedAccounts.has(acct);
      btn.className = `qp-acct-chip${isSelected ? " is-selected" : ""}`;
      btn.dataset.acct = acct;
      btn.textContent = acct;
      btn.addEventListener("click", () => {
        if (qpSelectedAccounts.has(acct)) qpSelectedAccounts.delete(acct);
        else qpSelectedAccounts.add(acct);
        renderQuickPostAccounts();
        renderQuickPostPresets();
        saveQuickPostDraftDebounced();
      });
      qpAccountGrid.appendChild(btn);
    });
  }

  const QUICK_POST_LEAD_ACCOUNT = "新浪热点";

  function prioritizeQuickPostAccounts(accounts) {
    const list = Array.from(accounts || []).map((a) => String(a || "").trim()).filter(Boolean);
    const lead = [];
    const rest = [];
    const seen = new Set();
    for (const acct of list) {
      if (seen.has(acct)) continue;
      seen.add(acct);
      if (acct === QUICK_POST_LEAD_ACCOUNT) lead.push(acct);
      else rest.push(acct);
    }
    return [...lead, ...rest];
  }

  function renderAutoRelayControls() {
    if (!qpAutoRelayPreset && !qpAutoRelayEnabled && !qpAutoRelayMode) return;
    const activeSet = new Set(getActiveOfficialAccounts());
    const validPresets = (Array.isArray(qpAccountPresets) ? qpAccountPresets : [])
      .filter((p) => p && p.name && Array.isArray(p.accounts))
      .map((p) => {
        const accts = p.accounts.filter((a) => a && a !== QUICK_POST_LEAD_ACCOUNT && activeSet.has(a));
        return { id: String(p.id || p.name), name: String(p.name), count: accts.length };
      })
      .filter((p) => p.count > 0);

    if (qpAutoRelayPreset) {
      qpAutoRelayPreset.innerHTML = "";
      if (validPresets.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "请先点「＋分组」建组";
        qpAutoRelayPreset.appendChild(opt);
        qpAutoRelayPreset.disabled = true;
      } else {
        qpAutoRelayPreset.disabled = false;
        validPresets.forEach((p) => {
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = `${p.name} (${p.count}号)`;
          qpAutoRelayPreset.appendChild(opt);
        });
        const matched = validPresets.find((p) => p.id === qpAutoRelayConfig.presetId || p.name === qpAutoRelayConfig.presetId);
        qpAutoRelayConfig.presetId = matched ? matched.id : validPresets[0].id;
        qpAutoRelayPreset.value = qpAutoRelayConfig.presetId;
      }
    }
    if (qpAutoRelayEnabled) {
      qpAutoRelayEnabled.checked = Boolean(qpAutoRelayConfig.enabled && validPresets.length > 0);
      qpAutoRelayEnabled.disabled = validPresets.length === 0;
    }
    if (qpAutoRelayMode) {
      qpAutoRelayMode.value = ["countdown", "instant", "manual"].includes(qpAutoRelayConfig.mode) ? qpAutoRelayConfig.mode : "countdown";
    }
    const safeDelay = Number.isFinite(Number(qpAutoRelayConfig.delaySec))
      ? Math.max(3, Math.min(60, Math.round(Number(qpAutoRelayConfig.delaySec))))
      : 8;
    if (qpAutoRelayDelaySec) qpAutoRelayDelaySec.value = String(safeDelay);
    if (qpAutoRelayDelayWrap) {
      qpAutoRelayDelayWrap.style.display = qpAutoRelayConfig.mode === "countdown" ? "inline-flex" : "none";
    }
    const twEnabled = Boolean(qpAutoRelayConfig.timeWindowEnabled);
    if (qpAutoRelayTimeWindowEnabled) qpAutoRelayTimeWindowEnabled.checked = twEnabled;
    if (qpAutoRelayStartTime) {
      qpAutoRelayStartTime.value = qpAutoRelayConfig.startTime || "08:00";
      qpAutoRelayStartTime.style.opacity = twEnabled ? "1" : "0.55";
    }
    if (qpAutoRelayEndTime) {
      qpAutoRelayEndTime.value = qpAutoRelayConfig.endTime || "23:00";
      qpAutoRelayEndTime.style.opacity = twEnabled ? "1" : "0.55";
    }
    updateAutoRelaySummaryText(validPresets);
  }

  function updateAutoRelaySummaryText(validPresetsList = null) {
    if (!qpAutoRelaySummary) return;
    const presetOpt = qpAutoRelayPreset?.selectedOptions?.[0]?.textContent?.trim() || "";
    const presetLabel = presetOpt || (
      Array.isArray(validPresetsList) && validPresetsList.length > 0
        ? `${validPresetsList[0].name} (${validPresetsList[0].count}号)`
        : "未建分组"
    );
    const delaySec = Number.isFinite(Number(qpAutoRelayConfig.delaySec))
      ? Math.max(3, Math.min(60, Math.round(Number(qpAutoRelayConfig.delaySec))))
      : 8;
    const modeLabel = qpAutoRelayConfig.mode === "instant"
      ? "0秒直发"
      : qpAutoRelayConfig.mode === "manual"
        ? "手动确认"
        : `${delaySec}秒倒计时`;
    const parts = [presetLabel, modeLabel];
    if (qpAutoRelayConfig.timeWindowEnabled) {
      parts.push(`${qpAutoRelayConfig.startTime || "08:00"}~${qpAutoRelayConfig.endTime || "23:00"}`);
    }
    qpAutoRelaySummary.textContent = parts.join(" · ");
  }

  let qpAutoRelayDrawerOpen = false;
  function toggleQpAutoRelayDrawer() {
    qpAutoRelayDrawerOpen = !qpAutoRelayDrawerOpen;
    if (qpAutoRelayDrawer) {
      qpAutoRelayDrawer.style.display = qpAutoRelayDrawerOpen ? "flex" : "none";
    }
    if (btnToggleQpAutoRelayDrawer) {
      btnToggleQpAutoRelayDrawer.textContent = qpAutoRelayDrawerOpen ? "收起 ▴" : "设置 ▾";
    }
  }
  btnToggleQpAutoRelayDrawer?.addEventListener("click", toggleQpAutoRelayDrawer);
  qpAutoRelaySummary?.addEventListener("click", toggleQpAutoRelayDrawer);

  function saveAutoRelayConfigNow() {
    const rawDelay = Number(qpAutoRelayDelaySec?.value);
    const delaySec = Number.isFinite(rawDelay) ? Math.max(3, Math.min(60, Math.round(rawDelay))) : 8;
    if (qpAutoRelayDelaySec) qpAutoRelayDelaySec.value = String(delaySec);
    const mode = String(qpAutoRelayMode?.value || "countdown");
    const timeWindowEnabled = Boolean(qpAutoRelayTimeWindowEnabled?.checked);
    const startTime = String(qpAutoRelayStartTime?.value || qpAutoRelayConfig.startTime || "08:00").trim() || "08:00";
    const endTime = String(qpAutoRelayEndTime?.value || qpAutoRelayConfig.endTime || "23:00").trim() || "23:00";
    qpAutoRelayConfig = {
      enabled: Boolean(qpAutoRelayEnabled?.checked),
      sourceAccount: QUICK_POST_LEAD_ACCOUNT,
      presetId: String(qpAutoRelayPreset?.value || qpAutoRelayConfig.presetId || "").trim(),
      mode,
      delaySec,
      timeWindowEnabled,
      startTime,
      endTime,
    };
    if (qpAutoRelayDelayWrap) {
      qpAutoRelayDelayWrap.style.display = mode === "countdown" ? "inline-flex" : "none";
    }
    if (qpAutoRelayStartTime) qpAutoRelayStartTime.style.opacity = timeWindowEnabled ? "1" : "0.55";
    if (qpAutoRelayEndTime) qpAutoRelayEndTime.style.opacity = timeWindowEnabled ? "1" : "0.55";
    updateAutoRelaySummaryText();
    chrome.storage.local.set({ autoRelayConfig: qpAutoRelayConfig }).catch?.(() => {});
    const modeDesc = mode === "instant" ? "0秒立即散列" : mode === "manual" ? "手动确认" : `${delaySec}秒倒计时`;
    const twDesc = timeWindowEnabled ? `，生效时段 ${startTime}~${endTime}` : "";
    appendLog(
      qpAutoRelayConfig.enabled
        ? `已保存「新浪热点自动散列」（模式: ${modeDesc}${twDesc}）`
        : `已关闭「新浪热点自动散列」（已保存设置: ${modeDesc}${twDesc}）`,
      "info"
    );
  }

  qpAutoRelayEnabled?.addEventListener("change", saveAutoRelayConfigNow);
  qpAutoRelayPreset?.addEventListener("change", saveAutoRelayConfigNow);
  qpAutoRelayMode?.addEventListener("change", saveAutoRelayConfigNow);
  qpAutoRelayDelaySec?.addEventListener("change", saveAutoRelayConfigNow);
  qpAutoRelayTimeWindowEnabled?.addEventListener("change", saveAutoRelayConfigNow);
  qpAutoRelayStartTime?.addEventListener("change", saveAutoRelayConfigNow);
  qpAutoRelayEndTime?.addEventListener("change", saveAutoRelayConfigNow);

  function renderQuickPostPresets() {
    if (!qpPresetsBar) {
      renderAutoRelayControls();
      return;
    }
    if (!Array.isArray(qpAccountPresets) || qpAccountPresets.length === 0) {
      qpPresetsBar.style.display = "none";
      qpPresetsBar.innerHTML = "";
      renderAutoRelayControls();
      return;
    }
    qpPresetsBar.style.display = "flex";
    qpPresetsBar.innerHTML = "";
    const activeSet = new Set(getActiveOfficialAccounts());
    qpAccountPresets.forEach((preset) => {
      if (!preset || !preset.name) return;
      const validAccts = prioritizeQuickPostAccounts(
        (Array.isArray(preset.accounts) ? preset.accounts : []).filter((a) => activeSet.has(a))
      );
      const isExactMatch = validAccts.length > 0 && validAccts.length === qpSelectedAccounts.size && validAccts.every((a) => qpSelectedAccounts.has(a));
      const chip = document.createElement("span");
      chip.className = `qp-preset-chip${isExactMatch ? " is-active" : ""}`;
      chip.dataset.presetId = preset.id || preset.name;
      chip.title = `点击一键选中分组：${validAccts.join("、") || "无可用账号"}`;

      const label = document.createElement("span");
      label.textContent = `${preset.name} (${validAccts.length})`;
      chip.appendChild(label);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "qp-preset-del";
      delBtn.textContent = "✕";
      delBtn.title = `删除分组「${preset.name}」`;
      delBtn.addEventListener("click", (e) => {
        e?.stopPropagation?.();
        qpAccountPresets = qpAccountPresets.filter((p) => p !== preset);
        chrome.storage.local.set({ quickPostAccountPresets: qpAccountPresets }).catch?.(() => {});
        renderQuickPostPresets();
        appendLog(`已删除快捷账号分组「${preset.name}」`, "info");
      });
      chip.appendChild(delBtn);

      chip.addEventListener("click", () => {
        if (isExactMatch) {
          qpSelectedAccounts.clear();
        } else {
          qpSelectedAccounts = new Set(validAccts);
        }
        renderQuickPostAccounts();
        renderQuickPostPresets();
        saveQuickPostDraftDebounced();
      });
      qpPresetsBar.appendChild(chip);
    });
    renderAutoRelayControls();
  }

  function renderQuickPostImages() {
    if (qpImagesHint) {
      qpImagesHint.textContent = qpImages.length > 0
        ? `已添加 ${qpImages.length}/${MAX_WEIBO_IMAGES} 张配图`
        : "支持多选、拖拽或 Ctrl+V 粘贴（最多 9 张）";
    }
    if (btnQpClearImages) {
      btnQpClearImages.style.display = qpImages.length > 0 ? "inline-flex" : "none";
    }
    if (!qpThumbsList) return;
    if (!qpImages.length) {
      qpThumbsList.style.display = "none";
      qpThumbsList.innerHTML = "";
      return;
    }
    qpThumbsList.style.display = "flex";
    qpThumbsList.innerHTML = qpImages.map((item, idx) => {
      const needsFetch = isLocalImgUrl(item.url) && !previewImageCache.has(item.url);
      const srcAttr = needsFetch ? "" : `src="${escapeHtml(getPreviewImageSrc(item.url))}" `;
      return `
        <div class="hs-thumb-card" title="${escapeHtml(item.filename || `配图 ${idx + 1}`)}（点击放大预览）">
          <img ${srcAttr}class="task-thumb-img" data-img-index="${idx}" data-raw-url="${escapeHtml(item.url)}" data-needs-fetch="${needsFetch ? "1" : "0"}" alt="${escapeHtml(item.filename || `配图 ${idx + 1}`)}">
          <span class="parsed-thumb-order">${idx + 1}</span>
          <button type="button" class="hs-thumb-remove btn-del-qp-img" data-img-url="${escapeHtml(item.url)}" title="移除此配图">✕</button>
        </div>
      `;
    }).join("");
    const urls = qpImages.map((it) => it.url).filter(Boolean);
    bindThumbImages(qpThumbsList, urls, "");
    qpThumbsList.querySelectorAll(".btn-del-qp-img").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e?.stopPropagation?.();
        const url = btn.dataset?.imgUrl || "";
        if (!url) return;
        qpImages = qpImages.filter((it) => it.url !== url);
        renderQuickPostImages();
        saveQuickPostDraftDebounced();
      });
    });
  }

  async function addQuickPostImages(files) {
    const imageFiles = Array.from(files || []).filter(isSupportedUploadImageFile);
    if (!imageFiles.length) return [];
    const remain = Math.max(0, MAX_WEIBO_IMAGES - qpImages.length);
    if (remain <= 0) {
      appendLog(`单条微博最多支持 ${MAX_WEIBO_IMAGES} 张配图，已达上限`, "warn");
      return [];
    }
    const toProcess = imageFiles.slice(0, remain);
    if (imageFiles.length > remain) {
      appendLog(`单条微博最多 ${MAX_WEIBO_IMAGES} 张配图，已截取前 ${remain} 张`, "warn");
    }
    const gen = qpImageGen;
    if (qpImagesHint) qpImagesHint.textContent = "⏳ 正在处理配图...";
    try {
      const saved = await saveLocalImageAssets(toProcess);
      if (gen !== qpImageGen) return [];
      if (!saved.length) return [];
      qpImages.push(...saved);
      renderQuickPostImages();
      saveQuickPostDraftNow();
      appendLog(`🖼️ 快捷发博已添加 ${saved.length} 张配图`, "success");
      return saved;
    } catch (err) {
      renderQuickPostImages();
      appendLog(`添加配图失败: ${err?.message || err}`, "error");
      return [];
    }
  }

  function applyQuickPostData(stored = {}) {
    quickPostLoaded = true;
    if (qpTopicClosureToggle) {
      qpTopicClosureToggle.checked = stored.quickPostTopicClosure !== false;
    }
    if (Array.isArray(stored.quickPostAccountPresets)) {
      qpAccountPresets = stored.quickPostAccountPresets.filter((p) => p && p.name && Array.isArray(p.accounts));
    }
    if (stored.autoRelayConfig && typeof stored.autoRelayConfig === "object") {
      qpAutoRelayConfig = { ...qpAutoRelayConfig, ...stored.autoRelayConfig };
    }
    const draft = stored.quickPostDraft;
    if (draft && typeof draft === "object") {
      qpSelectedAccounts = new Set(Array.isArray(draft.accounts) ? draft.accounts.map((a) => String(a || "").trim()).filter(Boolean) : []);
      if (qpContentInput && typeof draft.content === "string") qpContentInput.value = draft.content;
      if (qpRepostUrl && typeof draft.repostUrl === "string") qpRepostUrl.value = draft.repostUrl;
      if (qpCommentOriginal) qpCommentOriginal.checked = Boolean(draft.commentOriginal);
      qpImages = sanitizeParsedSharedImagesForStorage(draft.imgUrls);
    }
    renderQuickPostAccounts();
    renderQuickPostPresets();
    renderQuickPostImages();
    syncQuickPostRepostVisibility(Boolean(String(qpRepostUrl?.value || "").trim()));
    notifyQuickPostContentChanged({ saveDraft: false });
    syncQuickPostDryRunButtons();
  }

  function ensureQuickPostLoaded() {
    if (quickPostLoaded) return Promise.resolve();
    if (!quickPostLoadPromise) {
      quickPostLoadPromise = new Promise((resolve) => {
        chrome.storage.local.get(["quickPostDraft", "quickPostAccountPresets", "quickPostTopicClosure", "autoRelayConfig"], (res) => {
          applyQuickPostData(res || {});
          resolve();
        });
      });
    }
    return quickPostLoadPromise;
  }

  function clearQuickPostComposer({ clearAccounts = false } = {}) {
    qpImageGen += 1;
    qpTopicStateMap = {};
    qpComfyManualOverride = null;
    if (clearAccounts) qpSelectedAccounts.clear();
    if (qpContentInput) qpContentInput.value = "";
    if (qpRepostUrl) qpRepostUrl.value = "";
    if (qpCommentOriginal) qpCommentOriginal.checked = false;
    syncQuickPostRepostVisibility(false);
    qpImages = [];
    if (qpScheduleBox) qpScheduleBox.style.display = "none";
    renderQuickPostAccounts();
    renderQuickPostPresets();
    renderQuickPostImages();
    notifyQuickPostContentChanged({ saveDraft: false });
    saveQuickPostDraftNow();
  }

  function buildQuickPostTasks({ scatterPublish = false } = {}) {
    updateQuickPostSelectedBadge();
    const accounts = prioritizeQuickPostAccounts(qpSelectedAccounts);
    if (accounts.length === 0) {
      appendLog("请先勾选至少 1 个发布账号！", "error");
      return null;
    }
    const repostUrl = String(qpRepostUrl?.value || "").trim();
    if (repostUrl && !/^https?:\/\/(?:[\w-]+\.)?(?:weibo\.com|weibo\.cn|t\.cn)\/\S+$/i.test(repostUrl)) {
      appendLog("转发链接格式无效，请输入有效的微博链接（weibo.com / m.weibo.cn / t.cn）", "error");
      return null;
    }
    let content = String(qpContentInput?.value || "").trim();
    if (!content) {
      if (repostUrl) {
        content = "转发微博";
      } else {
        appendLog("请输入发博文案或填写转发微博链接！", "error");
        return null;
      }
    }
    const checkOn = qpTopicClosureToggle ? qpTopicClosureToggle.checked : true;
    const topicCheck = checkOn ? validateQuickPostTopicClosure(content) : { ok: true, hardBlock: false, message: "" };
    if (!topicCheck.ok) {
      if (topicCheck.hardBlock) {
        appendLog(topicCheck.message, "error");
        return null;
      }
      if (typeof confirm === "function" && !confirm(`${topicCheck.message}\n\n确认仍要继续发布吗？`)) {
        return null;
      }
    }
    const commentOriginal = Boolean(repostUrl && qpCommentOriginal?.checked);
    const imgUrls = sanitizeImgUrlsList(qpImages.map((it) => it.url));
    const isDryRun = Boolean(dryRunToggle?.checked);
    const nowTs = Date.now();
    const soloLeadHotspot = accounts.length > 1 && accounts[0] === QUICK_POST_LEAD_ACCOUNT;
    return accounts.map((acct, idx) => ({
      id: `qp_${nowTs}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
      row: idx + 1,
      account: acct,
      content,
      targetCell: "-",
      docId: "quick_post",
      docName: "快捷发博",
      docUrl: "",
      targetSheetId: "",
      poll: null,
      repostUrl,
      commentOriginal,
      scatterPublish: Boolean(scatterPublish),
      publishFirstSolo: Boolean(soloLeadHotspot && idx === 0 && acct === QUICK_POST_LEAD_ACCOUNT),
      imgUrls,
      dryRun: isDryRun,
    }));
  }

  async function executeQuickPost(scatterPublish = false) {
    const tasks = buildQuickPostTasks({ scatterPublish });
    if (!tasks || tasks.length === 0) return;

    const isDryRun = Boolean(dryRunToggle?.checked);
    const allowDupOnce = Boolean(qpAllowDuplicateOnceToggle?.checked);
    const allowDuplicateBypass = Boolean(allowDuplicateBypassToggle?.checked || allowDupOnce);
    if (allowDupOnce && qpAllowDuplicateOnceToggle) {
      qpAllowDuplicateOnceToggle.checked = false;
    }

    const activeBtn = scatterPublish ? btnQpScatterSend : btnQpSendNow;
    if (activeBtn) activeBtn.disabled = true;
    const submittedContent = String(tasks[0].content || "").trim();
    const submittedRepost = String(tasks[0].repostUrl || "").trim();
    const modeLabel = scatterPublish ? "散列发布" : (tasks[0].repostUrl ? "快捷转发" : "快捷发博");
    appendLog(`🚀 开始${modeLabel}（${tasks.length} 个账号 | ${isDryRun ? "安全演练" : "真实发布"}）...`, "info");

    try {
      const resp = await chrome.runtime.sendMessage({
        action: "START_PIPELINE",
        config: {
          docs: [],
          dryRun: isDryRun,
          silentMode: silentModeToggle ? silentModeToggle.checked : true,
          allowDuplicateBypass,
          clearQuickPostOnFirstSuccess: Boolean(scatterPublish && !isDryRun),
          selectedTasks: tasks,
        },
      });
      if (resp && resp.ok) {
        const stillMatchesSubmitted =
          String(qpContentInput?.value || "").trim() === submittedContent &&
          String(qpRepostUrl?.value || "").trim() === submittedRepost;
        if (!isDryRun && stillMatchesSubmitted && (resp.queued || Number(resp.summary?.published || 0) > 0)) {
          clearQuickPostComposer({ clearAccounts: false });
        }
        if (resp.queued) {
          appendLog(`${modeLabel}已加入排队队列（第 ${resp.queuePosition || 1} 位），前序任务完成后自动发布`, "info");
        } else {
          appendLog(`${modeLabel}完成：${formatPipelineSummary(resp.summary)}`, "success");
        }
      } else {
        appendLog(`${modeLabel}失败: ${resp?.error || "未知异常"}`, "error");
      }
    } catch (err) {
      appendLog(`${modeLabel}通讯异常: ${err?.message || err}`, "error");
    } finally {
      if (activeBtn) activeBtn.disabled = false;
      await refreshPipelineControls();
    }
  }

  btnQpToggleAccts?.addEventListener("click", () => {
    if (!qpAccountGrid) return;
    const nextHidden = qpAccountGrid.style.display !== "none";
    qpAccountGrid.style.display = nextHidden ? "none" : "flex";
    btnQpToggleAccts.textContent = nextHidden ? "展开" : "收起";
  });

  btnQpSelectAll?.addEventListener("click", () => {
    getFilteredQuickPostAccounts().forEach((acct) => qpSelectedAccounts.add(acct));
    renderQuickPostAccounts();
    renderQuickPostPresets();
    saveQuickPostDraftDebounced();
  });

  btnQpDeselectAll?.addEventListener("click", () => {
    qpSelectedAccounts.clear();
    renderQuickPostAccounts();
    renderQuickPostPresets();
    saveQuickPostDraftDebounced();
  });

  qpAccountSearch?.addEventListener("input", () => {
    renderQuickPostAccounts();
  });

  btnQpSavePreset?.addEventListener("click", () => {
    updateQuickPostSelectedBadge();
    const accts = prioritizeQuickPostAccounts(qpSelectedAccounts);
    if (!accts.length) {
      appendLog("请先勾选至少 1 个账号再保存分组", "warn");
      return;
    }
    const rawName = typeof prompt === "function" ? prompt("请输入常用账号分组名称（如：核心矩阵、大号组）：", `分组 ${qpAccountPresets.length + 1}`) : "";
    const name = String(rawName || "").trim();
    if (!name) return;
    const existingIdx = qpAccountPresets.findIndex((p) => p && p.name === name);
    const nextPreset = { id: `qpp_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, name, accounts: accts };
    if (existingIdx >= 0) qpAccountPresets[existingIdx] = nextPreset;
    else qpAccountPresets.push(nextPreset);
    chrome.storage.local.set({ quickPostAccountPresets: qpAccountPresets }).catch?.(() => {});
    renderQuickPostPresets();
    appendLog(`已保存快捷账号分组「${name}」（${accts.length} 个账号）`, "success");
  });

  qpContentInput?.addEventListener("input", () => {
    notifyQuickPostContentChanged();
  });
  qpContentInput?.addEventListener("scroll", () => {
    syncQuickPostHighlightLayout();
  });
  qpContentInput?.addEventListener("keydown", (e) => {
    if ((e?.ctrlKey || e?.metaKey) && e?.key === "Enter") {
      e?.preventDefault?.();
      executeQuickPost(false);
    }
  });
  qpRepostUrl?.addEventListener("input", () => {
    syncQuickPostRepostVisibility();
    saveQuickPostDraftDebounced();
  });
  btnQpToggleRepost?.addEventListener("click", () => {
    if (!qpRepostRow) return;
    const isHidden = qpRepostRow.style.display === "none";
    syncQuickPostRepostVisibility(isHidden);
    if (isHidden) qpRepostUrl?.focus?.();
  });
  qpCommentOriginal?.addEventListener("change", saveQuickPostDraftDebounced);
  qpTopicClosureToggle?.addEventListener("change", () => {
    chrome.storage.local.set({ quickPostTopicClosure: Boolean(qpTopicClosureToggle.checked) }).catch?.(() => {});
    updateQuickPostContentMeta();
  });
  qpComfyToggle?.addEventListener("change", () => {
    qpComfyManualOverride = Boolean(qpComfyToggle.checked);
    setQuickPostComfyMode(qpComfyManualOverride, { reason: "manual" });
  });
  btnQpPasteClipboard?.addEventListener("click", async () => {
    await pasteClipboardToQuickPost();
  });

  btnQpClear?.addEventListener("click", () => {
    clearQuickPostComposer({ clearAccounts: false });
    appendLog("已清空快捷发博输入内容与配图", "info");
  });

  btnQpPickImages?.addEventListener("click", () => {
    if (qpImageFileInput) {
      qpImageFileInput.value = "";
      qpImageFileInput.click?.();
    }
  });
  qpImageFileInput?.addEventListener("change", async () => {
    if (qpImageFileInput.files?.length) {
      await addQuickPostImages(qpImageFileInput.files);
      qpImageFileInput.value = "";
    }
  });
  btnQpClearImages?.addEventListener("click", () => {
    qpImageGen += 1;
    qpImages = [];
    renderQuickPostImages();
    saveQuickPostDraftNow();
  });
  if (qpImagesDropzone) {
    qpImagesDropzone.addEventListener("dragover", (e) => {
      e?.preventDefault?.();
      qpImagesDropzone.classList?.add("is-dragover");
    });
    qpImagesDropzone.addEventListener("dragleave", () => {
      qpImagesDropzone.classList?.remove("is-dragover");
    });
    qpImagesDropzone.addEventListener("drop", async (e) => {
      e?.preventDefault?.();
      qpImagesDropzone.classList?.remove("is-dragover");
      const files = e?.dataTransfer?.files;
      if (files?.length) await addQuickPostImages(files);
    });
  }

  btnQpSendNow?.addEventListener("click", () => executeQuickPost(false));
  btnQpScatterSend?.addEventListener("click", () => executeQuickPost(true));

  btnQpToggleSchedule?.addEventListener("click", () => {
    if (!qpScheduleBox) return;
    const nextOpen = qpScheduleBox.style.display === "none";
    qpScheduleBox.style.display = nextOpen ? "flex" : "none";
    if (nextOpen && qpScheduleDateTime && !qpScheduleDateTime.value) {
      qpScheduleDateTime.value = formatDateTimeLocal(new Date(Date.now() + 10 * 60 * 1000));
    }
  });

  qpScheduleBox?.querySelectorAll?.(".qp-time-chip")?.forEach?.((chip) => {
    chip.addEventListener("click", () => {
      if (!qpScheduleDateTime) return;
      const mins = Number(chip.dataset?.qpMin || 0);
      const preset = chip.dataset?.qpPreset || "";
      if (mins > 0) {
        qpScheduleDateTime.value = formatDateTimeLocal(new Date(Date.now() + mins * 60 * 1000));
      } else if (preset === "tomorrow-10") {
        const d = new Date();
        d.setDate(d.getDate() + 1);
        d.setHours(10, 0, 0, 0);
        qpScheduleDateTime.value = formatDateTimeLocal(d);
      }
    });
  });

  btnQpConfirmSchedule?.addEventListener("click", async () => {
    const scatter = Boolean(qpScheduleScatterToggle?.checked);
    const tasks = buildQuickPostTasks({ scatterPublish: scatter });
    if (!tasks || tasks.length === 0) return;

    const dtVal = String(qpScheduleDateTime?.value || "").trim();
    const fireTs = dtVal ? new Date(dtVal).getTime() : NaN;
    if (!Number.isFinite(fireTs) || fireTs <= Date.now()) {
      appendLog("请选择晚于当前时间的有效定时发布时间！", "error");
      return;
    }
    const fireTimeStr = new Date(fireTs).toLocaleString("zh-CN", { hour12: false });
    const scheduledPayload = tasks.map((t, idx) => ({
      ...t,
      id: `sched_qp_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
      fireAtTimestamp: fireTs,
      fireAtTime: fireTimeStr,
      fromSchedule: true,
    }));

    btnQpConfirmSchedule.disabled = true;
    try {
      const resp = await chrome.runtime.sendMessage({ action: "ADD_SCHEDULE_TASKS", tasks: scheduledPayload });
      if (resp && resp.ok) {
        appendLog(`⏰ 已将 ${scheduledPayload.length} 条快捷发博任务加入定时队列（${fireTimeStr}）`, "success");
        if (!dryRunToggle?.checked) {
          clearQuickPostComposer({ clearAccounts: false });
        } else if (qpScheduleBox) {
          qpScheduleBox.style.display = "none";
        }
        refreshScheduleQueue();
      } else {
        appendLog(`加入定时失败: ${resp?.error || "未知异常"}`, "error");
      }
    } catch (err) {
      appendLog(`加入定时通讯异常: ${err?.message || err}`, "error");
    } finally {
      btnQpConfirmSchedule.disabled = false;
    }
  });

});
