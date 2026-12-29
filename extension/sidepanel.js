"use strict";

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

// 表单里的设置，按控件类型分组。改动后自动保存
const LIST_FIELDS = ["includeTitleKeywords", "includeDescriptionKeywords", "excludeTitleKeywords", "excludeContentKeywords", "cities", "companyBlacklist"];
const NUMBER_FIELDS = ["targetCount", "maxScanCount", "dailyLimit", "aiMinScore"];
const OPTIONAL_NUMBER_FIELDS = ["minSalaryK", "minSalaryYuan"];
const SWITCH_FIELDS = ["excludeHourly", "skipOutsourcing", "onePerCompany", "keepJobDetails", "aiScore", "aiGreeting"];
const RADIO_FIELDS = ["runMode", "salaryMode", "salaryBasis", "includeKeywordMode", "excludeKeywordMode"];
const CHECK_FIELDS = ["experience", "education", "recruiterActiveStatuses"];

const STATUS_TEXT = {
  idle: "未运行", queued: "排队中", starting: "启动中", opening: "打开岗位", deciding: "判断中", scoring: "AI 打分",
  applying: "沟通中", scrolling: "加载更多", resting: "休息中", paused: "已暂停", stopping: "停止中",
  stopped: "已停止", done: "已完成", needs_human: "需人工处理"
};
const MAX_ROWS = 50;

let settings = null;
let lastState = null;
let records = [];
let recordsVersion = "";
let startError = ""; // 没能开始的原因，留到下次点开始
let toastTimer = null;
let changeSeq = 0; // 连续改动时只认最后一次的结果，免得前一次的旧值把刚改的盖回去
let keepAlivePort = null;
const signatures = {}; // 列表内容没变就不重画，免得按钮点到一半被换掉

// 侧边栏开着时保持连接，防止浏览器回收后台、中断任务
function connectKeepAlive() {
  try {
    keepAlivePort = chrome.runtime.connect({ name: "sidepanel-keepalive" });
    keepAlivePort.onDisconnect.addListener(() => {
      keepAlivePort = null;
      setTimeout(connectKeepAlive, 1000);
    });
  } catch {
    keepAlivePort = null;
    setTimeout(connectKeepAlive, 1000);
  }
}

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(response || { ok: false, error: "无响应" });
    });
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function linkButton(text, onClick) {
  const button = el("button", "linkbtn", text);
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

function openLink(jobId) {
  const link = el("a", "", "打开");
  link.href = `https://www.zhipin.com/job_detail/${encodeURIComponent(jobId)}.html`;
  link.target = "_blank";
  link.rel = "noreferrer";
  return link;
}

function showToast(text) {
  const toast = $("#toast");
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 1500);
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = el("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const radioValue = (name) => $(`input[name="${name}"]:checked`)?.value || "";
const checkedValues = (name) => $$(`input[name="${name}"]:checked`).map((input) => input.value);
const textToList = (text) => String(text || "").split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);

function setRadio(name, value) {
  for (const input of $$(`input[name="${name}"]`)) input.checked = input.value === value;
}

// ---------------------------------------------------------------- 设置

// 正在输入的那一格不动，免得保存完把刚打的字盖掉
function setValue(id, value) {
  const input = $(`#${id}`);
  if (input !== document.activeElement) input.value = value ?? "";
}

function showSalaryUnit() {
  const isK = radioValue("salaryMode") !== "yuan";
  $("#minSalaryK").hidden = !isK;
  $("#minSalaryYuan").hidden = isK;
}

function renderSettings(next) {
  settings = next;
  setValue("accountKey", next.accountKey);
  for (const id of LIST_FIELDS) setValue(id, next[id].join(", "));
  for (const id of [...NUMBER_FIELDS, ...OPTIONAL_NUMBER_FIELDS]) setValue(id, next[id]);
  for (const id of SWITCH_FIELDS) $(`#${id}`).checked = next[id];
  for (const id of RADIO_FIELDS) setRadio(id, next[id]);
  for (const id of CHECK_FIELDS) for (const input of $$(`input[name="${id}"]`)) input.checked = next[id].includes(input.value);
  showSalaryUnit();

  const select = $("#presetSelect");
  select.textContent = "";
  for (const preset of next.presets) {
    const option = el("option", "", preset.name);
    option.value = preset.id;
    select.append(option);
  }
  select.value = next.activePreset;
  const active = next.presets.find((preset) => preset.id === next.activePreset);
  setValue("presetName", active.name);
  $("#presetRemove").disabled = next.presets.length < 2;

  const isYuan = next.salaryMode === "yuan";
  const minimum = isYuan ? next.minSalaryYuan : next.minSalaryK;
  const keywords = [...next.includeTitleKeywords, ...next.includeDescriptionKeywords].slice(0, 3).join("、");
  const open = !keywords && !next.cities.length && !next.aiScore;
  const summary = $("#filterSummary");
  summary.textContent = `筛选：${[
    active.name, keywords || "没填关键词", next.cities.join("、") || "不限城市", minimum != null && `≥${minimum}${isYuan ? "元" : "K"}`
  ].filter(Boolean).join(" · ")}`;
  summary.classList.toggle("warn", open);
}

function readSettings() {
  const result = { accountKey: $("#accountKey").value };
  for (const id of LIST_FIELDS) result[id] = textToList($(`#${id}`).value);
  for (const id of NUMBER_FIELDS) result[id] = $(`#${id}`).value;
  for (const id of OPTIONAL_NUMBER_FIELDS) result[id] = $(`#${id}`).value === "" ? null : Number($(`#${id}`).value);
  for (const id of SWITCH_FIELDS) result[id] = $(`#${id}`).checked;
  for (const id of RADIO_FIELDS) result[id] = radioValue(id);
  for (const id of CHECK_FIELDS) result[id] = checkedValues(id);
  return result;
}

async function save() {
  if (!settings) return; // 还没读到已有设置，别用空表单覆盖
  const seq = ++changeSeq;
  const response = await send({ type: "SAVE_SETTINGS", settings: readSettings() });
  if (seq !== changeSeq) return;
  if (response.ok) renderSettings(response.settings);
  showToast(response.ok ? "已保存" : response.error || "保存失败");
}

async function changePreset(action, arg) {
  const seq = ++changeSeq;
  const response = await send({ type: "PRESET", action, arg });
  if (response.ok && seq === changeSeq) renderSettings(response.settings);
  if (!response.ok) showToast(response.error);
}

// ---------------------------------------------------------------- 运行

function renderSession(session) {
  const running = !!session.running;
  const pill = $("#statusPill");
  pill.textContent = STATUS_TEXT[session.status] || "未运行";
  pill.className = `pill ${running ? "running" : session.status === "done" ? "done" : session.status === "needs_human" ? "err" : ""}`;

  const mode = running ? session.mode : settings.runMode;
  const review = mode === "review";
  const sameMode = running || session.mode === mode || (session.mode === "queue" && !review);
  const count = sameMode ? (review ? session.matched : session.applied) || 0 : 0;
  const target = (running && session.target) || settings.targetCount;
  $("#mLabel").textContent = review ? "本次选出" : "本次已沟通";
  $("#mApplied").textContent = count;
  $("#mTarget").textContent = `/ ${target}`;
  $("#progress").style.width = `${Math.min(100, count / target * 100)}%`;
  $("#mToday").textContent = `${session.todayApplied || 0} / ${session.dailyLimit}`;
  $("#mScanned").textContent = session.scanned || 0;
  $("#mSkipped").textContent = session.skipped || 0;
  $("#mFailed").textContent = session.failed || 0;

  const error = startError || session.lastError;
  const line = $("#currentLine");
  line.textContent = error || (running && session.current)
    || (review ? "打开 BOSS 职位列表页，点开始选岗位，选完由你确认" : "打开 BOSS 职位列表页，点开始后直接沟通");
  line.className = error ? "current err" : "current";

  $("#startRun").hidden = running;
  $("#startRun").textContent = review ? "开始选岗位" : "开始投递";
  $("#pauseRun").hidden = !running || !!session.paused;
  $("#resumeRun").hidden = !running || !session.paused;
  $("#stopRun").hidden = !running;
  $("#runningNote").hidden = !running;
}

function renderLogs(logs) {
  const signature = `${logs.length}:${logs[0]?.ts || 0}`;
  if (signature === signatures.logs) return;
  signatures.logs = signature;
  const box = $("#logs");
  box.textContent = "";
  if (!logs.length) box.append(el("p", "hint", "还没有记录"));
  for (const item of logs) {
    const row = el("div", `log ${item.level || "info"}`);
    row.append(el("time", "", new Date(item.ts).toLocaleTimeString("zh-CN", { hour12: false })), el("span", "", item.line));
    box.append(row);
  }
}

function scoreBadge(score) {
  return el("span", score >= 60 ? "score" : "score low", `${score} 分`);
}

function greetingBlock(text) {
  const box = el("div", "greeting", text);
  const links = el("div", "links");
  links.append(linkButton("复制招呼语", async () => {
    await navigator.clipboard.writeText(text);
    showToast("已复制");
  }));
  box.append(links);
  return box;
}

// 有 AI 分数时高分在前，其余按选出的顺序
function sortedReview(queue) {
  return [...queue].sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.addedAt - b.addedAt);
}

function renderReview(queue, session) {
  const sending = session.running && session.mode === "queue";
  const signature = JSON.stringify([queue.map((item) => [item.key, item.checked, item.problem]), session.running, sending]);
  if (signature === signatures.review) return;
  signatures.review = signature;

  const checked = queue.filter((item) => item.checked).length;
  $("#reviewCard").hidden = !queue.length;
  $("#reviewTitle").textContent = `待确认 ${queue.length} 个`;
  $("#reviewAll").textContent = checked === queue.length ? "全不选" : "全选";
  $("#sendReview").textContent = sending ? "正在投递…" : `投递选中的 ${checked} 个`;
  $("#sendReview").disabled = !checked || session.running;
  $("#clearReview").disabled = sending;

  const box = $("#reviewList");
  const scroll = box.scrollTop;
  box.textContent = "";
  for (const item of sortedReview(queue)) {
    const row = el("div", "row");
    const check = el("input");
    check.type = "checkbox";
    check.checked = item.checked;
    check.setAttribute("aria-label", `选中 ${item.title}`);
    check.addEventListener("change", async () => {
      await send({ type: "CHECK_REVIEW", key: item.key, checked: check.checked });
      refresh();
    });
    const info = el("div", "info");
    info.append(el("b", "", item.title), el("p", "", [item.company, item.salaryRaw, item.requirements].filter(Boolean).join(" · ")));
    if (item.scoreReason) info.append(el("p", "", item.scoreReason));
    if (item.problem) info.append(el("p", "problem", item.problem));
    if (item.webApply && !item.problem) info.append(el("p", "", "网申岗位，要去公司网站填写"));
    if (item.greeting) info.append(greetingBlock(item.greeting));
    const links = el("div", "links");
    links.append(openLink(item.jobId));
    info.append(links);
    row.append(check, info);
    if (item.score != null) row.append(scoreBadge(item.score));
    const remove = linkButton("×", async () => {
      await send({ type: "DISMISS_REVIEW", key: item.key });
      refresh();
    });
    remove.setAttribute("aria-label", `移除 ${item.title}`);
    row.append(remove);
    box.append(row);
  }
  box.scrollTop = scroll;
}

// ---------------------------------------------------------------- 记录

function searchRows(items, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((item) => words.every((word) => `${item.company} ${item.title}`.toLowerCase().includes(word)));
}

function appendMoreHint(box, total) {
  if (total > MAX_ROWS) box.append(el("p", "hint", `还有 ${total - MAX_ROWS} 个，用搜索缩小范围`));
}

function renderRecords() {
  const matched = searchRows(records, $("#recordSearch").value);
  $("#recordTitle").textContent = `投递记录 ${records.length} 个`;
  const box = $("#recordList");
  box.textContent = "";
  if (!matched.length) box.append(el("p", "hint", records.length ? "没有匹配的记录" : "沟通过的岗位会出现在这里"));
  for (const item of matched.slice(0, MAX_ROWS)) {
    const row = el("div", "row");
    const info = el("div", "info");
    const note = item.status === "applied" ? "" : item.status === "contacted" ? "之前已沟通" : "未确认是否成功";
    info.append(el("b", "", item.title || "未命名岗位"));
    info.append(el("p", "", [item.company, item.salaryRaw, new Date(item.createdAt).toLocaleDateString("zh-CN"), note].filter(Boolean).join(" · ")));
    if (item.greeting) info.append(greetingBlock(item.greeting));
    row.append(info);
    if (item.score != null) row.append(scoreBadge(item.score));
    if (item.jobId) row.append(openLink(item.jobId));
    box.append(row);
  }
  appendMoreHint(box, matched.length);
}

function renderSavedJobs(jobs) {
  const query = $("#jobSearch").value;
  const signature = JSON.stringify([query, jobs.map((job) => [job.key, job.savedAt])]);
  if (signature === signatures.jobs) return;
  signatures.jobs = signature;
  $("#savedJobs").hidden = !jobs.length;
  $("#savedTitle").textContent = `已保留 ${jobs.length} 个`;
  const matched = searchRows(jobs, query);
  const box = $("#jobList");
  box.textContent = "";
  if (!matched.length) box.append(el("p", "hint", "没有匹配的岗位"));
  for (const job of matched.slice(0, MAX_ROWS)) {
    const row = el("div", "row");
    const info = el("div", "info");
    info.append(el("b", "", job.title || "未命名岗位"), el("p", "", [job.company, job.salaryRaw].filter(Boolean).join(" · ")));
    row.append(info, linkButton("导出", () => exportJob({ type: "GET_JOB", key: job.key })), linkButton("删除", async () => {
      await send({ type: "DELETE_JOB", key: job.key });
      refresh();
    }));
    box.append(row);
  }
  appendMoreHint(box, matched.length);
}

async function exportJob(message) {
  const line = $("#jobLine");
  const response = await send(message);
  if (!response.ok) {
    line.textContent = response.error || "导出失败";
    return;
  }
  const name = jobFileName(response.job);
  download(name, buildJobFile(response.job), "text/markdown");
  line.textContent = `已导出「${name}」，拖进 QuietCue 就能用${response.job.salaryRaw ? "" : "。没读到薪资，想要的话请打开岗位详情页再导出"}`;
}

// 开头是 = + - @ 的内容会被表格软件当成公式执行，前面加单引号
function csvCell(value) {
  const text = String(value ?? "");
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

function buildCsv(items) {
  const status = { applied: "已沟通", contacted: "之前已沟通" };
  const rows = items.map((item) => [
    new Date(item.createdAt).toLocaleString("zh-CN", { hour12: false }), item.company, item.title, item.salaryRaw, item.cityRaw,
    status[item.status] || "未确认", item.score, item.scoreReason, item.greeting,
    item.jobId ? `https://www.zhipin.com/job_detail/${item.jobId}.html` : ""
  ]);
  const head = ["时间", "公司", "岗位", "薪资", "城市", "状态", "AI 分数", "AI 理由", "招呼语", "链接"];
  return `\ufeff${[head, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
}

// ---------------------------------------------------------------- AI

function renderAi(response) {
  $("#aiKey").placeholder = response.hasKey ? "已保存，重新填写会覆盖" : "还没填写";
  setValue("aiResume", response.resume);
}

async function saveAi(patch) {
  const response = await send({ type: "SAVE_AI", ...patch });
  if (response.ok) renderAi(response);
  showToast(response.ok ? "已保存" : response.error || "保存失败");
  return response.ok;
}

async function importResume(files) {
  const button = $("#resumePick");
  const line = $("#resumeLine");
  const input = $("#aiResume");
  if (button.disabled) return;
  if (files.length !== 1) {
    line.textContent = "一次只能放一个 PDF";
    return;
  }
  button.disabled = true;
  line.textContent = "正在读取…";
  try {
    const { text, removed, badPages } = await readResumePdf(files[0]);
    if (input.value.trim() && !confirm("用这份 PDF 的内容替换现在的简历文字？")) {
      line.textContent = "没有替换，保留原来的文字";
      return;
    }
    input.value = text.slice(0, input.maxLength);
    if (!await saveAi({ resume: input.value })) {
      line.textContent = "文字读出来了，但没保存成功，请再试一次";
      return;
    }
    line.textContent = [
      `已读入 ${input.value.length} 字，请检查一遍`,
      removed && `去掉了 ${removed} 处电话、邮箱或身份证号`,
      text.length > input.maxLength && `原文 ${text.length} 字，超出的部分没有放进来`,
      badPages && `有 ${badPages} 页没读出来`
    ].filter(Boolean).join("；") + "。";
  } catch (error) {
    line.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------- 刷新和事件

async function refresh() {
  const state = await send({ type: "GET_STATE" });
  if (!state.ok) {
    $("#currentLine").textContent = state.error || "读取状态失败";
    return;
  }
  lastState = state;
  if (!settings) renderSettings(state.settings);
  renderSession(state.session);
  renderReview(state.queue, state.session);
  renderLogs(state.logs);
  renderSavedJobs(state.jobs);
  if (state.recordsVersion !== recordsVersion) {
    const response = await send({ type: "GET_RECORDS" });
    if (response.ok) {
      recordsVersion = state.recordsVersion;
      records = response.records;
      renderRecords();
    }
  }
}

function showTab(name) {
  for (const button of $$(".tabs button")) button.setAttribute("aria-selected", String(button.dataset.tab === name));
  for (const panel of $$("[data-panel]")) panel.hidden = panel.dataset.panel !== name;
  localStorage.setItem("tab", name);
  scrollTo(0, 0);
}

function onClick(id, handler) {
  $(`#${id}`).addEventListener("click", handler);
}

async function start(type) {
  await save();
  const response = await send({ type });
  startError = response.ok ? "" : response.error || "无法开始";
  refresh();
}

for (const button of $$(".tabs button")) button.addEventListener("click", () => showTab(button.dataset.tab));
showTab($(`.tabs [data-tab="${localStorage.getItem("tab")}"]`) ? localStorage.getItem("tab") : "run");
onClick("filterSummary", () => showTab("filter"));

onClick("startRun", () => start("START_RUN"));
onClick("sendReview", () => {
  const count = lastState.queue.filter((item) => item.checked).length;
  if (confirm(`确定向选中的 ${count} 个岗位发起沟通？发出后不能撤回。`)) start("START_QUEUE");
});
for (const [id, type] of [["pauseRun", "PAUSE_RUN"], ["resumeRun", "RESUME_RUN"], ["stopRun", "STOP_RUN"], ["clearLogs", "CLEAR_LOGS"]]) {
  onClick(id, async () => {
    await send({ type });
    refresh();
  });
}
onClick("reviewAll", async () => {
  await send({ type: "CHECK_REVIEW", checked: lastState.queue.some((item) => !item.checked) });
  refresh();
});
onClick("clearReview", async () => {
  if (!confirm("确定清空待确认清单？")) return;
  await send({ type: "CLEAR_REVIEW" });
  refresh();
});

$("#presetSelect").addEventListener("change", (event) => changePreset("activate", event.target.value));
$("#presetName").addEventListener("change", (event) => changePreset("rename", event.target.value));
onClick("presetAdd", async () => {
  await changePreset("add", "新方案");
  $("#presetName").focus();
  $("#presetName").select();
});
onClick("presetRemove", () => {
  if (confirm(`确定删除方案「${$("#presetName").value}」？`)) changePreset("remove");
});

$("#aiKey").addEventListener("change", async (event) => {
  await saveAi({ key: event.target.value });
  event.target.value = "";
});
$("#aiResume").addEventListener("change", (event) => saveAi({ resume: event.target.value }));
onClick("resumePick", () => $("#resumeFile").click());
$("#resumeFile").addEventListener("change", (event) => {
  const files = [...event.target.files];
  event.target.value = ""; // 清掉，再选同一个文件也能触发
  if (files.length) importResume(files);
});
// 整个 AI 页都能接文件；其他页也要拦下，否则浏览器会直接打开 PDF，把侧边栏顶掉
const hasFiles = (event) => event.dataTransfer?.types.includes("Files");
const onAiTab = () => !$('[data-panel="ai"]').hidden;
document.addEventListener("dragover", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = onAiTab() ? "copy" : "none";
  $("#resumePick").classList.toggle("over", onAiTab());
});
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) $("#resumePick").classList.remove("over");
});
document.addEventListener("drop", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  $("#resumePick").classList.remove("over");
  if (onAiTab()) importResume([...event.dataTransfer.files]);
});
onClick("testAi", async () => {
  $("#aiLine").textContent = "正在连接…";
  const response = await send({ type: "TEST_AI" });
  $("#aiLine").textContent = response.ok ? "可以用" : response.error;
});

$("#recordSearch").addEventListener("input", renderRecords);
$("#jobSearch").addEventListener("input", () => renderSavedJobs(lastState.jobs));
onClick("exportRecords", () => {
  if (!records.length) return showToast("还没有记录");
  const day = new Date();
  const stamp = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, "0")).join("");
  download(`投递记录-${stamp}.csv`, buildCsv(records), "text/csv");
});
onClick("clearHistory", async () => {
  if (!confirm("确定清空全部记录？去重和今日计数也会清零，可能重复打开沟通过的岗位。不能恢复。")) return;
  await send({ type: "CLEAR_HISTORY" });
  refresh();
});
onClick("exportCurrent", () => exportJob({ type: "GET_CURRENT_JOB" }));
onClick("clearJobs", async () => {
  if (!confirm("确定删除全部已保留的岗位资料？删除后不能恢复，投递记录不受影响。")) return;
  await send({ type: "CLEAR_JOBS" });
  refresh();
});

for (const id of ["accountKey", ...LIST_FIELDS, ...NUMBER_FIELDS, ...OPTIONAL_NUMBER_FIELDS, ...SWITCH_FIELDS]) {
  $(`#${id}`).addEventListener("change", save);
}
for (const name of [...RADIO_FIELDS, ...CHECK_FIELDS]) {
  for (const input of $$(`input[name="${name}"]`)) {
    input.addEventListener("change", () => {
      if (name === "salaryMode") showSalaryUnit();
      if (name === "recruiterActiveStatuses" && input.checked) {
        // 「不限」和具体状态互斥
        for (const other of $$(`input[name="${name}"]`)) {
          if ((other.value === "__ANY__") !== (input.value === "__ANY__")) other.checked = false;
        }
      }
      save();
    });
  }
}

setRadio("theme", localStorage.getItem("theme") || "auto");
for (const input of $$('input[name="theme"]')) {
  input.addEventListener("change", () => {
    localStorage.setItem("theme", input.value);
    applyTheme(input.value);
  });
}

$("#version").textContent = `v${chrome.runtime.getManifest().version}`;
connectKeepAlive();
setInterval(() => {
  try {
    keepAlivePort?.postMessage({ type: "PING" });
  } catch {
    keepAlivePort = null;
  }
}, 15000);
send({ type: "GET_AI" }).then((response) => { if (response.ok) renderAi(response); });
refresh();
setInterval(refresh, 1000);
