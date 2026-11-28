/**
 * 审计流水监听 —— 补上「客户端自己弹框」这条盲区。
 *
 * 要解决的问题（0.7.0 的由来）：
 * WorkBuddy 的审批分三层，我们只接上了第三层。
 *
 *   ① security-review        每次工具调用，自动判定，不发钩子也不需要
 *   ② file-safety / command-safety
 *                            执行期检查。**PreToolUse 已经放行之后**才弹原生框，
 *                            一个钩子都不发 —— 面板此时仍显示「执行中」
 *   ③ PreToolUse 钩子         面板的确认卡挂在这里
 *
 * 第 ② 层不是"漏发事件"，是设计上就不经过钩子。它唯一的痕迹是审计流水
 * `~/.workbuddy/audit-log/<日期>.jsonl`：先写 needs-approval，人点完之后
 * 再写 approved 或 blocked。本模块就盯着这两个记录，把"客户端正在等你确认"
 * 这件事告诉面板。
 *
 * 三条硬约束：
 *   1. **只读**。不写 WorkBuddy 任何文件，不改配置，不发请求。
 *   2. **不能连累主流程**。目录不存在、文件被占用、JSON 坏行、字段改名，
 *      一律静默降级成"这个功能不亮"，绝不让面板跟着挂。
 *   3. **配对靠 toolCallId**。同一个 requestId 会对应多次工具调用，
 *      用 requestId 配对会把 A 的结束错当成 B 的结束。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { StringDecoder } = require("string_decoder");

const log = require("./log");
const { WB_DIR } = require("./config");

/** 审计流水目录。与 config 里的 WB_DIR 同一套推导，不另立门户 */
const AUDIT_DIR = path.join(WB_DIR, "audit-log");
/** 当前正在写的分段名由它给出，比按文件名猜日期可靠 */
const STATE_FILE = path.join(AUDIT_DIR, "state.json");
const MANIFEST = "manifest.jsonl";

/** 扫描节奏：与面板推送（1.5 s）对齐，代价只是一次 stat + 读新增字节 */
const TICK_MS = 1500;
/** state.json 的缓存时长。它每次写入都改，但只在轮转时才影响我们 */
const SEG_CACHE_MS = 3000;
/**
 * 一条确认最多提示这么久。
 *
 * 必须有上限：用户点「拦截」之后客户端不再写任何记录的情况是存在的
 * （历史里就有一条 needs-approval 没有配对），没有时限的话
 * 卡片会一直挂着骗人。
 */
const ASK_TTL = 5 * 60 * 1000;
/** 首次打开文件时回看的字节数，用于识别"启动时已经在等" */
const BACKFILL = 8192;
/** 面板上显示的目标最多这么长，超出保留尾部 */
const TARGET_MAX = 160;
/** 连续失败这么多次后降速，避免日志被刷满 */
const SLOW_AFTER_FAILS = 20;

let onChange = null;
let timer = null;
let fails = 0;

/** 读游标：文件、字节位置、跨块残留、UTF-8 解码器 */
const cursor = { file: null, offset: 0, rest: "", decoder: null };

/** 当前等待态。plan 为 null 表示没有人在等 */
const ask = { active: false, plan: null };

const stats = { seen: 0, opened: 0, closed: 0, blocked: 0, errors: 0, ticks: 0 };

/** 一批记录里状态变过就置位，等整批处理完只通知一次 */
let dirty = false;

let segAt = 0;
let segCache = null;

/* ---------------- 纯函数部分：判定与状态推进 ---------------- */

function kindOf(eventType) {
  /* 批量删除事件名实测为 file-safety.bulk-delete.*，必须先于 file-safety 判定 */
  if (eventType.includes("bulk-delete")) return "bulk";
  if (eventType.startsWith("file-safety")) return "file";
  if (eventType.startsWith("command-safety")) return "command";
  return "other";
}

/**
 * 这一步是读还是写？
 *
 * 审计记录里唯一带这个信息的是 messageKey：
 *   securityCenter.audit.fileSafety.needsApproval.write
 *   securityCenter.audit.fileSafety.needsApproval.read
 * messageParams 里只有路径，看不出要干什么。
 *
 * 认不出就返回空串（下游按"写"处理）：needs-approval 绝大多数是写，
 * 只有明确标了 read 的才降级 —— 读一个文件不该被说成"要动一个文件"。
 */
function opOf(messageKey) {
  const k = String(messageKey || "").toLowerCase();
  if (!k) return "";
  if (/needsapproval\.read$/.test(k)) return "read";
  if (/needsapproval\.write$/.test(k)) return "write";
  if (k.includes("bulkdelete")) return "bulk";
  return "";
}

/** 超长截断保留尾部：路径的可辨识部分在后面，前面的盘符与用户名是重复的 */
function clip(text, max) {
  const s = String(text == null ? "" : text);
  if (s.length <= max) return s;
  return "…" + s.slice(-(max - 1));
}

/**
 * 从 messageParams 里取一个"人话目标"。
 *
 * 三种形态（都来自实测）：
 *   file-safety     { paths: "C:\\...\\a, C:\\...\\b" }  ← 逗号分隔，只取第一个
 *   command-safety  { command: "powershell.exe -Command ..." }
 *   bulk-delete     { command, count, threshold, targets }
 */
function targetOf(params) {
  if (!params || typeof params !== "object") return "";
  const firstOf = (v) => String(v || "").split(",")[0].trim();
  if (params.paths) return clip(firstOf(params.paths), TARGET_MAX);
  if (params.targets) return clip(firstOf(params.targets), TARGET_MAX);
  if (params.command) return clip(String(params.command).replace(/\s+/g, " "), TARGET_MAX);
  return "";
}

/**
 * 把一条审计记录归类成三种动作之一。
 *
 * 单独抽出来是为了让 tools/test-approval-watch.js 能回放历史流水，
 * 用的判定与线上完全相同 —— 两套实现迟早会漂移。
 */
function classify(record) {
  const t = record && typeof record.eventType === "string" ? record.eventType : "";
  if (!t) return { action: "ignore" };

  if (t.endsWith(".needs-approval")) {
    return {
      action: "open",
      eventType: t,
      kind: kindOf(t),
      op: opOf(record.messageKey),
      target: targetOf(record.messageParams),
      toolCallId: String(record.toolCallId || ""),
      sessionId: String(record.sessionId || ""),
      ts: Number(record.timestamp) || 0,
    };
  }

  /* 结束态。denied / rejected 目前没出现过，先认下来，免得客户端改词就失灵 */
  if (/\.(approved|blocked|denied|rejected)$/.test(t)) {
    return {
      action: "close",
      eventType: t,
      toolCallId: String(record.toolCallId || ""),
      ts: Number(record.timestamp) || 0,
    };
  }

  return { action: "ignore" };
}

/**
 * 纯函数：给定当前等待态与一条已分类事件，返回新的等待态。
 *
 * 配对规则：toolCallId 相同才认作同一次请求的结束。
 * 缺 toolCallId 时保守放行（宁可关灯，也不让卡片永久挂着）——
 * 少提示一次，好过一直提示错误的东西。
 */
function reduceAsk(prev, ev) {
  const cur = prev && prev.active ? prev : { active: false, plan: null };

  if (ev.action === "open") {
    /* 同一次请求被重复记录（客户端偶尔会写两条），不重置起始时间 */
    if (cur.active && cur.plan.toolCallId && ev.toolCallId && cur.plan.toolCallId === ev.toolCallId) {
      return cur;
    }
    return {
      active: true,
      plan: {
        kind: ev.kind,
        op: ev.op || "",
        target: ev.target,
        toolCallId: ev.toolCallId,
        sessionId: ev.sessionId,
        since: ev.ts || Date.now(),
      },
    };
  }

  if (ev.action === "close") {
    if (!cur.active) return cur;
    const same = !cur.plan.toolCallId || !ev.toolCallId || cur.plan.toolCallId === ev.toolCallId;
    if (!same) return cur;
    return { active: false, plan: null };
  }

  return cur;
}

/* ---------------- 文件定位与增量读取 ---------------- */

/** 当前正在写的分段名：优先 state.json，不可用时退回"最新改动的 jsonl" */
function segment() {
  const now = Date.now();
  if (segCache && now - segAt < SEG_CACHE_MS) return segCache;
  segAt = now;

  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    const name = st && st.currentSegment;
    if (typeof name === "string" && name && fs.existsSync(path.join(AUDIT_DIR, name))) {
      segCache = name;
      return segCache;
    }
  } catch (_) {
    /* state.json 可能正被写、也可能不存在 —— 走兜底 */
  }

  try {
    let best = null;
    let bestAt = 0;
    for (const f of fs.readdirSync(AUDIT_DIR)) {
      if (!f.endsWith(".jsonl") || f === MANIFEST) continue;
      try {
        const t = fs.statSync(path.join(AUDIT_DIR, f)).mtimeMs;
        if (t > bestAt) {
          bestAt = t;
          best = f;
        }
      } catch (_) {
        /* 单个文件拿不到时间就跳过 */
      }
    }
    segCache = best;
  } catch (_) {
    segCache = null;
  }
  return segCache;
}

/**
 * 打开一个分段。
 *
 * 从末尾回看 BACKFILL 字节而不是直接从 0 开始：面板刚启动时如果正好有一次
 * 审批在等，历史记录就是唯一线索。回看窗口里的旧事件会被 reduceAsk
 * 自然消化（老的 needs-approval 若已配对就会被随后的 approved 关掉，
 * 若没配对则由 getAsk 的时限挡掉）。
 */
function openSegment(name) {
  const file = path.join(AUDIT_DIR, name);
  const st = fs.statSync(file);

  cursor.file = name;
  cursor.decoder = new StringDecoder("utf8");
  cursor.rest = "";
  cursor.offset = Math.max(0, st.size - BACKFILL);

  /* 从中间起读的第一行是半截，跳到下一个换行之后，免得把半个 JSON 当记录 */
  if (cursor.offset > 0) {
    const len = st.size - cursor.offset;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    let n = 0;
    try {
      n = fs.readSync(fd, buf, 0, len, cursor.offset);
    } finally {
      fs.closeSync(fd);
    }
    /* 直接在字节层面找换行符 0x0a，避免恰好切在 UTF-8 多字节中文中间导致偏移错位 */
    const nl = buf.subarray(0, n).indexOf(0x0a);
    cursor.offset += nl >= 0 ? nl + 1 : n;
  }

  return st.size;
}

/** 读自上次以来的新增字节，逐行交给 apply */
function readNew() {
  const file = path.join(AUDIT_DIR, cursor.file);
  let st;
  try {
    st = fs.statSync(file);
  } catch (_) {
    /* 文件被删或轮转中被改名：下一次 tick 会重新定位 */
    cursor.file = null;
    return;
  }

  if (st.size < cursor.offset) {
    /* 变短了 = 被截断或换了内容，从头再来 */
    cursor.offset = 0;
    cursor.rest = "";
    cursor.decoder = new StringDecoder("utf8");
  }
  if (st.size === cursor.offset) return;

  const len = st.size - cursor.offset;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, "r");
  let n = 0;
  try {
    n = fs.readSync(fd, buf, 0, len, cursor.offset);
  } finally {
    fs.closeSync(fd);
  }
  cursor.offset += n;
  cursor.rest += cursor.decoder.write(buf.subarray(0, n));

  const lines = cursor.rest.split("\n");
  cursor.rest = lines.pop() || "";

  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let rec;
    try {
      rec = JSON.parse(s);
    } catch (_) {
      continue; /* 半行或坏行：跳过，不中断 */
    }
    stats.seen++;
    apply(classify(rec), rec);
  }
}

/* ---------------- 状态变更与对外通知 ---------------- */

function notify() {
  if (typeof onChange !== "function") return;
  try {
    onChange(getAsk());
  } catch (_) {
    /* 回调是别人的代码，出错不能反过来影响采集 */
  }
}

function apply(ev, record) {
  if (ev.action === "ignore") return;

  const prevPlan = ask.plan;
  const beforeActive = Boolean(ask.active);
  const before = beforeActive && ask.plan ? ask.plan.toolCallId : "";
  const next = reduceAsk(ask, ev);
  const afterActive = Boolean(next.active);
  const after = afterActive && next.plan ? next.plan.toolCallId : "";
  /* 必须先比较 active：缺少 toolCallId 时 before/after 都是 ""，不能漏掉开关灯变化 */
  const changed = beforeActive !== afterActive || before !== after;

  ask.active = next.active;
  ask.plan = next.plan;

  if (!changed) return;

  if (next.active) {
    stats.opened++;
    log.approval(
      "客户端弹出确认：" +
        next.plan.kind +
        (next.plan.op ? "·" + next.plan.op : "") +
        " · " +
        clip(next.plan.target, 80) +
        (next.plan.toolCallId ? "（toolCall=" + next.plan.toolCallId.slice(0, 14) + "）" : "（无 toolCallId）")
    );
  } else {
    stats.closed++;
    const type = (record && record.eventType) || (ev && ev.eventType) || "";
    if (/blocked|denied|rejected$/.test(type)) stats.blocked++;
    /* 等待时长要在状态被覆盖之前算出来，否则只剩 null */
    const waited = prevPlan && prevPlan.since ? "，等了 " + Math.max(0, Math.round((Date.now() - prevPlan.since) / 1000)) + " 秒" : "";
    log.approval("确认结束：" + type + waited);
  }

  /*
   * 不在这里直接 notify：启动回看会把"旧的 needs-approval + 旧的 approved"
   * 一起读进来，同一批里先亮后灭。逐条通知会让面板闪一下，也没必要。
   * 置位后由 tick 末尾统一推一次，前端拿到的永远是本批的最终状态。
   */
  dirty = true;
}

/** 超时的等待态自动清掉，并通知一次（面板需要知道可以收卡片了） */
function expire() {
  if (!ask.active || !ask.plan) return;
  if (Date.now() - ask.plan.since <= ASK_TTL) return;
  log.approval("确认超过 " + Math.round(ASK_TTL / 60000) + " 分钟没有结束记录，停止提示");
  ask.active = false;
  ask.plan = null;
  dirty = true;
}

/* ---------------- 主循环 ---------------- */

function tick() {
  stats.ticks++;
  try {
    const seg = segment();
    if (!seg) {
      /* 审计流水还没生成过（新装机器）：什么都不做，也不刷日志 */
      return;
    }
    if (cursor.file !== seg) {
      openSegment(seg);
      log.approval("开始跟踪审计流水：" + seg);
    }
    readNew();
    expire();
    fails = 0;
    /* 整批处理完再推一次，前端只会看到最终状态 */
    if (dirty) {
      dirty = false;
      notify();
    }
  } catch (e) {
    fails++;
    stats.errors++;
    /* 只在前几次和每 50 次记一行，避免一个持续故障把日志写满 */
    if (fails === 1 || fails % 50 === 0) {
      log.warn("审计流水读取失败（第 " + fails + " 次）：" + ((e && e.message) || e));
    }
  }
}

/* ---------------- 对外接口 ---------------- */

/**
 * 给快照用的白名单视图。同步、无 IO，塞进每秒推送不会拖慢。
 * 只给面板需要的字段：工具类别、目标、开始了多久。
 */
function getAsk() {
  if (!ask.active || !ask.plan) return { active: false };
  const waitedMs = Date.now() - ask.plan.since;
  if (waitedMs > ASK_TTL) return { active: false };
  return {
    active: true,
    kind: ask.plan.kind,
    op: ask.plan.op || "",
    target: ask.plan.target,
    since: ask.plan.since,
    waitedMs: waitedMs > 0 ? waitedMs : 0,
    sessionId: ask.plan.sessionId,
  };
}

function start(cb) {
  if (typeof cb === "function") onChange = cb;
  if (timer) return;
  log.approval("审计流水监听启动（每 " + TICK_MS + " ms 一次）：" + AUDIT_DIR);
  tick();
  timer = setInterval(tick, TICK_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  cursor.file = null;
  cursor.offset = 0;
  cursor.rest = "";
  cursor.decoder = null;
  ask.active = false;
  ask.plan = null;
  segCache = null;
  dirty = false;
}

module.exports = {
  AUDIT_DIR,
  ASK_TTL,
  TICK_MS,
  start,
  stop,
  getAsk,
  poke: tick,
  stats: () => Object.assign({}, stats),
  /* 供测试回放，线上不使用 */
  classify,
  reduceAsk,
};
