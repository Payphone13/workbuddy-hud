"use strict";

/**
 * 本地服务：采集 + 聚合 + 推送
 *
 * 端点（仅监听 127.0.0.1）：
 *   GET  /                面板页面
 *   GET  /api/state       当前快照
 *   GET  /api/events      SSE 实时推送
 *   POST /api/permission/ask      hook 阻塞提问，等面板点按或超时
 *   POST /api/permission/decide   面板点按（允许 / 拒绝）
 *   GET  /api/health      健康检查
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { StringDecoder } = require("string_decoder");

const { SPOOL, HOST, PORT, PORT_FILE, PROJECTS_DIR } = require("./config");
const log = require("./log");
const { Store } = require("./store");
const { TranscriptReader } = require("./transcript");
const { readUsage, listSessions } = require("./credit");
const { hub, gateMode, waitPolicy, waitPolicyKey } = require("./permissions");
const signin = require("./signin");
const approvalWatch = require("./approval-watch");
const updateCheck = require("./update-check");
const updateInstall = require("./update-install");
const { classifyAsk } = require("./risk");

const store = new Store();
const readers = new Map(); // sessionId -> TranscriptReader
const spoolState = { offset: 0, buffer: "", decoder: new StringDecoder("utf8") };

/**
 * 给界面看的 update 视图：版本检查的结论 + 一键更新的进度。
 *
 * 合成一处，是因为界面只认这一份数据 —— 分开取的话，
 * "检查说 0.7.1 可用、下载状态还停在上一次的 error"这种错位迟早会出现。
 */
function updateView() {
  return Object.assign({}, updateCheck.get(), { install: updateInstall.get() });
}

/** 待确认请求变化时推一次快照，让面板立刻出现确认卡 */
hub.setChangeHandler(() => store.touch());

/**
 * 审计流水那边"客户端开始问 / 问完了"时推一次快照。
 *
 * 除了推送，这里还顺手核一次会话 ID：审计记录里的 sessionId 与钩子事件里的
 * session_id 理论上同一个，但两边是不同模块写出来的，不保证永远一致。
 * 对不上的表现是"面板什么都不显示"，前端查不出来，所以第一次见到就记一笔。
 */
let askLoggedFor = "";
function onAskChange(view) {
  const active = Boolean(view && view.active);
  const id = active ? String(view.sessionId || "") : "";
  if (active && askLoggedFor !== id) {
    askLoggedFor = id;
    const known = id && store.snapshot().sessions.some((s) => s.id === id);
    if (!known) {
      log.warn(
        "审计流水里的会话 " + (id ? id.slice(0, 16) : "（空）") + " 在面板里没有对应会话 —— " +
          "这次询问只出现在快照顶层的 clientAsk 里，不会挂到具体某张卡上"
      );
    }
  }
  if (!active) askLoggedFor = "";
  store.touch();
}

/**
 * 快照里附带待确认列表 + 任务列表。
 *
 * tasks 来自 WorkBuddy 任务库（sessions 表），是"你真正拥有的任务"；
 * snap.sessions 只是"面板见过事件的会话"。列表以 tasks 为准，
 * 面板的实时细节再叠加上去 —— 这样既不会冒出假会话，也不会漏掉老任务。
 */
function withPending(snap) {
  const pending = hub.list();

  /**
   * 把一个会话标成"等你确认"，并把那个会话对象还回去。
   *
   * snapshot() 每次都会重建一批新对象，而且 selected 与 sessions[0] 是同一个引用，
   * 所以在这里改字段既不会污染 Store 内部状态，也会同时作用在"当前选中项"上。
   * failed 例外：它说的是"这一轮出错了"，不该被一条正在等的请求盖掉。
   */
  const markWaiting = (id) => {
    const s = id ? snap.sessions.find((x) => x.id === id) : null;
    if (s && s.status !== "failed") s.status = "waiting";
    return s;
  };

  /**
   * 有请求在等你点的时候，把这个会话的状态直接标成"等你确认"。
   *
   * store 只认钩子事件，而面板提问与 PreToolUse 谁先谁后并不固定，
   * 于是会出现"卡片上有按钮，左上角却还是黄色的在跑"。这里用待确认列表
   * 覆盖一次，让灯和卡片说的是同一件事。
   */
  for (const p of pending) markWaiting(p.sessionId);

  /**
   * WorkBuddy 本体自己弹的框（file-safety / command-safety）。
   *
   * 这类询问发生在 PreToolUse 之后，一个钩子都不发，store 那边看不出任何异样，
   * 只会显示"在跑"。数据来自审计流水，见 approval-watch.js。
   *
   * 只在会话 ID 对得上时挂到那个会话上：面板一次只渲染选中的那个会话，
   * 挂错地方等于让 A 任务的询问出现在 B 任务的卡片里。
   * 对不上时仍保留在顶层 clientAsk 里，至少不会丢。
   */
  const ask = approvalWatch.getAsk();
  if (ask.active) {
    /**
     * 风险等级在这里算，不在渲染层算：渲染层拿不到 risk.js（那是服务端模块），
     * 而判定要靠 DANGER_COMMAND / SENSITIVE_PATH 那两张表。算完写进同一个对象，
     * 前端只管读 level / why，两边的结论就不可能打架。
     */
    const judged = classifyAsk(ask);
    ask.level = judged.level;
    ask.why = judged.why;
    const hit = markWaiting(ask.sessionId);
    if (hit) hit.auditAsk = ask;
  }

  return Object.assign(snap, {
    pending,
    /**
     * 客户端弹框的当前状态（{active:false} 或带 kind/target/waitedMs 的对象）。
     * 与上面各会话里的 auditAsk 是同一份数据，顶层这份给"没对上会话"时兜底。
     */
    clientAsk: ask,
    /**
     * 版本检查的结论。同步读内存，塞进每帧快照不拖慢推送。
     * 关着开关时永远是 {enabled:false} —— 界面据此显示"未开启"，而不是"已是最新"。
     */
    update: updateView(),
    gate: gateMode(),
    gateTimeout: waitPolicyKey(),
    waitHint: waitPolicy().hint,
    tasks: listSessions(24),
    /**
     * 积分信息。signin 内部是同步读内存缓存，所以塞进快照不会拖慢推送。
     * 这里只可能是白名单字段 —— 令牌和响应原文都留在 signin 模块里出不来。
     */
    creditInfo: signin.getInfo(),
  });
}

/* ---------------- spool 采集 ---------------- */

function tailSpool() {
  let stat;
  try {
    stat = fs.statSync(SPOOL);
  } catch (_) {
    return;
  }
  if (stat.size < spoolState.offset) {
    spoolState.offset = 0;
    spoolState.buffer = "";
    spoolState.decoder = new StringDecoder("utf8");
  }
  if (stat.size === spoolState.offset) return;

  const length = stat.size - spoolState.offset;
  const buf = Buffer.allocUnsafe(length);
  let fd = null;
  try {
    fd = fs.openSync(SPOOL, "r");
    const read = fs.readSync(fd, buf, 0, length, spoolState.offset);
    spoolState.offset += read;
    spoolState.buffer += spoolState.decoder.write(buf.subarray(0, read));
  } catch (_) {
    return;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* ignore */
      }
    }
  }

  const lines = spoolState.buffer.split("\n");
  spoolState.buffer = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (ev.session_id === "selftest") continue; // 自检数据不入库
    store.applyHook(ev);
  }
}

/* ---------------- transcript 采集 ---------------- */

const projectsDir = PROJECTS_DIR;
const pathGuess = new Map(); // sessionId -> { at, path }

/**
 * 按 sessionId 在 ~/.workbuddy/projects/<项目>/ 下找同名 .jsonl。
 * 只有会话缺 transcript_path 时才走这里，结果缓存 30 秒，避免每 500ms 扫盘。
 */
function guessTranscript(sessionId) {
  const hit = pathGuess.get(sessionId);
  if (hit && Date.now() - hit.at < 30000) return hit.path;
  let found = null;
  try {
    for (const dir of fs.readdirSync(projectsDir)) {
      const file = path.join(projectsDir, dir, sessionId + ".jsonl");
      if (fs.existsSync(file)) {
        found = file;
        break;
      }
    }
  } catch (_) {
    /* 目录不存在（WorkBuddy 还没用过）就放弃 */
  }
  pathGuess.set(sessionId, { at: Date.now(), path: found });
  return found;
}

function pollTranscripts() {
  const snap = store.snapshot();
  for (const s of snap.sessions) {
    let filePath = s.transcriptPath;
    if (!filePath) {
      filePath = guessTranscript(s.id);
      if (!filePath) continue;
      store.setTranscriptPath(s.id, filePath);
    }
    let reader = readers.get(s.id);
    if (!reader) {
      reader = new TranscriptReader(filePath);
      readers.set(s.id, reader);
    } else if (reader.filePath !== filePath) {
      reader.reset(filePath);
    }
    const delta = reader.poll();
    if (
      delta.reasoning.length ||
      delta.calls.length ||
      delta.results.length ||
      delta.usage ||
      delta.userPrompt
    ) {
      store.applyTranscript(s.id, delta);
    }
  }
}

/* ---------------- 用量采集 ---------------- */

function pollUsage() {
  const snap = store.snapshot();
  for (const s of snap.sessions) {
    const usage = readUsage(s.id);
    if (usage) store.applyUsage(s.id, usage);
  }
}

/* ---------------- 启动回放 ---------------- */

function replaySpool() {
  let text;
  try {
    text = fs.readFileSync(SPOOL, "utf8");
  } catch (_) {
    return;
  }
  const lines = text.split("\n").filter(Boolean).slice(-800);
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (ev.session_id === "selftest") continue;
    if (ev.ts && ev.ts < cutoff) continue;
    store.applyHook(ev);
  }
  // 回放后从文件末尾继续
  try {
    spoolState.offset = fs.statSync(SPOOL).size;
  } catch (_) {
    spoolState.offset = 0;
  }
}

/* ---------------- HTTP ---------------- */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const RENDERER_DIR = path.join(__dirname, "..", "renderer");

function serveStatic(req, res) {
  const rawPath = (req.url || "/").split("?")[0];
  let urlPath;
  try {
    urlPath = decodeURIComponent(rawPath);
  } catch (_) {
    /**
     * 畸形百分号编码（例如 /%E0%A4%A）会让 decodeURIComponent 直接抛错。
     * 以前这行没包 try：只要有人（或某个扫描器）发一条坏地址，
     * 主进程就抛未捕获异常 —— 面板和权限服务一起停摆。
     * 日志里查不到"为什么面板突然不响应"的根因，就是它。
     */
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("bad request");
    return;
  }
  if (urlPath.indexOf("\0") >= 0) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("bad request");
    return;
  }
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const file = path.join(RENDERER_DIR, rel);
  // 用相对路径判断是否越界，避免 "renderer-evil" 这类同前缀目录混进来
  const inside = path.relative(RENDERER_DIR, file);
  if (inside.startsWith("..") || path.isAbsolute(inside)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    /**
     * no-cache：允许缓存但每次都要回源校验。
     *
     * 以前这里什么头都不发，浏览器就按启发式规则自己猜缓存多久 —— 升级到
     * 新版本后仍拿旧 CSS 渲染，面板会出现"结构变了样式没变"的怪样子。
     * 这些文件都很小（几十 KB），校验一次的成本远低于显示错版。
     */
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
}

const sseClients = new Set();

function broadcast(snap) {
  const payload = "data: " + JSON.stringify(withPending(snap)) + "\n\n";
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

store.subscribe(broadcast);

/** 读取请求体（限 256KB，防止意外灌爆内存） */
function readJsonBody(req, limit) {
  return new Promise((resolve) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (raw.length < (limit || 262144)) raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch (_) {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

/**
 * 允许面板自己的页面跨源访问。
 *
 * Electron 版把页面也从这个服务拿，同源，本来不需要 CORS。
 * Tauri 版的页面从应用内嵌资源加载（源是 http://tauri.localhost），
 * 数据和 SSE 仍然打这个端口，于是变成跨源请求。
 *
 * 只放行这两个固定来源，不用 *：本机端口上跑着"代答权限"的接口，
 * 任意网页都能读就显得太宽松了。
 */
const PANEL_ORIGINS = new Set(["http://tauri.localhost", "https://tauri.localhost"]);

function applyCors(req, res) {
  const origin = String(req.headers.origin || "");
  if (!PANEL_ORIGINS.has(origin)) return false;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];

  const corsOk = applyCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(corsOk ? 204 : 403).end();
    return;
  }

  if (url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "workbuddy-hud",
        version: 2,
        seq: store.seq,
        clients: sseClients.size,
        gate: gateMode(),
        pending: hub.list().length,
    /* 客户端弹框（审计流水推断）是否正在等 —— 排查"面板没反应"时第一眼要看的值 */
    clientAsk: approvalWatch.getAsk().active,
    /* 版本检查：只回"开没开 / 有没有新版"，不含任何用户信息 */
    update: {
      enabled: updateCheck.get().enabled,
      hasNew: updateCheck.get().hasNew,
      install: updateInstall.get().phase,
    },
      })
    );
    return;
  }

  if (url === "/api/state") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(withPending(store.snapshot())));
    return;
  }

  if (url === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write("retry: 2000\n\n");
    res.write("data: " + JSON.stringify(withPending(store.snapshot())) + "\n\n");
    sseClients.add(res);
    const timer = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch (_) {
        clearInterval(timer);
        sseClients.delete(res);
      }
    }, 15000);
    req.on("close", () => {
      clearInterval(timer);
      sseClients.delete(res);
    });
    return;
  }

  /* 只接受本机请求：面板与 hook 都走 127.0.0.1，其他来源一律拒绝 */
  const remote = (req.socket && req.socket.remoteAddress) || "";
  const local = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";

  if (url === "/api/permission/ask" && req.method === "POST") {
    if (!local) {
      sendJson(res, 403, { behavior: "pass", reason: "非本机请求" });
      return;
    }
    const body = await readJsonBody(req);
    if (!body) {
      sendJson(res, 400, { behavior: "pass", reason: "请求体不是合法 JSON" });
      return;
    }
    try {
      const result = await hub.ask({
        sessionId: body.sessionId || body.session_id || null,
        toolName: body.toolName || body.tool_name || "",
        toolInput: body.toolInput || body.tool_input || null,
        cwd: body.cwd || null,
        source: body.source || "PreToolUse",
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 200, { behavior: "pass", reason: "内部错误，已放行" });
    }
    return;
  }

  if (url === "/api/permission/decide" && req.method === "POST") {
    if (!local) {
      sendJson(res, 403, { ok: false, reason: "非本机请求" });
      return;
    }
    const body = await readJsonBody(req);
    if (!body) {
      sendJson(res, 400, { ok: false, reason: "请求体不是合法 JSON" });
      return;
    }
    sendJson(res, 200, hub.decide(body.id, body.behavior));
    return;
  }

  if (url === "/api/credit/refresh" && req.method === "POST") {
    if (!local) {
      sendJson(res, 403, { ok: false, reason: "非本机请求" });
      return;
    }
    log.credit("收到手动刷新请求");
    try {
      const creditInfo = await signin.refreshNow();
      sendJson(res, 200, { ok: true, creditInfo });
    } catch (e) {
      // 失败也回 200：前端要的是"这次没成"，不是让 fetch 抛异常
      log.credit("手动刷新异常：" + ((e && e.message) || e));
      sendJson(res, 200, { ok: false, reason: "刷新失败", creditInfo: signin.getInfo() });
    }
    return;
  }

  if (url === "/api/credit/claim" && req.method === "POST") {
    if (!local) {
      sendJson(res, 403, { ok: false, reason: "非本机请求" });
      return;
    }
    try {
      sendJson(res, 200, await signin.claimNow());
    } catch (_) {
      sendJson(res, 200, { ok: false, reason: "领取失败", creditInfo: signin.getInfo() });
    }
    return;
  }

  if (url === "/api/update" && req.method === "GET") {
    if (!local) {
      sendJson(res, 403, { ok: false, reason: "非本机请求" });
      return;
    }
    sendJson(res, 200, { ok: true, update: updateView() });
    return;
  }

  /**
   * 手动查一次。
   *
   * 注意这里**不看请求参数**：开关关着时 update-check 内部会直接返回，
   * 一个字节都不发出去。让"关闭时不联网"这条承诺只有一个判断点，
   * 比在路由里也判一次更不容易出现两条路径给出不同结论。
   */
  if (url === "/api/update/check" && req.method === "POST") {
    if (!local) {
      sendJson(res, 403, { ok: false, reason: "非本机请求" });
      return;
    }
    try {
      await updateCheck.check();
      sendJson(res, 200, { ok: true, update: updateView() });
    } catch (e) {
      log.warn("手动检查更新异常：" + ((e && e.message) || e));
      sendJson(res, 200, { ok: false, reason: "检查失败", update: updateView() });
    }
    return;
  }

  /**
   * 一键更新：开始下载。
   *
   * 立刻回 202，不 await —— 下载要几秒，HTTP 层没理由挂着等；进度写进快照，
   * 界面每半秒看一眼。这样即使用户把设置页关了再打开，进度也还在。
   */
  if (url === "/api/update/install" && req.method === "POST") {
    if (!local) {
      sendJson(res, 403, { ok: false, reason: "非本机请求" });
      return;
    }
    updateInstall
      .install()
      .then(() => store.touch())
      .catch((e) => log.warn("一键更新异常：" + ((e && e.message) || e)));
    sendJson(res, 202, { ok: true, update: updateView() });
    return;
  }

  /* 用户放弃（下载完但没点安装、或者看到报错后想重来） */
  if (url === "/api/update/cancel" && req.method === "POST") {
    if (!local) {
      sendJson(res, 403, { ok: false, reason: "非本机请求" });
      return;
    }
    updateInstall.cancel();
    store.touch();
    sendJson(res, 200, { ok: true, update: updateView() });
    return;
  }

  serveStatic(req, res);
});

/* ---------------- 启动 / 停止 ---------------- */

const timers = [];

/**
 * 启动服务。
 * @param {number} preferredPort 首选端口，被占用时自动 +1 重试
 * @returns {Promise<{port:number}>}
 */
function start(preferredPort) {
  const basePort = Number(preferredPort || PORT);
  return new Promise((resolve, reject) => {
    let attempts = 0;

    const attempt = (port) => {
      const onError = (err) => {
        if (err && err.code === "EADDRINUSE" && attempts < 10) {
          attempts += 1;
          setTimeout(() => attempt(port + 1), 120);
        } else {
          reject(err);
        }
      };
      server.once("error", onError);
      server.listen(port, HOST, () => {
        server.removeListener("error", onError);
        const actual = server.address().port;
        // 让 hook 知道真实端口（端口被占时服务会顺延，hook 不能只认 47821）
        try {
          fs.mkdirSync(path.dirname(PORT_FILE), { recursive: true });
          fs.writeFileSync(PORT_FILE, String(actual), "utf8");
        } catch (_) {
          /* 写不了端口文件时 hook 仍会试默认端口 */
        }
        console.log("WorkBuddy HUD 服务已启动：http://" + HOST + ":" + actual);
        console.log("  事件流 : " + SPOOL);
        log.banner("server.js");
        log.info("监听 " + HOST + ":" + actual + "，事件流 " + SPOOL);
        replaySpool();
        timers.push(setInterval(tailSpool, 300));
        timers.push(setInterval(pollTranscripts, 500));
        timers.push(setInterval(pollUsage, 1500));
        pollUsage();
        /**
         * 积分的低频调度（1 分钟判断一次，默认关闭时不发任何请求）。
         * 变更时 store.touch() 推一次快照，界面立刻跟着变 —— 但不能塞进
         * 1.5 秒的渲染轮询里，那是拿网络请求去换帧率。
         */
        signin.start(() => store.touch());
        /**
         * 审计流水监听：补上"客户端自己弹框"这条钩子覆盖不到的路径。
         * 放在 signin 之后启动，因为它第一次 tick 就会回看一段历史，
         * 让面板一开就显示"已经在等"，而不是等用户恰好在启动后点开审批。
         */
        approvalWatch.start(onAskChange);
        /**
         * 版本检查：默认关闭，开关在 prefs.json 的 updateCheck。
         * 放在最后启动，且首查延迟 30 秒 —— 启动那几秒要留给"拉起后端、
         * 读记录、装钩子"，不该拿去等一个可以晚点知道的网络请求。
         */
        updateCheck.start(() => store.touch());
        /**
         * 一键更新：启动时清掉过期的临时目录，并把上次的"更新完成"写进日志。
         * 它本身不联网 —— 网络只在用户点了「立即更新」或版本检查那一轮发生。
         */
        updateInstall.start(() => store.touch());
        resolve({ port: actual });
      });
    };

    attempt(basePort);
  });
}

function stop() {
  for (const t of timers) clearInterval(t);
  timers.length = 0;
  signin.stop();
  approvalWatch.stop();
  updateCheck.stop();
  updateInstall.stop();
  // 面板关掉就没人能授权了：按安全侧拒绝，绝不默认放行
  hub.releaseAll("面板已关闭，未获得授权，已拒绝", "deny");
  try {
    server.close();
  } catch (_) {
    /* ignore */
  }
  // 共享的只读连接也要还回去，别让句柄跟着进程耗着
  try {
    const { closeDb } = require("./credit");
    closeDb();
  } catch (_) {
    /* ignore */
  }
}

module.exports = { start, stop, store, withPending, onAskChange };

/*
 * 进程级兜底：没接住的异常必须留痕。
 * 0.6.4 之前这类错误直接进 stderr，而 stderr 被外壳丢进 null ——
 * 用户看到的现象是"面板忽然不动了"，日志里一个字都没有。
 * 这里只记录不退出：面板后端退出等于界面全黑，代价比带病运行更高。
 */
process.on("uncaughtException", (e) => {
  log.error("未捕获异常：" + ((e && e.stack) || e));
});
process.on("unhandledRejection", (e) => {
  log.error("未处理的 Promise 拒绝：" + ((e && (e.stack || e.message)) || e));
});

if (require.main === module) {
  start(PORT).catch((err) => {
    const msg = err && err.message ? err.message : String(err);
    log.error("服务启动失败：" + msg + "\n" + ((err && err.stack) || ""));
    console.error("服务启动失败：" + msg);
    process.exit(1);
  });
}
