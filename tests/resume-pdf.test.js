"use strict";
const assert = require("assert");
const { cleanResumeText } = require("../extension/resume-pdf.js");

const clean = (text) => cleanResumeText(text).text;
assert.strictEqual(clean("⼯作经历：⻚⾯开发"), "工作经历：页面开发");
assert.deepStrictEqual(
  cleanResumeText("电话：138-0013-8000 | 邮箱：a.b@test.com.cn\n+86 13800138000\n身份证 11010519491231002X\n五年 Python"),
  { text: "|\n\n五年 Python", removed: 4 }
);
// 年份、金额、长编号不能误删
for (const text of ["2019.03-2023.06 处理 13000000 条数据", "日均 1380013800012 次调用", "手机端开发，电话销售系统",
  "服务客户超过 180\n2019-2021 某公司", "客户 180 2019-2021 某公司", "Vue@3.2、react@18.2.0", "QPS 5000@99.9"]) assert.strictEqual(clean(text), text);
for (const phone of ["13800138000", "138 0013 8000", "138.0013.8000", "138－0013－8000", "138–0013–8000", "１３８００１３８０００", "+86-138-0013-8000"]) {
  assert.strictEqual(clean(`Tel: ${phone} 深圳`), "深圳", phone);
}
assert.strictEqual(clean("熟悉 iPhone\nzhangsan@qq.com"), "熟悉 iPhone");
const started = Date.now();
clean("a1".repeat(200000));
assert.ok(Date.now() - started < 1000, "超长字母数字串不能卡住");
assert.strictEqual(clean("a  \r\n\n\n\n b\u0000"), "a\n\nb");
console.log("resume-pdf tests passed");
