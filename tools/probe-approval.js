#!/usr/bin/env node
/**
 * 沙箱审批通道探针 —— 验证「客户端要人工审批时，HUD 收不收得到 PermissionRequest」
 *
 * 为什么需要这个脚本：
 *   2026-11-28 实测发现，WorkBuddy 里有三条互不相同的审批通路：
 *     1) AI 安全审查（security-review）—— 自动放行，不打扰人
 *     2) 文件/命令安全（file-safety / command-safety）—— 弹客户端原生框，等人点
 *     3) Hook 层（PermissionRequest）—— 按设计会通知外部程序
 *   第 2 条路上，本脚本的实测结论是「不发 PermissionRequest」。一旦成立，
 *   面板上那个「允许 / 拒绝」卡片就永远不会出现，而用户以为它在守着。
 *
 * 三个只读通道（不改任何配置、不写任何业务文件）：
 *   ~/.workbuddy-hud/events.jsonl          HUD 的事件源（hook 写进来的）
 *   ~/.workbuddy/audit-log/<日期>.jsonl    客户端自己的审计流水
 *
 * 用法：
 *   node tools/probe-approval.js --report   对历史数据做一次对照（推荐，零副作用）
 *   node tools/probe-approval.js --watch    持续监听，边操作边看
 *   node tools/probe-approval.js --probe    主动触发一次受保护读取（会弹原生框）
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const HUD_EVENTS = path.join(os.homedir(), ".workbuddy-hud", "events.jsonl");
const AUDIT_DIR = path.join(os.homedir(), ".workbuddy", "audit-log");

/** 被 file-safety 保护、且不会被「记住」的路径：每次读都要人点 */
const PROTECTED = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info"
);

/** 这些审计事件意味着「有人的手在键盘上」 */
const ASK_PATTERN = /needs-approval|\.approved$|blacklist-blocked/;

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch (_) {
      /* 半行（正在写入）跳过 */
    }
  }
  return out;
}

function auditFiles() {
  if (!fs.existsSync(AUDIT_DIR)) return [];
  return fs
    .readdirSync(AUDIT_DIR)
    .filter((f) => /^\d{4}-\d{2}-\d{2}(\.\d+)?\.jsonl$/.test(f))
    .map((f) => path.join(AUDIT_DIR, f));
}

function fmt(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return (
    d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
    " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds())
  );
}

/* ---------------- 模式一：事后对照 ---------------- */

function report() {
  const events = readJsonl(HUD_EVENTS);
  const asks = [];
  for (const f of auditFiles()) {
    for (const o of readJsonl(f)) {
      if (ASK_PATTERN.test(o.eventType || "")) asks.push(o);
    }
  }
  asks.sort((a, b) => a.timestamp - b.timestamp);

  if (!asks.length) {
    console.log("审计日志里没有审批记录，说明这台机器近期从未触发过人工审批。");
    return;
  }

  const first = events.length ? events[0].ts : 0;
  const last = events.length ? events[events.length - 1].ts : 0;
  console.log("事件流覆盖：" + fmt(first) + " ～ " + fmt(last) + "（" + events.length + " 条）");
  console.log("审计记录：" + asks.length + " 条审批相关");
  console.log();

  const rows = [];
  for (const a of asks) {
    const t = a.timestamp;
    const inRange = t >= first && t <= last;
    /* 审批前后的窗口：前后各 60 秒。触发审批的那次调用通常在 needs-approval 之前十几秒就已开始 */
    const win = events.filter((e) => e.ts >= t - 60000 && e.ts <= t + 60000);
    const perm = win.filter((e) => e.event === "PermissionRequest");
    const pre = win.filter((e) => e.event === "PreToolUse");
    /* 审批时刻之前最近的一次工具调用，到它自己的 PostToolUse 的间隔 = 实际等待时长 */
    let gap = null;
    const prior = pre.filter((e) => e.ts <= t).pop();
    if (prior) {
      const post = win.find(
        (e) => e.event === "PostToolUse" && e.ts > prior.ts && e.tool_name === prior.tool_name
      );
      if (post) gap = Math.round((post.ts - prior.ts) / 1000);
    }
    rows.push({ a, inRange, perm: perm.length, pre: prior ? pre.length : 0, gap });
  }

  console.log(
    "触发时刻".padEnd(21) + "审计事件".padEnd(42) + "窗口调用".padEnd(10) + "等待".padEnd(8) + "PermissionRequest"
  );
  console.log("-".repeat(102));
  for (const r of rows) {
    const win = r.inRange ? r.pre + " 次" : "未覆盖";
    const wait = r.gap === null ? "-" : r.gap + "s";
    const p = r.perm === 0 ? "0  ← 漏发" : String(r.perm);
    console.log(
      fmt(r.a.timestamp).padEnd(21) +
        String(r.a.eventType).padEnd(42) +
        win.padEnd(10) +
        wait.padEnd(8) +
        p
    );
  }

  const covered = rows.filter((r) => r.inRange);
  const leaked = covered.filter((r) => r.perm === 0);
  console.log();
  if (leaked.length) {
    console.log("结论：事件流覆盖范围内的 " + covered.length + " 次人工审批中，" +
      leaked.length + " 次没有对应的 PermissionRequest。");
    console.log();
    console.log("含义（两层要分开看）：");
    console.log("  · 面板的确认卡挂的是 PreToolUse，那条通路是通的，所以卡片本身不会失效；");
    console.log("  · 但「文件安全 / 命令安全」这一层是在 PreToolUse 放行之后才弹框的，");
    console.log("    面板既看不到它弹了，也代答不了 —— 这段时间面板显示的是「执行中」。");
    console.log("  · 用户体感：面板点了允许，屏幕上还冒出一个框，得再点一次。");
  } else if (covered.length) {
    console.log("结论：覆盖范围内的审批都收到了 PermissionRequest，通道正常。");
  } else {
    console.log("结论：审批都发生在事件流覆盖范围之外，需要 --watch 现场复测。");
  }
}

/* ---------------- 模式二：实时监听 ---------------- */

function watch() {
  console.log("监听中（Ctrl+C 结束）。现在去客户端里做一次会触发审批的操作。");
  console.log("  事件源：" + HUD_EVENTS);
  console.log("  审计源：" + AUDIT_DIR);
  console.log();

  let evOff = 0;
  let auditSeen = new Map();
  for (const f of auditFiles()) auditSeen.set(f, readJsonl(f).length);
  if (fs.existsSync(HUD_EVENTS)) evOff = fs.statSync(HUD_EVENTS).size;

  const tick = () => {
    /* 事件流：按字节偏移增量读，避免每次重读整个文件 */
    if (fs.existsSync(HUD_EVENTS)) {
      const size = fs.statSync(HUD_EVENTS).size;
      if (size < evOff) evOff = 0;
      if (size > evOff) {
        const fd = fs.openSync(HUD_EVENTS, "r");
        const buf = Buffer.alloc(size - evOff);
        fs.readSync(fd, buf, 0, buf.length, evOff);
        fs.closeSync(fd);
        evOff = size;
        for (const line of buf.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const o = JSON.parse(line);
            const mark = o.event === "PermissionRequest" ? "  ★ 收到审批请求" : "";
            console.log("[" + fmt(o.ts) + "] 事件 " + o.event + (o.tool_name ? " · " + o.tool_name : "") + mark);
          } catch (_) {}
        }
      }
    }

    /* 审计流水：每次全量读，文件不大，逻辑简单不易错 */
    for (const f of auditFiles()) {
      const arr = readJsonl(f);
      const prev = auditSeen.get(f) || 0;
      for (let i = prev; i < arr.length; i++) {
        const o = arr[i];
        if (ASK_PATTERN.test(o.eventType || "")) {
          const why = (o.messageParams && o.messageParams.paths) || "";
          console.log("[" + fmt(o.timestamp) + "] 审计 " + o.eventType + (why ? " · " + why : ""));
        }
      }
      auditSeen.set(f, arr.length);
    }
  };

  tick();
  const timer = setInterval(tick, 1000);
  if (timer.unref) timer.unref();
}

/* ---------------- 模式三：主动触发 ---------------- */

function probe() {
  if (!fs.existsSync(PROTECTED)) {
    console.log("受保护文件不存在：" + PROTECTED);
    console.log("请先在客户端登录一次，或改用 --watch 手动触发。");
    return;
  }
  console.log("即将读取受 file-safety 保护的凭据文件：");
  console.log("  " + PROTECTED);
  console.log();
  console.log("只读 1 个字节，不打印内容。预期：客户端弹出原生审批框。");
  console.log("请留意屏幕上是否出现「是否允许访问」之类的窗口，并选择允许或拒绝。");
  console.log();

  const before = readJsonl(HUD_EVENTS).length;
  const t0 = Date.now();
  try {
    const fd = fs.openSync(PROTECTED, "r");
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, 0);
    fs.closeSync(fd);
    console.log("读取完成，耗时 " + (Date.now() - t0) + " ms");
  } catch (e) {
    console.log("读取失败：" + e.code + "（这本身就是一次拦截）");
  }

  setTimeout(() => {
    const evs = readJsonl(HUD_EVENTS);
    const added = evs.slice(before);
    const perm = added.filter((e) => e.event === "PermissionRequest");
    console.log();
    console.log("本次新增事件 " + added.length + " 条，其中 PermissionRequest " + perm.length + " 条。");
    if (!perm.length) {
      console.log("判定：这次操作没有产生审批事件 —— 若刚才确实弹了框，则漏发成立。");
    } else {
      console.log("判定：收到审批事件，通道正常。");
    }
  }, 4000);
}

/* ---------------- 入口 ---------------- */

const mode = process.argv[2] || "--report";
if (mode === "--report") report();
else if (mode === "--watch") watch();
else if (mode === "--probe") probe();
else {
  console.log("用法：node tools/probe-approval.js [--report|--watch|--probe]");
  console.log("  --report  对历史数据做对照（默认，零副作用）");
  console.log("  --watch   实时监听三个通道");
  console.log("  --probe   主动触发一次受保护读取（会弹框）");
}
