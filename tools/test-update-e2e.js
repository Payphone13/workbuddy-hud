/**
 * 一键更新的端到端回放：真 exe、假发布、本机 HTTP。
 *
 * 跑的东西和用户点的完全一样：
 *   起面板 → 查版本（指向本机假发布）→ POST install → 后端下载/校验/解包
 *   → 界面在快照里看到 ready → invoke hud_update_apply → 换文件 → 批处理拉起新进程
 *
 * 唯一被顶掉的是两个地址（WB_HUD_UPDATE_API / WB_HUD_UPDATE_BASE），
 * 它们只是把"最新版"指到本机，不改变任何判断逻辑。
 *
 * 产物放在 tmp/e2e/，不碰真实的 ~/.workbuddy-hud，也不碰 dist。
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..");
const WORK = path.join(ROOT, "tmp", "e2e");
const INSTALL = path.join(WORK, "install");
const DATA = path.join(WORK, "data");
const SRC_EXE = path.join(ROOT, "tmp", "tauri-target", "release", "workbuddy-hud.exe");

const EXE_NAME = "WorkBuddy面板.exe";
const MARK = Buffer.from("\r\nE2E-NEW-BUILD-0.7.1\r\n");
const PORT = 47950;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/* ---------------- 造 zip ---------------- */

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ -1) >>> 0;
}

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, "utf8");
    const crc = crc32(f.data);
    const method = f.store ? 0 : 8;
    const data = method === 0 ? f.data : zlib.deflateRawSync(f.data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(off, 42);

    locals.push(lh, name, data);
    centrals.push(Buffer.concat([ch, name]));
    off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

/* ---------------- 本机 HTTP ---------------- */

function getJson(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch (_) {
          resolve({ status: res.statusCode, json: null, raw: body });
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: 0, error: e.message }));
  });
}

function postJson(url) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.request(
      { host: u.hostname, port: u.port, path: u.pathname, method: "POST", timeout: 5000 },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(body) });
          } catch (_) {
            resolve({ status: res.statusCode, json: null, raw: body });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: 0, error: e.message }));
    req.end("{}");
  });
}

/* ---------------- 主流程 ---------------- */

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "  ✓ " : "  ✗ ") + name + (detail ? "  —— " + detail : ""));
  if (!ok) failures++;
}

(async () => {
  if (!fs.existsSync(SRC_EXE)) throw new Error("先编译：" + SRC_EXE);
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(INSTALL, { recursive: true });
  fs.mkdirSync(DATA, { recursive: true });

  /* 1. 装一份到 tmp/e2e/install —— 模拟用户自己的程序目录（中文 exe 名照抄） */
  const origExe = fs.readFileSync(SRC_EXE);
  fs.writeFileSync(path.join(INSTALL, EXE_NAME), origExe);
  for (const f of ["使用说明.txt", "卸载.bat"]) {
    const src = path.join(ROOT, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(INSTALL, f));
  }
  const origHash = sha256(origExe);

  /* 2. 假发布：包里的 exe 是"同一份代码 + 尾巴上的标记"，好区分换没换 */
  const newExe = Buffer.concat([origExe, MARK]);
  const zip = makeZip([
    { name: "WorkBuddy面板-0.7.1-win-x64/", data: Buffer.alloc(0), store: true },
    { name: "WorkBuddy面板-0.7.1-win-x64/" + EXE_NAME, data: newExe },
    { name: "WorkBuddy面板-0.7.1-win-x64/使用说明.txt", data: fs.readFileSync(path.join(ROOT, "使用说明.txt")) },
    { name: "WorkBuddy面板-0.7.1-win-x64/卸载.bat", data: fs.readFileSync(path.join(ROOT, "卸载.bat")) },
  ]);
  const sums = sha256(zip) + "  workbuddy-hud-win-x64.zip\n";

  const hits = { api: 0, sums: 0, zip: 0 };
  const origin = "http://127.0.0.1:" + PORT;
  const server = http.createServer((req, res) => {
    const url = req.url.split("?")[0];
    if (url === "/latest") {
      hits.api++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tag_name: "v0.7.1" }));
      return;
    }
    if (url === "/rel/SHA256SUMS.txt") {
      hits.sums++;
      res.writeHead(200).end(sums);
      return;
    }
    if (url === "/rel/workbuddy-hud-win-x64.zip") {
      hits.zip++;
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": zip.length });
      res.end(zip);
      return;
    }
    res.writeHead(404).end("nf");
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  console.log("假发布：" + origin + "/latest → v0.7.1\n");

  /* 3. 开面板。数据目录隔离，检查开关打开 */
  /* 前后端读的是同一个文件，键名是 camelCase 的 updateCheck（prefs.rs 上有 rename_all） */
  fs.writeFileSync(path.join(DATA, "prefs.json"), JSON.stringify({ updateCheck: true }, null, 2));

  const child = spawn(path.join(INSTALL, EXE_NAME), [], {
    cwd: INSTALL,
    stdio: "ignore",
    env: Object.assign({}, process.env, {
      WB_HUD_DIR: DATA,
      WB_HUD_UPDATE_API: origin + "/latest",
      WB_HUD_UPDATE_PAGE: origin + "/latest",
      WB_HUD_UPDATE_BASE: origin + "/rel",
      WB_HUD_OPAQUE: "1",
    }),
  });
  console.log("面板 pid = " + child.pid + "，等它把后端拉起来…");

  /* 4. 等端口文件 */
  let port = 0;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try {
      port = Number(fs.readFileSync(path.join(DATA, "port.txt"), "utf8"));
      if (port) break;
    } catch (_) {
      /* 还没写 */
    }
  }
  check("后端起来了", port > 0, "端口 " + port);
  if (!port) process.exit(1);
  const base = "http://127.0.0.1:" + port;

  let h = await getJson(base + "/api/health");
  check("health 可达", h.status === 200 && h.json && h.json.ok === true);
  check("health 里能看到安装阶段", h.json && h.json.update && h.json.update.install === "idle", JSON.stringify(h.json && h.json.update));

  /* 5. 查一次版本（首查要等 30 秒，这里直接手点） */
  let r = await postJson(base + "/api/update/check");
  check("查到了新版本", r.json && r.json.update && r.json.update.hasNew === true, JSON.stringify(r.json && r.json.update && r.json.update.latest));
  check("调的是本机假发布", hits.api >= 1);

  /* 6. 开始下载 */
  hits.sums = 0;
  hits.zip = 0;
  r = await postJson(base + "/api/update/install");
  check("install 立刻回 202", r.status === 202);
  check("阶段进入 downloading", r.json && r.json.update.install.phase === "downloading", r.json && r.json.update.install.phase);

  /* 7. 等 ready。界面看到 ready 就会自己 invoke 外壳 —— 不用外面催 */
  let ready = false;
  let last = null;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    const s = await getJson(base + "/api/update");
    last = s.json && s.json.update && s.json.update.install;
    if (last && last.phase === "ready") {
      ready = true;
      break;
    }
    if (last && last.phase === "error") break;
  }
  check("后端解包完成（ready）", ready, last && (last.error || last.phase));
  check("校验文件与包各取一次", hits.sums === 1 && hits.zip === 1, hits.sums + "/" + hits.zip);
  check("包解到临时目录", Boolean(last && last.pkg && fs.existsSync(last.pkg)), last && last.pkg);
  /* 外壳只认"路径里带 workbuddy-hud-update、末级是 pkg"的目录，这里顺手核一下形状 */
  check(
    "解包目录形状符合外壳的校验",
    /workbuddy-hud-update/.test(String(last && last.pkg)) && /pkg$/.test(String(last && last.pkg)),
    last && last.pkg
  );

  /* 8. 等外壳换文件、旧进程退出、批处理拉起新进程 */
  console.log("等外壳换文件并重启…");
  const t0 = Date.now();
  let swapped = false;
  let restarted = false;
  let oldPidDead = false;
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    const exePath = path.join(INSTALL, EXE_NAME);
    const bak = exePath + ".old";
    if (!swapped && fs.existsSync(bak)) {
      const cur = fs.readFileSync(exePath);
      swapped = cur.equals(newExe);
    }
    if (swapped && !oldPidDead) {
      /* 旧进程是否已经没了：端口文件会被新进程重写，先看 pid 还在不在 */
      const st = spawnSync("tasklist", ["/FI", "PID eq " + child.pid, "/NH"], { encoding: "utf8" });
      oldPidDead = !/\.exe/.test(st.stdout);
    }
    /* 新进程起来的证据：日志里第二次出现启动横幅 */
    const logPath = path.join(INSTALL, "logs", "hud.log");
    if (fs.existsSync(logPath)) {
      const n = (fs.readFileSync(logPath, "utf8").match(/===== WorkBuddy 面板/g) || []).length;
      if (n >= 2) restarted = true;
    }
    if (swapped && oldPidDead && restarted) break;
  }
  check("exe 换成了包里的那份", swapped, "耗时 " + (Date.now() - t0) + " ms");
  check("旧进程已退出", oldPidDead);
  check("新进程自己起来了", restarted);
  const bakPath = path.join(INSTALL, EXE_NAME + ".old");
  check("留了一份 .exe.old", fs.existsSync(bakPath));
  check(
    ".old 就是换下来的旧文件",
    fs.existsSync(bakPath) && sha256(fs.readFileSync(bakPath)) === origHash
  );

  /* 9. 收尾：按路径杀掉重启后的实例 */
  spawnSync("taskkill", ["/F", "/FI", "IMAGENAME eq " + EXE_NAME]);
  await sleep(600);

  const logPath = path.join(INSTALL, "logs", "hud.log");
  if (fs.existsSync(logPath)) {
    const log = fs.readFileSync(logPath, "utf8");
    check("日志记了换文件", /更新：已换上/.test(log));
    check("日志发现上一版副本", /回退副本/.test(log));
  }

  server.close();
  console.log("\n" + (failures ? "失败 " + failures + " 项" : "全部通过"));
  console.log("产物目录：" + WORK);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error("端到端失败：", e);
  process.exit(1);
});
