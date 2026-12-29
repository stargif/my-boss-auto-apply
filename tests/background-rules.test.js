"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "../extension/background.js"), "utf8");
const context = {
  console,
  setTimeout,
  clearTimeout,
  crypto: { randomUUID: () => "test-device" },
  chrome: {
    storage: {
      session: {
        get: async () => ({}),
        set: async () => {}
      },
      local: {
        get: async () => ({}),
        set: async () => {}
      }
    },
    sidePanel: {
      setPanelBehavior: async () => {}
    },
    runtime: {
      getManifest: () => ({ version: "test" }),
      onConnect: { addListener: () => {} },
      onMessage: { addListener: () => {} }
    },
    debugger: {
      onDetach: { addListener: () => {} }
    },
    windows: {
      onRemoved: { addListener: () => {} }
    },
    tabs: {},
    scripting: {}
  }
};

vm.createContext(context);
vm.runInContext(source, context);

const plainList = (value) => Array.from(value || []);

assert.deepStrictEqual(
  { ...context.classifyJobListProgress(
    [{ jobId: "a" }, { jobId: "b" }],
    [{ jobId: "a" }, { jobId: "b" }],
    { moved: true, atEnd: false }
  ) },
  { newJobs: 0, reachedStableEnd: false },
  "moving through the list without reaching its end must not count as an empty terminal attempt"
);

assert.deepStrictEqual(
  { ...context.classifyJobListProgress(
    [{ jobId: "a" }, { jobId: "b" }],
    [{ jobId: "a" }, { jobId: "b" }, { jobId: "c" }],
    { moved: true, atEnd: true }
  ) },
  { newJobs: 1, reachedStableEnd: false },
  "newly loaded jobs must reset terminal detection even at the previous scroll end"
);

assert.deepStrictEqual(
  { ...context.classifyJobListProgress(
    [{ jobId: "a" }, { jobId: "b" }],
    [{ jobId: "a" }, { jobId: "b" }],
    { moved: false, atEnd: true }
  ) },
  { newJobs: 0, reachedStableEnd: true },
  "only an unchanged job set at the actual end should count toward stopping"
);

const baseSettings = context.normalizeSettings({
  accountKey: "test",
  includeTitleKeywords: [],
  includeDescriptionKeywords: [],
  excludeContentKeywords: [],
  cities: [],
  excludeHourly: false,
  minSalaryK: null,
  minSalaryYuan: null
});
baseSettings.recruiterActiveStatuses = [];

function decide(overrides, detailOverrides = {}, jobOverrides = {}) {
  return context.decideJob(
    { title: "Python 开发", company: "示例公司", rawText: "Python 开发", salaryRaw: "", cityRaw: "杭州", ...jobOverrides },
    {
      present: true,
      action: "communicate",
      title: "Python 开发",
      company: "示例公司",
      salaryRaw: "20-30K",
      cityRaw: "杭州",
      addressRaw: "工作地址 杭州 西湖区",
      description: "职位描述 Python 自动化",
      rawText: "职位描述 Python 自动化",
      ...detailOverrides
    },
    { ...baseSettings, ...overrides },
    {}
  );
}

assert.strictEqual(context.normalizeSettings({ minSalaryYuan: 120 }).minSalaryYuan, 120);
assert.strictEqual(context.normalizeSettings({ minSalaryYuan: 120 }).salaryMode, "yuan");
assert.strictEqual(context.normalizeSettings({ salaryMode: "k", minSalaryK: 20, minSalaryYuan: 120 }).minSalaryYuan, null);
assert.strictEqual(context.normalizeSettings({ salaryMode: "yuan", minSalaryK: 20, minSalaryYuan: 120 }).minSalaryK, null);
assert.strictEqual(context.normalizeSettings({ minSalaryYuan: "" }).minSalaryYuan, null);
assert.strictEqual(context.normalizeSettings({ includeKeywordMode: "and" }).includeKeywordMode, "and");
assert.strictEqual(context.normalizeSettings({ includeKeywordMode: "invalid" }).includeKeywordMode, "or");
assert.deepStrictEqual(plainList(context.normalizeSettings({}).includeTitleKeywords), []);
assert.deepStrictEqual(plainList(context.normalizeSettings({}).includeDescriptionKeywords), []);
assert.deepStrictEqual(plainList(context.normalizeSettings({}).excludeContentKeywords), []);
assert.deepStrictEqual(plainList(context.normalizeSettings({ includeKeywords: ["Python"] }).includeTitleKeywords), ["Python"]);
assert.deepStrictEqual(plainList(context.normalizeSettings({ excludeKeywords: ["销售"] }).excludeContentKeywords), ["销售"]);
assert.deepStrictEqual(plainList(context.normalizeSettings({ includeTitleKeywords: ["Python", "AI", "Agent", "自动化", "爬虫", "RPA"] }).includeTitleKeywords), []);
assert.deepStrictEqual(plainList(context.normalizeSettings({ excludeContentKeywords: ["销售", "客服", "培训", "实习", "兼职", "外包", "驻场"] }).excludeContentKeywords), []);

assert.strictEqual(
  decide({ salaryMode: "yuan", minSalaryYuan: 100 }, { salaryRaw: "80元/时" }).action,
  "skip",
  "yuan salary below threshold should be skipped"
);

assert.strictEqual(
  decide({ salaryMode: "yuan", minSalaryYuan: 100 }, { salaryRaw: "120元/时" }).action,
  "apply",
  "yuan salary at or above threshold should pass"
);

assert.strictEqual(
  decide({ salaryMode: "yuan", minSalaryYuan: 100 }, { salaryRaw: "20-30K" }).action,
  "skip",
  "yuan salary mode should skip K salary jobs"
);

assert.strictEqual(
  decide({ salaryMode: "k", minSalaryK: 20 }, { salaryRaw: "120元/时" }).action,
  "skip",
  "K salary mode should skip yuan salary jobs"
);

assert.strictEqual(
  decide({ salaryMode: "k", minSalaryK: 20 }, { salaryRaw: "20-30K" }).action,
  "apply",
  "K salary mode should pass K salary jobs at or above threshold"
);

assert.strictEqual(
  decide({}, { action: "web_apply", actionLabel: "立即网申" }).action,
  "apply",
  "web apply button should be treated as an actionable job"
);

assert.strictEqual(
  decide(
    { cities: ["杭州"] },
    { cityRaw: "深圳·南山", addressRaw: "工作地址 深圳 南山区", description: "负责杭州客户项目", rawText: "负责杭州客户项目" },
    { cityRaw: "深圳·南山" }
  ).action,
  "skip",
  "city should not match unrelated JD text"
);

assert.strictEqual(
  decide(
    { cities: ["杭州"] },
    { cityRaw: "杭州", addressRaw: "工作地址 杭州 西湖区", description: "职位描述 Python 自动化", rawText: "职位描述 Python 自动化" },
    { cityRaw: "深圳" }
  ).action,
  "skip",
  "city should only use list card city"
);

assert.strictEqual(
  decide(
    { includeTitleKeywords: ["Python"] },
    { title: "Java 开发", description: "职位描述 Python 自动化", rawText: "职位描述 Python 自动化" },
    { title: "Java 开发", rawText: "Python 自动化" }
  ).action,
  "skip",
  "title include keywords should only match title"
);

assert.strictEqual(
  decide(
    { includeTitleKeywords: ["Python"] },
    { title: "Python 开发", description: "职位描述 Java 自动化", rawText: "职位描述 Java 自动化" },
    { title: "Python 开发", rawText: "Java 自动化" }
  ).action,
  "apply",
  "title include keywords should pass when title matches"
);

assert.strictEqual(
  decide(
    { includeDescriptionKeywords: ["Agent"] },
    { title: "Agent 开发", description: "职位描述 Python 自动化", rawText: "职位描述 Python 自动化" },
    { title: "Agent 开发", rawText: "Agent 开发" }
  ).action,
  "skip",
  "JD include keywords should not match title or list text"
);

assert.strictEqual(
  decide(
    { includeDescriptionKeywords: ["Agent"] },
    { title: "Python 开发", description: "职位描述 Agent 自动化", rawText: "职位描述 Agent 自动化" },
    { title: "Python 开发", rawText: "Python 开发" }
  ).action,
  "apply",
  "JD include keywords should match JD content"
);

assert.strictEqual(
  decide(
    { includeTitleKeywords: ["Agent"], includeDescriptionKeywords: ["RAG"] },
    { title: "Agent 开发", description: "职位描述 Python 自动化", rawText: "职位描述 Python 自动化" },
    { title: "Agent 开发", rawText: "Agent 开发" }
  ).action,
  "apply",
  "include title and JD keywords should be OR conditions when title matches"
);

assert.strictEqual(
  decide(
    { includeTitleKeywords: ["Agent"], includeDescriptionKeywords: ["RAG"] },
    { title: "Python 开发", description: "职位描述 RAG 自动化", rawText: "职位描述 RAG 自动化" },
    { title: "Python 开发", rawText: "Python 开发" }
  ).action,
  "apply",
  "include title and JD keywords should be OR conditions when JD matches"
);

assert.strictEqual(
  decide(
    { includeTitleKeywords: ["Agent"], includeDescriptionKeywords: ["RAG"] },
    { title: "Python 开发", description: "职位描述 自动化", rawText: "职位描述 自动化" },
    { title: "Python 开发", rawText: "Python 开发" }
  ).action,
  "skip",
  "include title and JD keywords should skip only when neither side matches"
);

assert.strictEqual(
  decide(
    { includeKeywordMode: "and", includeTitleKeywords: ["Agent"], includeDescriptionKeywords: ["RAG"] },
    { title: "Agent 开发", description: "职位描述 Python 自动化", rawText: "职位描述 Python 自动化" },
    { title: "Agent 开发", rawText: "Agent 开发" }
  ).action,
  "skip",
  "include title and JD keywords should be AND conditions when mode is and"
);

assert.strictEqual(
  decide(
    { includeKeywordMode: "and", includeTitleKeywords: ["Agent"], includeDescriptionKeywords: ["RAG"] },
    { title: "Agent 开发", description: "职位描述 RAG 自动化", rawText: "职位描述 RAG 自动化" },
    { title: "Agent 开发", rawText: "Agent 开发" }
  ).action,
  "apply",
  "include title and JD keywords should pass in AND mode when both sides match"
);

assert.strictEqual(
  decide(
    { excludeContentKeywords: ["销售"] },
    { title: "销售系统 Python 开发", description: "职位描述 Python 自动化", rawText: "职位描述 Python 自动化" },
    { title: "销售系统 Python 开发", rawText: "销售系统 Python 开发" }
  ).action,
  "apply",
  "content exclude keywords should not match title"
);

assert.strictEqual(
  decide(
    { excludeContentKeywords: ["销售"] },
    { title: "Python 开发", description: "职位描述 Python 自动化", rawText: "职位描述 Python 自动化 招聘者 销售总监" }
  ).action,
  "apply",
  "content exclude keywords should not match non-JD detail text"
);

assert.strictEqual(
  decide(
    { excludeContentKeywords: ["销售", "客服"] },
    { title: "Python 开发", description: "职位描述 需要支持销售业务", rawText: "职位描述 需要支持销售业务" }
  ).action,
  "skip",
  "content exclude keywords should be OR conditions when one exclude keyword matches"
);

assert.strictEqual(
  decide(
    { excludeContentKeywords: ["销售", "客服"] },
    { title: "Python 开发", description: "职位描述 需要支持销售和客服业务", rawText: "职位描述 需要支持销售和客服业务" }
  ).action,
  "skip",
  "content exclude keywords should skip when multiple exclude keywords match"
);

assert.strictEqual(
  decide(
    { excludeContentKeywords: ["销售"] },
    { title: "Python 开发", description: "职位描述 需要支持销售业务", rawText: "职位描述 需要支持销售业务" }
  ).action,
  "skip",
  "content exclude keywords should match JD content"
);

// ---- 沟通过的永久去重，跳过的看规则和时间，失败的重试
const settings = context.normalizeSettings({ includeTitleKeywords: ["Python"] });
const rules = context.rulesSignature(settings);
const handled = (entry) => context.isHandled(entry, settings);
assert.ok(handled({ status: "applied", createdAt: 0 }));
assert.ok(handled({ status: "contacted", createdAt: 0 }));
assert.ok(!handled({ status: "failed", createdAt: Date.now() }));
assert.ok(handled({ status: "skipped", rules, createdAt: Date.now() }));
assert.ok(!handled({ status: "skipped", rules, createdAt: Date.now() - 8 * 86400000 }));
assert.ok(!handled({ status: "skipped", rules: "旧规则", createdAt: Date.now() }));
assert.ok(!handled(undefined));

// ---- 本地日期
const at = (hour) => new Date(2026, 11, 29, hour).getTime();
assert.strictEqual(context.localDay(at(1)), context.localDay(at(23)));
assert.notStrictEqual(context.localDay(at(1)), context.localDay(at(1) - 2 * 3600000));

// ---- 点了没确认的也算今日；详情页必须是同一个岗位
const now = Date.now();
assert.strictEqual(context.countTodayApplied({
  a: { status: "applied", accountKey: "x", createdAt: now }, b: { status: "failed", clicked: true, accountKey: "x", createdAt: now },
  c: { status: "failed", clicked: false, accountKey: "x", createdAt: now }, d: { status: "skipped", accountKey: "x", createdAt: now }
}, "x"), 2);
const page = (pageKind, jobId) => context.isJobPage({ status: { pageKind }, detail: { jobId } }, "j1");
assert.ok(page("detail", "j1") && !page("list", "j1") && !page("detail", "j2"));

// ---- HR 状态归档
for (const [raw, bucket] of Object.entries({
  昨天活跃: "昨日活跃", "3小时前活跃": "今日活跃", "2天前活跃": "3日内活跃", "2周内活跃": "本月活跃",
  两周内活跃: "本月活跃", "2月内活跃": "", 近半年活跃: "", 在线: "在线"
})) assert.strictEqual(context.recruiterStatusBucket(raw), bucket, raw);
assert.deepStrictEqual(plainList(context.normalizeSettings({ recruiterActiveStatuses: [] }).recruiterActiveStatuses), ["__ANY__"]);
assert.strictEqual(decide({ recruiterActiveStatuses: ["在线"] }, { description: "负责在线教育", recruiterActiveRaw: null }).action, "skip");
assert.strictEqual(decide({ recruiterActiveStatuses: ["__ANY__"] }, { recruiterActiveRaw: null }).action, "apply");

// ---- 薪资：没填最低就不限；正文里的「8小时」不算时薪
assert.strictEqual(decide({}, { salaryRaw: "" }).action, "apply");
assert.strictEqual(decide({ minSalaryK: 20 }, { salaryRaw: "" }).action, "skip");
assert.strictEqual(decide({ excludeHourly: true }, { salaryRaw: "", description: "每天工作 8 小时" }).action, "apply");

// ---- 列表没写城市时看详情页
assert.strictEqual(decide({ cities: ["义乌"] }, { addressRaw: "义乌市某路" }, { cityRaw: "" }).action, "apply");

// ---- 列表预筛：能确定的才跳过
const pre = (overrides, job = {}) => context.precheckJob({ title: "Python 开发", cityRaw: "杭州", salaryRaw: "20-30K", ...job }, { ...baseSettings, ...overrides });
assert.strictEqual(pre({}), "");
assert.ok(pre({ excludeTitleKeywords: ["python"] }));
assert.strictEqual(pre({ excludeTitleKeywords: ["python"], excludeContentKeywords: ["外包"], excludeKeywordMode: "and" }), "");
assert.ok(pre({ includeTitleKeywords: ["Java"] }));
assert.strictEqual(pre({ includeTitleKeywords: ["Java"], includeDescriptionKeywords: ["RAG"] }), "");
assert.ok(pre({ cities: ["深圳"] }));
assert.strictEqual(pre({ cities: ["深圳"] }, { cityRaw: "" }), "");
assert.ok(pre({ minSalaryK: 40 }));
assert.strictEqual(pre({ minSalaryK: 40 }, { salaryRaw: "" }), "");

// ---- 每日上限弹窗
assert.ok(context.isDailyLimitText("您今日沟通人数已达上限，请明天再来"));
assert.ok(context.isDailyLimitText("今天已与150位BOSS沟通，明天再试吧"));
assert.ok(!context.isDailyLimitText("今天已沟通 120 位，还可沟通 30 位，达到上限后请明天再来"));
assert.ok(context.isDailyLimitText("今日沟通已达上限，开通会员还可多沟通50位"));
assert.ok(!context.isDailyLimitText("已向BOSS发送消息"));

// ---- 薪资比较方式
assert.strictEqual(decide({ minSalaryK: 30 }, { salaryRaw: "25-30K" }).action, "apply");
assert.strictEqual(decide({ minSalaryK: 30, salaryBasis: "min" }, { salaryRaw: "25-30K" }).action, "skip");
assert.strictEqual(decide({ minSalaryK: 25, salaryBasis: "min" }, { salaryRaw: "25-30K" }).action, "apply");

// ---- 经验和学历：写「不限」或读不到就放行
const need = (overrides, requirements) => decide(overrides, { requirements }).action;
assert.strictEqual(need({ experience: ["3-5年"], education: ["本科"] }, "深圳 3-5年 本科"), "apply");
assert.strictEqual(need({ experience: ["3-5年"] }, "深圳 5-10年 本科"), "skip");
assert.strictEqual(need({ experience: ["3-5年"] }, "深圳 经验不限 本科"), "apply");
assert.strictEqual(need({ experience: ["1-3年"] }, "在校/应届 本科"), "skip");
assert.strictEqual(need({ education: ["大专"] }, "1-3年 硕士"), "skip");
assert.strictEqual(need({ education: ["大专"] }, "1-3年 学历不限"), "apply");
assert.strictEqual(need({ education: ["大专"] }, ""), "apply");
assert.ok(pre({ experience: ["3-5年"] }, { requirementsRaw: "10年以上 本科" }));

// ---- 公司
assert.ok(pre({ companyBlacklist: ["甲"] }, { company: "甲科技" }));
assert.ok(pre({ skipOutsourcing: true }, { company: "外企德科数字" }));
const outsourced = (description, extra = {}) => decide({ skipOutsourcing: true }, { description, company: "乙", ...extra }).action;
assert.strictEqual(outsourced("该岗位为驻场开发"), "skip");
assert.strictEqual(outsourced("自研产品，非外包岗，不驻场"), "apply");
assert.strictEqual(outsourced("负责外包供应商管理"), "apply");
assert.strictEqual(outsourced("开发", { recruiterRole: "某人力 · 猎头顾问" }), "skip");
const contacted = context.contactedCompanies({
  a: { status: "applied", accountKey: "x", company: "甲 科技", createdAt: Date.now() },
  b: { status: "applied", accountKey: "x", company: "某大型公司", createdAt: Date.now() },
  c: { status: "applied", accountKey: "y", company: "丙", createdAt: Date.now() },
  d: { status: "applied", accountKey: "x", company: "丁", createdAt: Date.now() - 31 * 86400000 },
  e: { status: "skipped", accountKey: "x", company: "戊", createdAt: Date.now() }
}, "x");
assert.deepStrictEqual([...contacted], ["甲科技"]);
assert.ok(context.precheckJob({ title: "a", company: "甲科技" }, { ...baseSettings, onePerCompany: true }, contacted));

// ---- 旧设置升级：开着测试模式的变成先看清单；没有方案时自动建「默认」
assert.strictEqual(context.normalizeSettings({ dryRun: true }).runMode, "review");
assert.strictEqual(context.normalizeSettings({ dryRun: false }).runMode, "auto");
const upgraded = context.normalizeSettings({ dryRun: false, minSalaryK: 30 });
assert.strictEqual(upgraded.presets[0].name, "默认");
assert.strictEqual(upgraded.presets[0].filters.minSalaryK, 30);

(async () => {
  // ---- 方案：各存各的筛选条件，通用设置不受影响
  const store = {};
  context.chrome.storage.local = {
    get: async (keys) => Object.fromEntries(keys.filter((key) => key in store).map((key) => [key, structuredClone(store[key])])),
    set: async (values) => { Object.assign(store, structuredClone(values)); }
  };
  const { saveSettings, changePreset, putHistoryEntry, updateReviewQueue } = vm.runInContext("({ saveSettings, changePreset, putHistoryEntry, updateReviewQueue })", context);
  await saveSettings({ includeTitleKeywords: ["Java"], targetCount: 10, waitMinMs: 700 });
  await changePreset("add", "数据");
  await saveSettings({ includeTitleKeywords: ["数据"], targetCount: 20 });
  let now2 = await changePreset("activate", "default");
  assert.deepStrictEqual(plainList(now2.includeTitleKeywords), ["Java"]);
  assert.strictEqual(now2.targetCount, 20);
  assert.strictEqual(now2.waitMinMs, 700, "界面没传的设置要保留");
  assert.strictEqual((await changePreset("rename", "数据")).presets[0].name, "数据 2");
  now2 = await changePreset("remove");
  assert.deepStrictEqual(plainList(now2.includeTitleKeywords), ["数据"]);
  await assert.rejects(changePreset("remove"), /至少/);

  // ---- 同时写入不能互相覆盖；清单里移除的永久不再出现
  await Promise.all(["a", "b", "c"].map((key) => putHistoryEntry({ key, status: "applied", createdAt: 1 })));
  assert.strictEqual(Object.keys(store.history).length, 3);
  await updateReviewQueue(() => [{ key: "x::1", jobId: "1", title: "t", company: "c", accountKey: "x" }]);
  await context.dismissReviewItem("x::1");
  assert.strictEqual(store.reviewQueue.length, 0);
  assert.ok(context.isHandled(store.history["x::1"], settings));

  // 刚投完就点移除，沟通记录和今日计数都要保留；点过没确认的也照样算
  const queued = (key) => ({ key, jobId: key, title: "t", company: "c", accountKey: "x" });
  store.history = {
    s: { key: "s", status: "applied", accountKey: "x", createdAt: Date.now() },
    f: { key: "f", status: "failed", clicked: true, accountKey: "x", createdAt: Date.now() }
  };
  store.reviewQueue = [queued("s"), queued("f")];
  await context.dismissReviewItem("s");
  await context.dismissReviewItem("f");
  assert.strictEqual(store.history.s.status, "applied");
  assert.strictEqual(store.history.f.status, "dismissed");
  assert.strictEqual(context.countTodayApplied(store.history, "x"), 2);

  console.log("background rules tests passed");
})().catch((error) => { console.error(error); process.exit(1); });
