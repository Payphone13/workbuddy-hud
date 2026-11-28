"use strict";

/**
 * 版本检查 —— 只读地"看一眼有没有新版本"，不下载、不替换。
 *
 * 定位与边界：
 *   ✅ 请求一次 GitHub 的 releases/latest，比版本号，把结果告诉界面
 *   ❌ 不下载、不解压、不动 exe、不自动重启
 *
 * 为什么不做自动替换（0.7.0 的取舍）：
 *   便携版没有安装目录概念，用户可能把 exe 放在 Program Files；替换要靠
 *   "自身改名 → 新文件落到原路径"，任何一步被占用就半残。而没有代码签名时，
 *   自动替换等于把"信任作者的 GitHub 账号"升级成"每次开机自动执行它发的东西"。
 *   先只做提醒，把"用户根本不知道有新版本"这个真问题解掉。
 *
 * 隐私：
 *   默认关闭。关着时本模块**不发任何请求，连 prefs.json 都不读**；
 *   开启后只有一次 GET，不带任何参数、不附带机器信息，UA 固定成程序名+版本。
 *   请求内容只有"这个仓库的最新 release 是什么"，与用户是谁无关。
 */

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

const log = require("./log");
const { HUD_DIR } = require("./config");

const PREFS_FILE = path.join(HUD_DIR, "prefs.json");
const REPO = "Payphone13/workbuddy-hud";
/**
 * 两个地址都可被环境变量顶掉 —— 这是给端到端测试用的口子：
 * 只有能把"最新版"指到本机的一个假发布上，"下载 → 校验 → 替换 → 重启"
 * 这条链才可能在不发一次真实请求的情况下跑完整。线上没人设这两个变量。
 */
const API_URL =
  process.env.WB_HUD_UPDATE_API || "https://api.github.com/repos/" + REPO + "/releases/latest";
/** 页面地址做兜底：API 有 60 次/小时/IP 的限流，国内还常被挡 */
const PAGE_URL =
  process.env.WB_HUD_UPDATE_PAGE || "https://github.com/" + REPO + "/releases/latest";

/** 当前版本由外壳注入（main.rs 里 .env("HUD_VERSION", env!("CARGO_PKG_VERSION"))） */
const CURRENT = String(process.env.HUD_VERSION || "").replace(/^v/i, "") || "0.0.0";

/** 启动后先等一会儿：别和"拉起后端、装钩子、读记录"抢那几秒 */
const FIRST_DELAY = 30 * 1000;
const EVERY = 24 * 60 * 60 * 1000;
const TIMEOUT = 8000;

const state = {
  enabled: false,
  current: CURRENT,
  latest: "",
  hasNew: false,
  checkedAt: 0,
  error: "",
  checking: false,
};

let onChange = null;
let firstTimer = null;
let timer = null;
/** 可替换，测试用；线上永远是 httpsGet */
let transport = httpsGet;

/* ---------------- 纯函数：版本比较 ---------------- */

/** "v0.7.1" / "0.7.1" → "0.7.1"；不带三段的（例如 "nightly"）返回空串 */
function parseTag(tag) {
  const s = String(tag || "").trim().replace(/^v/i, "");
  return /^\d+\.\d+\.\d+$/.test(s) ? s : "";
}

/**
 * 只比前三段数字。
 *
 * 不用字符串比较：`"0.7.10" < "0.7.9"` 在字符串序里成立，而在版本序里不成立。
 * 预发布后缀（-beta.1）不参与比较 —— 本项目只发正式版，出现后缀就按"同版本"处理，
 * 宁可少提示一次，也不要让 beta 用户被反复提醒"有新版本"。
 */
function cmpVersion(a, b) {
  const pa = String(a || "").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b || "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** 从 API 响应里取出版本号，容忍字段缺失 */
function parseLatest(json) {
  if (!json || typeof json !== "object") return "";
  return parseTag(json.tag_name) || parseTag(json.name);
}

/* ---------------- 传输层 ---------------- */

/**
 * 只发一次 HEAD/GET，拿到响应头或体内文本就返回，不跟随重定向。
 * 不跟随是为了能用 302 的 Location 里那段 tag 当兜底数据源。
 */
function httpsGet(url, method) {
  return new Promise((resolve, reject) => {
    /*
     * 按协议选模块：线上的地址都是 https，这一行等于没变；
     * 但端到端测试要把地址指到本机 http 服务，写死 https 会直接 TLS 握手失败。
     */
    const mod = String(url).startsWith("http:") ? http : https;
    const req = mod.request(
      url,
      {
        method: method || "GET",
        headers: {
          /* GitHub API 强制要求 UA，缺了直接 403 */
          "User-Agent": "workbuddy-hud/" + CURRENT + " (+https://github.com/" + REPO + ")",
          Accept: "application/vnd.github+json",
        },
        timeout: TIMEOUT,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          /* 只关心几百字节的 JSON / 一个 Location，超出就截断，防意外大响应 */
          if (body.length < 64 * 1024) body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, body }));
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("请求超时（" + TIMEOUT / 1000 + " 秒）"));
    });
    req.on("error", reject);
    req.end();
  });
}

/** 从 302 的 Location 里抠 tag：.../releases/tag/v0.7.1 */
function tagFromLocation(loc) {
  const m = /\/releases\/tag\/([^/?#]+)/.exec(String(loc || ""));
  return m ? parseTag(decodeURIComponent(m[1])) : "";
}

/* ---------------- 开关 ---------------- */

/** 只读 prefs.json 里那一个开关；文件坏了、没有字段，一律当关闭 */
function readSwitch() {
  try {
    const raw = JSON.parse(fs.readFileSync(PREFS_FILE, "utf8"));
    return Boolean(raw && raw.updateCheck === true);
  } catch (_) {
    return false;
  }
}

/** 关掉开关时把上一次的结论清干净，别让界面挂着一个过期的"有新版本" */
function resetResult() {
  state.latest = "";
  state.hasNew = false;
  state.error = "";
  state.checkedAt = 0;
}

/* ---------------- 主流程 ---------------- */

function notify() {
  if (typeof onChange !== "function") return;
  try {
    onChange(get());
  } catch (_) {
    /* 回调是别人的代码，出错不能反过来影响采集 */
  }
}

/**
 * 查一次。force=true 用于用户手点「检查」——但**开关关着仍然不发请求**，
 * 否则界面上那个"关闭时不联网"的承诺就成了空话。
 */
async function check() {
  state.enabled = readSwitch();

  if (!state.enabled) {
    resetResult();
    notify();
    return get();
  }
  if (state.checking) return get();

  state.checking = true;
  state.error = "";
  notify();

  try {
    let version = "";

    /* 主路：API。拿到 tag_name 就够，其余字段一律不解析 */
    try {
      const r = await transport(API_URL, "GET");
      if (r.status === 200) {
        let json = null;
        try {
          json = JSON.parse(r.body);
        } catch (_) {
          json = null;
        }
        version = parseLatest(json);
        if (!version) state.error = "GitHub 返回的内容里没有版本号";
      } else if (r.status === 403 || r.status === 429) {
        state.error = "GitHub 限流了（每小时 60 次），稍后再试";
      } else if (r.status === 404) {
        state.error = "仓库或 release 不存在";
      } else {
        state.error = "GitHub 返回 " + r.status;
      }
    } catch (e) {
      state.error = "连不上 GitHub（" + ((e && e.message) || e) + "）";
    }

    /* 兜底：API 不行就问页面地址要 302 的 Location，不消耗 API 配额 */
    if (!version) {
      try {
        const r2 = await transport(PAGE_URL, "HEAD");
        const tag = tagFromLocation(r2.headers && r2.headers.location);
        if (tag) {
          version = tag;
          state.error = "";
        }
      } catch (_) {
        /* 主路的错误已经记下了，这里不再覆盖 */
      }
    }

    if (version) {
      state.latest = version;
      state.hasNew = cmpVersion(version, CURRENT) > 0;
      state.error = "";
      state.checkedAt = Date.now();
      log.net(
        "版本检查：" + CURRENT + " → " + version + (state.hasNew ? "（有新版本）" : "（已是最新）")
      );
    } else {
      state.latest = "";
      state.hasNew = false;
      state.checkedAt = Date.now();
      log.net("版本检查失败：" + state.error);
    }
  } finally {
    state.checking = false;
    notify();
  }

  return get();
}

/** 给界面用的白名单视图，同步、无 IO */
function get() {
  return {
    enabled: state.enabled,
    current: state.current,
    latest: state.latest,
    hasNew: state.hasNew,
    checkedAt: state.checkedAt,
    error: state.error,
    checking: state.checking,
  };
}

function tick() {
  /* 每轮都重读开关：用户关掉之后，下一轮自然就不再发请求 */
  if (!readSwitch()) {
    if (state.latest || state.error || state.hasNew) {
      resetResult();
      notify();
    }
    state.enabled = false;
    return;
  }
  check();
}

function start(cb) {
  if (typeof cb === "function") onChange = cb;
  if (timer || firstTimer) return;
  state.enabled = readSwitch();
  log.info("版本检查：" + (state.enabled ? "已开启，启动后 30 秒首查" : "未开启（设置里可打开）"));
  firstTimer = setTimeout(() => {
    firstTimer = null;
    tick();
    timer = setInterval(tick, EVERY);
    if (timer.unref) timer.unref();
  }, FIRST_DELAY);
  if (firstTimer.unref) firstTimer.unref();
}

function stop() {
  if (firstTimer) clearTimeout(firstTimer);
  if (timer) clearInterval(timer);
  firstTimer = null;
  timer = null;
  state.checking = false;
}

module.exports = {
  API_URL,
  PAGE_URL,
  CURRENT,
  start,
  stop,
  get,
  check,
  /* 供测试回放，线上不使用 */
  parseTag,
  cmpVersion,
  parseLatest,
  tagFromLocation,
  __setTransport: (fn) => {
    transport = typeof fn === "function" ? fn : httpsGet;
  },
};
