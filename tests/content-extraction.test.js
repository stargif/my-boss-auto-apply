"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs
  .readFileSync(path.join(__dirname, "../extension/content.js"), "utf8")
  .replace(
    /\}\)\(\);\s*$/,
    "globalThis.__contentTest = { extractDescriptionText, rankJobListScrollerCandidates };})();"
  );

const context = {
  console,
  chrome: {
    runtime: {
      onMessage: { addListener: () => {} }
    }
  }
};

vm.createContext(context);
vm.runInContext(source, context);

const { extractDescriptionText, rankJobListScrollerCandidates } = context.__contentTest;

const description = extractDescriptionText(
  "Agent工程师 25-40K 杭州 3-5年 本科 职位描述 我们正在寻找一位偏底层的 AI 工程师。 岗位职责 1、负责 Agent 沙箱环境建设。 任职要求 1、熟练掌握 Python。 孙女士 刚刚活跃 去App 与BOSS随时沟通"
);

assert.ok(description.includes("职位描述"));
assert.ok(description.includes("熟练掌握 Python"));
assert.ok(!description.includes("孙女士"));
assert.ok(!description.includes("去App"));

const descriptionWithSalesRecruiter = extractDescriptionText(
  "职位描述 负责 Agent 工程建设。 销售总监 刚刚活跃 去App 与BOSS随时沟通"
);

assert.ok(!descriptionWithSalesRecruiter.includes("销售总监"));

const descriptionWithSalesInJd = extractDescriptionText(
  "职位描述 需要支持销售业务的数据自动化。 工作地址 杭州 西湖区"
);

assert.ok(descriptionWithSalesInJd.includes("销售业务"));
assert.ok(!descriptionWithSalesInJd.includes("工作地址"));

const descriptionWithOnlineInJd = extractDescriptionText(
  "职位描述 负责在线教育平台开发。 任职要求 熟练掌握 Python。 孙女士在线 去App"
);
assert.ok(descriptionWithOnlineInJd.includes("熟练掌握 Python"), "JD 里的「在线」不能截断描述");
assert.ok(!descriptionWithOnlineInJd.includes("孙女士"));

const documentCandidate = {
  id: "document",
  matchedAnchors: 4,
  overflowY: "visible",
  isDocument: true,
  scrollRange: 1800
};
const unrelatedLargeCandidate = {
  id: "unrelated",
  matchedAnchors: 1,
  overflowY: "hidden",
  isDocument: false,
  scrollRange: 5000
};
const rankedDocumentFallback = rankJobListScrollerCandidates(
  [unrelatedLargeCandidate, documentCandidate],
  4
);

assert.strictEqual(
  rankedDocumentFallback[0].id,
  "document",
  "the document scroller covering all jobs should beat a larger unrelated ancestor"
);

const realListCandidate = {
  id: "job-list",
  matchedAnchors: 4,
  overflowY: "auto",
  isDocument: false,
  scrollRange: 1200
};
const rankedInnerList = rankJobListScrollerCandidates(
  [documentCandidate, realListCandidate],
  4
);

assert.strictEqual(
  rankedInnerList[0].id,
  "job-list",
  "a native inner scroller covering all jobs should beat document scrolling"
);

console.log("content extraction tests passed");
