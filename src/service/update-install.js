"use strict";

/**
 * 一键更新（下载 → 校验 → 解包）。**不替换 exe，也不重启。**
 *
 * 分工是刻意的：
 *   本模块（Node）  只碰网络和临时目录：下载 zip、核 SHA256、解出 app.exe，
 *                   产物放在 %TEMP%\workbuddy-hud-update\v<版本>-<时间戳>\pkg\。
 *   main.rs（外壳） 才碰程序目录：改名 → 落新文件 → 拉起 → 退出。
 *
 * 为什么不在这里直接替换：只有外壳知道自己的 exe 真实路径（用户可能改过名、
 * 放在任意目录），也只有外壳能干净地退出（顺带收掉 node 子进程）。
 * 后端拿着一个"我猜的路径"去改名，猜错就是把别人的文件改名。
 *
 * 三个安全点：
 *   1. 校验：先取同版本的 SHA256SUMS.txt，核不上就整包丢弃。没有校验文件时
 *      **拒绝自动安装**（宁可让用户手动下载，也不执行来路不明的东西）。
 *   2. 解包后自检：app.exe 必须有 MZ + PE 头、体积不小于 1 MB。zip 里塞一个
 *      文本文件冒充 exe 这种低级事故，到这里就断了。
 *   3. 临时目录里只落三个固定名字（app.exe / readme.txt / uninstall.bat），
 *      绝不按 zip 内的文件名建目录 —— zip 条目名可以带 "..\\"，那叫 zip slip。
 */

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const log = require("./log");
const updateCheck = require("./update-check");
const { HUD_DIR } = require("./config");

const REPO = "Payphone13/workbuddy-hud";
/** 与 tools/build-portable.js 的 RELEASE_ASSET 必须一致，否则 404 */
const ASSET = "workbuddy-hud-win-x64.zip";
const SUMS = "SHA256SUMS.txt";

/** 临时目录可被测试替换；线上就是系统 temp 下的一个固定子目录 */
const TEMP_BASE =
  process.env.WB_HUD_UPDATE_TMP || path.join(os.tmpdir(), "workbuddy-hud-update");

const CURRENT = updateCheck.CURRENT;
const PENDING_FILE = path.join(HUD_DIR, "pending-update.json");

/** 超过 12 小时的残留目录直接清掉（上次装完没收拾、或装到一半断电） */
const STALE_MS = 12 * 60 * 60 * 1000;
/** zip 32 MB 上限：正常包 1.6 MB，超过就是下错了东西 */
const MAX_ZIP = 32 * 1024 * 1024;
/** 解出来的 exe 至少 1 MB：正常 3.5 MB，太小的必然是残缺件 */
const MIN_EXE = 1024 * 1024;
const MAX_EXE = 64 * 1024 * 1024;
/** 单次 GET 的超时（空闲多久算死）。下载大文件时每收到一块就刷新 */
const IDLE = 20000;

/**
 * 阶段机。前端的按钮文案全部由它推出来，所以只允许这几个值：
 *   idle → downloading → verifying → extracting → ready
 *   任何一步出错 → error（error 里必须带人话原因）
 */
const state = {
  phase: "idle",
  version: "",
  pct: 0,
  bytes: 0,
  total: 0,
  pkg: "",
  error: "",
  at: 0,
};

let busy = false;
let onChange = null;

/* ---------------- 纯函数 ---------------- */

/** 版本号已经过 updateCheck.parseTag 的白名单，这里再拼一次路径是防手滑 */
function releaseUrl(ver, name) {
  const base = (process.env.WB_HUD_UPDATE_BASE || "").replace(/\/+$/, "");
  if (base) return base + "/" + name;
  return "https://github.com/" + REPO + "/releases/download/v" + ver + "/" + name;
}

/** 从 SHA256SUMS.txt 里挑出目标文件那行；gnu coreutils 的两种格式都认 */
function pickSum(text, name) {
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return "";
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

/**
 * 读 zip 的中央目录。
 *
 * 不用第三方库（便携版后端是直接从 exe 里解出来的脚本，没有 node_modules），
 * 也不用 PowerShell 的 Expand-Archive（多一层进程、多一种失败方式）。
 * 这里只需要 store(0) 和 deflate(8) 两种方法 —— Compress-Archive 只会用这两种。
 */
function listZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error("不是有效的 zip");
  let eocd = -1;
  const floor = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip 目录找不到（文件可能不完整）");

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error("zip 目录项损坏（第 " + (i + 1) + " 项）");
    }
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + cmtLen;

    if (csize === 0xffffffff || usize === 0xffffffff) throw new Error("不支持 zip64");
    if (name.endsWith("/")) continue;

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error("zip 本地头损坏：" + name);
    }
    const lName = buf.readUInt16LE(localOff + 26);
    const lExtra = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lName + lExtra;
    if (start + csize > buf.length) throw new Error("zip 数据被截断：" + name);

    out.push({ name, method, crc, csize, usize, raw: buf.slice(start, start + csize) });
  }
  return out;
}

function entryData(e) {
  let data;
  if (e.method === 0) data = e.raw;
  else if (e.method === 8) data = zlib.inflateRawSync(e.raw, { maxOutputLength: MAX_EXE });
  else throw new Error("zip 用了不支持的压缩方式（method " + e.method + "）");
  if (data.length !== e.usize) throw new Error("解出来的长度不对：" + e.name);
  if (crc32(data) !== e.crc) throw new Error("解出来的内容校验不过：" + e.name);
  return data;
}

/** MZ + PE 双检。改名的文本文件在这一步就会露馅 */
function isPE(buf) {
  if (!buf || buf.length < 0x40) return false;
  if (buf[0] !== 0x4d || buf[1] !== 0x5a) return false;
  const off = buf.readUInt32LE(0x3c);
  if (off + 4 > buf.length) return false;
  return buf.readUInt32LE(off) === 0x00004550;
}

/* ---------------- 网络 ---------------- */

function openGet(url, hops) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      reject(new Error("地址无效：" + url));
      return;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      reject(new Error("不支持的协议：" + u.protocol));
      return;
    }
    const mod = u.protocol === "http:" ? http : https;
    const req = mod.get(
      u,
      {
        headers: {
          "User-Agent": "workbuddy-hud/" + CURRENT + " (+https://github.com/" + REPO + ")",
          Accept: "*/*",
        },
        timeout: IDLE,
      },
      (res) => {
        const st = res.statusCode || 0;
        if (st >= 300 && st < 400 && res.headers.location) {
          res.resume();
          if ((hops || 0) >= 5) {
            reject(new Error("重定向太多次"));
            return;
          }
          let next;
          try {
            next = new URL(res.headers.location, u).toString();
          } catch (_) {
            reject(new Error("重定向地址无效"));
            return;
          }
          resolve(openGet(next, (hops || 0) + 1));
          return;
        }
        resolve({ status: st, headers: res.headers || {}, stream: res });
      }
    );
    req.on("timeout", () => req.destroy(new Error("连接超时")));
    req.on("error", reject);
  });
}

async function fetchText(url) {
  const r = await openGet(url);
  if (r.status !== 200) {
    r.stream.resume();
    const e = new Error("HTTP " + r.status);
    e.status = r.status;
    throw e;
  }
  let s = "";
  await new Promise((res, rej) => {
    r.stream.setEncoding("utf8");
    r.stream.on("data", (c) => {
      /* 校验文件只有两行，超过 256 KB 说明地址指错了 */
      if (s.length < 256 * 1024) s += c;
    });
    r.stream.on("end", res);
    r.stream.on("error", rej);
  });
  return s;
}

/** 边下边算哈希，省得为了算 sha256 再读一遍 1.6 MB */
async function download(url, dest, onProgress) {
  const r = await openGet(url);
  if (r.status !== 200) {
    r.stream.resume();
    const e = new Error("HTTP " + r.status);
    e.status = r.status;
    throw e;
  }
  const total = Number(r.headers["content-length"] || 0) || 0;
  const hash = crypto.createHash("sha256");
  const ws = fs.createWriteStream(dest);
  let got = 0;
  let lastPct = -1;

  await new Promise((resolve, reject) => {
    let done = false;
    let idleTimer = null;
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const fail = (e) => {
      if (done) return;
      done = true;
      clearIdle();
      r.stream.destroy();
      ws.destroy();
      reject(e);
    };
    const bumpIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => fail(new Error("下载长时间无响应（超时）")), IDLE);
      if (idleTimer.unref) idleTimer.unref();
    };
    bumpIdle();
    r.stream.on("data", (c) => {
      bumpIdle();
      got += c.length;
      if (got > MAX_ZIP) {
        fail(new Error("文件超过 32 MB，不像本程序的安装包"));
        return;
      }
      hash.update(c);
      const pct = total ? Math.min(100, Math.floor((got * 100) / total)) : 0;
      if (onProgress && pct !== lastPct) {
        lastPct = pct;
        onProgress(got, total);
      }
    });
    r.stream.on("error", fail);
    ws.on("error", fail);
    ws.on("finish", () => {
      if (done) return;
      done = true;
      clearIdle();
      resolve();
    });
    r.stream.pipe(ws);
  });

  return { bytes: got, total, sha256: hash.digest("hex") };
}

/* ---------------- 解包 ---------------- */

/**
 * 从 zip 里挑出三件东西，写成固定名字。**不信任 zip 内的目录结构。**
 * 返回 {exe, readme, uninstall} —— 路径都在 outDir 下。
 */
function extractZip(buf, outDir) {
  const entries = listZip(buf);
  const byExt = { ".exe": [], ".txt": [], ".bat": [] };
  for (const e of entries) {
    const base = e.name.split(/[\\/]/).pop() || "";
    const ext = path.extname(base).toLowerCase();
    if (!byExt[ext]) continue;
    /* ".." 之类不可能出现在 basename 里，但仍要挡掉超长和奇怪名字 */
    if (!base || base === "." || base === ".." || base.length > 180) continue;
    byExt[ext].push({ entry: e, base });
  }

  const exes = byExt[".exe"];
  if (exes.length !== 1) {
    throw new Error("压缩包里应当只有一个 exe，实际 " + exes.length + " 个");
  }
  const exeBuf = entryData(exes[0].entry);
  if (exeBuf.length < MIN_EXE || exeBuf.length > MAX_EXE) {
    throw new Error("exe 体积异常（" + exeBuf.length + " 字节）");
  }
  if (!isPE(exeBuf)) throw new Error("exe 不是有效的 Windows 程序（缺少 MZ/PE 头）");

  const exePath = path.join(outDir, "app.exe");
  fs.writeFileSync(exePath, exeBuf);

  /* 说明文件丢了不影响程序能用，所以缺了只是少拷一份，不报错 */
  let readme = "";
  if (byExt[".txt"].length > 0) {
    const pick = byExt[".txt"].sort((a, b) => b.entry.usize - a.entry.usize)[0];
    try {
      readme = path.join(outDir, "readme.txt");
      fs.writeFileSync(readme, entryData(pick.entry));
    } catch (_) {
      readme = "";
    }
  }
  let uninstall = "";
  if (byExt[".bat"].length > 0) {
    try {
      uninstall = path.join(outDir, "uninstall.bat");
      fs.writeFileSync(uninstall, entryData(byExt[".bat"][0].entry));
    } catch (_) {
      uninstall = "";
    }
  }

  return { exe: exePath, readme, uninstall };
}

/* ---------------- 状态 ---------------- */

function emit() {
  if (typeof onChange !== "function") return;
  try {
    onChange(get());
  } catch (_) {
    /* 回调是别人的代码，出错不能反过来影响安装流程 */
  }
}

function get() {
  return Object.assign({}, state, { busy });
}

function setPhase(phase, patch) {
  state.phase = phase;
  if (patch) Object.assign(state, patch);
  state.at = Date.now();
  emit();
}

function fail(msg) {
  state.phase = "error";
  state.error = String(msg || "未知错误");
  state.pct = 0;
  state.at = Date.now();
  busy = false;
  log.net("更新失败：" + state.error);
  emit();
  return get();
}

/* ---------------- 记录"这次是更新过来的" ---------------- */

/**
 * 装之前先落一个记号，下次启动读到它就能在日志里写"0.7.0 → 0.7.1 更新完成"。
 * 记号里只有版本号和时间，没有别的。
 */
function writePending(from, to) {
  try {
    fs.mkdirSync(HUD_DIR, { recursive: true });
    fs.writeFileSync(
      PENDING_FILE,
      JSON.stringify({ from, to, at: Date.now() }, null, 2),
      "utf8"
    );
  } catch (_) {
    /* 写不下就算了，这只是日志素材 */
  }
}

function readPending() {
  try {
    const raw = JSON.parse(fs.readFileSync(PENDING_FILE, "utf8"));
    if (raw && raw.to) {
      if (raw.to === CURRENT) {
        log.info("更新完成：" + (raw.from || "旧版本") + " → " + CURRENT);
      } else {
        /* 记号的版本和当前不一致：装到一半放弃了，或者用户手动换了文件 */
        log.info("发现未完成的更新记号（→ " + raw.to + "），当前是 " + CURRENT + "，已忽略");
      }
    }
  } catch (_) {
    /* 没有记号是最常见的情况，不写日志 */
  }
  try {
    fs.unlinkSync(PENDING_FILE);
  } catch (_) {
    /* ignore */
  }
}

/* ---------------- 主流程 ---------------- */

/**
 * 开始下载。立刻返回（HTTP 层不用挂着等 3 秒），进度靠快照推给界面。
 * 重复调用直接返回当前状态 —— 用户连点两下不该下两份。
 */
async function install() {
  if (busy) return get();
  if (state.phase === "ready" && state.pkg && fs.existsSync(state.pkg)) {
    /* 已经解好了还没装（比如用户点了取消）：直接复用，不用再下一遍 */
    return get();
  }

  const info = updateCheck.get();
  if (!info.enabled) return fail("检查新版本的开关没开，先在设置里打开");
  const ver = updateCheck.parseTag(info.latest);
  if (!ver) return fail("还不知道最新版本号，先点「立即检查」");
  if (updateCheck.cmpVersion(ver, CURRENT) <= 0) return fail("已经是最新版本（v" + CURRENT + "）");

  busy = true;
  state.error = "";
  state.pct = 0;
  state.bytes = 0;
  state.total = 0;
  state.pkg = "";
  state.version = ver;
  setPhase("downloading");

  const dir = path.join(TEMP_BASE, "v" + ver + "-" + Date.now());
  /**
   * 中途放弃时必须自己扫尾。这里不能靠下面的 catch —— 下面几处是
   * `return fail(...)` 而不是 throw，走不到 catch 里。
   */
  const bail = (msg) => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* ignore */
    }
    return fail(msg);
  };
  try {
    fs.mkdirSync(dir, { recursive: true });

    /* 1. 校验文件。拿不到就不装 —— 这条比"方便"重要 */
    let want = "";
    try {
      want = pickSum(await fetchText(releaseUrl(ver, SUMS)), ASSET);
    } catch (e) {
      if (e && e.status === 404) {
        return bail("这次发布没有附带校验文件（" + SUMS + "），为了安全不自动安装，请手动下载");
      }
      throw e;
    }
    if (!want) return bail("校验文件里没有 " + ASSET + " 的哈希，放弃自动安装");

    /* 2. 下载。进度变化才 emit，1.6 MB 的文件大约 100 次，不会刷爆快照 */
    const zipPath = path.join(dir, ASSET);
    log.net("开始下载 v" + ver + "（" + ASSET + "）");
    const got = await download(releaseUrl(ver, ASSET), zipPath, (b, t) => {
      state.bytes = b;
      state.total = t;
      state.pct = t ? Math.min(100, Math.floor((b * 100) / t)) : 0;
      emit();
    });

    setPhase("verifying", { pct: 100, bytes: got.bytes, total: got.total });
    if (got.sha256 !== want) {
      return bail("下载的文件校验对不上（可能是网络中间环节改了内容，或是包不完整），已丢弃");
    }

    /* 3. 解包 + 自检 */
    setPhase("extracting");
    const pkg = path.join(dir, "pkg");
    fs.mkdirSync(pkg, { recursive: true });
    const out = extractZip(fs.readFileSync(zipPath), pkg);

    /* zip 留着没用（1.6 MB），装的时候只认 pkg 目录 */
    try {
      fs.unlinkSync(zipPath);
    } catch (_) {
      /* ignore */
    }

    writePending(CURRENT, ver);
    log.net("更新包就绪：v" + ver + "，" + out.exe);
    setPhase("ready", { pkg, pct: 100 });
    busy = false;
    emit();
    return get();
  } catch (e) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* ignore */
    }
    const msg =
      e && e.status === 404
        ? "发布里没有 " + ASSET + "（v" + ver + " 可能还在上传），稍后再试"
        : (e && e.message) || String(e);
    return fail(msg);
  }
}

/** 用户主动放弃（或装失败）：把临时目录和"就绪"状态一起清掉 */
function cancel() {
  /* 正在下载/校验/解包中不重置 busy，避免并发启动第二次下载 */
  if (busy && state.phase !== "ready") return get();
  const dir = state.pkg ? path.dirname(state.pkg) : "";
  if (dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* ignore */
    }
  }
  busy = false;
  state.phase = "idle";
  state.pct = 0;
  state.pkg = "";
  state.version = "";
  state.error = "";
  state.at = Date.now();
  emit();
  return get();
}

/* ---------------- 启停 ---------------- */

/** 启动时清残留：装完没收拾的、下到一半断电的，都别一直占着 temp */
function cleanTemp() {
  let names = [];
  try {
    names = fs.readdirSync(TEMP_BASE);
  } catch (_) {
    return 0;
  }
  let n = 0;
  const now = Date.now();
  for (const name of names) {
    const p = path.join(TEMP_BASE, name);
    try {
      const st = fs.statSync(p);
      if (now - st.mtimeMs > STALE_MS) {
        fs.rmSync(p, { recursive: true, force: true });
        n++;
      }
    } catch (_) {
      /* 单个目录出错不影响其它的 */
    }
  }
  if (n > 0) log.info("更新：清掉 " + n + " 个过期的临时目录");
  return n;
}

function start(cb) {
  if (typeof cb === "function") onChange = cb;
  try {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
  } catch (_) {
    /* 建不出来时 download 那一步会给出更具体的错 */
  }
  cleanTemp();
  readPending();
}

function stop() {
  busy = false;
  if (state.phase !== "ready") {
    state.phase = "idle";
    state.pct = 0;
  }
  emit();
}

module.exports = {
  ASSET,
  SUMS,
  TEMP_BASE,
  get,
  install,
  cancel,
  start,
  stop,
  /* 供测试回放，线上不使用 */
  pickSum,
  listZip,
  entryData,
  crc32,
  isPE,
  releaseUrl,
  __reset: () => {
    busy = false;
    Object.assign(state, {
      phase: "idle",
      version: "",
      pct: 0,
      bytes: 0,
      total: 0,
      pkg: "",
      error: "",
      at: 0,
    });
  },
};
