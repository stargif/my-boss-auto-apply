"use strict";

// 在页面画出来之前就定好亮暗，免得打开时闪一下。没选过就跟随系统
function applyTheme(theme) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

applyTheme(localStorage.getItem("theme"));
