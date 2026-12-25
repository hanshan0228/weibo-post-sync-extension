(function () {
  try {
    var navCfg = null;
    try {
      var rawNav = localStorage.getItem("wb_nav_custom_config");
      if (rawNav) navCfg = JSON.parse(rawNav);
    } catch (_) {}

    var defaultOrder = ["sync", "schedule", "quickPost", "parser", "ledger", "topicPin", "hotsearch"];
    var orderList = Array.isArray(navCfg && navCfg.order) && navCfg.order.length
      ? navCfg.order.slice()
      : defaultOrder.slice();
    var hiddenList = Array.isArray(navCfg && navCfg.hidden) ? navCfg.hidden.slice() : [];
    var moreList = Array.isArray(navCfg && navCfg.more) ? navCfg.more.slice() : [];
    if (orderList.indexOf("quickPost") === -1) {
      var pIdx = orderList.indexOf("parser");
      if (pIdx !== -1) orderList.splice(pIdx, 0, "quickPost");
      else orderList.push("quickPost");
      var subHidden = Array.isArray(navCfg && navCfg.contentSubHidden) ? navCfg.contentSubHidden : [];
      if (hiddenList.indexOf("parser") !== -1 && hiddenList.indexOf("quickPost") === -1) {
        hiddenList.push("quickPost");
      }
      if (subHidden.indexOf("quick") !== -1 && hiddenList.indexOf("quickPost") === -1) {
        hiddenList.push("quickPost");
      }
      if (subHidden.indexOf("parser") !== -1 && hiddenList.indexOf("parser") === -1) {
        hiddenList.push("parser");
      }
    }

    var tab = localStorage.getItem("wb_last_tab");
    if (tab && hiddenList.indexOf(tab) !== -1) {
      var fallback = "";
      for (var i = 0; i < orderList.length; i++) {
        if (hiddenList.indexOf(orderList[i]) === -1 && moreList.indexOf(orderList[i]) === -1) {
          fallback = orderList[i];
          break;
        }
      }
      if (fallback) tab = fallback;
    }
    if (tab && tab !== "quickPost") {
      document.documentElement.setAttribute("data-boot-tab", tab);
    }

    var idMap = {
      sync: "#tabNavSync",
      schedule: "#tabNavSchedule",
      quickPost: "#tabNavQuickPost",
      parser: "#tabNavParser",
      ledger: "#tabNavLedger",
      topicPin: "#tabNavTopicPin",
      hotsearch: "#tabNavHotsearch",
    };
    var rules = [];
    var hideFromBar = hiddenList.concat(moreList);
    for (var j = 0; j < hideFromBar.length; j++) {
      var sel = idMap[hideFromBar[j]];
      if (sel) rules.push(sel + "{display:none;}");
    }
    if (moreList.length > 0) {
      rules.push("#tabNavMore{display:flex;}");
    }
    if (rules.length && document.head) {
      var st = document.createElement("style");
      st.id = "wbNavBootStyle";
      st.textContent = rules.join("");
      document.head.appendChild(st);
    }

    var theme = localStorage.getItem("wb_theme_mode");
    if (theme === "classic" || theme === "dark") {
      document.documentElement.setAttribute("data-theme", theme);
    }
  } catch (e) {}
})();
