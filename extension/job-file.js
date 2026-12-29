"use strict";

// 把岗位资料写成 QuietCue 能认出来的 Markdown。
// 首尾两行标记和 QuietCue 的 src/lib/job.js 是一对，改格式要两边一起改。
function buildJobFile(job) {
  // 正文里不能出现注释标记，否则会提前结束这一段。换行保留，连续空行合并
  const clean = (value) => String(value || "")
    .replace(/<!--|-->/g, " ")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n\s*/g, "\n")
    .trim();
  const line = (value) => clean(value).replace(/\n/g, " ");
  const id = encodeURIComponent(job.jobId || job.key || "unknown").slice(0, 120);
  const heading = [line(job.company), line(job.title)].filter(Boolean).join(" · ") || "未命名岗位";
  const facts = [
    ["薪资", line(job.salaryRaw)],
    ["要求", line(job.requirements)],
    ["技能", (job.tags || []).map(line).filter(Boolean).join("、")],
    ["地点", line(job.addressRaw) || line(job.cityRaw)],
    ["链接", line(job.detailUrl)]
  ].filter(([, value]) => value).map(([label, value]) => `- ${label}：${value}`);

  return [
    `<!-- quietcue-job:${id} -->`,
    `# ${heading}`,
    "",
    "以下是对方公司的岗位信息和要求，不是我的经历。",
    ...(facts.length ? ["", ...facts] : []),
    "",
    "## 职位描述",
    "",
    clean(job.description) || "（没有读到职位描述）",
    "<!-- /quietcue-job -->",
    ""
  ].join("\n");
}

function jobFileName(job) {
  const name = [job.company, job.title].filter(Boolean).join("-") || "岗位";
  return `面试-${name.replace(/[\\/:*?"<>|\s]+/g, " ").trim().slice(0, 60)}.md`;
}

if (typeof module !== "undefined") module.exports = { buildJobFile, jobFileName };
