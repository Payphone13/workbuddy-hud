/**
 * 快照接线的回归测试 —— 审计流水的"客户端在问"有没有真的进到 /api/state。
 *
 * 前面的 test-approval-watch / test-approval-e2e 只验证"模块自己认得对不对"，
 * 不验证 server.js 有没有把它拼进快照。这一步单独测，是因为最容易出错的
 * 恰恰是拼接：字段名、会话配对、状态覆盖，任何一处漏了，模块再准面板也不亮。
 *
 * 断言四件事：
 *   1. 审计里出现 needs-approval → 快照顶层 clientAsk.active 为 true；
 *   2. 会话 ID 对得上 → 那个会话的 status 被改成 waiting，并带 auditAsk；
 *   3. 会话 ID 对不上 → 顶层仍为 true，但不挂到任何会话上（不撒谎）；
 *   4. 出现 approved → 全部复位，且不留残留状态（快照是副本，不能污染 Store）。
 *
 * 全程在 tmp/ 的临时目录里跑，不碰真实审计流水（那条文件有哈希链）。
 */

"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "tmp", "snap-ask");
const auditDir = path.join(root, "audit-log");
const seg = "2026-11-28.jsonl";

fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(auditDir, { recursive: true });
fs.writeFileSync(path.join(auditDir, "state.json"), JSON.stringify({ currentSegment: seg }));
fs.writeFileSync(path.join(auditDir, seg), "");

process.env.WORKBUDDY_CONFIG_DIR = root;
process.env.WB_HUD_DIR = path.join(root, "hud");
process.env.HUD_LOG_DIR = path.join(root, "logs");
process.env.WB_HUD_PORT = "47899";

const { store, withPending, onAskChange } = require("../src/service/server");
const watch = require("../src/service/approval-watch");

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "  ✓ " : "  ✗ ") + name + (detail ? "  —— " + detail : ""));
  if (!ok) failures++;
}

const SESSION = "session-under-test";
const OTHER = "session-somewhere-else";

function rec(type, toolCallId, sessionId, params) {
  return JSON.stringify({
    eventType: type,
    sessionId: sessionId,
    requestId: "req-" + toolCallId,
    toolCallId: toolCallId,
    timestamp: Date.now(),
    messageParams: params || { paths: "C:\\Users\\<user>\\.ssh\\id_rsa, D:\\b.txt" },
  });
}
function append(line) {
  fs.appendFileSync(path.join(auditDir, seg), line + "\n");
}
function snap() {
  return withPending(store.snapshot());
}
function session(id) {
  return snap().sessions.find((s) => s.id === id) || null;
}
/** 数一下日志里"会话对不上"的告警出现了几次 —— 这条不能每次都写 */
function warnCount() {
  try {
    const text = fs.readFileSync(path.join(root, "logs", "service.log"), "utf8");
    return text.split("没有对应会话").length - 1;
  } catch (_) {
    return 0;
  }
}

/* 先造一个"正在跑"的会话，模拟 PreToolUse 已经放行、客户端随后弹框 */
store.applyHook({
  session_id: SESSION,
  event: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "powershell -Command Remove-Item D:\\b.txt" },
  call_id: "call_1",
  cwd: "D:\\work",
  ts: Date.now(),
});

console.log("1) 会话 ID 对得上");
append(rec("file-safety.needs-approval", "call_A", SESSION));
watch.poke();
let s = snap();
check("顶层 clientAsk.active", s.clientAsk && s.clientAsk.active === true);
check("顶层 kind = file", s.clientAsk && s.clientAsk.kind === "file", s.clientAsk && s.clientAsk.kind);
check(
  "顶层 target 只取第一个路径",
  s.clientAsk && s.clientAsk.target === "C:\\Users\\<user>\\.ssh\\id_rsa",
  s.clientAsk && s.clientAsk.target
);
check("带 waitedMs 数值", s.clientAsk && typeof s.clientAsk.waitedMs === "number", String(s.clientAsk && s.clientAsk.waitedMs));
let target = session(SESSION);
check("该会话 status 被改成 waiting", target && target.status === "waiting", target && target.status);
check("该会话带 auditAsk", target && target.auditAsk && target.auditAsk.active === true);

/* 风险等级由服务端算好塞进同一个对象：目标正是 ~/.ssh 里的私钥 */
check("SSH 密钥路径判为 high", s.clientAsk.level === "high", s.clientAsk.level);
check("理由说清是密钥目录", /SSH/.test(s.clientAsk.why || ""), s.clientAsk.why);

/* 变化回调：对得上时只推快照，不该往日志里写告警 */
onAskChange(watch.getAsk());
check("ID 对得上时日志里没有告警", warnCount() === 0, "warn=" + warnCount());

console.log("\n2) 会话 ID 对不上");
append(rec("file-safety.approved", "call_A", SESSION)); // 先收掉上面那条
watch.poke();
append(rec("command-safety.needs-approval", "call_B", OTHER, { command: "powershell.exe  -Command   Get-ChildItem C:\\" }));
watch.poke();
s = snap();
check("顶层 clientAsk.active（不丢）", s.clientAsk && s.clientAsk.active === true);
check("kind = command", s.clientAsk && s.clientAsk.kind === "command", s.clientAsk && s.clientAsk.kind);
check("命令空白被压成一个空格", s.clientAsk && s.clientAsk.target === "powershell.exe -Command Get-ChildItem C:\\", s.clientAsk && s.clientAsk.target);
check("没有任何会话被挂上 auditAsk", s.sessions.every((x) => !x.auditAsk));
check("也没有会话被改成 waiting", s.sessions.every((x) => x.id === SESSION ? x.status !== "waiting" : true), session(SESSION) && session(SESSION).status);

/* 变化回调：对不上要留一条痕，但同一次只能留一条（快照每 1.5 秒推一次） */
onAskChange(watch.getAsk());
onAskChange(watch.getAsk());
check("ID 对不上时日志只记一次", warnCount() === 1, "warn=" + warnCount());

console.log("\n2.5) 危险命令：cmd /c 外壳要剥掉才认得出");
append(rec("command-safety.approved", "call_B", OTHER, { command: "powershell.exe -Command Get-ChildItem C:\\" }));
watch.poke();
append(rec("command-safety.needs-approval", "call_C", OTHER, { command: 'cmd.exe /c del /f /q "D:\\tmp\\a"' }));
watch.poke();
s = snap();
check("level = high", s.clientAsk.level === "high", s.clientAsk.level);
check("理由说清是删除", /删除/.test(s.clientAsk.why || ""), s.clientAsk.why);

console.log("\n2.6) 只读：op 要一路带到快照里，并且不判危险");
append(rec("command-safety.approved", "call_C", OTHER, { command: 'cmd.exe /c del /f /q "D:\\tmp\\a"' }));
watch.poke();
const readRec = JSON.parse(rec("file-safety.needs-approval", "call_D", SESSION, { paths: "C:\\Users\\<user>\\AppData\\Local\\X\\auth\\info" }));
readRec.messageKey = "securityCenter.audit.fileSafety.needsApproval.read";
append(JSON.stringify(readRec));
watch.poke();
s = snap();
check("op = read", s.clientAsk.op === "read", s.clientAsk.op);
check("读 AppData 里的文件不判危险", s.clientAsk.level === "normal", s.clientAsk.level);
check("文件类的措辞由 op 决定（会话里带着同一个 op）", session(SESSION) && session(SESSION).auditAsk.op === "read");

console.log("\n3) 结束后复位");
append(rec("file-safety.approved", "call_D", SESSION, { paths: "C:\\Users\\<user>\\AppData\\Local\\X\\auth\\info" }));
watch.poke();
s = snap();
check("clientAsk.active 变 false", s.clientAsk && s.clientAsk.active === false);
check("会话回到原来的 working，不留 waiting 残留", session(SESSION) && session(SESSION).status === "working", session(SESSION) && session(SESSION).status);
check("auditAsk 不再出现", s.sessions.every((x) => !x.auditAsk));
onAskChange(watch.getAsk());
check("熄灭后不再新增告警", warnCount() === 1, "warn=" + warnCount());

console.log("\n4) 只读与降级");
check("审计目录存在时错误计数为 0", watch.stats().errors === 0, "errors=" + watch.stats().errors);
const before = fs.readFileSync(path.join(auditDir, seg), "utf8");
snap();
snap();
check("反复取快照不写审计文件", fs.readFileSync(path.join(auditDir, seg), "utf8") === before);

fs.rmSync(path.join(auditDir, seg), { force: true });
fs.rmSync(path.join(auditDir, "state.json"), { force: true });
fs.rmSync(auditDir, { recursive: true, force: true });
watch.poke();
check("审计目录消失后不抛错、也不亮灯", snap().clientAsk.active === false);

watch.stop();
console.log("\n" + (failures ? "失败 " + failures + " 项" : "全部通过") + "（" + watch.stats().ticks + " 次扫描，读到 " + watch.stats().seen + " 条）");
process.exit(failures ? 1 : 0);
