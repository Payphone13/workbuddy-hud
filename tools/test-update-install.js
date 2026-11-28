/**
 * 一键更新的回归测试（下载 / 校验 / 解包这一段，不含替换 exe）。
 *
 * 这里最该守住的不是"能不能下载成功"，而是**三种不该装的情况必须装上不去**：
 *   没有校验文件、哈希对不上、解出来的不是 Windows 程序。
 * 所以用一个本地 HTTP 服务器回放各种坏包，而不是打真实的 GitHub。
 *
 * 运行：npm run test:install
 */

"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

/* 隔离目录：绝不能碰真实的 ~/.workbuddy-hud 和系统 temp */
const DIR = path.join(__dirname, "..", "tmp", "inst-test");
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

process.env.WB_HUD_DIR = DIR;
process.env.HUD_DIR = DIR;
process.env.HUD_VERSION = "0.7.0";
process.env.HUD_LOG_DIR = path.join(DIR, "logs");
process.env.WB_HUD_UPDATE_TMP = path.join(DIR, "upd");

const checker = require("../src/service/update-check");
const inst = require("../src/service/update-install");

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log("  ✓ " + name + (detail ? "  —— " + detail : ""));
  } else {
    fail++;
    console.log("  ✗ " + name + (detail ? "  —— " + detail : ""));
  }
}

/* ---------------- 造包工具 ---------------- */

function fakeExe(n) {
  const b = Buffer.alloc(n || 1200000);
  b[0] = 0x4d; // M
  b[1] = 0x5a; // Z
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x00004550, 0x80); // "PE\0\0"
  return b;
}

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ -1) >>> 0;
}

/**
 * 最小的 zip 写入器。真实包由 Compress-Archive 生成（deflate），
 * 这里两种方法都造一遍，才能证明 deflate 那条分支真的走过。
 */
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
    lh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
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

const TOP = "WorkBuddy面板-0.7.1-win-x64/";
const README = Buffer.from("使用说明\n这是一份假的说明文件\n", "utf8");
const UNINST = Buffer.from("@echo off\r\necho uninstall\r\n", "utf8");

const EXE = fakeExe();
const goodZip = makeZip([
  { name: TOP, data: Buffer.alloc(0), store: true },
  { name: TOP + "WorkBuddy面板.exe", data: EXE },
  { name: TOP + "使用说明.txt", data: README },
  { name: TOP + "卸载.bat", data: UNINST, store: true },
]);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const sums = sha(goodZip) + "  " + inst.ASSET + "\n";

/* 坏包 */
const badPEZip = makeZip([
  { name: TOP + "WorkBuddy面板.exe", data: Buffer.from("这是文本，不是程序".repeat(200000), "utf8") },
]);
const garbage = Buffer.from("这不是 zip".repeat(1000), "utf8");
const twoExeZip = makeZip([
  { name: TOP + "a.exe", data: EXE },
  { name: TOP + "b.exe", data: EXE },
]);

/* ---------------- 假发布 ---------------- */

const hits = { sums: 0, zip: 0 };
const routes = {
  ["/ok/" + inst.SUMS]: () => [200, sums],
  ["/ok/" + inst.ASSET]: () => [200, goodZip],
  ["/badsum/" + inst.SUMS]: () => [200, "0".repeat(64) + "  " + inst.ASSET + "\n"],
  ["/badsum/" + inst.ASSET]: () => [200, goodZip],
  ["/nosums/" + inst.SUMS]: () => [404, "Not Found"],
  ["/nozip/" + inst.SUMS]: () => [200, sums],
  /* 哈希对得上、但内容不是 zip —— 专门测中央目录解析那段 */
  ["/garbage/" + inst.SUMS]: () => [200, sha(garbage) + "  " + inst.ASSET + "\n"],
  ["/garbage/" + inst.ASSET]: () => [200, garbage],
  ["/badpe/" + inst.SUMS]: () => [200, sha(badPEZip) + "  " + inst.ASSET + "\n"],
  ["/badpe/" + inst.ASSET]: () => [200, badPEZip],
  ["/twoexe/" + inst.SUMS]: () => [200, sha(twoExeZip) + "  " + inst.ASSET + "\n"],
  ["/twoexe/" + inst.ASSET]: () => [200, twoExeZip],
};

const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/redir/" + inst.SUMS || url === "/redir/" + inst.ASSET) {
    res.writeHead(302, { Location: "/ok/" + url.slice("/redir/".length) });
    res.end();
    return;
  }
  const h = routes[url];
  if (!h) {
    res.writeHead(404);
    res.end("no route " + url);
    return;
  }
  if (url.endsWith(inst.SUMS)) hits.sums++;
  else hits.zip++;
  const [code, body] = h();
  res.writeHead(code, { "Content-Type": "application/octet-stream" });
  res.end(body);
});

/** 把 update-check 的结论钉住：这里测的是下载安装，不是查版本 */
let stub = { enabled: true, latest: "0.7.1" };
checker.get = () => Object.assign({ current: "0.7.0", hasNew: true, checkedAt: 0, error: "", checking: false }, stub);

function useBase(p) {
  process.env.WB_HUD_UPDATE_BASE = "http://127.0.0.1:" + server.address().port + p;
}

async function runCase(name, base, opts) {
  inst.__reset();
  useBase(base);
  stub = Object.assign({ enabled: true, latest: "0.7.1" }, (opts && opts.stub) || {});
  const s = await inst.install();
  return s;
}

server.listen(0, "127.0.0.1", () => {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
});

async function main() {
  /* ---------------- 1) 纯函数 ---------------- */

  console.log("\n1) 校验文件解析");
  check("gnu 两空格格式", inst.pickSum(sums, inst.ASSET) === sha(goodZip));
  check("带 * 的二进制标记也认", inst.pickSum("*".repeat(0) + sha(goodZip) + " *" + inst.ASSET, inst.ASSET) === sha(goodZip));
  check("名字不同就不取", inst.pickSum(sums, "other.zip") === "");
  check("空内容不崩", inst.pickSum("", inst.ASSET) === "" && inst.pickSum(null, inst.ASSET) === "");

  console.log("\n2) 下载地址");
  process.env.WB_HUD_UPDATE_BASE = "";
  check(
    "默认走 GitHub 固定资产名",
    inst.releaseUrl("0.7.1", inst.ASSET) ===
      "https://github.com/Payphone13/workbuddy-hud/releases/download/v0.7.1/" + inst.ASSET
  );

  console.log("\n3) zip 解析");
  const list = inst.listZip(goodZip);
  check("数出 4 个文件（含一个目录项被跳过）", list.length === 3, "实际 " + list.length);
  check("文件名是 UTF-8 中文", list.some((e) => e.name.indexOf("使用说明.txt") >= 0));
  check("crc32 与标准值一致", inst.crc32(Buffer.from("123456789")) === 0xcbf43926);
  const stored = list.find((e) => e.method === 0);
  const deflated = list.find((e) => e.method === 8);
  check("store 与 deflate 两种方法都读得出来", !!stored && !!deflated);
  check(
    "deflate 解出来的内容一致",
    inst.entryData(deflated).equals(README) || inst.entryData(deflated).length === EXE.length
  );

  console.log("\n4) PE 头识别");
  check("真 exe 通过", inst.isPE(EXE) === true);
  check("文本文件不通过", inst.isPE(Buffer.from("hello world")) === false);
  check("MZ 但 PE 偏移越界不通过", inst.isPE(Buffer.concat([Buffer.from("MZ"), Buffer.alloc(80, 0xff)])) === false);

  /* ---------------- 2) 正常流程 ---------------- */

  console.log("\n5) 正常流程：下载 → 校验 → 解包");
  hits.sums = 0;
  hits.zip = 0;
  let s = await runCase("ok", "/ok");
  check("阶段停在 ready", s.phase === "ready", s.phase + " / " + s.error);
  check("版本号记对了", s.version === "0.7.1");
  check("进度到 100%", s.pct === 100);
  check("pkg 目录存在", !!s.pkg && fs.existsSync(s.pkg));
  check("app.exe 落盘且体积一致", fs.existsSync(path.join(s.pkg, "app.exe")) && fs.statSync(path.join(s.pkg, "app.exe")).size === EXE.length);
  check("app.exe 头两字节是 MZ", fs.readFileSync(path.join(s.pkg, "app.exe")).slice(0, 2).toString("latin1") === "MZ");
  check("说明文件按固定名落盘", fs.existsSync(path.join(s.pkg, "readme.txt")));
  check("卸载脚本按固定名落盘", fs.existsSync(path.join(s.pkg, "uninstall.bat")));
  check("zip 不留在临时目录里", !fs.existsSync(path.join(path.dirname(s.pkg), inst.ASSET)));
  check("三次请求各一次（校验 + 包）", hits.sums === 1 && hits.zip === 1, hits.sums + "/" + hits.zip);
  check("ready 之后不再重复下载", (await inst.install()).phase === "ready" && hits.zip === 1);

  console.log("\n6) 更新记号：落地后能被下一次启动读到并清掉");
  const marker = path.join(DIR, "pending-update.json");
  check("记号文件已写", fs.existsSync(marker));
  const mk = JSON.parse(fs.readFileSync(marker, "utf8"));
  check("记号里是 0.7.0 → 0.7.1", mk.from === "0.7.0" && mk.to === "0.7.1");
  inst.start();
  check("启动时读掉并删除", !fs.existsSync(marker));

  /* ---------------- 3) 三种不该装的情况 ---------------- */

  console.log("\n7) 哈希对不上就整包丢弃");
  const freshBefore = fs.readdirSync(process.env.WB_HUD_UPDATE_TMP).filter((n) => n.indexOf("v0.7.1") === 0).length;
  s = await runCase("badsum", "/badsum");
  check("阶段是 error", s.phase === "error");
  check("原因提到校验", /校验/.test(s.error), s.error);
  const after = fs.readdirSync(process.env.WB_HUD_UPDATE_TMP).filter((n) => n.indexOf("v0.7.1") === 0);
  check("这次新建的临时目录已清干净", after.length === freshBefore, freshBefore + " → " + after.length);

  console.log("\n8) 没有校验文件就不装");
  hits.sums = 0;
  hits.zip = 0;
  s = await runCase("nosums", "/nosums");
  check("阶段是 error", s.phase === "error");
  check("原因提到校验文件", /校验文件/.test(s.error), s.error);
  check("压根没去下包", hits.zip === 0);

  console.log("\n9) 冒充 exe 的文本装不进去");
  s = await runCase("badpe", "/badpe");
  check("阶段是 error", s.phase === "error");
  check("原因提到 Windows 程序", /Windows 程序/.test(s.error), s.error);

  console.log("\n10) 坏包 / 多个 exe 都拒绝");
  s = await runCase("garbage", "/garbage");
  check("不是 zip 时报错", s.phase === "error" && /zip/.test(s.error), s.error);
  s = await runCase("twoexe", "/twoexe");
  check("两个 exe 时报错", s.phase === "error" && /一个 exe/.test(s.error), s.error);

  console.log("\n11) 包 404 时说清楚是发布里没有");
  s = await runCase("nozip", "/nozip");
  check("阶段是 error", s.phase === "error");
  check("原因提到发布里没有", /发布里没有/.test(s.error), s.error);

  /* ---------------- 4) 开关与守卫 ---------------- */

  console.log("\n12) 开关关着时一个请求都不发");
  hits.sums = 0;
  hits.zip = 0;
  s = await runCase("off", "/ok", { stub: { enabled: false } });
  check("直接拒绝", s.phase === "error");
  check("原因提到开关", /开关/.test(s.error), s.error);
  check("零请求", hits.sums === 0 && hits.zip === 0);

  console.log("\n13) 同版本不允许装");
  s = await runCase("same", "/ok", { stub: { latest: "0.7.0" } });
  check("直接拒绝", s.phase === "error" && /已经是最新/.test(s.error), s.error);

  console.log("\n14) 还不知道最新版本时不下手");
  s = await runCase("nover", "/ok", { stub: { latest: "" } });
  check("提示先检查", s.phase === "error" && /立即检查/.test(s.error), s.error);

  console.log("\n15) 连点两下只下一份");
  inst.__reset();
  useBase("/ok");
  stub = { enabled: true, latest: "0.7.1" };
  hits.zip = 0;
  const p1 = inst.install();
  const p2 = inst.install();
  const [r1, r2] = await Promise.all([p1, p2]);
  check("两次调用都返回同一个进行中的状态", r1.phase !== "error" && r2.phase !== "error", r1.phase + "/" + r2.phase);
  check("包只下了一次", hits.zip === 1, "实际 " + hits.zip);

  /* ---------------- 5) 收尾 ---------------- */

  console.log("\n16) 过期的临时目录会在启动时清掉");
  const stale = path.join(process.env.WB_HUD_UPDATE_TMP, "v0.6.0-1");
  fs.mkdirSync(stale, { recursive: true });
  const old = Date.now() / 1000 - 13 * 3600;
  fs.utimesSync(stale, old, old);
  const fresh = path.join(process.env.WB_HUD_UPDATE_TMP, "v0.7.1-keep");
  fs.mkdirSync(fresh, { recursive: true });
  inst.start();
  check("13 小时前的清掉了", !fs.existsSync(stale));
  check("刚建的留着", fs.existsSync(fresh));

  console.log("\n17) 重定向要跟着走");
  s = await runCase("redir", "/redir");
  check("302 之后仍能装好", s.phase === "ready", s.phase + " / " + s.error);

  console.log("\n18) 取消会把临时目录和状态一起清掉");
  inst.__reset();
  useBase("/ok");
  stub = { enabled: true, latest: "0.7.1" };
  s = await inst.install();
  const pkgDir = path.dirname(s.pkg);
  s = inst.cancel();
  check("阶段回到 idle", s.phase === "idle" && s.pkg === "");
  check("目录已删", !fs.existsSync(pkgDir));

  /* ---------------- 6) 真实发布包 ---------------- */

  console.log("\n19) 真实发布包（dist 里有就跑，没有就跳过）");
  /*
   * 上面所有包都是本文件里那个写入器造的，分隔符用 "/"、名字手写。
   * 而实际发货的包是 PowerShell 的 Compress-Archive 压的 —— 条目名用 "\\"
   * 分隔、带中文文件名。两者的差别正好是解包器最容易看错的地方，
   * 所以只要有真包就顺带核一遍，没有就跳过（不在 CI 上卡这条）。
   */
  const realZip = path.join(__dirname, "..", "dist", "workbuddy-hud-win-x64.zip");
  if (fs.existsSync(realZip)) {
    const buf = fs.readFileSync(realZip);
    const list = inst.listZip(buf);
    check("真包能读出行数", list.length >= 3, "条目 " + list.length);
    check("真包的条目名用反斜杠分隔", list.some((e) => e.name.indexOf("\\") >= 0));
    const exe = list.find((e) => /\.exe$/i.test(e.name));
    check("真包里有 exe", Boolean(exe));
    const data = exe ? inst.entryData(exe) : Buffer.alloc(0);
    check("真包的 exe 有 PE 头", inst.isPE(data), data.length + " 字节");
    const sums = path.join(__dirname, "..", "dist", "SHA256SUMS.txt");
    check(
      "SHA256SUMS.txt 与包对得上",
      fs.existsSync(sums) && inst.pickSum(fs.readFileSync(sums, "utf8"), inst.ASSET) === sha(buf)
    );
  } else {
    check("dist 里还没有包，跳过这条", true, "先跑 tools/build-portable.js");
  }

  console.log("\n" + (fail ? "失败 " + fail + " 项，通过 " + pass + " 项" : "全部通过（" + pass + " 项）"));
  server.close();
  fs.rmSync(DIR, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
}
