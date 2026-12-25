/**
 * content_scripts/weibo_copy_bridge.js
 * 纯旁路只读桥接：不修改页面 DOM、不拦截任何点击事件。
 * 当用户在微博页面点击 Weibo Toolkit 的「完整」按钮时，直接读取工具栏上的 data-weibo-copy-bid/mid
 * 与当前卡片图片，交给扩展后台缓存 5 分钟；切回插件「快捷发博」按 Ctrl+V 或点击「一键粘贴」时自动带入 1~9 张原图。
 */
(function () {
  if (window.__weiboSyncCopyBridgeInstalledV3) return;
  try { window.__weiboSyncCopyBridgeCleanup?.(); } catch (_) {}
  window.__weiboSyncCopyBridgeInstalledV3 = true;

  const NON_POST_SLUGS = new Set([
    "u", "p", "n", "ttarticle", "tv", "friends", "fans", "profile",
    "home", "mygroups", "at", "fav", "like", "comment", "message", "settings",
  ]);
  let lastCaptureAt = 0;
  let lastCaptureBtn = null;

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
      if (m) return { bid: "", mid: m[1] };
      m = path.match(/^\/status\/([A-Za-z0-9]{6,22})\/?$/);
      if (m) return /^\d{10,22}$/.test(m[1]) ? { bid: "", mid: m[1] } : { bid: m[1], mid: "" };
      m = path.match(/^\/(\d{5,15})\/([A-Za-z0-9]{6,20})\/?$/);
      if (m && !NON_POST_SLUGS.has(m[2].toLowerCase())) {
        return { bid: m[2], mid: "" };
      }
    } catch (_) {}
    return { bid: "", mid: "" };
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
    let isVideoCard = false;
    const domImageUrls = [];
    const seenImg = new Set();

    if (card instanceof Element) {
      if (!mid) {
        const attrMid = String(card.getAttribute("mid") || card.getAttribute("data-mid") || "").trim();
        if (/^\d{10,22}$/.test(attrMid)) mid = attrMid;
      }

      if (!bid || !mid) {
        const links = card.querySelectorAll("a[href]");
        for (const a of links) {
          const href = a.getAttribute("href") || a.href || "";
          const found = extractBidOrMidFromUrl(href);
          if (found.bid && !bid) bid = found.bid;
          if (found.mid && !mid) mid = found.mid;
          if (bid && mid) break;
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

    if (!bid && !mid) {
      const pageFound = extractBidOrMidFromUrl(window.location.href);
      bid = pageFound.bid;
      mid = pageFound.mid;
    }

    const rawCardText = card ? String(card.innerText || "").trim() : "";
    const cardText = rawCardText
      .replace(/⚡快转\s*[|｜]\s*完整[\s\S]{0,60}/g, "")
      .slice(0, 3000)
      .trim();

    return {
      bid,
      mid,
      domImageUrls,
      isVideoCard: Boolean(isVideoCard),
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

  window.addEventListener("pointerdown", handleToolkitFullCopyTrigger, { capture: true, passive: true });
  window.addEventListener("click", handleToolkitFullCopyTrigger, { capture: true, passive: true });
  window.__weiboSyncCopyBridgeCleanup = () => {
    window.removeEventListener("pointerdown", handleToolkitFullCopyTrigger, { capture: true });
    window.removeEventListener("click", handleToolkitFullCopyTrigger, { capture: true });
  };
})();
