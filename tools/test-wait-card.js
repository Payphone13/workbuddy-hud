/**
 * 确认卡渲染的回归测试 —— 用最小 DOM 桩直接跑 src/renderer/app.js。
 *
 * 为什么值得单独搭一套桩：这张卡是这个版本唯一"用户一眼能看到"的改动，
 * 而它最容易出错的不是文案，是**状态残留** —— 提示牌把「允许/拒绝」藏起来之后，
 * 真确认卡进来时必须显回去，否则面板看上去正常、按钮却永远点不出来。
 * 这种错在真机上要等到"客户端弹框"才暴露，用桩可以立刻测到。
 *
 * 桩不做真实排版，只保证：classList / textContent / appendChild / 事件注册
 * 这些被 app.js 用到的东西存在且语义正确。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const RENDERER = path.join(__dirname, "..", "src", "renderer", "app.js");

/* ---------------- 最小 DOM ---------------- */

const store = new Map();

function mkEl(id) {
  const cls = new Set();
  return {
    id: id || "",
    tagName: "DIV",
    children: [],
    style: {},
    dataset: {},
    disabled: false,
    value: "",
    title: "",
    className: "",
    textContent: "",
    innerHTML: "",
    firstElementChild: null,
    classList: {
      add: (...c) => c.forEach((x) => cls.add(x)),
      remove: (...c) => c.forEach((x) => cls.delete(x)),
      toggle: (c, on) => {
        const v = on === undefined ? !cls.has(c) : Boolean(on);
        if (v) cls.add(c);
        else cls.delete(c);
        return v;
      },
      contains: (c) => cls.has(c),
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    append(...cs) {
      this.children.push(...cs);
    },
    addEventListener() {},
    removeEventListener() {},
    scrollIntoView() {},
    getBoundingClientRect: () => ({ height: 0, width: 0, top: 0, bottom: 0 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    setAttribute() {},
    getAttribute: () => null,
    removeAttribute() {},
    focus() {},
    blur() {},
  };
}

function elFor(id) {
  if (!store.has(id)) store.set(id, mkEl(id));
  return store.get(id);
}

const sandbox = {
  console,
  document: {
    getElementById: elFor,
    createElement: () => mkEl(),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
    body: mkEl("body"),
    documentElement: mkEl("html"),
  },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  navigator: {},
  location: { protocol: "http:", href: "http://127.0.0.1/" },
  setInterval,
  clearInterval,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: () => 1,
  cancelAnimationFrame() {},
  EventSource: function () {
    this.addEventListener = () => {};
    this.close = () => {};
    this.readyState = 0;
  },
  fetch: () => Promise.reject(new Error("测试环境不联网")),
  addEventListener() {},
  removeEventListener() {},
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;

const code = fs.readFileSync(RENDERER, "utf8");
vm.createContext(sandbox);
vm.runInContext(
  code +
    "\n;globalThis.__t = {" +
    " renderPerm, renderPermRaw: renderPerm, render, renderTaskOnly, alertWaitAsk, renderUpdate, el," +
    " getPrefs: () => prefs," +
    " setPermBlock: (v) => { prefs.blocks.perm = v; }" +
    "};",
  sandbox,
  { filename: RENDERER }
);

const T = sandbox.__t;
const el = T.el;

/* ---------------- 断言 ---------------- */

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "  ✓ " : "  ✗ ") + name + (detail ? "  —— " + detail : ""));
  if (!ok) failures++;
}
const shown = (e) => !e.classList.contains("hidden");
const permHidden = () => !shown(el.perm);

function snapWith(extra) {
  return Object.assign({ pending: [], clientAsk: { active: false } }, extra || {});
}
function sess(extra) {
  return Object.assign({ id: "S1", status: "working", steps: [], clientAsk: null }, extra || {});
}

/* ---------------- 1. 审计流水：文件 ---------------- */

console.log("1) 审计流水：要动一个文件");
const t0 = Date.now() - 75 * 1000;
T.renderPerm(
  sess({
    auditAsk: {
      active: true,
      kind: "file",
      target: "D:\\photos\\2019\\IMG_0421.jpg",
      since: t0,
      waitedMs: 75 * 1000,
    },
  }),
  snapWith(),
  []
);
check("卡片出现", shown(el.perm));
check("标题点明是文件", el.permTitle.textContent === "它在窗口里要动一个文件", el.permTitle.textContent);
check("目标完整显示", el.permTarget.textContent === "D:\\photos\\2019\\IMG_0421.jpg" && shown(el.permTarget));
check("复制按钮可用", shown(el.permCopy));
check("两个按钮藏起来", !shown(el.allow) && !shown(el.deny));
check("秒表在走", /已等 1 分/.test(el.permLeft.textContent), el.permLeft.textContent);
check("说明写清「面板上没有按钮」", /面板上没有按钮/.test(el.permNote.textContent));
check("文件类不挂风险标记", !el.perm.classList.contains("high") && !shown(el.permRisk));

/* ---------------- 2. 审计流水：命令 / 批量删除 ---------------- */

console.log("\n2) 审计流水：命令");
T.renderPerm(
  sess({
    auditAsk: {
      active: true,
      kind: "command",
      target: "cmd.exe /c dir D:\\photos\\2019",
      since: Date.now() - 8000,
      waitedMs: 8000,
    },
  }),
  snapWith(),
  []
);
check("标题点明是命令", el.permTitle.textContent === "它在窗口里要跑一条命令", el.permTitle.textContent);
check("命令原样摊出来", /dir D:\\photos/.test(el.permTarget.textContent), el.permTarget.textContent);
check("秒表换成 8 秒", /已等 8 秒/.test(el.permLeft.textContent), el.permLeft.textContent);
check("没判危险就不摆风险话术", !/这步有风险/.test(el.permText.textContent), el.permText.textContent);
check("没判危险就不挂红标", !el.perm.classList.contains("high") && !shown(el.permRisk));

console.log("\n2.5) 服务端判为危险：理由要摆在正文最前面");
/* 路径型：目标落在密钥目录，服务端给 high */
T.renderPerm(
  sess({
    auditAsk: {
      active: true,
      kind: "file",
      target: "C:\\Users\\demo\\.ssh\\authorized_keys",
      since: Date.now() - 5000,
      waitedMs: 5000,
      level: "high",
      why: "这是 SSH 密钥目录，改错会连不上服务器",
    },
  }),
  snapWith(),
  []
);
check("密钥目录挂红标", el.perm.classList.contains("high") && shown(el.permRisk));
check("正文先说要紧的", /^这步有风险：这是 SSH 密钥目录/.test(el.permText.textContent), el.permText.textContent);
check("路径本身仍然可见", el.permTarget.textContent === "C:\\Users\\demo\\.ssh\\authorized_keys");

T.renderPerm(
  sess({
    auditAsk: {
      active: true,
      kind: "command",
      target: 'cmd.exe /c del /f /q "D:\\tmp\\a"',
      since: Date.now() - 3000,
      waitedMs: 3000,
      level: "high",
      why: "会强制删除文件，不进回收站",
    },
  }),
  snapWith(),
  []
);
check("挂上风险标记", el.perm.classList.contains("high") && shown(el.permRisk));
check(
  "正文以理由开头",
  el.permText.textContent === "这步有风险：会强制删除文件，不进回收站。命令原样摆在下面，看完再去窗口点：",
  el.permText.textContent
);
check("悬停能看到同一条理由", el.permRisk.title === "会强制删除文件，不进回收站", el.permRisk.title);
check("命令本身仍然可见", /del \/f \/q/.test(el.permTarget.textContent));

T.renderPerm(
  sess({
    auditAsk: {
      active: true,
      kind: "bulk",
      target: "D:\\photos\\2019",
      since: Date.now() - 2000,
      waitedMs: 2000,
      level: "high",
      why: "一次要删掉一批文件，删掉的通常找不回来",
    },
  }),
  snapWith(),
  []
);
check("批量删除挂风险标记", el.perm.classList.contains("high") && shown(el.permRisk));
check("批量删除也把理由说清", /一次要删掉一批文件/.test(el.permText.textContent), el.permText.textContent);
check("标题点明批量", el.permTitle.textContent === "它在窗口里要批量删除", el.permTitle.textContent);
check("按钮依然不可点", !shown(el.allow) && !shown(el.deny));

/* 旧服务没有 level 字段时的兜底：批量删除不能变成白的 */
T.renderPerm(
  sess({ auditAsk: { active: true, kind: "bulk", target: "D:\\x", since: Date.now(), waitedMs: 0 } }),
  snapWith(),
  []
);
check("缺 level 时 bulk 仍挂红标", el.perm.classList.contains("high") && shown(el.permRisk));
check("没有理由就不编理由", !/这步有风险/.test(el.permText.textContent), el.permText.textContent);

/* 只读：措辞必须是"读"，不能跟着归到"要动一个文件" */
T.renderPerm(
  sess({
    auditAsk: {
      active: true,
      kind: "file",
      op: "read",
      target: "C:\\Users\\demo\\AppData\\Local\\X\\auth\\info",
      since: Date.now() - 2000,
      waitedMs: 2000,
      level: "normal",
      why: "",
    },
  }),
  snapWith(),
  []
);
check("读文件用读的措辞", el.permTitle.textContent === "它在窗口里要读一个文件", el.permTitle.textContent);
check("正文说明是看不是改", /读的是下面这个文件/.test(el.permText.textContent), el.permText.textContent);
check("只读不挂红标", !el.perm.classList.contains("high"));

console.log("\n3) 未知 kind 也不崩");T.renderPerm(
  sess({ auditAsk: { active: true, kind: "weird", target: "", since: Date.now(), waitedMs: 0 } }),
  snapWith(),
  []
);
check("走通用措辞", el.permTitle.textContent === "它在窗口里等你点头", el.permTitle.textContent);
check("没有目标就藏掉目标行和复制", !shown(el.permTarget) && !shown(el.permCopy));

/* ---------------- 4. 钩子来的 clientAsk ---------------- */

console.log("\n4) 钩子来的 clientAsk");
T.renderPerm(sess({ clientAsk: { at: Date.now() - 30000, tool: "Bash", message: "…" } }), snapWith(), []);
check("标题沿用原措辞", el.permTitle.textContent === "WorkBuddy 在等你点头", el.permTitle.textContent);
check("提到工具名", /Bash/.test(el.permText.textContent));
check("按钮藏起来", !shown(el.allow) && !shown(el.deny));
check("目标行隐藏", !shown(el.permTarget));
check("没有目标就不留复制按钮", !shown(el.permCopy));

/* ---------------- 5. 只有 status=waiting ---------------- */

console.log("\n5) 只有 status=waiting（什么数据都没有）");
const waitSteps = [{ name: "Bash", detail: "rm -rf dist", status: "running" }];
T.renderPerm(sess({ status: "waiting", steps: waitSteps }), snapWith(), waitSteps);
check("标题是通用问句", el.permTitle.textContent === "WorkBuddy 在等你回应", el.permTitle.textContent);
check("把最后一步说出来", /Bash/.test(el.permText.textContent) && /rm -rf dist/.test(el.permText.textContent));
check("整行按钮区隐藏（连秒表也不给）", !shown(el.permActions));
check("秒表清空", el.permLeft.textContent === "", JSON.stringify(el.permLeft.textContent));

/* ---------------- 6. 真确认卡回来：按钮必须复活 ---------------- */

console.log("\n6) 真确认卡进来，按钮要恢复");
T.renderPerm(
  sess({ auditAsk: null }),
  snapWith({
    pending: [
      {
        id: "p1",
        level: "low",
        headline: "想执行一条命令",
        action: "执行 npm run build",
        why: "会改动 dist/",
        target: "npm run build",
        createdAt: Date.now(),
        waitMs: 0,
        deny: false,
      },
    ],
  }),
  []
);
check("卡片还在", shown(el.perm));
check("标题来自待确认项", el.permTitle.textContent === "想执行一条命令", el.permTitle.textContent);
check("允许按钮复活", shown(el.allow));
check("拒绝按钮复活", shown(el.deny));
check("按钮区在", shown(el.permActions));
check("标题栏不残留批量删除的红标", !el.perm.classList.contains("high"));
check("红标悬停不残留上一条理由", el.permRisk.title === "", JSON.stringify(el.permRisk.title));

/* 真确认卡本身判为危险时，悬停看到的是它自己的理由 */
T.renderPerm(
  sess({ auditAsk: null }),
  snapWith({
    pending: [
      {
        id: "p2",
        level: "high",
        headline: "这步有风险，需要你点头",
        action: "写入 C:\\Windows\\System32\\drivers\\etc\\hosts",
        why: "这是 Windows 系统目录",
        target: "C:\\Windows\\System32\\drivers\\etc\\hosts",
        createdAt: Date.now(),
        waitMs: 0,
        deny: false,
      },
    ],
  }),
  []
);
check("真确认卡的红标按自己的等级显示", el.perm.classList.contains("high") && shown(el.permRisk));
check("悬停理由换成这一条的", el.permRisk.title === "这是 Windows 系统目录", el.permRisk.title);

/* ---------------- 7. 彻底清空 ---------------- */

console.log("\n7) 没有待确认、也没有等待态");
T.renderPerm(sess({ status: "working" }), snapWith(), []);
check("卡片隐藏", permHidden());
check("秒表已清空", el.permLeft.textContent === "", JSON.stringify(el.permLeft.textContent));

console.log("\n8) 没有任何会话时，用顶层 clientAsk 兜底");
T.renderPerm(
  null,
  snapWith({
    clientAsk: { active: true, kind: "file", target: "D:\\a.txt", since: Date.now() - 4000, waitedMs: 4000 },
  }),
  []
);
check("仍然提示", shown(el.perm) && el.permTitle.textContent === "它在窗口里要动一个文件", el.permTitle.textContent);
check("目标显示出来", el.permTarget.textContent === "D:\\a.txt");

console.log("\n9) 关掉确认卡开关");
T.setPermBlock(false);
T.renderPerm(sess({ status: "waiting" }), snapWith(), []);
check("卡片隐藏", permHidden());
check("秒表同时停掉", el.permLeft.textContent === "", JSON.stringify(el.permLeft.textContent));
T.setPermBlock(true);

console.log("\n10) 没有任何会话在跑，但客户端在等 —— 卡片不能被藏掉");
/*
 * 这是 render() 里的分支，不是 renderPerm()。区别很关键：
 * renderPerm 自己知道 snapshot 里有 clientAsk，但上一层的 render 只认 pending，
 * 于是"客户端在等 + 当前没有活跃会话"时整张卡被 el.perm.classList.add("hidden")。
 * 表现就是用户在等一个永远不出现的卡片。第 8 组测不到这条。
 */
T.render({
  serverTime: Date.now(),
  seq: 4242,
  selected: null,
  sessions: [],
  pending: [],
  clientAsk: { active: true, kind: "file", op: "read", target: "D:\\a.txt", since: Date.now() - 4000, waitedMs: 4000 },
  gate: "risky",
  gateTimeout: "hold",
  waitHint: "",
  tasks: [],
  creditInfo: { state: "off" },
});
check("卡片仍然显示", shown(el.perm));
check("按只读措辞渲染", el.permTitle.textContent === "它在窗口里要读一个文件", el.permTitle.textContent);
check("目标在", el.permTarget.textContent === "D:\\a.txt", el.permTarget.textContent);

console.log("\n11) 提醒气泡：读文件不能说成\"改文件\"");
/*
 * 卡片标题改了，气泡还写着"要改动一个文件"—— 同一个 op 有两个措辞入口，
 * 只改一处就会自相矛盾。这里另起一个上下文，注入 hud 桥接把 body 接下来。
 */
{
  let captured = null;
  const sb = Object.assign({}, sandbox, {
    hud: { alert: (o) => { captured = o; } },
    setInterval: () => 0,
    clearInterval() {},
  });
  sb.window = sb;
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(
    fs.readFileSync(RENDERER, "utf8") + "\n;globalThis.__toast = { alertWaitAsk };",
    sb,
    { filename: RENDERER + "#toast" }
  );
  const A = sb.__toast;
  const t = Date.now();

  A.alertWaitAsk(null, { kind: "file", op: "read", target: "D:\\a.txt", since: t });
  check("读 → 读取一个文件", Boolean(captured) && /要读取一个文件/.test(captured.body), captured && captured.body);
  A.alertWaitAsk(null, { kind: "file", op: "write", target: "D:\\a.txt", since: t + 1 });
  check("写 → 改动一个文件", Boolean(captured) && /要改动一个文件/.test(captured.body), captured && captured.body);
  A.alertWaitAsk(null, { kind: "command", op: "", target: "x", since: t + 2 });
  check("命令说法不变", Boolean(captured) && /一条命令要执行/.test(captured.body), captured && captured.body);
}

console.log("\n12) 一键更新那一格：按钮出不出、状态怎么说");
/*
 * 这一格最容易错的地方不是文案，是**重复调用**：
 * 快照 1.5 秒一帧，阶段到 ready 之后每一帧都会经过这里，
 * 挡不住就是每秒 invoke 三次"换文件并重启"。
 */
{
  let applied = [];
  const sb = Object.assign({}, sandbox, {
    hud: { updateApply: (pkg) => { applied.push(pkg); return Promise.resolve({}); } },
    setInterval: () => 0,
    clearInterval() {},
  });
  sb.window = sb;
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(
    fs.readFileSync(RENDERER, "utf8") + "\n;globalThis.__upd = { renderUpdate };",
    sb,
    { filename: RENDERER + "#update" }
  );
  const U = sb.__upd;
  const u = (extra) =>
    Object.assign(
      { enabled: true, current: "0.7.0", latest: "0.7.1", hasNew: true, checking: false, error: "", checkedAt: 1 },
      extra || {}
    );
  const btn = (id) => sb.document.getElementById(id);

  U.renderUpdate(u({ install: { phase: "idle", pct: 0 } }));
  check("有新版时按钮出现", shown(btn("btn-update-install")));
  check("按钮写着版本号", btn("btn-update-install").textContent === "立即更新到 v0.7.1", btn("btn-update-install").textContent);
  check("按钮可点", btn("btn-update-install").disabled === false);

  U.renderUpdate(u({ install: { phase: "downloading", pct: 42, bytes: 700000, total: 1600000, version: "0.7.1" } }));
  check("下载中按钮锁住", btn("btn-update-install").disabled === true);
  check("按钮显示百分比", btn("btn-update-install").textContent === "下载中 42%", btn("btn-update-install").textContent);

  U.renderUpdate(u({ install: { phase: "error", error: "校验对不上" } }));
  check("失败后按钮回到可点", btn("btn-update-install").disabled === false);
  check("失败原因写出来", /校验对不上/.test(btn("update-state").textContent), btn("update-state").textContent);
  check("失败时指向手动兜底", /打开发布页面/.test(btn("update-state").textContent));

  U.renderUpdate(u({ enabled: false, install: { phase: "idle" } }));
  check("开关关掉按钮藏起来", !shown(btn("btn-update-install")));

  applied = [];
  U.renderUpdate(u({ install: { phase: "ready", pkg: "C:/Users/x/AppData/Local/Temp/hud/v0.7.1-1/pkg" } }));
  U.renderUpdate(u({ install: { phase: "ready", pkg: "C:/Users/x/AppData/Local/Temp/hud/v0.7.1-1/pkg" } }));
  U.renderUpdate(u({ install: { phase: "ready", pkg: "C:/Users/x/AppData/Local/Temp/hud/v0.7.1-1/pkg" } }));
  check("ready 之后只调一次外壳", applied.length === 1, "调了 " + applied.length + " 次");
  check("交给外壳的是后端解包目录", applied[0] === "C:/Users/x/AppData/Local/Temp/hud/v0.7.1-1/pkg", applied[0]);
}

{
  /* 没有外壳（浏览器预览）：不许假装装好了，也不许调空函数 */
  console.log("\n13) 浏览器预览里不能假装安装成功");
  T.renderUpdate({ enabled: true, current: "0.7.0", latest: "0.7.1", hasNew: true, install: { phase: "ready", pkg: "C:/Users/x/AppData/Local/Temp/hud/v0.7.1-1/pkg" } });
  check("提示当前不能替换", /浏览器预览/.test(el.updateState.textContent), el.updateState.textContent);
}

console.log("\n14) 更新那一格：没话说就留白，话说不对就是误导");
{
  /*
   * 这一组守的是"少说话但不撒谎"：
   *   - 开关关着：什么都不写（上面那行已写着「默认关闭」）
   *   - 线上比本地旧：必须说"这一版还没发布"，不能含糊成"已是最新"
   *   - 关着时「立即检查」置灰，别留一颗按了没反应的按钮
   */
  const sb = Object.assign({}, sandbox, { setInterval: () => 0, clearInterval() {} });
  sb.window = sb;
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(
    fs.readFileSync(RENDERER, "utf8") + "\n;globalThis.__upd2 = { renderUpdate };",
    sb,
    { filename: RENDERER + "#update2" }
  );
  const R = sb.__upd2.renderUpdate;
  const btn = (id) => sb.document.getElementById(id);
  const base = { current: "0.7.0", install: { phase: "idle", pct: 0 } };

  R(Object.assign({ enabled: false, latest: "", hasNew: false }, base));
  check("关着时状态行不写废话", btn("update-state").textContent === "", JSON.stringify(btn("update-state").textContent));
  check("关着时状态行收起", !shown(btn("update-state")));
  check("关着时「立即检查」置灰", btn("btn-update-check").disabled === true);

  R(Object.assign({ enabled: true, latest: "", hasNew: false }, base));
  check("开着但还没查过：也留白", btn("update-state").textContent === "", JSON.stringify(btn("update-state").textContent));
  check("开着时「立即检查」可点", btn("btn-update-check").disabled === false);

  R(Object.assign({ enabled: true, latest: "0.6.5", hasNew: false }, base));
  check("线上更旧时状态行露出来", shown(btn("update-state")));
  check("线上更旧时说清没发布", /还没发布/.test(btn("update-state").textContent), btn("update-state").textContent);
  check("线上更旧时不谎称已是最新", !/已是最新/.test(btn("update-state").textContent), btn("update-state").textContent);

  R(Object.assign({ enabled: true, latest: "0.7.0", hasNew: false, checkedAt: Date.now() }, base));
  check("版本相同才算已是最新", /已是最新/.test(btn("update-state").textContent), btn("update-state").textContent);

  R(Object.assign({ enabled: true, latest: "0.7.10", current: "0.7.9", hasNew: true }, base));
  check("0.7.10 不会被当成更旧", !/还没发布/.test(btn("update-state").textContent), btn("update-state").textContent);
}

console.log("\n" + (failures ? "失败 " + failures + " 项" : "全部通过"));
process.exit(failures ? 1 : 0);
