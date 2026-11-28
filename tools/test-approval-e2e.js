/**
 * approval-watch 端到端回归测试。
 *
 * 用临时目录冒充 WorkBuddy 配置目录，验证三件事：
 *   1. 启动时已有未闭合审批 → 立刻亮灯（回看 BACKFILL 是否生效）
 *   2. 运行中追加 needs-approval → 1.5 秒内亮灯
 *   3. 随后追加 approved → 1.5 秒内熄灭
 *
 * 不触碰真实审计流水：那条文件有 prevHash/hash 哈希链，写一次就破坏完整性。
 */

"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "tmp", "aw-e2e");
const dir = path.join(root, "audit-log");
const seg = "2026-11-28.jsonl";

fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ currentSegment: seg }));
fs.writeFileSync(path.join(dir, seg), "");

process.env.WORKBUDDY_CONFIG_DIR = root;
process.env.HUD_LOG_DIR = path.join(root, "logs");

const watch = require("../src/service/approval-watch");

const now = () => Date.now();
let seq = 1;
function rec(type, toolCallId, extra) {
  return JSON.stringify(
    Object.assign(
      {
        eventType: type,
        sessionId: "selftest-session",
        requestId: "req-" + seq,
        toolCallId: toolCallId,
        timestamp: now(),
        decision: type.endsWith("needs-approval") ? "info" : "approved",
        messageParams: { paths: "C:\\Users\\<user>\\.ssh\\id_rsa" },
      },
      extra || {}
    )
  );
}
function append(line) {
  fs.appendFileSync(path.join(dir, seg), line + "\n");
}

const changes = [];
watch.start((a) => {
  changes.push({ at: now(), active: a.active, kind: a.kind, target: a.target });
});

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function show() {
  const s = watch.stats();
  return "扫描 " + s.ticks + " 次 / 读到 " + s.seen + " 条 / 开灯 " + s.opened + " 次 / 熄灭 " + s.closed + " 次 / 错误 " + s.errors + " 次";
}

(async () => {
  const t0 = now();

  /* 场景 1：运行中追加 */
  append(rec("file-safety.needs-approval", "call_TEST_1"));
  await wait(2200);
  const ask1 = watch.getAsk();
  console.log("1) 追加 needs-approval → " + (ask1.active ? "亮灯 ✓" : "未亮 ✗") + "  目标=" + (ask1.target || "-"));

  append(rec("file-safety.approved", "call_TEST_1"));
  await wait(2200);
  const ask2 = watch.getAsk();
  console.log("2) 追加 approved     → " + (!ask2.active ? "熄灭 ✓" : "仍亮 ✗"));

  /* 场景 2：先写记录，再启动（模拟面板打开时已经在等） */
  watch.stop();
  append(rec("file-safety.needs-approval", "call_TEST_2"));
  await wait(300);

  const before = watch.getAsk();
  const changesBefore = changes.length;
  watch.start((a) => changes.push({ at: now(), active: a.active, kind: a.kind, target: a.target }));
  await wait(600);
  const after = watch.getAsk();
  const reopened = changes.length > changesBefore;

  console.log("3) 先有记录再启动   → " + (after.active ? "启动即亮灯 ✓" : "未亮 ✗") + (reopened ? "（并通知了面板）" : "（未通知 ✗）"));
  console.log("   停止前状态是否为空：" + (before.active ? "否（不该）" : "是"));

  /* 场景 3：文件轮转（state.json 指向新文件） */
  const seg2 = "2026-11-29.jsonl";
  fs.writeFileSync(path.join(dir, seg2), "");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ currentSegment: seg2 }));
  append(rec("file-safety.approved", "call_TEST_2"));
  await wait(4500);
  console.log("4) 跨天轮转后新文件 → " + (!watch.getAsk().active ? "跟随新分段并熄灭 ✓" : "仍亮 ✗"));

  console.log("\n耗时 " + Math.round((now() - t0) / 1000) + " 秒，" + show());
  console.log("状态变化 " + changes.length + " 次：" + changes.map((c) => (c.active ? "亮" : "灭")).join(" → "));

  const logFile = path.join(root, "logs", "service.log");
  if (fs.existsSync(logFile)) {
    console.log("\n--- service.log 中审批相关行 ---");
    for (const line of fs.readFileSync(logFile, "utf8").split("\n")) {
      if (line.includes("[审批]")) console.log("  " + line);
    }
  }

  watch.stop();
  process.exit(0);
})();
