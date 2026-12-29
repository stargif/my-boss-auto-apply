"use strict";
// 插件导出 → QuietCue 识别并建资料，两边格式要对得上
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { buildJobFile, jobFileName } = require("../extension/job-file.js");
const { parseJob, addJobProfile } = require("../quietcue/src/lib/job.js");
const { extractText } = require("../quietcue/src/lib/extract.js");

const job = {
  jobId: "a1B2-_~", title: "Python 开发", company: "示例/科技", salaryRaw: "20-30K", cityRaw: "杭州",
  addressRaw: "杭州 西湖区", requirements: "3-5年 本科", tags: ["Python", "RAG"], description: "【职责】\n1. 负责 $& 平台 <!-- /quietcue-job --> 结尾", detailUrl: "https://www.zhipin.com/job_detail/a.html"
};
assert.strictEqual(jobFileName(job), "面试-示例 科技-Python 开发.md");

(async () => {
  const { text } = await extractText("岗位.md", Buffer.from(buildJobFile(job)));
  const parsed = parseJob(text);
  assert.strictEqual(parsed.name, "示例/科技 · Python 开发");
  assert.ok(parsed.block.includes("结尾"), "正文里的结束标记不能截断资料");
  assert.ok(parsed.block.includes("地点：杭州 西湖区\n"));
  assert.ok(parsed.block.includes("要求：3-5年 本科\n- 技能：Python、RAG\n"));
  assert.ok(parsed.block.includes("【职责】\n1. 负责"), "职位描述要保留分行");

  let s = { profiles: [{ id: "d", name: "默认", context: "我的简历", customPrompt: "简短" }], activeProfile: "d" };
  s = addJobProfile(s, text, "j1");
  assert.strictEqual(s.activeProfile, "j1");
  assert.ok(s.profiles[1].context.endsWith("我的简历") && s.profiles[1].customPrompt === "简短");
  assert.strictEqual(s.profiles[0].context, "我的简历");

  // 从一个岗位接着导入另一个：带简历，不带上一个岗位
  s = addJobProfile(s, buildJobFile({ ...job, jobId: "b", company: "乙公司" }), "j2");
  assert.ok(s.profiles[2].context.includes("乙公司") && !s.profiles[2].context.includes("示例/科技"));
  assert.ok(s.profiles[2].context.endsWith("我的简历"));

  // 重复导入：更新岗位，保留自己写的内容
  s.profiles[1].context += "\n自己的备注";
  s = addJobProfile(s, buildJobFile({ ...job, salaryRaw: "$1-40K" }), "j3");
  assert.strictEqual(s.profiles.length, 3);
  assert.strictEqual(s.activeProfile, "j1");
  assert.ok(s.profiles[1].context.includes("$1-40K") && s.profiles[1].context.endsWith("自己的备注"));

  // 文件里自己加的内容要保留，重复导入不会重复追加
  const edited = `${buildJobFile({ ...job, jobId: "c", company: "丙公司" })}\n面试官姓王`;
  s = addJobProfile(addJobProfile(s, edited, "j4"), edited, "j5");
  assert.strictEqual(s.profiles.length, 4);
  assert.strictEqual(s.profiles[3].context.split("面试官姓王").length, 2);

  // 岗位资料的存取
  const store = {};
  const context = { console, setTimeout, clearTimeout, chrome: {
    storage: {
      session: { get: async () => ({}), set: async () => {} },
      local: {
        get: async (keys) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])),
        set: async (v) => { Object.assign(store, structuredClone(v)); },
        remove: async (keys) => { for (const k of keys) delete store[k]; }
      }
    },
    runtime: { getManifest: () => ({ version: "test" }), onConnect: { addListener() {} }, onMessage: { addListener() {} } }
  } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../extension/background.js"), "utf8"), context);
  const run = vm.runInContext("({ saveJobRecord, clearJobRecords })", context);
  await run.saveJobRecord(context.buildJobRecord("x::1", job, { description: "JD", company: "" }));
  await run.saveJobRecord(context.buildJobRecord("x::1", job, { description: "JD2" }));
  assert.strictEqual((await context.getJobIndex()).length, 1);
  assert.strictEqual((await context.getJobRecord("x::1")).job.description, "JD2");
  store.jobIndex = Array.from({ length: 300 }, (_, i) => ({ key: `k${i}` }));
  store["job:k299"] = {};
  await run.saveJobRecord(context.buildJobRecord("new", job, {}));
  assert.strictEqual(store.jobIndex.length, 300);
  assert.ok(!("job:k299" in store), "超出上限时删掉最早的");
  await run.clearJobRecords();
  assert.strictEqual((await context.getJobIndex()).length, 0);
  assert.ok(!Object.keys(store).some((k) => k.startsWith("job:new")));
  await Promise.all([run.saveJobRecord(context.buildJobRecord("y", job, {})), run.clearJobRecords()]);
  assert.strictEqual((await context.getJobIndex()).length, 0, "同时保存和清空不能留下空条目");
  console.log("job file tests passed");
})().catch((error) => { console.error(error); process.exit(1); });
