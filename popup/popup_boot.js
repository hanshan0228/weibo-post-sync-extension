(function () {
  try {
    var tab = localStorage.getItem("wb_last_tab");
    if (tab && tab !== "parser") {
      document.documentElement.setAttribute("data-boot-tab", tab);
    }
  } catch (e) {}
})();
