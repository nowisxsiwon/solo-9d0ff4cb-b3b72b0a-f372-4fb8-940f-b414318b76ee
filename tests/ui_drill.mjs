// Page-level drill against a running server (default http://127.0.0.1:8080).
// Requires Node 20+ and a jsdom installation resolvable from this file, e.g.:
//   NODE_PATH=/path/to/node_modules node ui_drill.mjs http://127.0.0.1:8080
//
// It renders the real page in jsdom, executes the real static/app.js, and
// drives the full operator workflow:
//   1. ConfigMap key editing (change / add / delete keys),
//   2. volume-job env preview, stale-preview rejection after a selected key
//      changes, successful start when only unselected keys change,
//   3. the Job card showing the env snapshot, which survives later edits and
//      the ConfigMap's deletion during teardown,
//   4. the original teardown drill: admission rejection, delayed Job list with
//      an offline flip, untrusted late responses, relist and final deletion.
import { JSDOM } from "jsdom";

const BASE = (process.argv[2] || "http://127.0.0.1:8080").replace(/\/$/, "");

const failures = [];
const check = (label, cond, detail = "") => {
  console.log(`[${cond ? "PASS" : "FAIL"}] ${label}${detail ? " — " + detail : ""}`);
  if (!cond) failures.push(label);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await fetch(BASE + "/api/reset", { method: "POST" });

const page = await fetch(BASE + "/");
const html = await page.text();
// The script tag is evaluated manually below so the test controls timing.
const pageHtml = html.replace(/<script[^>]*app\.js[^>]*><\/script>/, "");
const appJs = await (await fetch(BASE + "/static/app.js")).text();

const dom = new JSDOM(pageHtml, {
  url: BASE + "/",
  runScripts: "dangerously",
  pretendToBeVisual: true,
  beforeParse(window) {
    window.fetch = (url, opts) => fetch(new URL(url, BASE), opts);
    window.Element.prototype.scrollIntoView = () => {};
  },
});
const { window } = dom;
const document = window.document;
window.eval(appJs);
await sleep(400);

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const text = (selector) => ($(selector)?.textContent || "").trim();
const click = (selector) =>
  $(selector).dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

check("页面标题渲染", document.title.includes("清退演练"), document.title);
check("初始阶段为运行中", text("#phase-text") === "运行中", text("#phase-text"));
check("初始剩余资源 3 个", text("#resource-total") === "3 个剩余", text("#resource-total"));
check("初始扩展接口在线", text("#extension-text").includes("在线"), text("#extension-text"));
check("初始阻塞原因：未开始", text("#blocker-list").includes("尚未进入清退"), text("#blocker-list"));

/* -------------------------------------------------------------------------
 * 1. ConfigMap editor: edit / add / delete keys from the drill page
 * ---------------------------------------------------------------------- */
check("ConfigMap 编辑面板已渲染", text("#cm-editor-title").includes("ConfigMap 键值编辑"));
const logLevelRow = $$(".cm-row").find((row) => row.dataset.key === "LOG_LEVEL");
check("编辑面板列出 LOG_LEVEL 键", Boolean(logLevelRow), text("#cm-editor-root").slice(0, 120));

// Change LOG_LEVEL from info to debug straight from the page.
logLevelRow.querySelector(".cm-value").value = "debug";
logLevelRow.querySelector("button").dispatchEvent(
  new window.MouseEvent("click", { bubbles: true })
);
await sleep(350);
let row = $$(".cm-row").find((item) => item.dataset.key === "LOG_LEVEL");
check("页面保存键值修改", row.querySelector(".cm-value").value === "debug", row.querySelector(".cm-value").value);

// Add a brand-new key via the add-key form.
const addForm = $(".cm-add-form");
addForm.elements.key.value = "REGION";
addForm.elements.value.value = "cn-east-1";
addForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
await sleep(350);
check(
  "页面新增 ConfigMap 键",
  $$(".cm-row").some((item) => item.dataset.key === "REGION"),
  $$(".cm-row").map((item) => item.dataset.key).join(",")
);

// Delete the key again; a delete button exists per row.
row = $$(".cm-row").find((item) => item.dataset.key === "REGION");
row.querySelectorAll("button")[1].dispatchEvent(
  new window.MouseEvent("click", { bubbles: true })
);
await sleep(350);
check(
  "页面删除 ConfigMap 键",
  $$(".cm-row").every((item) => item.dataset.key !== "REGION"),
  $$(".cm-row").map((item) => item.dataset.key).join(",")
);

/* -------------------------------------------------------------------------
 * 2. Volume-job builder: preview, stale selected key, unselected-key change
 * ---------------------------------------------------------------------- */
check("带卷作业面板已渲染", text("#job-builder-title").includes("新建带卷测试作业"));
const builder = $("#job-builder-form");
builder.elements.name.value = "load-test-canary";

// Pick both keys and preview the live values.
const picker = $("#job-builder-keys");
const checkboxes = [...picker.querySelectorAll("input[type=checkbox]")];
for (const box of checkboxes) {
  box.checked = box.value === "LOG_LEVEL" || box.value === "DRAIN_MODE";
}
$("#job-preview-btn").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await sleep(400);
check(
  "预览显示实际取值",
  text("#job-preview-box").includes("LOG_LEVEL") &&
    text("#job-preview-box").includes("debug") &&
    text("#job-preview-box").includes("graceful"),
  text("#job-preview-box").replace(/\s+/g, " ")
);
check("预览后确认按钮可用", $("#job-confirm-btn").disabled === false);

// Change a SELECTED key after previewing: confirming must be refused.
row = $$(".cm-row").find((item) => item.dataset.key === "LOG_LEVEL");
row.querySelector(".cm-value").value = "warn";
row.querySelector("button").dispatchEvent(
  new window.MouseEvent("click", { bubbles: true })
);
await sleep(350);
builder.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
await sleep(450);
check(
  "选中键变化：页面提示重新核对且不创建作业",
  text("#job-builder-result").startsWith("拒绝：") &&
    text("#job-builder-result").includes("重新核对"),
  text("#job-builder-result")
);
check(
  "拒绝后作业列表没有新作业",
  $$("#job-list .item").every((item) => item.dataset.job !== "load-test-canary"),
  $$("#job-list .item").map((item) => item.dataset.job).join(",")
);

// Re-preview, then change only an UNSELECTED key (FEATURE_PREVIEW).
for (const box of checkboxes) {
  box.checked = box.value === "LOG_LEVEL" || box.value === "DRAIN_MODE";
}
$("#job-preview-btn").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await sleep(400);
check("重新预览成功", text("#job-preview-box").includes("warn"));
const featureRow = $$(".cm-row").find((item) => item.dataset.key === "FEATURE_PREVIEW");
featureRow.querySelector(".cm-value").value = "off";
featureRow.querySelector("button").dispatchEvent(
  new window.MouseEvent("click", { bubbles: true })
);
await sleep(350);
builder.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
await sleep(450);
check(
  "只改未选键：按预览值成功启动",
  text("#job-builder-result").includes("已创建带卷作业"),
  text("#job-builder-result")
);

/* -------------------------------------------------------------------------
 * 3. Job card shows the actual env snapshot; later edits don't change it
 * ---------------------------------------------------------------------- */
const canaryCard = $$("#job-list .item").find((item) => item.dataset.job === "load-test-canary");
check("作业卡片显示实际采用的键值", Boolean(canaryCard && canaryCard.querySelector(".env-snapshot")));
check(
  "快照含预览值 LOG_LEVEL=warn 与 DRAIN_MODE=graceful",
  canaryCard.textContent.includes("warn") && canaryCard.textContent.includes("graceful"),
  canaryCard.textContent.replace(/\s+/g, " ").slice(0, 200)
);
check(
  "卡片标注快照独立于源 ConfigMap",
  canaryCard.textContent.includes("快照"),
);

// Edit the source ConfigMap again; the Job snapshot stays at the old value.
row = $$(".cm-row").find((item) => item.dataset.key === "LOG_LEVEL");
row.querySelector(".cm-value").value = "trace";
row.querySelector("button").dispatchEvent(
  new window.MouseEvent("click", { bubbles: true })
);
await sleep(350);
const cardAfterEdit = $$("#job-list .item").find((item) => item.dataset.job === "load-test-canary");
check(
  "源配置再编辑后作业快照仍是原值",
  cardAfterEdit.textContent.includes("warn") && !cardAfterEdit.textContent.includes("trace"),
  cardAfterEdit.textContent.replace(/\s+/g, " ").slice(0, 200)
);

/* -------------------------------------------------------------------------
 * 4. Original teardown drill, with snapshot lookup while ConfigMap is gone
 * ---------------------------------------------------------------------- */
click("#start-teardown");
await sleep(500);
check("点击开始清退后阶段为清退中", text("#phase-text") === "清退中", text("#phase-text"));
check("ConfigMap 已清空", text("#cm-count") === "0", text("#cm-count"));
check(
  "ConfigMap 编辑面板提示已删除但作业快照保留",
  text("#cm-editor-root").includes("ConfigMap 已全部删除"),
  text("#cm-editor-root")
);
const canaryAfterTeardown = $$("#job-list .item").find(
  (item) => item.dataset.job === "load-test-canary"
);
check(
  "清退先删 ConfigMap，作业上仍能查到原值",
  Boolean(canaryAfterTeardown) &&
    canaryAfterTeardown.textContent.includes("warn") &&
    canaryAfterTeardown.textContent.includes("graceful"),
  canaryAfterTeardown ? canaryAfterTeardown.textContent.replace(/\s+/g, " ").slice(0, 200) : "missing"
);
check(
  "带终结器的作业等待卷清理",
  text("#job-list").includes("等待模拟卷清理完成"),
  text("#job-list").slice(0, 160)
);

// Admission rejection now that teardown is active.
const form = $("#admission-form");
form.elements.name.value = "late-job";
form.elements.kind.value = "Job";
form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
await sleep(400);
check(
  "清退期间新建被拒绝并提示",
  text("#admission-result").startsWith("拒绝：") &&
    text("#admission-result").includes("正在清退"),
  text("#admission-result")
);

// Delayed list; flip the interface offline and report cleanup for both
// finalizer Jobs mid-flight.
$("#list-delay").value = "4000";
click("#list-jobs");
await sleep(300);
check(
  "延迟列举显示进行中",
  $("#pending-lists").textContent.includes("作业列举进行中"),
  $("#pending-lists").textContent
);
check("列举按钮在等待期间仍可用", $("#list-jobs").disabled === false);

const t0 = Date.now();
click("#extension-toggle");
await sleep(400);
check(
  "等待中可切换接口离线",
  text("#extension-text").includes("离线") && Date.now() - t0 < 2000,
  text("#extension-text")
);
check("离线后作业显示待核", text("#job-list").includes("待核"), text("#job-list").slice(0, 160));
check(
  "阻塞原因出现扩展接口失联",
  text("#blocker-list").includes("扩展接口失联"),
  text("#blocker-list")
);

const cleanupButtons = $$("#job-list button").filter((button) =>
  button.textContent.includes("报告卷清理")
);
check("两个带卷作业都有卷清理按钮", cleanupButtons.length === 2, String(cleanupButtons.length));
for (const button of cleanupButtons) {
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await sleep(250);
}
check(
  "等待中可报告卷清理完成",
  text("#job-list").includes("已报告卷清理完成"),
  text("#job-list").slice(0, 220)
);

await sleep(4600);
check(
  "迟到回包被标记为不可信",
  $("#pending-lists").textContent.includes("回包不可信"),
  $("#pending-lists").textContent
);
check(
  "列举回包判定为不可信",
  text("#last-observation").includes("不可信"),
  text("#last-observation").replace(/\s+/g, " ")
);
check("命名空间仍未删除", !text("#namespace-state").includes("已删除"), text("#namespace-state"));
check(
  "尝试删除被阻塞并提示原因",
  !$("#attempt-delete").disabled && text("#attempt-delete").includes("尝试删除"),
  text("#attempt-delete")
);

click("#extension-toggle");
await sleep(500);
check("接口恢复在线", text("#extension-text").includes("在线"), text("#extension-text"));
check("恢复后仍提示需要重新列举", text("#blocker-list").includes("重新列举"), text("#blocker-list"));

$("#list-delay").value = "1000";
click("#list-jobs");
await sleep(1800);
check("可信空列表后命名空间已删除", text("#namespace-state").includes("已删除"), text("#namespace-state"));
check("剩余资源归零", text("#resource-total") === "0 个剩余", text("#resource-total"));
check("闸门显示 ConfigMap 已清空", $("#gate-configmaps").classList.contains("ok"));
check("闸门显示作业已清空", $("#gate-jobs").classList.contains("ok"), text("#gate-jobs"));
check("事件日志包含命名空间删除", text("#event-log").includes("已删除"));

window.close();
console.log();
if (failures.length) {
  console.log(`共 ${failures.length} 项未通过：${failures.join("、")}`);
  process.exit(1);
}
console.log("页面级检查全部通过。");
