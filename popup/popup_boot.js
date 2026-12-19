(function () {
  try {
    var tab = localStorage.getItem("wb_last_tab");
    if (tab && tab !== "parser") {
      document.documentElement.setAttribute("data-boot-tab", tab);
    }
    var theme = localStorage.getItem("wb_theme_mode");
    if (theme === "classic" || theme === "dark") {
      document.documentElement.setAttribute("data-theme", theme);
    }
  } catch (e) {}
})();
