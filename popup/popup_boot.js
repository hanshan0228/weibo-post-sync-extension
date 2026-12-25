(function () {
  try {
    var navCfg = null;
    try {
      var rawNav = localStorage.getItem("wb_nav_custom_config");
      if (rawNav) navCfg = JSON.parse(rawNav);
    } catch (_) {}

    var tab = localStorage.getItem("wb_last_tab");
    if (tab === "quickPost") tab = "parser";
    var hiddenList = Array.isArray(navCfg && navCfg.hidden) ? navCfg.hidden : [];
    var orderList = Array.isArray(navCfg && navCfg.order) && navCfg.order.length
      ? navCfg.order
      : ["sync", "schedule", "parser", "ledger", "topicPin", "hotsearch"];
    if (tab && hiddenList.indexOf(tab) !== -1) {
      var fallback = "";
      for (var i = 0; i < orderList.length; i++) {
        if (hiddenList.indexOf(orderList[i]) === -1) {
          fallback = orderList[i];
          break;
        }
      }
      if (fallback) tab = fallback;
    }
    if (tab && tab !== "parser") {
      document.documentElement.setAttribute("data-boot-tab", tab);
    }

    var idMap = {
      sync: "#tabNavSync",
      schedule: "#tabNavSchedule",
      parser: "#tabNavParser",
      ledger: "#tabNavLedger",
      topicPin: "#tabNavTopicPin",
      hotsearch: "#tabNavHotsearch",
    };
    var rules = [];
    for (var j = 0; j < hiddenList.length; j++) {
      var sel = idMap[hiddenList[j]];
      if (sel) rules.push(sel + "{display:none;}");
    }
    var subHidden = Array.isArray(navCfg && navCfg.contentSubHidden) ? navCfg.contentSubHidden : [];
    if (subHidden.length >= 1) {
      rules.push("#contentPublishModeBar{display:none;}");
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
