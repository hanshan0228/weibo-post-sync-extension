/**
 * content_scripts/weibo_copy_bridge.js
 * 1) 旁路只读桥接：点击 Weibo Toolkit「完整」按钮时缓存 bid/mid 与图片，供「快捷直发」粘贴带图。
 * 2) 一键直发按钮：在 Weibo Toolkit 工具栏「下载」后面（无下载按钮时追加在末尾）注入「直发」按钮，
 *    点击后提取完整正文与 1~9 张原图，直接覆盖写入扩展「快捷直发」草稿（保留已选账号）。
 */
(function () {
  if (window.__weiboSyncCopyBridgeInstalledV4) return;
  try { window.__weiboSyncCopyBridgeCleanup?.(); } catch (_) {}
  window.__weiboSyncCopyBridgeInstalledV4 = true;

  const DIRECT_BTN_ATTR = "data-wb-sync-direct-send";
  const DIRECT_SEP_ATTR = "data-wb-sync-direct-sep";
  const NON_POST_SLUGS = new Set([
    "u", "p", "n", "ttarticle", "tv", "friends", "fans", "profile",
    "home", "mygroups", "at", "fav", "like", "comment", "message", "settings",
  ]);
  let lastCaptureAt = 0;
  let lastCaptureBtn = null;
  let suppressNextFullCopyCapture = false;
  let directSendBusy = false;
  let toastTimer = null;

  function upgradeSinaImageUrl(rawUrl) {
    try {
      const clean = String(rawUrl || "").trim().replace(/^\/\//, "https://");
      const u = new URL(clean);
      const host = u.hostname.toLowerCase();
      if (!/(?:^|\.)sinaimg\.cn$/i.test(host)) return "";
      if (/^(?:tvax?\d*|h5|face|img)\./i.test(host)) return "";
      if (/emoticon|face|avatar|icon|vip|badge/i.test(u.pathname)) return "";
      if (!/\.(?:jpe?g|png|gif|webp)(?:$|[?#])/i.test(u.pathname)) return "";
      u.pathname = u.pathname.replace(
        /^\/(?:orj360|orj480|mw690|thumb150|thumb180|wap360|wap720|bmiddle|small|square)\//i,
        "/large/"
      );
      return u.href;
    } catch (_) {
      return "";
    }
  }

  function extractBidOrMidFromUrl(href) {
    try {
      const clean = String(href || "").trim().replace(/^\/\//, "https://");
      if (!clean) return { bid: "", mid: "" };
      const u = new URL(clean, window.location.origin);
      const path = u.pathname || "";
      let m = path.match(/^\/detail\/(\d{10,22})\/?$/);
      if (m) return { bid: "", mid: m[1], postUrl: `https://weibo.com/detail/${m[1]}` };
      m = path.match(/^\/status\/([A-Za-z0-9]{6,22})\/?$/);
      if (m) {
        return /^\d{10,22}$/.test(m[1])
          ? { bid: "", mid: m[1], postUrl: `https://weibo.com/detail/${m[1]}` }
          : { bid: m[1], mid: "", postUrl: "" };
      }
      m = path.match(/^\/(\d{5,15})\/([A-Za-z0-9]{6,20})\/?$/);
      if (m && !NON_POST_SLUGS.has(m[2].toLowerCase())) {
        return { bid: m[2], mid: "", postUrl: `https://weibo.com/${m[1]}/${m[2]}` };
      }
    } catch (_) {}
    return { bid: "", mid: "", postUrl: "" };
  }

  function findOwningCard(targetEl) {
    if (!(targetEl instanceof Element)) return null;
    const direct = targetEl.closest(
      'article, [mid], [data-mid], .card-wrap, .wb-item-wrap, [class*="Feed_body"], [class*="wbpro-feed"], [class*="detail_box"]'
    );
    if (direct) return direct;
    let cur = targetEl.parentElement;
    for (let depth = 0; depth < 14 && cur && cur !== document.body; depth++) {
      if (cur.querySelector('a[href*="/detail/"], a[href*="weibo.com/"], img[src*="sinaimg.cn"]')) {
        const textLen = String(cur.innerText || "").trim().length;
        if (textLen >= 10 && textLen < 20000) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function extractCardPayload(btnEl, card) {
    // 优先直接读取 Weibo Toolkit 写在工具栏容器上的权威 bid/mid（100% 对齐油猴脚本内部识别结果）
    const barEl = btnEl?.closest?.("[data-weibo-copy-bid], [data-weibo-copy-mid]") || btnEl?.parentElement || null;
    let bid = String(barEl?.dataset?.weiboCopyBid || "").trim();
    let mid = String(barEl?.dataset?.weiboCopyMid || "").trim();
    let postUrl = "";
    let isVideoCard = false;
    let isVoteCard = false;
    const domImageUrls = [];
    const seenImg = new Set();

    if (card instanceof Element) {
      if (!mid) {
        const attrMid = String(card.getAttribute("mid") || card.getAttribute("data-mid") || "").trim();
        if (/^\d{10,22}$/.test(attrMid)) mid = attrMid;
      }

      if (!bid || !mid || !postUrl) {
        const links = card.querySelectorAll("a[href]");
        for (const a of links) {
          const href = a.getAttribute("href") || a.href || "";
          const found = extractBidOrMidFromUrl(href);
          if (found.bid && !bid) bid = found.bid;
          if (found.mid && !mid) mid = found.mid;
          if (found.postUrl && !postUrl) postUrl = found.postUrl;
          if (bid && mid && postUrl) break;
        }
      }

      const explicitVoteEl = card.querySelector(
        'a[href*="vote.weibo.com"], [class*="card-vote"], [class*="vote-card"], [class*="VoteCard"], [class*="wbpro-vote"], [data-type="vote"], [node-type*="vote"]'
      );
      if (explicitVoteEl) {
        isVoteCard = true;
      } else {
        const voteContainers = card.querySelectorAll('[class*="vote"], [class*="Vote"], [class*="poll"], [class*="Poll"]');
        for (const vc of voteContainers) {
          const vTxt = String(vc.innerText || vc.textContent || "");
          if (/(?:单选|多选|人参与|已投票|发起投票|微博投票|距结束|已结束)/.test(vTxt)) {
            isVoteCard = true;
            break;
          }
        }
      }

      const isSearchWeiboHost = /(?:^|\.)s\.weibo\.com$/i.test(String(window.location.hostname || ""));
      const hasVideoSignal = Boolean(
        card.querySelector(
          'video, [action-type*="video"], [node-type*="video"], [data-media-type="video"], [data-type="video"], [data-video-id], [data-fid^="1034:"], [class*="wbpv"], [class*="video-player"], [class*="VideoPlayer"], [class*="card-video"], [class*="play-btn"], [class*="icon-play"], a[href*="video.weibo.com"], a[href*="/tv/show/"]'
        )
      );
      const explicitPhotoImgs = card.querySelectorAll(
        '.media-piclist li img, [node-type="feed_list_media_prev"] ul li img, [class*="woo-picture"] img, [class*="Picture_"] img, [class*="picture-box"] img, [class*="nine-grid"] img'
      );
      const hasExplicitPhotoGallery = explicitPhotoImgs.length > 0;
      const candidateImgs = isSearchWeiboHost
        ? explicitPhotoImgs
        : hasVideoSignal && !hasExplicitPhotoGallery
          ? []
          : card.querySelectorAll("img");

      for (const img of candidateImgs) {
        if (
          img.closest(
            'video, [action-type*="video"], [node-type*="video"], [data-media-type="video"], [data-type="video"], [data-video-id], [data-fid^="1034:"], a[href*="video.weibo.com"], a[href*="/tv/show/"], .m-auto-box, [class*="avatar"], [class*="Avatar"], [class*="head_"], [class*="icon"], [class*="face"], [class*="woo-avatar"], [class*="video"], [class*="Video"], [class*="wbpv"], [class*="player"], [class*="Player"], [class*="poster"], [class*="Poster"], [class*="play-btn"], [class*="icon-play"], [class*="FeedCard"], [class*="card-video"], [class*="article"], [class*="Article"], [class*="live"], [class*="Live"], [class*="vote"], [class*="Vote"], [class*="poll"], [class*="Poll"]'
          )
        ) {
          continue;
        }
        const nearWrap = img.parentElement?.parentElement || img.parentElement;
        if (
          nearWrap &&
          nearWrap !== card &&
          nearWrap.querySelector?.('video, [action-type*="video"], [class*="wbpv"], [class*="video-play"], [class*="play-btn"], [class*="icon-play"], [class*="Video_"]')
        ) {
          continue;
        }
        const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
        if (rect && rect.width > 0 && rect.height > 0 && rect.width < 42 && rect.height < 42) {
          continue;
        }
        const rawSrc = img.getAttribute("src") || img.getAttribute("data-src") || img.currentSrc || "";
        const upgraded = upgradeSinaImageUrl(rawSrc);
        if (upgraded && !seenImg.has(upgraded)) {
          seenImg.add(upgraded);
          domImageUrls.push(upgraded);
          if (domImageUrls.length >= 9) break;
        }
      }

      if (hasVideoSignal && !hasExplicitPhotoGallery) {
        domImageUrls.length = 0;
      }
      isVideoCard = Boolean(hasVideoSignal && !hasExplicitPhotoGallery);
    }

    if (!bid || !mid || !postUrl) {
      const pageFound = extractBidOrMidFromUrl(window.location.href);
      if (!bid && pageFound.bid) bid = pageFound.bid;
      if (!mid && pageFound.mid) mid = pageFound.mid;
      if (!postUrl && pageFound.postUrl) postUrl = pageFound.postUrl;
    }
    if (!postUrl && /^\d{10,22}$/.test(mid)) {
      postUrl = `https://weibo.com/detail/${mid}`;
    }

    const rawCardText = card ? String(card.innerText || "").trim() : "";
    const cardText = rawCardText
      .replace(/(?:直发\s*[|｜]\s*)?⚡快转\s*[|｜]\s*完整[\s\S]{0,80}(?:\s*[|｜]\s*直发)?/g, "")
      .slice(0, 3000)
      .trim();

    return {
      bid,
      mid,
      postUrl,
      domImageUrls,
      isVideoCard: Boolean(isVideoCard),
      isVoteCard: Boolean(isVoteCard),
      cardText,
      pageUrl: String(window.location.href || ""),
      capturedAt: Date.now(),
    };
  }

  function resolveToolkitFullCopyButton(target) {
    if (!(target instanceof Element)) return null;
    const btn = target.closest('button, a, [role="button"], span');
    if (!btn) return null;
    const txt = String(btn.textContent || "").trim();
    if (txt !== "完整") return null;
    if (btn.closest("[data-weibo-copy-bid], [data-weibo-copy-mid]")) return btn;
    const parentText = String(btn.parentElement?.textContent || "");
    if (/(?:快转|内容|链接|图片|视频|下载)/.test(parentText)) return btn;
    return null;
  }

  function handleToolkitFullCopyTrigger(e) {
    try {
      if (suppressNextFullCopyCapture) return;
      const btn = resolveToolkitFullCopyButton(e.target);
      if (!btn) return;
      const now = Date.now();
      if (btn === lastCaptureBtn && now - lastCaptureAt < 1200) return;
      lastCaptureBtn = btn;
      lastCaptureAt = now;

      const card = findOwningCard(btn);
      const payload = extractCardPayload(btn, card);
      if (!payload.bid && !payload.mid && !payload.domImageUrls.length) return;
      chrome.runtime?.sendMessage?.({
        action: "WEIBO_TOOLKIT_COPY_CAPTURE",
        payload,
      })?.catch?.(() => {});
    } catch (_) {}
  }

  function showDirectToast(message, isError = false) {
    try {
      let el = document.getElementById("wb-sync-direct-toast");
      if (!el) {
        el = document.createElement("div");
        el.id = "wb-sync-direct-toast";
        el.style.cssText = [
          "position:fixed",
          "top:72px",
          "left:50%",
          "transform:translateX(-50%)",
          "z-index:2147483647",
          "padding:8px 15px",
          "border-radius:999px",
          "color:#fff",
          "font-size:12.5px",
          "line-height:1.4",
          "box-shadow:0 6px 20px rgba(0,0,0,0.22)",
          "pointer-events:none",
          "transition:opacity .18s ease",
          "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif",
        ].join(";");
        document.body.appendChild(el);
      }
      el.style.background = isError ? "rgba(190,18,60,0.94)" : "rgba(24,24,27,0.88)";
      el.textContent = String(message || "");
      el.style.opacity = "1";
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        if (el) el.style.opacity = "0";
      }, isError ? 3000 : 2200);
    } catch (_) {}
  }

  async function readClipboardTextSilent() {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        const text = await Promise.race([
          navigator.clipboard.readText(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 400)),
        ]);
        if (typeof text === "string") return text;
      }
    } catch (_) {}

    // 兜底：扩展具备 clipboardRead 权限，尝试隐藏 textarea + execCommand('paste')
    try {
      const activeEl = document.activeElement;
      const ta = document.createElement("textarea");
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;pointer-events:none;";
      document.body.appendChild(ta);
      ta.focus({ preventScroll: true });
      const ok = document.execCommand("paste");
      const val = ok ? String(ta.value || "") : "";
      ta.remove();
      if (activeEl instanceof HTMLElement && activeEl.isConnected) {
        try { activeEl.focus({ preventScroll: true }); } catch (_) {}
      }
      if (ok) return val;
    } catch (_) {}

    return null;
  }

  function normalizeForMatch(text) {
    return String(text || "")
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/[\s\u200B-\u200D\uFEFF\u00A0]+/g, "")
      .toLowerCase();
  }

  function looksLikeSameCardText(clipText, cardText) {
    const a = normalizeForMatch(clipText);
    const b = normalizeForMatch(cardText);
    if (!a || !b) return false;
    const probe = a.slice(0, Math.min(24, a.length));
    return probe.length >= 6 && b.includes(probe);
  }

  function findSiblingFullCopyButton(barEl) {
    if (!(barEl instanceof Element)) return null;
    const btns = barEl.querySelectorAll('button, a, [role="button"], span');
    for (const el of btns) {
      if (el.hasAttribute(DIRECT_BTN_ATTR)) continue;
      if (String(el.textContent || "").trim() === "完整") return el;
    }
    return null;
  }

  async function captureFullCopyTextViaToolkit(barEl, cardText) {
    const fullBtn = findSiblingFullCopyButton(barEl);
    if (!fullBtn) return "";

    const prevClip = await readClipboardTextSilent();
    let capturedFromCopyEvent = "";
    const onCopy = (ev) => {
      try {
        const direct = ev.clipboardData?.getData?.("text/plain") || "";
        if (direct && direct.trim()) {
          capturedFromCopyEvent = direct;
          return;
        }
        const active = document.activeElement;
        if (active instanceof HTMLTextAreaElement && active.value && active.value.trim()) {
          capturedFromCopyEvent = active.value;
        }
      } catch (_) {}
    };

    document.addEventListener("copy", onCopy, true);
    try {
      suppressNextFullCopyCapture = true;
      try {
        fullBtn.click();
      } finally {
        setTimeout(() => { suppressNextFullCopyCapture = false; }, 0);
      }

      const deadline = Date.now() + 2500;
      const startAt = Date.now();
      while (Date.now() < deadline) {
        if (capturedFromCopyEvent.trim()) {
          return capturedFromCopyEvent.trim();
        }
        await new Promise((r) => setTimeout(r, 90));
        const curClip = await readClipboardTextSilent();
        if (typeof curClip === "string" && curClip.trim()) {
          if (prevClip === null) {
            if (Date.now() - startAt >= 450 && looksLikeSameCardText(curClip, cardText)) {
              return curClip.trim();
            }
          } else if (curClip !== prevClip) {
            return curClip.trim();
          } else if (Date.now() - startAt >= 650 && looksLikeSameCardText(curClip, cardText)) {
            // 用户连续对同一条微博点「直发」时剪贴板内容相同，确认匹配本卡片后直接复用
            return curClip.trim();
          }
        }
      }

      const finalClip = await readClipboardTextSilent();
      if (typeof finalClip === "string" && finalClip.trim() && (finalClip !== prevClip || looksLikeSameCardText(finalClip, cardText))) {
        return finalClip.trim();
      }
      return "";
    } finally {
      document.removeEventListener("copy", onCopy, true);
    }
  }

  async function handleDirectSendClick(directBtn, barEl) {
    if (directSendBusy) {
      showDirectToast("正在处理上一条直发，请稍候…");
      return;
    }
    directSendBusy = true;
    const origText = directBtn.textContent;
    directBtn.textContent = "直发中…";
    directBtn.style.opacity = "0.6";
    try {
      const card = findOwningCard(barEl || directBtn);
      const payload = extractCardPayload(directBtn, card);
      const copiedText = payload.isVoteCard
        ? ""
        : await captureFullCopyTextViaToolkit(barEl, payload.cardText);

      const resp = await chrome.runtime?.sendMessage?.({
        action: "SEND_WEIBO_TO_QUICK_POST",
        payload: {
          ...payload,
          copiedText,
        },
      });

      if (!resp || !resp.ok) {
        showDirectToast(`直发失败：${resp?.error || "请确认扩展已启用并重试"}`, true);
        return;
      }

      if (resp.targetTab === "parser" || resp.isVote) {
        if (resp.pollParsed) {
          const pTitle = String(resp.pollTitle || "参与投票").slice(0, 24);
          const pCount = Number(resp.pollOptionCount || 0);
          if (resp.popupOpened) {
            showDirectToast(`已直接解析投票【${pTitle}】（${pCount} 个选项）`);
          } else {
            showDirectToast(`已解析投票【${pTitle}】（${pCount} 个选项），点右上角图标即可发布`);
          }
        } else if (resp.popupOpened) {
          showDirectToast("检测到投票微博，已填入「任务解析」输入框");
        } else {
          showDirectToast("检测到投票微博，已填入插件「任务解析」，点右上角图标即可解析");
        }
        return;
      }

      const imgCount = Number(resp.imageCount || 0);
      const imgDesc = imgCount > 0 ? `含 ${imgCount} 张图` : "纯文案";
      if (resp.popupOpened) {
        showDirectToast(`已直发填入（${imgDesc}）`);
      } else {
        showDirectToast(`已填入插件「快捷直发」（${imgDesc}），点右上角图标即可发布`);
      }
    } catch (err) {
      showDirectToast(`直发异常：${err?.message || "请刷新页面后重试"}`, true);
    } finally {
      directBtn.textContent = origText || "直发";
      directBtn.style.opacity = "1";
      directSendBusy = false;
    }
  }

  function injectDirectButtonIntoBar(barEl) {
    if (!(barEl instanceof HTMLElement) || !barEl.isConnected) return;
    if (barEl.querySelector(`[${DIRECT_BTN_ATTR}="1"]`)) return;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute(DIRECT_BTN_ATTR, "1");
    btn.textContent = "直发";
    btn.title = "一键提取完整内容与配图，覆盖写入扩展「快捷直发」（保留已选账号）";
    btn.style.cssText = [
      "border:0",
      "background:transparent",
      "color:#8c8c8c",
      "padding:0 4px",
      "cursor:pointer",
      "font-size:12px",
      "line-height:16px",
      "white-space:nowrap",
      "transition:color .15s ease",
    ].join(";");

    btn.addEventListener("mouseenter", () => { btn.style.color = "#eb7350"; });
    btn.addEventListener("mouseleave", () => { btn.style.color = "#8c8c8c"; });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void handleDirectSendClick(btn, barEl);
    });

    const sep = document.createElement("span");
    sep.setAttribute(DIRECT_SEP_ATTR, "1");
    sep.textContent = "|";
    sep.style.cssText = [
      "color:#d0d0d0",
      "font-size:12px",
      "line-height:16px",
      "padding:0 2px",
      "user-select:none",
    ].join(";");

    const downloadBtn = Array.from(barEl.children || []).find(
      (el) => String(el.textContent || "").trim() === "下载"
    );
    if (downloadBtn && downloadBtn.parentNode === barEl) {
      const afterDownload = downloadBtn.nextSibling;
      barEl.insertBefore(sep, afterDownload);
      barEl.insertBefore(btn, afterDownload);
    } else {
      barEl.appendChild(sep);
      barEl.appendChild(btn);
    }
  }

  function scanAndInjectDirectButtons() {
    try {
      const bars = document.querySelectorAll(".weibo-copy-actions-bar");
      for (const bar of bars) {
        injectDirectButtonIntoBar(bar);
      }
    } catch (_) {}
  }

  let injectDebounceTimer = null;
  function scheduleInjectDirectButtons() {
    if (injectDebounceTimer) return;
    injectDebounceTimer = setTimeout(() => {
      injectDebounceTimer = null;
      if (!document.hidden) scanAndInjectDirectButtons();
    }, 120);
  }

  const barObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.addedNodes && m.addedNodes.length > 0) {
        scheduleInjectDirectButtons();
        break;
      }
    }
  });
  if (document.body) {
    barObserver.observe(document.body, { childList: true, subtree: true });
  }
  scanAndInjectDirectButtons();

  window.addEventListener("pointerdown", handleToolkitFullCopyTrigger, { capture: true, passive: true });
  window.addEventListener("click", handleToolkitFullCopyTrigger, { capture: true, passive: true });
  window.__weiboSyncCopyBridgeCleanup = () => {
    window.removeEventListener("pointerdown", handleToolkitFullCopyTrigger, { capture: true });
    window.removeEventListener("click", handleToolkitFullCopyTrigger, { capture: true });
    try { barObserver.disconnect(); } catch (_) {}
    if (injectDebounceTimer) {
      clearTimeout(injectDebounceTimer);
      injectDebounceTimer = null;
    }
    try {
      document.querySelectorAll(`[${DIRECT_BTN_ATTR}="1"], [${DIRECT_SEP_ATTR}="1"]`).forEach((n) => n.remove());
    } catch (_) {}
  };
})();
