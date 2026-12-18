// node test-stats.mjs. All inputs, the command classifier and chat transport are synthetic.
import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import { range, statsStore } from "./core/stats.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stats-test-"));
process.env.PI_CODING_AGENT_DIR = dir;
const { default: extension, DEFAULTS, stopClassifierProcess } = await import("./index.ts");
const folder = path.join(dir, "extensions/pi-automode-classifier/stats");
const midnight = Date.parse("2026-12-31T16:00:00Z");
const rule = { by: "rule", outcome: "allow" };
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

test("UTC+8 windows, independent budget, damaged rows and I/O errors", () => {
  assert.equal(range("today", midnight).since, midnight);
  assert.equal(range("30d", midnight).dates.length, 30);
  const base = path.join(dir, "dates");
  const store = statsStore(base, DEFAULTS, (since, month) => ({ since, month }));
  store.record(rule, [], midnight - 1);
  store.record({ by: "timeout", outcome: "block" }, [], midnight);
  store.record(rule, [], midnight - 7 * 86400000);
  assert.equal(store.read("month", midnight).total, 1);
  assert.equal(store.read("today", midnight).timeout, 1);
  assert.equal(store.read("7d", midnight).total, 2);
  assert.equal(store.read("30d", midnight).total, 3);
  assert.deepEqual(store.read("7d", midnight).budget, { since: midnight - 6 * 86400000, month: "2027-01" });
  const file = path.join(base, "2027-01-01.jsonl");
  fs.appendFileSync(file, "oops\n");
  assert.equal(store.read("today", midnight).skipped, 1);
  const bad = statsStore(file, DEFAULTS, () => { throw Error(); });
  assert.doesNotThrow(() => bad.record(rule));
  assert.ok(bad.read("today", midnight).skipped);
  assert.ok(bad.read("today", midnight).budgetError);
});

test("real guard: two-stage calls, model rotation, escalations, user decisions and privacy", async () => {
  const script = path.join(dir, "stub.mjs");
  fs.writeFileSync(script, `import readline from "node:readline";
    for await (const line of readline.createInterface({input:process.stdin})) {
      const q = JSON.parse(line).command;
      console.log(JSON.stringify({score:q.includes("high") ? 0.9 : q.includes("low") ? 0.01 : 0.15}));
    }`);
  const events = {}, commands = {};
  const pi = { on: (name, handler) => events[name] = handler, registerCommand: (name, c) => commands[name] = c };
  const registry = {
    find: (provider, id) => ({ provider, id, contextWindow: 128000, reasoning: true }),
    streamSimple: () => ({ result: async () => {
      if (!answers.length) throw Error("PRIVATE_ERROR");
      const { id, verdict } = answers.shift();
      return { provider: "host", model: id, usage: { cost: { total: 0.000001 } },
        content: [{ type: "text", text: "<block>" + verdict + "</block>" }] };
    } }),
  };
  const answers = [{ id: "one", verdict: "yes" }, { id: "one", verdict: "yes" }, { id: "two", verdict: "no" }];
  const ctx = { cwd: dir, hasUI: true, ui: { select: async () => "Block", notify() {} }, modelRegistry: registry };
  const call = cmd => events.tool_call({ toolName: "bash", input: { command: cmd } }, ctx);
  function start(name) {
    fs.writeFileSync(path.join(dir, "model.json"), JSON.stringify({ name, version: "1.0" }));
    extension(pi, { decider: ["command", "llm"], log: false,
      command: { ...DEFAULTS.command, argv: [process.execPath, script, "--model", dir], allowBelow: .1, askAbove: .2 },
      llm: { ...DEFAULTS.llm, twoStage: true, provider: "host", model: "alias", onBlock: "block", onNoAnswer: "ask" } });
  }
  try {
    start("Local A");
    assert.equal(await call("pwd"), undefined);
    assert.equal(await call("mytool sync low"), undefined);
    assert.equal((await call("mytool sync high")).block, true);
    assert.equal((await call("mytool sync PRIVATE_MARKER")).block, true);
    start("Local B");
    assert.equal(await call("mytool sync second"), undefined);
    assert.equal((await call("mytool sync offline")).block, true);
    const summary = statsStore(folder, DEFAULTS).read("today");
    assert.equal(summary.total, 6);
    assert.equal(summary.ruleAllow, 1);
    assert.equal(summary.blocked, 3);
    assert.equal(summary.reject, 2);
    assert.equal(summary.noReply, 1);
    const a = summary.models.get("command:Local A 1.0");
    assert.deepEqual([a.allow, a.ask, a.next], [1, 1, 1]);
    assert.equal(summary.models.get("command:Local B 1.0").next, 2);
    const one = summary.models.get("llm:host/one");
    assert.deepEqual([one.total, one.block, one.replies, one.nano], [1, 1, 2, 2000]);
    assert.equal(summary.models.get("llm:host/two").allow, 1);
    assert.equal(summary.models.size, 4);
    assert.ok(commands["automode-stats"] && commands["automode-classifier"]);
    for (const f of fs.readdirSync(folder)) {
      const raw = fs.readFileSync(path.join(folder, f), "utf8");
      assert.doesNotMatch(raw, /PRIVATE|mytool|alias|subject|reason|cwd|token|argv/);
      assert.ok(!raw.includes(dir));
    }
  } finally { stopClassifierProcess(); }
});

test("panel switches periods, clicks a model, expands, scrolls, fits narrow screens and exits", async () => {
  const { panel } = await import("./core/stats-panel.ts");
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const store = statsStore(folder, DEFAULTS, () => ({ billed: 1026560, requests: 2, limit: 3e9, monthSpent: 1026560, held: 0 }));
  const tui = { terminal: { rows: 40 }, requestRender() {} };
  let closed = false;
  const p = panel(tui, { bold: t => t, fg: (_, t) => t }, () => closed = true, store.read, "7d");
  const lines = p.render(74);
  assert.match(lines.join(" "), /\$0\.00102656/);
  const y = lines.findIndex(l => l.includes("host/one"));
  assert.ok(y > 0);
  assert.ok(p.handleMouse({ type: "click", button: "left", y }).handled);
  assert.match(p.render(74).join(" "), /收到响应 2/);
  p.handleInput("\r");
  assert.doesNotMatch(p.render(74).join(" "), /收到响应 2/);
  p.handleInput("\x1b[C");
  assert.match(p.render(74)[1], /\[本月\]/);
  assert.ok(p.handleMouse({ type: "click", button: "left", x: 2, y: 1 }).handled);
  assert.match(p.render(74)[1], /\[今日\]/);
  tui.terminal.rows = 13;
  p.handleInput("\x1b[6~");
  const small = p.render(24);
  assert.ok(small.length <= 11 && small.every(l => visibleWidth(l) <= 24));
  p.handleInput("\x1b");
  assert.ok(closed);
});

function rpcCommand(store) {
  const commands = {};
  extension({ on() {}, registerCommand: (name, command) => commands[name] = command }, {}, store);
  return async (args, select, extra = {}) => commands["automode-stats"].handler(args, {
    mode: "rpc", hasUI: true, ui: { select, custom: assert.fail, notify: assert.fail }, ...extra,
  });
}

test("RPC: summary, model paging, two-stage fees, change period, refresh and close", async () => {
  const reads = [];
  const store = statsStore(path.join(dir, "rpc"), DEFAULTS, () => ({
    billed: 1234560, requests: 2, limit: 3e9, monthSpent: 1234560, held: 45000000,
  }));
  for (let i = 1; i <= 6; i++) {
    const model = "provider/alpha-" + i;
    store.record({ by: "llm", outcome: "block", llm: { ms: 200 } }, [{ model, nano: 230 }, { model, nano: 450 }]);
  }
  const run = rpcCommand({ read(p) { reads.push(p); return store.read(p); } });
  const steps = [
    [/近 7 天.*审批 6.*\$0\.00123456.*预留 \$0\.045/s, /下一页/],
    [/第 2\/2 页/, /alpha-5/],
    [/alpha-5.*审批 1.*阻止 1.*收到响应 2.*\$0\.00000068/s, /返回概览/],
    [/第 2\/2 页/, /上一页/],
    [/第 1\/2 页/, /切换周期/],
    [/选择查询周期/, /^本月$/],
    [/本月.*审批 6/s, /刷新/],
    [/本月.*审批 7/s, /关闭统计/],
  ];
  await run("", async (title, options) => {
    const [want, select] = steps.shift();
    assert.match(title, want);
    assert.doesNotMatch(title, /\x1b/);
    assert.equal(new Set(options).size, options.length);
    const choice = options.find(o => select.test(o));
    assert.ok(choice);
    if (choice === "刷新") store.record(rule);
    return choice;
  });
  assert.equal(steps.length, 0);
  assert.deepEqual(reads, ["7d", "month", "month"]);
});

test("RPC: empty history, unavailable budget, cancel, abort, invalid choices and usage", async () => {
  const run = rpcCommand(statsStore(path.join(dir, "empty"), DEFAULTS, () => { throw Error("private"); }));
  let shown = 0;
  await run("30d", async (title, choices) => {
    assert.match(title, /近 30 天.*尚无审批记录.*账本不可用/s);
    assert.doesNotMatch(title, /private/);
    assert.deepEqual(choices, ["关闭统计", "切换周期", "刷新"]);
    shown++;
  });
  await run("bad", async (title) => { assert.match(title, /today.*month/); shown++; });
  await run("today", async () => { shown++; return "not offered"; });
  await run("today", assert.fail, { signal: AbortSignal.abort() });
  await run("today", async () => ++shown === 4 ? "切换周期" : undefined);
  assert.equal(shown, 5);
});
