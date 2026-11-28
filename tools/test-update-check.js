/**
 * 版本检查模块的回归测试。
 *
 * 这里最该守住的不是"能不能拿到版本号"，而是**关着开关时一个请求都不发**。
 * 那是对用户的承诺，也是最容易在后续改动中被悄悄破坏的一条 ——
 * 所以用注入的 transport 统计调用次数，而不是只看返回值。
 *
 * 运行：npm run test:update
 */

"use strict";

const fs = require("fs");
const path = require("path");

/* 隔离目录：绝不能碰真实的 ~/.workbuddy-hud/prefs.json */
const DIR = path.join(__dirname, "..", "tmp", "upd-test");
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

process.env.WB_HUD_DIR = DIR;
process.env.HUD_DIR = DIR;
process.env.HUD_VERSION = "0.7.0";
process.env.HUD_LOG_DIR = path.join(DIR, "logs");

const watch = require("../src/service/update-check");

const PREFS = path.join(DIR, "prefs.json");
function setSwitch(on) {
  fs.writeFileSync(PREFS, JSON.stringify({ updateCheck: on === true }, null, 2));
}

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

/* ---------------- 1) 纯函数 ---------------- */

console.log("\n1) 版本号解析与比较");
check('parseTag("v0.7.1")', watch.parseTag("v0.7.1") === "0.7.1");
check('parseTag("0.7.1")', watch.parseTag("0.7.1") === "0.7.1");
check("不带三段的一律不认", watch.parseTag("nightly") === "" && watch.parseTag("") === "");
check("0.7.10 比 0.7.9 新（字符串序会判反）", watch.cmpVersion("0.7.10", "0.7.9") === 1);
check("同版本相等", watch.cmpVersion("0.7.0", "0.7.0") === 0);
check("大版本优先于小版本", watch.cmpVersion("1.0.0", "0.99.99") === 1);
check("缺段按 0 补齐", watch.cmpVersion("0.7", "0.7.0") === 0);
check("从 Location 抠 tag", watch.tagFromLocation("https://github.com/x/y/releases/tag/v0.7.1") === "0.7.1");
check("Location 不带 tag 时为空", watch.tagFromLocation("https://github.com/x/y/releases") === "");
check("parseLatest 取 tag_name", watch.parseLatest({ tag_name: "v1.2.3" }) === "1.2.3");
check("parseLatest 容忍只有 name", watch.parseLatest({ name: "v1.2.4" }) === "1.2.4");
check("parseLatest 空对象不崩", watch.parseLatest({}) === "" && watch.parseLatest(null) === "");

/* ---------------- 2) 开关关闭：零请求 ---------------- */

(async () => {
  console.log("\n2) 开关关闭时不发任何请求");
  setSwitch(false);
  const calls = [];
  watch.__setTransport(async (url) => {
    calls.push(url);
    return { status: 200, headers: {}, body: JSON.stringify({ tag_name: "v9.9.9" }) };
  });

  let s = await watch.check();
  check("状态为未开启", s.enabled === false);
  check("没有请求发出", calls.length === 0, "calls=" + calls.length);
  check("不报错、不显示新版", s.hasNew === false && s.error === "");

  /* ---------------- 3) 正常路径 ---------------- */

  console.log("\n3) 开启后：API 返回更新的版本");
  setSwitch(true);
  calls.length = 0;
  watch.__setTransport(async (url, method) => {
    calls.push(method + " " + url);
    return { status: 200, headers: {}, body: JSON.stringify({ tag_name: "v0.7.1" }) };
  });
  s = await watch.check();
  check("只发一次 GET", calls.length === 1 && /^GET /.test(calls[0]), calls.join(" | "));
  check("拿到了 latest", s.latest === "0.7.1");
  check("判定有新版本", s.hasNew === true);
  check("记录了检查时间", s.checkedAt > 0);
  check("没有错误", s.error === "");

  console.log("\n4) 同一版本 / 更旧的版本都不算新版");
  watch.__setTransport(async () => ({ status: 200, headers: {}, body: JSON.stringify({ tag_name: "v0.7.0" }) }));
  s = await watch.check();
  check("同版本 → 无新版", s.hasNew === false && s.latest === "0.7.0");
  watch.__setTransport(async () => ({ status: 200, headers: {}, body: JSON.stringify({ tag_name: "v0.6.9" }) }));
  s = await watch.check();
  check("更旧的版本 → 无新版", s.hasNew === false);

  /* ---------------- 4) 兜底与失败 ---------------- */

  console.log("\n5) API 被限流：改问页面地址的 302");
  const kinds = [];
  watch.__setTransport(async (url, method) => {
    kinds.push(method);
    if (url === watch.API_URL) return { status: 403, headers: {}, body: "" };
    return {
      status: 302,
      headers: { location: "https://github.com/Payphone13/workbuddy-hud/releases/tag/v0.7.2" },
      body: "",
    };
  });
  s = await watch.check();
  check("先 GET 再 HEAD", kinds.join(",") === "GET,HEAD", kinds.join(","));
  check("用 Location 里的版本救回来", s.latest === "0.7.2" && s.hasNew === true);
  check("限流的提示被清掉", s.error === "");

  console.log("\n6) 完全连不上：报错但不抛");
  watch.__setTransport(async () => {
    throw new Error("ENOTFOUND api.github.com");
  });
  let threw = false;
  try {
    s = await watch.check();
  } catch (e) {
    threw = true;
  }
  check("没有把异常抛给调用方", threw === false);
  check("error 里有原因", /连不上 GitHub/.test(s.error), s.error);
  check("不谎报有新版本", s.hasNew === false && s.latest === "");

  console.log("\n7) 200 但内容不合预期");
  watch.__setTransport(async () => ({ status: 200, headers: {}, body: "<html>gateway</html>" }));
  s = await watch.check();
  check("不崩、无新版", s.hasNew === false && s.latest === "");
  check("有可读的提示", s.error !== "", s.error);

  /* ---------------- 5) 关掉之后清空结论 ---------------- */

  console.log("\n8) 关掉开关后，上一次的\"有新版本\"不能留住");
  setSwitch(true);
  watch.__setTransport(async () => ({ status: 200, headers: {}, body: JSON.stringify({ tag_name: "v0.8.0" }) }));
  s = await watch.check();
  check("先制造一个新版结论", s.hasNew === true);

  setSwitch(false);
  s = await watch.check();
  check("关掉后 hasNew 归零", s.hasNew === false);
  check("关掉后 latest 清空", s.latest === "");
  check("关掉后 checkedAt 归零", s.checkedAt === 0);

  /* ---------------- 6) 只读 ---------------- */

  console.log("\n9) 只读：不写 prefs、不建文件");
  setSwitch(true);
  const before = fs.readdirSync(DIR).sort().join(",");
  const prefsBefore = fs.readFileSync(PREFS, "utf8");
  watch.__setTransport(async () => ({ status: 200, headers: {}, body: JSON.stringify({ tag_name: "v0.7.1" }) }));
  await watch.check();
  const after = fs.readdirSync(DIR).sort().join(",").replace(/^logs,?|,?logs$/g, "");
  check("目录内没有新增业务文件", before.replace(/logs,?|,?logs/g, "") === after, before + " → " + after);
  check("prefs.json 一字未改", fs.readFileSync(PREFS, "utf8") === prefsBefore);

  console.log("\n" + (fail ? "失败 " + fail + " 项，通过 " + pass + " 项" : "全部通过（" + pass + " 项）"));
  fs.rmSync(DIR, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})();
