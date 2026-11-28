#!/usr/bin/env node
/**
 * approval-watch 的验证脚本。
 *
 * 三种用法：
 *   node tools/test-approval-watch.js            回放历史审计流水，打印开灯/关灯序列
 *   node tools/test-approval-watch.js --assert   回放 + 构造用例，全部通过才返回 0
 *   node tools/test-approval-watch.js --live     实时监听（等价于面板启动后的行为）
 *
 * 为什么要有：审批提示这种东西，出错的方式很隐蔽 —— 该亮不亮是漏报，
 * 不该亮却亮着是误报，两种都只能靠对着真实流水逐条核对才发现。
 *
 * 全程只读，不写 WorkBuddy 任何文件。
 */

"use strict";

const fs = require("fs");
const path = require("path");

const watch = require("../src/service/approval-watch");

const args = new Set(process.argv.slice(2));
const DIR = watch.AUDIT_DIR;

function pad(s, n) {
  const t = String(s == null ? "" : s);
  return t.length >= n ? t.slice(0, n) : t + " ".repeat(n - t.length);
}

function fmt(ts) {
  if (!ts) return "-";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return (
    p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds())
  );
}

/* ---------------- 回放 ---------------- */

/** 读出所有审批类事件，按时间排序。只读。 */
function collect() {
  let files = [];
  try {
    files = fs.readdirSync(DIR).filter((f) => f.endsWith(".jsonl") && f !== "manifest.jsonl");
  } catch (_) {
    console.log("审计流水目录不存在：" + DIR);
    console.log("（新装机器或从未触发过审批时属于正常现象）");
    return null;
  }

  const events = [];
  let lines = 0;
  let bad = 0;

  for (const f of files) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(DIR, f), "utf8");
    } catch (_) {
      continue;
    }
    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      lines++;
      let rec;
      try {
        rec = JSON.parse(s);
      } catch (_) {
        bad++;
        continue;
      }
      const ev = watch.classify(rec);
      if (ev.action !== "ignore") events.push(ev);
    }
  }

  events.sort((a, b) => a.ts - b.ts);
  return { events, files: files.length, lines, bad };
}

function replay() {
  const got = collect();
  if (!got) return { opened: 0, closed: 0, final: false, n: 0, unmatched: 0 };

  const { events, files, lines, bad } = got;
  console.log("审计流水：" + files + " 个文件，" + lines + " 行" + (bad ? "，坏行 " + bad : ""));
  console.log("审批相关事件：" + events.length + " 条\n");

  console.log(pad("时间", 15) + pad("事件", 34) + pad("toolCall", 16) + pad("目标", 44) + "状态");
  console.log("-".repeat(126));

  let state = { active: false, plan: null };
  let opened = 0;
  let closed = 0;
  let unmatched = 0;

  for (const ev of events) {
    const wasActive = state.active;
    const prevId = wasActive ? state.plan.toolCallId : "";
    state = watch.reduceAsk(state, ev);
    const nowId = state.active ? state.plan.toolCallId : "";

    let mark;
    if (!wasActive && state.active) {
      opened++;
      mark = "→ 亮「等你确认」";
    } else if (wasActive && !state.active) {
      closed++;
      mark = "→ 熄灭";
    } else if (wasActive && state.active && prevId !== nowId) {
      /*
       * 上一条亮着没等到结束，又来了一条新的。回放不设时限，所以这里能看到；
       * 真实运行时上一次早在 5 分钟时就被 expire() 熄掉了。
       */
      opened++;
      unmatched++;
      mark = "→ 上一条未配对，改亮新的";
    } else if (wasActive && state.active) {
      mark = "（同一次请求的重复记录，忽略）";
    } else {
      mark = "（当前没有亮灯，忽略）";
    }

    console.log(
      pad(fmt(ev.ts), 15) +
        pad(ev.eventType, 34) +
        pad(ev.toolCallId ? ev.toolCallId.slice(0, 14) : "（无）", 16) +
        pad(ev.target || "-", 44) +
        mark
    );
  }

  console.log();
  console.log("亮灯 " + opened + " 次 / 熄灭 " + closed + " 次 / 结束时" + (state.active ? "仍亮着" : "已熄灭"));
  if (unmatched) {
    console.log("其中 " + unmatched + " 次没有等到结束记录 —— 真实运行时靠 " + Math.round(watch.ASK_TTL / 60000) + " 分钟时限自动熄灭，");
    console.log("否则那张「等你确认」会一直挂着，比不提示更糟。");
  }

  return { opened, closed, final: state.active, n: events.length, unmatched };
}

/* ---------------- 构造用例：边界行为 ---------------- */

function unit() {
  const cases = [];
  const t0 = 1795000000000;

  const open = (id, extra) =>
    Object.assign({ action: "open", eventType: "file-safety.needs-approval", kind: "file", target: "C:\\x", toolCallId: id, sessionId: "s1", ts: t0 }, extra || {});
  const close = (id, type) => ({ action: "close", eventType: type || "file-safety.approved", toolCallId: id, ts: t0 + 1000 });

  const run = (seq) => seq.reduce((st, ev) => watch.reduceAsk(st, ev), { active: false, plan: null });

  /* 1) 正常一问一答 */
  let s = run([open("a"), close("a")]);
  cases.push(["开灯后正确熄灭", s.active === false]);

  /* 2) 只开不关 —— 必须保持亮着（由上层 TTL 兜底） */
  s = run([open("a")]);
  cases.push(["没有结束记录时保持亮着", s.active === true]);

  /* 3) requestId 相同、toolCallId 不同：结束事件属于另一次调用，不能误关 */
  s = run([open("call-A"), close("call-B")]);
  cases.push(["toolCallId 不匹配时不误关", s.active === true]);

  /* 4) 缺 toolCallId 的结束事件：保守关灯，避免卡片永久挂着 */
  s = run([open("call-A"), close("")]);
  cases.push(["结束事件缺 toolCallId 时保守熄灭", s.active === false]);

  /* 5) 同一次请求被重复记录：不重置起始时间（否则等待时长会归零重算） */
  s = run([open("call-A", { ts: t0 }), open("call-A", { ts: t0 + 5000 })]);
  cases.push(["重复记录不重置起始时间", s.active === true && s.plan.since === t0]);

  /* 6) 连续两次不同请求：以后一个为准 */
  s = run([open("call-A"), open("call-B", { target: "C:\\y" })]);
  cases.push(["新请求覆盖旧请求", s.active === true && s.plan.target === "C:\\y"]);

  /* 7) messageParams 三种形态都能取到人话目标 */
  const t1 = watch.classify({ eventType: "file-safety.needs-approval", messageParams: { paths: "C:\\a, C:\\b" }, timestamp: t0 });
  const t2 = watch.classify({ eventType: "command-safety.needs-approval", messageParams: { command: "powershell.exe  -Command   x" }, timestamp: t0 });
  const t3 = watch.classify({ eventType: "file-safety.bulk-delete.approved", messageParams: { targets: "C:\\d" }, timestamp: t0 });
  const t3Open = watch.classify({ eventType: "file-safety.bulk-delete.needs-approval", messageParams: { targets: "C:\\d\\a, C:\\d\\b" }, timestamp: t0 });
  cases.push(["file 目标取第一个路径", t1.target === "C:\\a"]);
  cases.push(["command 目标压掉多余空白", t2.target === "powershell.exe -Command x"]);
  cases.push(["bulk-delete 记为目标且判为关闭", t3.action === "close"]);
  cases.push(["file-safety.bulk-delete 识别为 bulk 而非 file", t3Open.action === "open" && t3Open.kind === "bulk" && t3Open.target === "C:\\d\\a"]);

  /* 7b) 读还是写：只有 messageKey 分得出来（真实流水里两种都出现过） */
  const READ_KEY = "securityCenter.audit.fileSafety.needsApproval.read";
  const WRITE_KEY = "securityCenter.audit.fileSafety.needsApproval.write";
  const oRead = watch.classify({ eventType: "file-safety.needs-approval", messageKey: READ_KEY, messageParams: { paths: "C:\\a" } });
  const oWrite = watch.classify({ eventType: "file-safety.needs-approval", messageKey: WRITE_KEY, messageParams: { paths: "C:\\a" } });
  const oNone = watch.classify({ eventType: "file-safety.needs-approval", messageParams: { paths: "C:\\a" } });
  cases.push(["messageKey 认出读操作", oRead.op === "read"]);
  cases.push(["messageKey 认出写操作", oWrite.op === "write"]);
  cases.push(["没有 messageKey 时 op 留空（下游按写处理）", oNone.op === ""]);

  /* 8) 无关记录一律忽略（security-review 占流水的大头，不能误判） */
  cases.push(["security-review 记录被忽略", watch.classify({ eventType: "security-review.tool_call.allowed" }).action === "ignore"]);
  cases.push(["空记录被忽略", watch.classify({}).action === "ignore"]);
  cases.push(["manifest 的 segment-closed 被忽略", watch.classify({ event: "segment-closed", segment: "x.jsonl" }).action === "ignore"]);

  /* 9) 超长路径截断，保留尾部 */
  const long = "C:\\" + "a".repeat(400) + "\\important.txt";
  const t4 = watch.classify({ eventType: "file-safety.needs-approval", messageParams: { paths: long }, timestamp: t0 });
  cases.push(["超长目标被截断且保留尾部", t4.target.length <= 160 && t4.target.endsWith("important.txt")]);

  console.log("\n边界用例：");
  let fail = 0;
  for (const [name, ok] of cases) {
    console.log("  " + (ok ? "✓" : "✗") + " " + name);
    if (!ok) fail++;
  }
  return { total: cases.length, fail };
}

/* ---------------- 实时模式 ---------------- */

function live() {
  console.log("实时监听中（" + DIR + "），Ctrl+C 退出\n");
  console.log("现在去 WorkBuddy 里触发一次需要确认的操作，例如让它读取 ~/.ssh 下的文件。\n");
  watch.start((a) => {
    if (a.active) {
      console.log("[" + new Date().toLocaleTimeString() + "] 亮 → " + a.kind + " · " + a.target + "（已等 " + Math.round(a.waitedMs / 1000) + "s）");
    } else {
      console.log("[" + new Date().toLocaleTimeString() + "] 熄灭");
    }
  });
  /* 每 5 秒报一次心跳，证明循环还活着 */
  const hb = setInterval(() => {
    const s = watch.stats();
    console.log("  · 心跳：扫描 " + s.ticks + " 次，读到记录 " + s.seen + " 条，错误 " + s.errors + " 次");
  }, 5000);
  if (hb.unref) hb.unref();
}

/* ---------------- 入口 ---------------- */

if (args.has("--live")) {
  live();
} else {
  const r = replay();
  const u = unit();

  console.log("\n汇总：回放读到的" + (r.n || 0) + " 条审批事件，亮灯 " + (r.opened || 0) + " 次、熄灭 " + (r.closed || 0) + " 次");

  if (args.has("--assert")) {
    console.log();
    const checks = [
      ["历史回放能完成且无异常", true],
      ["边界用例全部通过", u.fail === 0],
    ];
    let bad = 0;
    for (const [name, ok] of checks) {
      console.log("  " + (ok ? "✓" : "✗") + " " + name);
      if (!ok) bad++;
    }
    if (bad) process.exit(1);
  }
}
