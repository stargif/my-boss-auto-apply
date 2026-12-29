"use strict";

if (typeof importScripts === "function") importScripts("ai.js");

const DEFAULT_SETTINGS = {
  accountKey: "default",
  targetCount: 30,
  maxScanCount: 300,
  dailyLimit: 150,
  includeKeywordMode: "or",
  includeTitleKeywords: [],
  includeDescriptionKeywords: [],
  excludeKeywordMode: "or",
  excludeTitleKeywords: [],
  excludeContentKeywords: [],
  recruiterActiveStatuses: ["在线", "刚刚活跃", "今日活跃", "昨日活跃", "3日内活跃", "本周活跃", "本月活跃"],
  cities: [],
  salaryMode: "k",
  minSalaryK: null,
  minSalaryYuan: null,
  maxSalaryK: null,
  salaryBasis: "max",
  excludeHourly: true,
  experience: [],
  education: [],
  skipOutsourcing: false,
  onePerCompany: false,
  companyBlacklist: [],
  keepJobDetails: false,
  runMode: "review",
  aiScore: false,
  aiMinScore: 60,
  aiGreeting: false,
  waitMinMs: 1800,
  waitMaxMs: 4200,
  restEvery: 5,
  restMinMs: 30000,
  restMaxMs: 90000
};

const EXPERIENCE_LEVELS = ["应届", "1年以内", "1-3年", "3-5年", "5-10年", "10年以上"];
const EDUCATION_LEVELS = ["高中及以下", "大专", "本科", "硕士", "博士"];

// 每套筛选方案各存一份的设置；其余设置所有方案通用
const FILTER_KEYS = [
  "includeKeywordMode", "includeTitleKeywords", "includeDescriptionKeywords",
  "excludeKeywordMode", "excludeTitleKeywords", "excludeContentKeywords",
  "recruiterActiveStatuses", "cities", "salaryMode", "minSalaryK", "minSalaryYuan", "maxSalaryK",
  "salaryBasis", "excludeHourly", "experience", "education", "skipOutsourcing", "onePerCompany"
];
const MAX_PRESETS = 20;
const MAX_QUEUE = 200;
const SAME_COMPANY_MS = 30 * 24 * 60 * 60 * 1000;

const EXTENSION_VERSION = chrome.runtime.getManifest().version || "unknown";

const LEGACY_DEFAULT_INCLUDE_KEYWORDS = ["Python", "AI", "Agent", "自动化", "爬虫", "RPA"];
const LEGACY_DEFAULT_EXCLUDE_KEYWORDS = ["销售", "客服", "培训", "实习", "兼职", "外包", "驻场"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

// 可被停止打断的等待：用于长休息等场景，让“停止”最多 250ms 内生效，不必等满整段。
async function waitInterruptible(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (session.stopping || !session.running) return;
    await sleep(Math.min(250, end - Date.now()));
  }
}

// 继续跑也没有意义、必须停下来让人处理的情况：登录、安全验证、BOSS 的每日上限。
// 其余错误只影响当前岗位，跳过即可
class StopRunError extends Error {}

const MAX_CONSECUTIVE_FAILURES = 3;
const SKIP_VALID_MS = 7 * 24 * 60 * 60 * 1000;

// 读出来改完再写回去的操作要排队，否则界面和任务同时改会互相覆盖
function createQueue() {
  let tail = Promise.resolve();
  return (fn) => {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  };
}
const queueSettings = createQueue();
const queueHistory = createQueue();
const queueJobs = createQueue();
const queueReview = createQueue();
const queueLogs = createQueue();

// mode：review 只选出岗位放进清单，auto 直接沟通，queue 沟通清单里勾选的
let session = {
  mode: "auto",
  matched: 0,
  batch: [],
  day: "",
  running: false,
  paused: false,
  stopping: false,
  tabId: null,
  scanned: 0,
  applied: 0,
  skipped: 0,
  failed: 0,
  duplicates: 0,
  accountKey: DEFAULT_SETTINGS.accountKey,
  todayApplied: 0,
  dailyLimit: DEFAULT_SETTINGS.dailyLimit,
  remainingToday: DEFAULT_SETTINGS.dailyLimit,
  target: 0,
  maxScan: 0,
  status: "idle",
  current: null,
  lastError: null,
  startedAt: null,
  endedAt: null
};

let attachedTabId = null;
let runPromise = null;
let starting = false; // startRun 还没把 running 置上之前，挡住第二次点击
let stopRequested = false; // 后台恢复途中按了停止
let automationWindowId = null;
let aiController = null; // 正在等 AI 回答时，停止任务要能打断
let automationKeeperTabId = null;

// MV3 service worker 随时可能被浏览器回收，内存里的 session 会丢失。
// worker 重启时从 storage.session 恢复；若上次仍在 running，则优先接回原列表页继续跑。
// Chrome 仍可能回收 MV3 worker，因此这里把“被回收”当作可恢复状态，而不是直接中断任务。
restoreSessionAfterWorkerStart().catch((error) => {
  console.warn("restoreSessionAfterWorkerStart failed", error);
});

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "sidepanel-keepalive") return;
  port.onMessage.addListener(() => {});
});

async function restoreSessionAfterWorkerStart() {
  const data = await chrome.storage.session.get(["runSession"]);
  const prev = data && data.runSession;
  if (!prev) return;

  session = { ...session, ...prev };
  automationWindowId = prev.automationWindowId ?? null;
  automationKeeperTabId = prev.automationKeeperTabId ?? null;

  if (!prev.running || runPromise || stopRequested) return;
  if (prev.stopping) {
    await setSession({
      running: false,
      paused: false,
      stopping: false,
      status: "stopped",
      current: null,
      lastError: null,
      endedAt: Date.now()
    });
    return;
  }

  const settings = await getSettings();
  const tab = await getTabById(prev.tabId);
  const canResume = prev.mode === "queue" || tab && /zhipin\.com\/web\/geek\/jobs/.test(tab.url || "");

  if (stopRequested) return;
  if (!canResume) {
    await setSession({
      running: false,
      paused: false,
      stopping: false,
      status: "needs_human",
      current: null,
      lastError: "后台服务被浏览器回收，且原 BOSS 列表页已不可用；请打开职位列表页后重新点「开始」",
      endedAt: Date.now()
    });
    await log("后台服务恢复失败：原 BOSS 列表页已不可用", "err");
    return;
  }

  await setSession({
    running: true,
    paused: !!prev.paused,
    stopping: false,
    tabId: tab?.id ?? null,
    status: prev.paused ? "paused" : "starting",
    current: prev.paused ? "后台服务已恢复，任务仍保持暂停" : "后台服务已恢复，继续处理未完成岗位",
    lastError: null,
    endedAt: null
  });
  await log(prev.paused ? "后台服务被浏览器回收后已自动恢复，任务保持暂停" : "后台服务被浏览器回收后已自动恢复，继续处理未完成岗位", "warn");
  if (stopRequested || runPromise) return;
  runPromise = runLoop(tab?.id ?? null, settings);
}

async function getSettings() {
  const data = await chrome.storage.local.get(["settings"]);
  return normalizeSettings(data.settings || {});
}

// 界面只传表单里有的字段，其余保持原样；改动同时记进当前这套方案
const saveSettings = (patch) => queueSettings(async () => {
  const clean = normalizeSettings({ ...(await getSettings()), ...patch });
  clean.presets = clean.presets.map((preset) => preset.id === clean.activePreset ? { ...preset, filters: pickFilters(clean) } : preset);
  await chrome.storage.local.set({ settings: clean });
  return clean;
});

function pickFilters(settings) {
  return Object.fromEntries(FILTER_KEYS.map((key) => [key, settings[key]]));
}

function normalizePresets(raw, filters) {
  const presets = (Array.isArray(raw.presets) ? raw.presets : [])
    .filter((preset) => preset && preset.id && preset.filters)
    .map((preset) => ({ id: String(preset.id), name: String(preset.name || "未命名").slice(0, 20), filters: preset.filters }));
  if (!presets.length) presets.push({ id: "default", name: "默认", filters });
  const activePreset = presets.some((preset) => preset.id === raw.activePreset) ? raw.activePreset : presets[0].id;
  return { presets, activePreset };
}

function uniquePresetName(presets, name, exceptId) {
  const base = String(name || "").trim().slice(0, 20) || "新方案";
  const used = new Set(presets.filter((preset) => preset.id !== exceptId).map((preset) => preset.name));
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base.slice(0, 16)} ${i}`)) return `${base.slice(0, 16)} ${i}`;
}

const changePreset = (action, arg) => queueSettings(async () => {
  const settings = await getSettings();
  let { presets, activePreset } = settings;
  let filters = pickFilters(settings);
  if (action === "add") {
    if (presets.length >= MAX_PRESETS) throw new Error(`最多 ${MAX_PRESETS} 套方案`);
    activePreset = `p${Date.now().toString(36)}`;
    presets = [...presets, { id: activePreset, name: uniquePresetName(presets, arg), filters }];
  } else if (action === "rename") {
    presets = presets.map((preset) => preset.id === activePreset ? { ...preset, name: uniquePresetName(presets, arg, activePreset) } : preset);
  } else if (action === "remove") {
    if (presets.length < 2) throw new Error("至少保留一套方案");
    presets = presets.filter((preset) => preset.id !== activePreset);
    activePreset = presets[0].id;
    filters = presets[0].filters;
  } else if (action === "activate") {
    const target = presets.find((preset) => preset.id === arg);
    if (!target) throw new Error("这套方案不在了");
    activePreset = target.id;
    filters = target.filters;
  } else {
    throw new Error("不支持的操作");
  }
  const clean = normalizeSettings({ ...settings, ...filters, presets, activePreset });
  await chrome.storage.local.set({ settings: clean });
  return clean;
});

function normalizeSettings(input) {
  const merged = { ...DEFAULT_SETTINGS, ...(input || {}) };
  const raw = input || {};
  const includeTitleKeywords = raw.includeTitleKeywords !== undefined
    ? raw.includeTitleKeywords
    : raw.includeKeywords !== undefined
      ? raw.includeKeywords
      : merged.includeTitleKeywords;
  const excludeContentKeywords = raw.excludeContentKeywords !== undefined
    ? raw.excludeContentKeywords
    : raw.excludeKeywords !== undefined
      ? raw.excludeKeywords
      : merged.excludeContentKeywords;
  const excludeTitleKeywords = raw.excludeTitleKeywords !== undefined
    ? raw.excludeTitleKeywords
    : merged.excludeTitleKeywords;
  const salaryMode = merged.salaryMode === "yuan" || (raw.salaryMode === undefined && merged.minSalaryYuan != null && merged.minSalaryK == null)
    ? "yuan"
    : "k";
  const pickLevels = (value, levels) => normalizeList(value).filter((item) => levels.includes(item));
  // 旧版的「测试模式」现在是「先看清单」
  const runMode = ["auto", "review"].includes(raw.runMode) ? raw.runMode : raw.dryRun === false ? "auto" : "review";
  const { dryRun, ...rest } = merged;
  const clean = {
    ...rest,
    salaryBasis: merged.salaryBasis === "min" ? "min" : "max",
    experience: pickLevels(merged.experience, EXPERIENCE_LEVELS),
    education: pickLevels(merged.education, EDUCATION_LEVELS),
    skipOutsourcing: !!merged.skipOutsourcing,
    onePerCompany: !!merged.onePerCompany,
    companyBlacklist: normalizeList(merged.companyBlacklist),
    runMode,
    aiScore: !!merged.aiScore,
    aiMinScore: clampInt(merged.aiMinScore, 0, 100, DEFAULT_SETTINGS.aiMinScore),
    aiGreeting: !!merged.aiGreeting,
    accountKey: normalizeAccountKey(merged.accountKey),
    targetCount: clampInt(merged.targetCount, 1, 150, DEFAULT_SETTINGS.targetCount),
    maxScanCount: clampInt(merged.maxScanCount, 1, 600, DEFAULT_SETTINGS.maxScanCount),
    dailyLimit: clampInt(merged.dailyLimit, 1, 150, DEFAULT_SETTINGS.dailyLimit),
    includeKeywordMode: merged.includeKeywordMode === "and" ? "and" : "or",
    includeTitleKeywords: normalizeKeywordList(includeTitleKeywords, LEGACY_DEFAULT_INCLUDE_KEYWORDS),
    includeDescriptionKeywords: normalizeList(merged.includeDescriptionKeywords),
    excludeKeywordMode: merged.excludeKeywordMode === "and" ? "and" : "or",
    excludeTitleKeywords: normalizeList(excludeTitleKeywords),
    excludeContentKeywords: normalizeKeywordList(excludeContentKeywords, LEGACY_DEFAULT_EXCLUDE_KEYWORDS),
    recruiterActiveStatuses: normalizeRecruiterActiveStatuses(merged.recruiterActiveStatuses),
    cities: normalizeList(merged.cities),
    salaryMode,
    minSalaryK: salaryMode === "k" ? nullableNumber(merged.minSalaryK) : null,
    minSalaryYuan: salaryMode === "yuan" ? nullableNumber(merged.minSalaryYuan) : null,
    maxSalaryK: nullableNumber(merged.maxSalaryK),
    excludeHourly: !!merged.excludeHourly,
    keepJobDetails: !!merged.keepJobDetails,
    waitMinMs: clampInt(merged.waitMinMs, 500, 20000, DEFAULT_SETTINGS.waitMinMs),
    waitMaxMs: clampInt(merged.waitMaxMs, 500, 30000, DEFAULT_SETTINGS.waitMaxMs),
    restEvery: clampInt(merged.restEvery, 1, 20, DEFAULT_SETTINGS.restEvery),
    restMinMs: clampInt(merged.restMinMs, 0, 300000, DEFAULT_SETTINGS.restMinMs),
    restMaxMs: clampInt(merged.restMaxMs, 0, 600000, DEFAULT_SETTINGS.restMaxMs)
  };
  return { ...clean, ...normalizePresets(raw, pickFilters(clean)) };
}

async function getAiProfile() {
  const data = await chrome.storage.local.get(["aiProfile"]);
  return { key: "", resume: "", ...(data.aiProfile || {}) };
}

const saveAiProfile = (patch) => queueSettings(async () => {
  const profile = await getAiProfile();
  if (typeof patch.key === "string") profile.key = patch.key.trim();
  if (typeof patch.resume === "string") profile.resume = patch.resume.trim().slice(0, MAX_RESUME_CHARS);
  await chrome.storage.local.set({ aiProfile: profile });
  return { hasKey: !!profile.key, resume: profile.resume };
});

function normalizeAccountKey(value) {
  const key = String(value || "").trim().replace(/\s+/g, "-");
  return key || DEFAULT_SETTINGS.accountKey;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function nullableNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || "").split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
}

function normalizeKeywordList(value, legacyDefault) {
  const list = normalizeList(value);
  return sameList(list, legacyDefault) ? [] : list;
}

function sameList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

// 一个都不选等于不限
function normalizeRecruiterActiveStatuses(value) {
  const selected = normalizeList(value).map((item) => item.replace(/\s+/g, ""));
  const known = selected.filter((item) => DEFAULT_SETTINGS.recruiterActiveStatuses.includes(item));
  return selected.includes("__ANY__") || !known.length ? ["__ANY__"] : known;
}

const CHINESE_DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

// 把 BOSS 的各种写法归到设置里的几档，超过一个月的返回空
function recruiterStatusBucket(raw) {
  const text = String(raw || "").replace(/\s+/g, "");
  if (DEFAULT_SETTINGS.recruiterActiveStatuses.includes(text)) return text;
  if (text === "昨天活跃") return "昨日活跃";
  const match = text.match(/^(\d+|[一二三四五六七八九十两])(分钟|小时|日|天|周|个月|月|年)[前内](?:在线|活跃)$/);
  if (!match) return "";
  const count = Number(match[1]) || CHINESE_DIGITS[match[1]];
  const days = count * { 分钟: 0, 小时: 0, 日: 1, 天: 1, 周: 7, 个月: 30, 月: 30, 年: 365 }[match[2]];
  if (days === 0) return "今日活跃";
  if (days === 1) return "昨日活跃";
  if (days <= 3) return "3日内活跃";
  if (days <= 7) return "本周活跃";
  return days <= 31 ? "本月活跃" : "";
}

async function getHistory() {
  const data = await chrome.storage.local.get(["history"]);
  return data.history || {};
}

const putHistoryEntry = (entry) => queueHistory(async () => {
  const history = await getHistory();
  history[entry.key] = entry;
  await chrome.storage.local.set({ history });
});

// 影响筛选结果的设置。规则变了，之前跳过的岗位要重新判断
function textHash(text) {
  let hash = 0;
  for (const ch of String(text || "")) hash = (Math.imul(hash, 31) + ch.codePointAt(0)) | 0;
  return hash;
}

function rulesSignature(settings) {
  return JSON.stringify([
    settings.includeKeywordMode, settings.includeTitleKeywords, settings.includeDescriptionKeywords,
    settings.excludeKeywordMode, settings.excludeTitleKeywords, settings.excludeContentKeywords,
    settings.recruiterActiveStatuses, settings.cities, settings.salaryMode,
    settings.minSalaryK, settings.minSalaryYuan, settings.maxSalaryK, settings.excludeHourly,
    settings.salaryBasis, settings.experience, settings.education, settings.skipOutsourcing,
    settings.onePerCompany, settings.companyBlacklist,
    settings.aiScore && [settings.aiMinScore, settings.resumeHash]
  ]);
}

// 沟通过的、在清单里移除的永久不再出现
function isPermanent(entry) {
  return ["applied", "contacted", "dismissed"].includes(entry.status);
}

// 跳过的只在规则没变、7 天内有效；失败的下次重试
function isHandled(entry, settings) {
  if (!entry) return false;
  if (isPermanent(entry)) return true;
  return entry.status === "skipped"
    && entry.rules === rulesSignature(settings)
    && Date.now() - entry.createdAt < SKIP_VALID_MS;
}

function findHistory(history, accountKey, key) {
  return history[`${accountKey}::${key}`] || (accountKey === DEFAULT_SETTINGS.accountKey ? history[key] : undefined);
}

const pruneHistory = () => queueHistory(async () => {
  const history = await getHistory();
  const kept = Object.entries(history).filter(([, entry]) => isPermanent(entry) || Date.now() - entry.createdAt < SKIP_VALID_MS);
  if (kept.length < Object.keys(history).length) await chrome.storage.local.set({ history: Object.fromEntries(kept) });
});

const clearHistory = () => queueHistory(() => chrome.storage.local.set({ history: {} }));

const companyKey = (name) => String(name || "").replace(/\s+/g, "").toLowerCase();

// 30 天内沟通过的公司。「某大型知名公司」是匿名的，不知道是不是同一家，不算
function contactedCompanies(history, accountKey) {
  const names = Object.values(history || {})
    .filter((entry) => (entry.status === "applied" || entry.status === "contacted" || entry.clicked)
      && (entry.accountKey || DEFAULT_SETTINGS.accountKey) === accountKey
      && Date.now() - entry.createdAt < SAME_COMPANY_MS)
    .map((entry) => companyKey(entry.company));
  return new Set(names.filter((name) => name && !name.startsWith("某")));
}

// 投递记录：真正点过沟通的，以及打开时发现已经沟通过的
function listRecords(history) {
  return Object.values(history)
    .filter((entry) => entry.status === "applied" || entry.status === "contacted" || entry.clicked)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ key, jobId, title, company, salaryRaw, cityRaw, status, score, scoreReason, greeting, createdAt }) => ({
      key, jobId, title, company, salaryRaw, cityRaw, status, score, scoreReason, greeting, createdAt
    }));
}

// 记录没变时界面不用重新读取
function recordsVersion(history) {
  let count = 0;
  let latest = 0;
  for (const entry of Object.values(history)) {
    if (entry.status !== "applied" && entry.status !== "contacted" && !entry.clicked) continue;
    count += 1;
    latest = Math.max(latest, entry.createdAt);
  }
  return `${count}:${latest}`;
}

// 待确认清单
async function getReviewQueue() {
  const data = await chrome.storage.local.get(["reviewQueue"]);
  return Array.isArray(data.reviewQueue) ? data.reviewQueue : [];
}

const updateReviewQueue = (fn) => queueReview(async () => {
  const items = fn(await getReviewQueue()).slice(0, MAX_QUEUE);
  await chrome.storage.local.set({ reviewQueue: items });
  return items;
});

const removeReviewItem = (key) => updateReviewQueue((items) => items.filter((item) => item.key !== key));

// 移除的岗位记下来，以后扫描不再出现。已经沟通过的保留原记录，否则今日计数和投递记录会少一条
async function dismissReviewItem(key) {
  const item = (await getReviewQueue()).find((entry) => entry.key === key);
  if (!item) return;
  await removeReviewItem(key);
  await queueHistory(async () => {
    const history = await getHistory();
    const earlier = history[key];
    if (earlier && isPermanent(earlier)) return;
    history[key] = {
      createdAt: Date.now(), ...earlier,
      key, accountKey: item.accountKey, jobKey: item.jobId, jobId: item.jobId, title: item.title, company: item.company,
      status: "dismissed", reason: "在清单里移除"
    };
    await chrome.storage.local.set({ history });
  });
}

// 已沟通岗位的完整资料，面试前导出用。默认不保留，打开「保留岗位资料」才存。
// 每个岗位单独一个 key，免得每投一个都重写全部资料；列表只存摘要。和去重历史分开：清空历史不会丢资料。
const JOB_INDEX_KEY = "jobIndex";
const JOB_KEY_PREFIX = "job:";
const MAX_JOB_RECORDS = 300;

async function getJobIndex() {
  const data = await chrome.storage.local.get([JOB_INDEX_KEY]);
  return Array.isArray(data[JOB_INDEX_KEY]) ? data[JOB_INDEX_KEY] : [];
}

function buildJobRecord(key, job, detail) {
  return {
    key,
    jobId: job?.jobId || detail?.jobId || detail?.key || "",
    title: detail?.title || job?.title || "",
    company: detail?.company || job?.company || "",
    salaryRaw: detail?.salaryRaw || job?.salaryRaw || "",
    cityRaw: job?.cityRaw || detail?.cityRaw || "",
    requirements: detail?.requirements || "",
    tags: detail?.tags || [],
    addressRaw: detail?.addressRaw || "",
    description: detail?.description || "",
    detailUrl: job?.detailUrl || "",
    savedAt: Date.now()
  };
}

const saveJobRecord = (record) => queueJobs(() => writeJobRecord(record));
const clearJobRecords = () => queueJobs(removeJobRecords);
const deleteJobRecord = (key) => queueJobs(async () => {
  await chrome.storage.local.set({ [JOB_INDEX_KEY]: (await getJobIndex()).filter((item) => item.key !== key) });
  await chrome.storage.local.remove([JOB_KEY_PREFIX + key]);
});

async function writeJobRecord(record) {
  const { key, title, company, salaryRaw, savedAt } = record;
  const index = [{ key, title, company, salaryRaw, savedAt }, ...(await getJobIndex()).filter((item) => item.key !== key)];
  const dropped = index.splice(MAX_JOB_RECORDS);
  await chrome.storage.local.set({ [JOB_KEY_PREFIX + key]: record, [JOB_INDEX_KEY]: index });
  if (dropped.length) await chrome.storage.local.remove(dropped.map((item) => JOB_KEY_PREFIX + item.key));
}

async function getJobRecord(key) {
  const storageKey = JOB_KEY_PREFIX + String(key || "");
  const data = await chrome.storage.local.get([storageKey]);
  return data[storageKey] ? { ok: true, job: data[storageKey] } : { ok: false, error: "没有找到这个岗位的资料" };
}

async function removeJobRecords() {
  const index = await getJobIndex();
  await chrome.storage.local.remove([JOB_INDEX_KEY, ...index.map((item) => JOB_KEY_PREFIX + item.key)]);
}

// 手动投的、装这个版本之前投的岗位没有存资料：打开岗位页直接读。只读页面，不点击
async function readCurrentJob() {
  const tab = await getActiveTab();
  if (!tab?.id || !/zhipin\.com\/(?:web\/geek\/jobs|job_detail\/)/.test(tab.url || "")) {
    return { ok: false, error: "请先在当前窗口打开 BOSS 岗位详情页，或在职位列表里选中一个岗位" };
  }
  const { detail } = await extractState(tab.id);
  if (!detail?.present || !detail.description) return { ok: false, error: "没有读到岗位详情，等页面加载完再试" };
  const detailUrl = detail.jobId ? `https://www.zhipin.com/job_detail/${detail.jobId}.html` : "";
  return { ok: true, job: buildJobRecord(detail.jobId || detail.key, { detailUrl }, detail) };
}

// 本地日期。toISOString 是 UTC，在国内要到早上 8 点才换天
function localDay(ts = Date.now()) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function countTodayApplied(history, accountKey) {
  const today = localDay();
  return Object.values(history || {}).filter((item) => {
    return (item.status === "applied" || item.clicked)
      && (item.accountKey || DEFAULT_SETTINGS.accountKey) === accountKey
      && localDay(item.createdAt) === today;
  }).length;
}

async function getLogs() {
  const data = await chrome.storage.local.get(["logs"]);
  return data.logs || [];
}

const log = (line, level = "info", meta = {}) => queueLogs(async () => {
  const logs = await getLogs();
  logs.unshift({ ts: Date.now(), line, level, meta });
  await chrome.storage.local.set({ logs: logs.slice(0, 250) });
});

const clearLogs = () => queueLogs(() => chrome.storage.local.set({ logs: [] }));

async function setSession(patch) {
  session = { ...session, ...patch };
  await chrome.storage.session.set({ runSession: session });
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function getTabById(tabId) {
  return new Promise((resolve) => {
    if (tabId == null) return resolve(null);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) resolve(null);
      else resolve(tab || null);
    });
  });
}

// 页面卡住时浏览器可能一直不回应，不设时限的话整个任务会无声停住
function withTimeout(promise, ms, what) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}超时，页面没有响应`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function sendToTab(tabId, message) {
  const post = () => withTimeout(chrome.tabs.sendMessage(tabId, message), 5000, "读取页面");
  try {
    return await post();
  } catch (error) {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] }), 5000, "读取页面");
    return await post();
  }
}

async function extractState(tabId) {
  const state = await sendToTab(tabId, { type: "EXTRACT_STATE" });
  if (!state || !state.ok) throw new Error(state && state.error || "页面状态读取失败");
  return state;
}

// 页面跳转途中读不到状态是正常的，返回空让调用方稍后再试
async function tryExtractState(tabId) {
  return extractState(tabId).catch(() => null);
}

function assertPageUsable(state) {
  if (state.status.ok) return;
  throw new (state.status.blocked ? StopRunError : Error)(state.status.reason);
}

async function scrollJobList(tabId, direction = 1) {
  let result = null;
  try {
    result = await sendToTab(tabId, { type: "SCROLL_JOB_LIST", direction, amount: rand(620, 820) });
    if (result?.moved) return result;
  } catch (error) {
    // Fall back to a synthetic wheel event below.
  }
  await trustedScroll(tabId, direction, result?.wheelPoint);
  return { ...(result || {}), ok: true, moved: !!result?.moved, atEnd: !!result?.atEnd, fallback: true };
}

function debuggerSend(tabId, method, params) {
  return withTimeout(new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
  }), 10000, "点击页面");
}

async function attachDebugger(tabId) {
  if (attachedTabId === tabId) return;
  if (attachedTabId != null) await detachDebugger();
  await new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      const err = chrome.runtime.lastError;
      if (err && !/already attached/i.test(err.message || "")) reject(new Error(err.message));
      else {
        attachedTabId = tabId;
        resolve();
      }
    });
  });
}

async function detachDebugger() {
  if (attachedTabId == null) return;
  const tabId = attachedTabId;
  attachedTabId = null;
  await new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

if (chrome.debugger && chrome.debugger.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId === attachedTabId) attachedTabId = null;
  });
}

if (chrome.windows && chrome.windows.onRemoved) {
  chrome.windows.onRemoved.addListener((windowId) => {
    if (windowId === automationWindowId) {
      automationWindowId = null;
      automationKeeperTabId = null;
      setSession({ automationWindowId: null, automationKeeperTabId: null }).catch(() => {});
    }
  });
}

async function trustedClick(tabId, center) {
  if (!center) throw new Error("缺少点击坐标");
  await attachDebugger(tabId);
  const jitterX = rand(-4, 4);
  const jitterY = rand(-3, 3);
  const x = Math.round(center.cx + jitterX);
  const y = Math.round(center.cy + jitterY);
  await debuggerSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0 });
  await sleep(rand(70, 180));
  await debuggerSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await sleep(rand(60, 160));
  await debuggerSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

async function trustedScroll(tabId, direction = 1, point = null) {
  await attachDebugger(tabId);
  const x = Number.isFinite(point?.cx) ? point.cx : rand(280, 520);
  const y = Number.isFinite(point?.cy) ? point.cy : rand(320, 680);
  await debuggerSend(tabId, "Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x,
    y,
    deltaX: 0,
    deltaY: direction > 0 ? rand(450, 850) : -rand(300, 650)
  });
}

function jobKey(job, detail) {
  return job?.jobId || detail?.jobId || detail?.key || job?.key || `${detail?.title || job?.title}|${detail?.company || job?.company}`;
}

function classifyJobListProgress(beforeJobs, afterJobs, scrollResult) {
  const beforeKeys = new Set((beforeJobs || []).map((job) => jobKey(job, null)).filter(Boolean));
  const afterKeys = new Set((afterJobs || []).map((job) => jobKey(job, null)).filter(Boolean));
  let newJobs = 0;
  for (const key of afterKeys) {
    if (!beforeKeys.has(key)) newJobs += 1;
  }
  return {
    newJobs,
    reachedStableEnd: newJobs === 0 && !!scrollResult?.atEnd && !scrollResult?.moved
  };
}

function parseSalary(raw) {
  const text = String(raw || "").replace(/\s+/g, "");
  const hourly = /元\/时|\/时|小时/.test(text);
  const daily = /元\/天|\/天|天薪/.test(text);
  const monthlyYuan = /元\/月|\/月|月薪/.test(text) && !/[Kk]/.test(text);
  const yuanRange = text.match(/(\d+(?:\.\d+)?)\s*[-~至]\s*(\d+(?:\.\d+)?)\s*元(?:\/?(?:时|小时|天|日|月))?/)
    || text.match(/(\d+(?:\.\d+)?)\s*元(?:\/?(?:时|小时|天|日|月))?\s*[-~至]\s*(\d+(?:\.\d+)?)\s*元?/);
  const yuanSingle = text.match(/(\d+(?:\.\d+)?)\s*元(?:\/?(?:时|小时|天|日|月))?/);
  const range = text.match(/(\d+(?:\.\d+)?)[Kk]\s*[-~至]\s*(\d+(?:\.\d+)?)[Kk]/)
    || text.match(/(\d+(?:\.\d+)?)\s*[-~至]\s*(\d+(?:\.\d+)?)[Kk]/);
  if (range) {
    const minK = Number(range[1]);
    const maxK = Number(range[2]);
    return { unit: "k", hourly, daily, monthlyYuan: false, min: minK, max: maxK, minYuan: null, maxYuan: null };
  }
  const single = text.match(/(\d+(?:\.\d+)?)[Kk]/);
  if (single) {
    const valueK = Number(single[1]);
    return { unit: "k", hourly, daily, monthlyYuan: false, min: valueK, max: valueK, minYuan: null, maxYuan: null };
  }
  if (yuanRange) {
    return { unit: "yuan", hourly, daily, monthlyYuan, min: null, max: null, minYuan: Number(yuanRange[1]), maxYuan: Number(yuanRange[2]) };
  }
  if (yuanSingle) {
    const valueYuan = Number(yuanSingle[1]);
    return { unit: "yuan", hourly, daily, monthlyYuan, min: null, max: null, minYuan: valueYuan, maxYuan: valueYuan };
  }
  return { unit: null, hourly, daily, monthlyYuan, min: null, max: null, minYuan: null, maxYuan: null };
}

function parseSalaryK(raw) {
  return parseSalary(raw);
}

function includesAny(text, words) {
  const t = String(text || "").toLowerCase();
  return words.some((word) => t.includes(String(word).toLowerCase()));
}

// 没填最低薪资就不限制，「面议」也能通过
function salaryMeetsMinimum(salary, settings) {
  if (settings.salaryMode === "yuan") {
    if (settings.minSalaryYuan == null) return true;
    if (salary.unit !== "yuan") return false;
    const yuan = settings.salaryBasis === "min" ? salary.minYuan : salary.maxYuan;
    return yuan != null && yuan >= settings.minSalaryYuan;
  }
  if (settings.minSalaryK == null) return true;
  if (salary.unit !== "k") return false;
  const k = settings.salaryBasis === "min" ? salary.min : salary.max;
  return k != null && k >= settings.minSalaryK;
}

function minimumSalaryReason(salary, settings) {
  const [minimum, unit, label] = settings.salaryMode === "yuan"
    ? [settings.minSalaryYuan, "yuan", "元"]
    : [settings.minSalaryK, "k", "K"];
  if (!salary.unit) return "没有标明薪资（面议），无法和最低薪资比较";
  return salary.unit === unit ? `薪资${settings.salaryBasis === "min" ? "下限" : ""}低于 ${minimum}${label}` : `薪资单位不是${label}`;
}

function salarySkipReason(salary, settings) {
  if (settings.excludeHourly && salary.hourly) return "小时工/兼职薪资";
  if (!salaryMeetsMinimum(salary, settings)) return minimumSalaryReason(salary, settings);
  if (settings.maxSalaryK != null && salary.min != null && salary.min > settings.maxSalaryK) return `薪资高于 ${settings.maxSalaryK}K`;
  return "";
}

function parseExperience(text) {
  const raw = String(text || "").replace(/\s+/g, "");
  if (/经验不限/.test(raw)) return "不限";
  if (/在校|应届/.test(raw)) return "应届";
  return EXPERIENCE_LEVELS.slice(1).find((level) => raw.includes(level)) || "";
}

function parseEducation(text) {
  const raw = String(text || "");
  if (/学历不限/.test(raw)) return "不限";
  if (/初中|中专|中技|高中/.test(raw)) return "高中及以下";
  return EDUCATION_LEVELS.slice(1).find((level) => raw.includes(level)) || "";
}

// 岗位写「不限」或者读不到要求时放行
function requirementSkipReason(text, settings) {
  const experience = parseExperience(text);
  if (settings.experience.length && experience && experience !== "不限" && !settings.experience.includes(experience)) return `经验要求不符：${experience}`;
  const education = parseEducation(text);
  if (settings.education.length && education && education !== "不限" && !settings.education.includes(education)) return `学历要求不符：${education}`;
  return "";
}

const OUTSOURCING_COMPANY_RE = /外企德科|德科信息|万宝盛华|中电金信|中软国际|软通动力|文思海辉|法本信息|博彦科技|佰钧成|科锐国际|任仕达|仁联|前锦众程|汉克时代|纬创软件|诚迈科技|润和软件|京北方|柯莱特|微创软件|拓保|易宝软件|FESCO|人力资源|劳务|派遣|猎头|外包/i;
const OUTSOURCING_TEXT_RE = /(?<![非无不]|不是|不做|没有|拒绝|不需要|不接受)(?:人力外包|外包岗|外包项目|外包人员|外包形式|驻场|外派|劳务派遣|派遣制)/;

function companySkipReason(company, settings, companies) {
  if (!company) return "";
  const blocked = settings.companyBlacklist.find((word) => includesAny(company, [word]));
  if (blocked) return `公司在黑名单：${blocked}`;
  if (settings.skipOutsourcing && OUTSOURCING_COMPANY_RE.test(company)) return `外包或人力公司：${company}`;
  if (settings.onePerCompany && companies.has(companyKey(company))) return `30 天内已沟通过这家公司：${company}`;
  return "";
}

function outsourcingSkipReason(title, detail, settings) {
  if (!settings.skipOutsourcing) return "";
  const hit = title.match(/外包|驻场|外派|派遣/) || String(detail.description || "").match(OUTSOURCING_TEXT_RE);
  if (hit) return `疑似外包岗位：写了「${hit[0]}」`;
  return /猎头/.test(detail.recruiterRole || "") ? "由猎头发布" : "";
}

// 只凭列表卡片就能确定不合适的，不用打开详情页。拿不准的返回空，留给详情页判断
function precheckJob(job, settings, companies = new Set()) {
  const early = companySkipReason(job.company, settings, companies) || requirementSkipReason(job.requirementsRaw, settings);
  if (early) return early;
  const hits = (words) => words.filter((word) => includesAny(job.title, [word]));
  const excluded = hits(settings.excludeTitleKeywords);
  const contentCanDecideExclude = settings.excludeKeywordMode === "and" && settings.excludeContentKeywords.length > 0;
  if (excluded.length && !contentCanDecideExclude) return `标题命中排除关键词：${excluded.join("、")}`;
  const contentCanDecideInclude = settings.includeKeywordMode === "or" && settings.includeDescriptionKeywords.length > 0;
  if (settings.includeTitleKeywords.length && !hits(settings.includeTitleKeywords).length && !contentCanDecideInclude) {
    return "标题未命中包含关键词";
  }
  if (settings.cities.length && job.cityRaw && !includesAny(job.cityRaw, settings.cities)) return `城市不匹配：${job.cityRaw}`;
  const salary = parseSalary(job.salaryRaw);
  return salary.unit ? salarySkipReason(salary, settings) : "";
}

function recruiterStatusForLog(job, detail) {
  const active = detail?.recruiterActiveRaw || job?.recruiterActiveRaw;
  return active ? `HR：${active}` : "";
}

function decideJob(job, detail, settings, history) {
  const key = jobKey(job, detail);
  const accountKey = settings.accountKey || DEFAULT_SETTINGS.accountKey;
  const historyKey = `${accountKey}::${key}`;
  const reasons = [];
  let score = 0;

  if (isHandled(findHistory(history, accountKey, key), settings)) return { action: "duplicate", score, reasons: ["当前账号历史记录已处理"], key: historyKey, jobKey: key };
  if (!detail?.present) return { action: "needs_human", score, reasons: ["未识别到右侧岗位详情"], key: historyKey, jobKey: key };
  if (detail.action === "continue") return { action: "contacted", score, reasons: ["岗位已沟通过"], key: historyKey, jobKey: key };
  if (!["communicate", "web_apply"].includes(detail.action)) return { action: "skip", score, reasons: ["没有可用的立即沟通/立即网申按钮"], key: historyKey, jobKey: key };

  const titleText = [
    job?.title,
    detail?.title
  ].filter(Boolean).join(" ");
  const otherReason = companySkipReason(detail.company || job?.company, settings, contactedCompanies(history, accountKey))
    || outsourcingSkipReason(titleText, detail, settings)
    || requirementSkipReason(detail.requirements || job?.requirementsRaw, settings);
  if (otherReason) return { action: "skip", score, reasons: [otherReason], key: historyKey, jobKey: key };

  const descriptionText = [detail?.description, ...(detail?.tags || [])].filter(Boolean).join(" ");

  const excludedTitle = settings.excludeTitleKeywords.filter((word) => includesAny(titleText, [word]));
  const excludedDescription = settings.excludeContentKeywords.filter((word) => includesAny(descriptionText, [word]));
  const excludeGroups = [];
  if (settings.excludeTitleKeywords.length) {
    excludeGroups.push({ label: "标题", hits: excludedTitle });
  }
  if (settings.excludeContentKeywords.length) {
    excludeGroups.push({ label: "JD", hits: excludedDescription });
  }
  const hasExcluded = excludeGroups.length > 0 && (settings.excludeKeywordMode === "and"
    ? excludeGroups.every((group) => group.hits.length > 0)
    : excludeGroups.some((group) => group.hits.length > 0));
  if (hasExcluded) {
    const modeText = settings.excludeKeywordMode === "and" ? "且" : "或";
    const hitText = excludeGroups
      .filter((group) => group.hits.length)
      .map((group) => `${group.label}：${group.hits.join("、")}`)
      .join("；");
    return { action: "skip", score, reasons: [`命中排除关键词（${modeText}）：${hitText}`], key: historyKey, jobKey: key };
  }

  const cityText = job?.cityRaw || [detail.cityRaw, detail.addressRaw].filter(Boolean).join(" ");
  if (settings.cities.length && !includesAny(cityText, settings.cities)) {
    return { action: "skip", score, reasons: [`城市不匹配：${settings.cities.join("、")}`], key: historyKey, jobKey: key };
  }

  const statuses = settings.recruiterActiveStatuses;
  if (statuses.length && !statuses.includes("__ANY__")) {
    const active = detail.recruiterActiveRaw || job?.recruiterActiveRaw;
    if (!active) return { action: "skip", score, reasons: ["没有显示 HR 活跃状态"], key: historyKey, jobKey: key };
    if (!statuses.includes(recruiterStatusBucket(active))) {
      return { action: "skip", score, reasons: [`HR 活跃状态不匹配：${active}`], key: historyKey, jobKey: key };
    }
  }

  // 只看薪资字段；从正文里猜会把「每天 8 小时」当成时薪
  const salaryReason = salarySkipReason(parseSalary(detail.salaryRaw || job?.salaryRaw), settings);
  if (salaryReason) return { action: "skip", score, reasons: [salaryReason], key: historyKey, jobKey: key };

  const includedTitle = settings.includeTitleKeywords.filter((word) => includesAny(titleText, [word]));
  const includedDescription = settings.includeDescriptionKeywords.filter((word) => includesAny(descriptionText, [word]));
  const needsTitleHit = settings.includeTitleKeywords.length > 0;
  const needsDescriptionHit = settings.includeDescriptionKeywords.length > 0;
  const hasIncludeRule = needsTitleHit || needsDescriptionHit;
  const hasIncludeHit = settings.includeKeywordMode === "and"
    ? (!needsTitleHit || includedTitle.length > 0) && (!needsDescriptionHit || includedDescription.length > 0)
    : includedTitle.length || includedDescription.length;
  score += (includedTitle.length + includedDescription.length) * 20;
  if (hasIncludeRule && !hasIncludeHit) {
    const modeText = settings.includeKeywordMode === "and" ? "且" : "或";
    return { action: "skip", score, reasons: [`未命中包含关键词（${modeText}）`], key: historyKey, jobKey: key };
  }

  if (detail.recruiterActiveRaw || job?.recruiterActiveRaw) score += 10;
  if (includedTitle.length) reasons.push(`命中标题关键词：${includedTitle.join("、")}`);
  if (includedDescription.length) reasons.push(`命中 JD 关键词：${includedDescription.join("、")}`);
  if (!includedTitle.length && !includedDescription.length) reasons.push("通过基础规则");
  return { action: "apply", score, reasons, key: historyKey, jobKey: key };
}

async function waitIfPaused() {
  while (session.running && session.paused && !session.stopping) {
    await setSession({ status: "paused" });
    await sleep(500);
  }
}

async function handleStayPrompt(tabId) {
  for (let i = 0; i < 8; i++) {
    const state = await tryExtractState(tabId);
    if (state?.detail?.stayOnPageCenter) {
      await trustedClick(tabId, state.detail.stayOnPageCenter);
      await sleep(600);
      return true;
    }
    await sleep(250);
  }
  return false;
}

// 弹窗里说今天不能再沟通了。「还可沟通 30 位」只是提醒，不算；「开通会员还可多沟通 50 位」是推广，不影响判断
function isDailyLimitText(text) {
  const raw = String(text || "").replace(/\s+/g, "");
  if (/还(?:剩|可以?|能)再?(?:沟通|联系)?\d+/.test(raw)) return false;
  return /(?:今日|今天|当日).{0,24}(?:上限|明[天日]再)|沟通.{0,16}(?:上限|明[天日]再)/.test(raw);
}

async function confirmApplied(tabId) {
  for (let i = 0; i < 16; i++) {
    const state = await tryExtractState(tabId);
    if (state) {
      const url = state.status?.url || "";
      if (state.dialogTexts.some(isDailyLimitText)) throw new StopRunError("BOSS 提示今天的沟通次数已用完，请明天再继续");
      if (state.detail?.action === "continue") {
        return { ok: true, reason: "按钮已变为继续沟通" };
      }
      if (/zhipin\.com\/web\/geek\/jobs/.test(url)) {
        return { ok: true, reason: "点击后跳回职位列表页" };
      }
      if (/zhipin\.com\/web\/geek\/chat/.test(url)) {
        return { ok: true, reason: "已跳转到继续沟通页" };
      }
      if (state.status.blocked) throw new StopRunError(state.status.reason);
    }
    await sleep(300);
  }
  return { ok: false, reason: "点击后未确认" };
}

async function confirmApplyOutcome(tabId, stayed) {
  const confirmed = await confirmApplied(tabId);
  if (confirmed.ok) {
    return { ok: true, confidence: "strong", reason: confirmed.reason };
  }
  if (stayed) {
    return { ok: true, confidence: "soft", reason: "已点击操作按钮，并处理留在此页弹层" };
  }
  return { ok: false, confidence: "none", reason: confirmed.reason };
}

// BOSS 有时发送成功了却不更新当前页面的按钮，刷新一次就能看到真实状态
async function confirmByReload(tabId) {
  await chrome.tabs.reload(tabId).catch(() => {});
  for (let i = 0; i < 20; i++) {
    await sleep(400);
    const state = await tryExtractState(tabId);
    if (state?.status.blocked) throw new StopRunError(state.status.reason);
    if (state?.detail?.action === "continue") return { ok: true, confidence: "strong", reason: "刷新后按钮已变为继续沟通" };
  }
  return { ok: false, confidence: "none", reason: "点击后未确认，刷新后仍显示立即沟通" };
}

function createTab(createProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create(createProperties, (tab) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(tab);
    });
  });
}

function updateTab(tabId, updateProperties) {
  return new Promise((resolve) => {
    chrome.tabs.update(tabId, updateProperties, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function removeTab(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.remove(tabId, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function createWindow(createData) {
  return new Promise((resolve, reject) => {
    chrome.windows.create(createData, (win) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(win);
    });
  });
}

function removeWindow(windowId) {
  return new Promise((resolve) => {
    chrome.windows.remove(windowId, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function windowExists(windowId) {
  return new Promise((resolve) => {
    if (windowId == null) return resolve(false);
    chrome.windows.get(windowId, () => {
      resolve(!chrome.runtime.lastError);
    });
  });
}

function queryTabs(queryInfo) {
  return new Promise((resolve) => {
    chrome.tabs.query(queryInfo, (tabs) => {
      void chrome.runtime.lastError;
      resolve(tabs || []);
    });
  });
}

// 自动化专用窗口：不抢占焦点（focused:false，停留在后台），但保持正常渲染，
// 否则最小化/遮挡会导致合成点击无法生效。所有详情页与 BOSS 打开的聊天页都关在这里，
// 不会跳到用户正在使用的窗口/标签。
async function ensureAutomationWindow() {
  if (await windowExists(automationWindowId)) return automationWindowId;
  const win = await createWindow({
    url: "about:blank",
    focused: false,
    width: 1280,
    height: 900,
    left: 0,
    top: 0
  });
  automationWindowId = win.id;
  automationKeeperTabId = win.tabs && win.tabs[0] ? win.tabs[0].id : null;
  await setSession({ automationWindowId, automationKeeperTabId });
  return automationWindowId;
}

// 关闭本次任务在自动化窗口里新开的标签（详情页 + BOSS 可能新开的聊天页），保留 keeper 标签维持窗口存活。
async function closeAutomationExtraTabs(windowId, keepIds) {
  const tabs = await queryTabs({ windowId });
  for (const tab of tabs) {
    if (!keepIds.has(tab.id)) {
      await removeTab(tab.id);
    }
  }
}

async function closeAutomationWindow() {
  if (automationWindowId == null) return;
  const id = automationWindowId;
  automationWindowId = null;
  automationKeeperTabId = null;
  await removeWindow(id);
  await setSession({ automationWindowId: null, automationKeeperTabId: null });
}

// 岗位下线时 BOSS 会跳回列表页，右侧显示的是别的岗位，不能当成这个岗位去沟通
function isJobPage(state, jobId) {
  return state.status.pageKind === "detail" && (!jobId || state.detail.jobId === jobId);
}

// 刚打开时可能先经过 BOSS 的自动检查页再跳回来，所以等到超时才下结论
async function waitForDetailState(tabId, jobId) {
  let last = null;
  for (let i = 0; i < 40 && !session.stopping; i++) {
    await sleep(300);
    last = (await tryExtractState(tabId)) || last;
    if (last?.status.ok && last.detail?.present && isJobPage(last, jobId)) return last;
  }
  if (last) assertPageUsable(last);
  if (last?.detail?.present && !session.stopping) throw new Error("打开的页面不是这个岗位，可能已下线");
  throw new Error("岗位详情页加载超时");
}

async function enrichJobFromListDetail(listTabId, job) {
  if (!job.center) return job;
  try {
    await setSession({ status: "opening", current: `读取列表详情：${job.title}` });
    const before = await extractState(listTabId).catch(() => null);
    const beforeKey = before?.detail?.key || before?.detail?.title || "";
    await trustedClick(listTabId, job.center);
    for (let i = 0; i < 14; i++) {
      await sleep(250);
      const state = await extractState(listTabId);
      assertPageUsable(state);
      const detail = state.detail || {};
      const detailKey = detail.key || detail.title || "";
      const sameJob = detail.jobId === job.jobId
        || (!detail.jobId && detail.title === job.title && (detailKey !== beforeKey || i >= 4));
      if (detail.present && sameJob) {
        return {
          ...job,
          recruiterActiveRaw: detail.recruiterActiveRaw || job.recruiterActiveRaw || null,
          listDetailTitle: detail.title || null
        };
      }
    }
  } catch (error) {
    if (error instanceof StopRunError) throw error;
    await log(`读取列表详情失败：${job.title}，${String(error && error.message || error)}`, "warn");
  }
  return job;
}

// 用户在清单里勾选过的岗位不再套筛选规则，只确认还能沟通
function decideApproved(job, detail) {
  const base = { score: 0, key: job.key, jobKey: job.jobId };
  if (detail.action === "continue") return { ...base, action: "contacted", reasons: ["岗位已沟通过"] };
  if (!["communicate", "web_apply"].includes(detail.action)) return { ...base, action: "skip", reasons: ["岗位已不能沟通，可能已下线"] };
  return { ...base, action: "apply", reasons: ["在清单里确认过"] };
}

// 没开 AI 就返回空对象。Key 错、没余额时停掉任务，免得每个岗位都失败一次
async function askAiAboutJob(job, detail, settings) {
  if (!settings.aiScore && !settings.aiGreeting) return {};
  aiController = new AbortController();
  try {
    await setSession({ status: "scoring", current: `AI 正在看：${detail.title || job.title}` });
    const record = buildJobRecord("", job, detail);
    return await evaluateJob(await getAiProfile(), record, {
      score: settings.aiScore, minScore: settings.aiMinScore, greeting: settings.aiGreeting
    }, aiController.signal);
  } catch (error) {
    throw error.fatal ? new StopRunError(error.message) : error;
  } finally {
    aiController = null;
  }
}

// 返回处理结果：applied、contacted、matched、skipped、cancelled、failed、unconfirmed；中途停止返回空
async function processJobInDetailTab(listTabId, job, settings) {
  const approved = session.mode === "queue";
  if (!job.detailUrl) {
    throw new Error(`${job.title} 缺少岗位详情链接，无法在临时标签页处理`);
  }

  const windowId = await ensureAutomationWindow();
  const beforeTabs = await queryTabs({ windowId });
  const keepIds = new Set(beforeTabs.map((tab) => tab.id));
  const detailTab = await createTab({ url: job.detailUrl, active: true, windowId });
  const detailTabId = detailTab.id;
  try {
    await setSession({ status: "opening", current: `打开详情：${job.title}` });
    const state = await waitForDetailState(detailTabId, job.jobId);
    await waitInterruptible(rand(settings.waitMinMs, settings.waitMaxMs));
    await waitIfPaused();
    if (session.stopping) return;

    const detail = state.detail;
    // 详情页没写 HR 活跃状态时，才回列表页点开右侧面板补读
    const needsStatus = !approved && !settings.recruiterActiveStatuses.includes("__ANY__") && !detail.recruiterActiveRaw;
    if (needsStatus) job = await enrichJobFromListDetail(listTabId, job);
    const history = await getHistory();
    const decision = approved ? decideApproved(job, detail) : decideJob(job, detail, settings, history);
    await setSession({ scanned: session.scanned + 1, status: "deciding", current: detail.title || job.title });

    if (decision.action === "duplicate") {
      await setSession({ duplicates: session.duplicates + 1 });
      await log(`重复跳过：${job.title}`, "muted");
      return "skipped";
    }

    if (decision.action === "needs_human") {
      throw new Error(`${job.title} 需要人工处理：${decision.reasons.join("；")}`);
    }

    if (decision.action === "contacted") {
      await setSession({ duplicates: session.duplicates + 1 });
      // 上次点了但没确认的，现在证实发出去了：按当时的时间记成已沟通
      const earlier = history[decision.key];
      if (earlier?.status === "applied") await log(`已经投过：${detail.title || job.title}`, "muted");
      else if (earlier?.clicked) await recordResult(decision.key, "applied", "再次打开时确认已沟通", job, detail, { createdAt: earlier.createdAt });
      else await recordResult(decision.key, "contacted", decision.reasons.join("；"), job, detail);
      if (earlier?.status !== "applied") await log(`之前已沟通过：${detail.title || job.title}`, "muted");
      return "contacted";
    }

    if (decision.action === "skip") {
      await setSession({ skipped: session.skipped + 1 });
      await recordResult(decision.key, "skipped", decision.reasons.join("；"), job, detail, { rules: rulesSignature(settings) });
      await log(`跳过：${detail.title || job.title}，${decision.reasons.join("；")}`, "muted");
      return "skipped";
    }

    const ai = approved
      ? { score: job.score, reason: job.scoreReason, greeting: job.greeting }
      : await askAiAboutJob(job, detail, settings);
    if (session.stopping) return;
    const aiFields = { score: ai.score, scoreReason: ai.reason, greeting: ai.greeting };
    if (!approved && settings.aiScore && ai.score < settings.aiMinScore) {
      const reason = `AI 匹配 ${ai.score} 分，低于 ${settings.aiMinScore}：${ai.reason}`;
      await setSession({ skipped: session.skipped + 1 });
      await recordResult(decision.key, "skipped", reason, job, detail, { rules: rulesSignature(settings) });
      await log(`跳过：${detail.title || job.title}，${reason}`, "muted");
      return "skipped";
    }
    const scoreNote = ai.score == null ? "" : `，AI ${ai.score} 分`;

    if (session.mode === "review") {
      const { description, savedAt, ...record } = buildJobRecord(decision.key, job, detail);
      await updateReviewQueue((items) => [
        ...items.filter((item) => item.key !== decision.key),
        { ...record, ...aiFields, accountKey: session.accountKey, webApply: detail.action === "web_apply", checked: true, addedAt: Date.now() }
      ]);
      await setSession({ matched: session.matched + 1 });
      await log(`放进清单：${detail.title || job.title}${scoreNote}`, "ok");
      if (session.matched % (settings.restEvery * 2) === 0 && session.matched < session.target) await takeRest(settings, `已选出 ${session.matched} 个`);
      return "matched";
    }

    await setSession({ status: "applying", current: detail.title || job.title });
    // 点击前最后确认一次：等待期间可能按了暂停、停止，页面也可能变了
    await waitIfPaused();
    if (session.stopping) return;
    const fresh = await waitForDetailState(detailTabId, job.jobId);
    if (session.stopping) return;
    if (fresh.detail.action !== detail.action) throw new Error("沟通按钮发生变化，没有点击");
    // 打开页面到点击之间有几秒，用户可能刚取消勾选或移除了它
    if (approved && !(await getReviewQueue()).some((item) => item.key === job.key && item.checked)) {
      await log(`已取消，没有沟通：${job.title}`, "muted");
      return "cancelled";
    }
    await trustedClick(detailTabId, fresh.detail.actionCenter);
    await sleep(rand(800, 1500));
    const stayed = await handleStayPrompt(detailTabId);
    let outcome = await confirmApplyOutcome(detailTabId, stayed);
    // 点了「立即沟通」但没确认成功的，也可能已经发出去，照样算进今日数
    const clicked = detail.action === "communicate";
    if (!outcome.ok && clicked) outcome = await confirmByReload(detailTabId);
    if (outcome.ok || clicked) {
      const todayApplied = (session.todayApplied || 0) + 1;
      await setSession({ todayApplied, remainingToday: Math.max(0, session.dailyLimit - todayApplied) });
    }
    if (!outcome.ok) {
      await setSession({ failed: session.failed + 1 });
      await recordResult(decision.key, "failed", outcome.reason, job, detail, { clicked, ...aiFields });
      await log(`失败：${detail.title || job.title}，${outcome.reason}`, "err");
      // 网申要去公司自己的网站填，本来就常常确认不了，不算连续失败
      return clicked ? "failed" : "unconfirmed";
    }

    await setSession({ applied: session.applied + 1 });
    await recordResult(decision.key, "applied", outcome.reason, job, detail, aiFields);
    if (approved) await removeReviewItem(job.key); // 要赶在休息之前，否则投完了还显示在清单里
    if (settings.keepJobDetails) {
      try {
        await saveJobRecord(buildJobRecord(decision.key, job, detail));
      } catch (error) {
        await log(`岗位资料没存上：${job.title}，${String(error && error.message || error)}`, "warn");
      }
    }
    const applyNote = recruiterStatusForLog(job, detail) || outcome.reason;
    const actionText = detail.action === "web_apply" ? "网申" : "沟通";
    await log(`已${actionText}：${detail.title || job.title}（${applyNote}${scoreNote}）`, outcome.confidence === "soft" ? "warn" : "ok");

    if (session.applied % settings.restEvery === 0 && session.applied < session.target && session.remainingToday > 0) {
      await takeRest(settings, `已沟通 ${session.applied} 个`);
    }
    return "applied";
  } finally {
    if (attachedTabId === detailTabId) await detachDebugger();
    await closeAutomationExtraTabs(windowId, keepIds);
  }
}

async function takeRest(settings, note) {
  await setSession({ status: "resting", current: `${note}，短暂休息` });
  await waitInterruptible(rand(settings.restMinMs, settings.restMaxMs));
}

async function recordResult(key, status, reason, job, detail, extra = {}) {
  await putHistoryEntry({
    key,
    accountKey: session.accountKey || DEFAULT_SETTINGS.accountKey,
    jobKey: jobKey(job, detail),
    jobId: job?.jobId || null,
    title: detail?.title || job?.title || "",
    company: detail?.company || job?.company || "",
    salaryRaw: detail?.salaryRaw || job?.salaryRaw || "",
    cityRaw: job?.cityRaw || detail?.cityRaw || "",
    status,
    reason,
    createdAt: Date.now(),
    ...extra
  });
}

// 逐个处理岗位：单个出错就跳过，连续几个都失败才停
function createJobRunner(tabId, settings) {
  let consecutiveFailures = 0;
  return async (job) => {
    let failure = "";
    let result;
    try {
      result = await processJobInDetailTab(tabId, job, settings);
      if (result === "failed") failure = "点击后没有确认沟通成功";
    } catch (error) {
      if (error instanceof StopRunError || session.stopping) throw error;
      failure = String(error && error.message || error);
      await setSession({ failed: session.failed + 1 });
      await log(`跳过出错的岗位：${job.title}，${failure}`, "err");
    }
    consecutiveFailures = failure ? consecutiveFailures + 1 : 0;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      throw new StopRunError(`连续 ${MAX_CONSECUTIVE_FAILURES} 个岗位失败，已停止。最后一次：${failure}`);
    }
    return { result, failure };
  };
}

// 暂停时在这里等；该停了返回 false
async function readyForNext() {
  await waitIfPaused();
  if (session.stopping || !session.running) return false;
  if (localDay() !== session.day) {
    await setSession({ day: localDay(), todayApplied: 0, remainingToday: session.dailyLimit });
    await log("过了零点，今日计数重新开始", "ok");
  }
  if (session.mode !== "review" && session.remainingToday <= 0) {
    await log(`今日已达到上限 ${session.dailyLimit}，任务停止`, "ok");
    return false;
  }
  return true;
}

async function scanList(tabId, settings) {
  let stableEndAttempts = 0;
  const seenThisRun = new Set();
  const runJob = createJobRunner(tabId, settings);
  const accountKey = session.accountKey;

  while (await readyForNext()) {
    if ((session.mode === "review" ? session.matched : session.applied) >= session.target) break;
    if (session.scanned >= session.maxScan) break;

    const history = await getHistory();
    const queue = await getReviewQueue();
    if (session.mode === "review" && queue.length >= MAX_QUEUE) {
      await log(`清单已满 ${MAX_QUEUE} 个，请先处理再继续选`, "warn");
      break;
    }
    const state = await extractState(tabId);
    assertPageUsable(state);

    const available = state.jobs.filter((job) => {
      const key = jobKey(job, null);
      if (!key) return false;
      // 与 decideJob 一致地按「账号::岗位」去重，已处理过的岗位直接跳过，
      // 不再重新打开详情，从而支持「停止/中断后重新开始」时接着投未处理岗位。
      return !isHandled(findHistory(history, accountKey, key), settings)
        && !seenThisRun.has(key)
        && !queue.some((item) => item.key === `${accountKey}::${key}`);
    });

    if (!available.length) {
      await setSession({ status: "scrolling", current: "加载更多岗位" });
      const scrollResult = await scrollJobList(tabId, 1);
      await sleep(rand(1800, 3000));
      const afterState = await extractState(tabId);
      assertPageUsable(afterState);
      const progress = classifyJobListProgress(state.jobs, afterState.jobs, scrollResult);

      if (progress.newJobs > 0 || (scrollResult.moved && !scrollResult.atEnd)) {
        stableEndAttempts = 0;
        continue;
      }

      if (progress.reachedStableEnd) stableEndAttempts += 1;
      else stableEndAttempts = 0;

      if (stableEndAttempts >= 3) {
        const loadedCount = Array.isArray(afterState.jobs) ? afterState.jobs.length : 0;
        const reason = loadedCount
          ? `列表已到末尾，当前加载的 ${loadedCount} 个岗位均已处理或本轮已见`
          : "列表已到末尾且未采集到岗位卡片";
        await log(`没有找到新的可处理岗位，任务结束（${reason}）`, "warn");
        break;
      }
      continue;
    }

    stableEndAttempts = 0;
    const job = available[0];
    seenThisRun.add(jobKey(job, null));

    const companies = contactedCompanies(history, accountKey);
    if (session.mode === "review") {
      for (const item of queue) if (item.accountKey === accountKey && !item.company.startsWith("某")) companies.add(companyKey(item.company));
    }
    const skipReason = precheckJob(job, settings, companies);
    if (skipReason) {
      await setSession({ scanned: session.scanned + 1, skipped: session.skipped + 1, current: job.title });
      await log(`跳过：${job.title}，${skipReason}`, "muted");
      continue;
    }

    await runJob(job);
  }
}

// 只投开始时勾选的那一批；中途取消勾选或移除的不投，中途新勾选的等下一次
async function sendQueue(settings) {
  const runJob = createJobRunner(null, settings);
  const tried = new Set();
  while (await readyForNext()) {
    const item = (await getReviewQueue()).find((entry) => entry.checked && session.batch.includes(entry.key) && !tried.has(entry.key));
    if (!item) break;
    tried.add(item.key);
    const { result, failure } = await runJob(item);
    if (!result && !failure) break;
    if (["applied", "contacted", "skipped"].includes(result)) {
      await removeReviewItem(item.key);
    } else if (result !== "cancelled") {
      const problem = result === "unconfirmed" ? "网申要去公司网站填写，请点「打开」自己处理" : failure;
      await updateReviewQueue((items) => items.map((entry) => entry.key === item.key ? { ...entry, checked: false, problem } : entry));
    }
  }
}

const MODE_NAMES = { review: "先看清单", auto: "直接投", queue: "投递清单" };

async function runLoop(tabId, settings) {
  await setSession({ status: "starting", lastError: null });
  try {
    await pruneHistory();
    settings = { ...settings, resumeHash: textHash((await getAiProfile()).resume) };
    await log(`任务开始（扩展 v${EXTENSION_VERSION}，${MODE_NAMES[session.mode]}）`, "ok");
    await log(`账号 ${session.accountKey}：今日已沟通 ${session.todayApplied || 0}/${session.dailyLimit}，本次目标 ${session.target}`, "ok");
    if (session.mode === "queue") await sendQueue(settings);
    else await scanList(tabId, settings);

    await setSession({ status: session.stopping ? "stopped" : "done", endedAt: Date.now() });
    await log(session.stopping ? "任务已停止" : "任务完成", "ok");
  } catch (error) {
    if (session.stopping) {
      await setSession({ status: "stopped", endedAt: Date.now() });
      await log("任务已停止", "ok");
      return;
    }
    await setSession({
      running: false,
      paused: false,
      stopping: false,
      status: "needs_human",
      lastError: String(error && error.message || error),
      endedAt: Date.now()
    });
    await log(`任务停止：${String(error && error.message || error)}`, "err");
  } finally {
    await detachDebugger();
    await closeAutomationWindow();
    if (session.status !== "needs_human") {
      await setSession({ running: false, paused: false, stopping: false });
    }
    runPromise = null;
  }
}

async function startRun(kind) {
  if (session.running || starting || runPromise) return { ok: false, error: "任务已在运行" };
  starting = true;
  try {
    return await prepareRun(kind);
  } finally {
    starting = false;
  }
}

async function prepareRun(kind) {
  stopRequested = false;
  const settings = await getSettings();
  const mode = kind === "queue" ? "queue" : settings.runMode;
  const accountKey = settings.accountKey;

  let tab = null;
  if (mode !== "queue") {
    tab = await getActiveTab();
    if (!tab || !tab.id) return { ok: false, error: "没有活动标签页" };
    if (!/zhipin\.com\/web\/geek\/jobs/.test(tab.url || "")) {
      return { ok: false, error: "请先打开 BOSS 职位列表页：https://www.zhipin.com/web/geek/jobs" };
    }
    if (settings.aiScore || settings.aiGreeting) {
      const profile = await getAiProfile();
      if (!profile.key || !profile.resume) return { ok: false, error: `打开了 AI 功能，但还没填${profile.key ? "简历" : " DeepSeek API Key"}` };
    }
  }

  const todayApplied = countTodayApplied(await getHistory(), accountKey);
  const remainingToday = Math.max(0, settings.dailyLimit - todayApplied);
  if (mode !== "review" && !remainingToday) return { ok: false, error: `今日已达到上限 ${settings.dailyLimit}` };

  let target = settings.targetCount;
  let batch = [];
  if (mode === "queue") {
    batch = (await getReviewQueue()).filter((item) => item.checked && item.accountKey === accountKey).map((item) => item.key);
    target = batch.length;
    if (!target) return { ok: false, error: "清单里没有勾选当前账号的岗位" };
  }
  if (mode !== "review") target = Math.min(target, remainingToday);

  await clearLogs();
  await setSession({
    mode,
    batch,
    matched: 0,
    day: localDay(),
    running: true,
    paused: false,
    stopping: false,
    tabId: tab?.id ?? null,
    scanned: 0,
    applied: 0,
    skipped: 0,
    failed: 0,
    duplicates: 0,
    accountKey,
    todayApplied,
    dailyLimit: settings.dailyLimit,
    remainingToday,
    target,
    maxScan: settings.maxScanCount,
    status: "queued",
    current: null,
    lastError: null,
    startedAt: Date.now(),
    endedAt: null
  });
  runPromise = runLoop(tab?.id ?? null, settings);
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case "GET_STATE":
          const settings = await getSettings();
          const history = await getHistory();
          const accountKey = settings.accountKey || DEFAULT_SETTINGS.accountKey;
          const todayApplied = countTodayApplied(history, accountKey);
          const visibleSession = session.running
            ? session
            : {
              ...session,
              accountKey,
              todayApplied,
              dailyLimit: settings.dailyLimit,
              remainingToday: Math.max(0, settings.dailyLimit - todayApplied),
            };
          sendResponse({
            ok: true,
            settings,
            session: visibleSession,
            jobs: await getJobIndex(),
            logs: await getLogs(),
            queue: await getReviewQueue(),
            recordsVersion: recordsVersion(history)
          });
          break;
        case "SAVE_SETTINGS":
          sendResponse({ ok: true, settings: await saveSettings(message.settings) });
          break;
        case "PRESET":
          sendResponse({ ok: true, settings: await changePreset(message.action, message.arg) });
          break;
        case "GET_AI": {
          const profile = await getAiProfile();
          sendResponse({ ok: true, hasKey: !!profile.key, resume: profile.resume });
          break;
        }
        case "SAVE_AI":
          sendResponse({ ok: true, ...(await saveAiProfile(message)) });
          break;
        case "TEST_AI": {
          const { key } = await getAiProfile();
          if (!key) throw new Error("还没填 DeepSeek API Key");
          await callAi(key, [{ role: "user", content: '请只输出这个 json：{"ok":true}' }]);
          sendResponse({ ok: true });
          break;
        }
        case "GET_RECORDS":
          sendResponse({ ok: true, records: listRecords(await getHistory()) });
          break;
        case "CHECK_REVIEW": // key 为空表示全部
          await updateReviewQueue((items) => items.map((item) => !message.key || item.key === message.key ? { ...item, checked: !!message.checked } : item));
          sendResponse({ ok: true });
          break;
        case "DISMISS_REVIEW":
          await dismissReviewItem(message.key);
          sendResponse({ ok: true });
          break;
        case "CLEAR_REVIEW":
          await updateReviewQueue(() => []);
          sendResponse({ ok: true });
          break;
        case "START_RUN":
        case "START_QUEUE":
          const started = await startRun(message.type === "START_QUEUE" ? "queue" : "scan");
          if (!started.ok) await log(`没能开始：${started.error}`, "err");
          sendResponse(started);
          break;
        case "GET_JOB":
          sendResponse(await getJobRecord(message.key));
          break;
        case "GET_CURRENT_JOB":
          sendResponse(await readCurrentJob());
          break;
        case "DELETE_JOB":
          await deleteJobRecord(String(message.key || ""));
          sendResponse({ ok: true });
          break;
        case "CLEAR_JOBS":
          await clearJobRecords();
          sendResponse({ ok: true });
          break;
        case "PAUSE_RUN":
          await setSession({ paused: true });
          await log("已暂停，点「继续」接着跑", "warn");
          sendResponse({ ok: true });
          break;
        case "RESUME_RUN":
          await setSession({ paused: false });
          await log("继续运行", "ok");
          sendResponse({ ok: true });
          break;
        case "STOP_RUN":
          stopRequested = true;
          if (!runPromise) {
            // 没有活跃的任务循环（已结束或被回收），直接强制清理，避免界面卡住。
            await detachDebugger();
            await closeAutomationWindow();
            await setSession({
              running: false,
              paused: false,
              stopping: false,
              status: "stopped",
              current: null,
              endedAt: Date.now()
            });
            await log("任务已停止（停止时任务已经不在运行）", "warn");
          } else {
            await setSession({ stopping: true, status: "stopping" });
            aiController?.abort();
          }
          sendResponse({ ok: true });
          break;
        case "CLEAR_LOGS":
          await clearLogs();
          sendResponse({ ok: true });
          break;
        case "CLEAR_HISTORY":
          await clearHistory();
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: `未知消息类型：${message.type}` });
      }
    } catch (error) {
      sendResponse({ ok: false, error: String(error && error.message || error) });
    }
  })();
  return true;
});
