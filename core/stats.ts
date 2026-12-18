// Pi only. One small record per completed guard decision, independent of the raw decision log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatRegistry } from "./llm.ts";
import type { Config } from "./config.ts";

export const periods = { today: "今日", "7d": "近 7 天", month: "本月", "30d": "近 30 天" };
export type Period = keyof typeof periods;
const DAY = 86400000;
const date = (time: number) => new Date(time + DAY / 3).toISOString().slice(0, 10);
export function range(period: Period, now = Date.now()) {
  const end = date(now);
  const days = period === "month" ? Number(end.slice(-2)) : period === "today" ? 1 : parseInt(period);
  const start = now - (days - 1) * DAY;
  return { dates: Array.from({ length: days }, (_, i) => date(start + i * DAY)),
    since: Date.parse(date(start) + "T00:00:00+08:00"), month: end.slice(0, 7) };
}

type Reply = { model: string; nano?: number };
type Step = { kind: "command" | "classifier" | "llm"; model: string; ms: number; error: boolean };
type Event = { by: string; blocked: boolean; steps: Step[]; replies: Reply[] };
export type Budget = { billed: number; requests: number; monthSpent: number; held: number; limit: number };
export type BudgetReader = (since: number, month: string) => Budget;
const label = (s: unknown) => typeof s === "string" && /^[\p{L}\p{N} ._+:@/-]{1,160}$/u.test(s)
  && !s.startsWith("/") && !s.includes("..") ? s : "";
const qualified = (provider: unknown, id: unknown) => [label(provider), label(id)].filter(Boolean).join("/");

// Read the installed bundle's public metadata, never persist argv or a filesystem path.
function commandName(argv: string[]) {
  const index = argv.indexOf("--model");
  const model = index >= 0 ? argv[index + 1] : argv.find(a => a.startsWith("--model="))?.slice(8);
  if (model) {
    const dir = model.replace(/^~\//, os.homedir() + "/");
    const file = path.join(dir, "model.json");
    if (path.isAbsolute(dir) && fs.existsSync(file)) {
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.size <= 65536) {
          const info = JSON.parse(fs.readFileSync(file, "utf8"));
          if (label(info.name)) return [info.name, label(info.version)].filter(Boolean).join(" ");
        }
      } catch { /* Missing metadata does not affect classification. */ }
    }
    return label(path.basename(model)) || "未知分类器";
  }
  return label(path.basename(argv[0] ?? "")) || "未知分类器";
}

// Keep observations local to this call even if several tools run concurrently.
// A registry lookup or a preflight rejection does not count as a model response.
export function observeChat(registry: ChatRegistry | undefined, replies: Reply[]): ChatRegistry | undefined {
  if (!registry) return;
  return {
    find: (provider, id) => registry.find(provider, id),
    streamSimple(model, context, options) {
      const stream = registry.streamSimple(model, context, options);
      return { async result() {
        const answer = await stream.result();
        if (answer && !answer.errorMessage && answer.stopReason !== "error" && answer.stopReason !== "aborted") {
          const ref = model as { provider?: string; id?: string };
          const meta = answer as { provider?: string; model?: string; usage?: { cost?: { total?: number } } };
          const cost = meta.usage?.cost?.total;
          replies.push({
            model: qualified(meta.provider ?? ref?.provider, meta.model ?? ref?.id) || "未知模型",
            nano: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 1e9) : undefined,
          });
        }
        return answer;
      } };
    },
  };
}

function counters() {
  return { total: 0, allow: 0, block: 0, next: 0, ask: 0, noUi: 0, errors: 0, ms: 0, replies: 0, priced: 0, nano: 0 };
}
export type ModelRow = ReturnType<typeof counters> & { kind: Step["kind"]; model: string };
function empty() {
  return { total: 0, blocked: 0, ruleAllow: 0, ruleBlock: 0, session: 0, allow: 0, reject: 0, timeout: 0,
    noUi: 0, noReply: 0, skipped: 0, models: new Map<string, ModelRow>(), budget: undefined as Budget | undefined,
    budgetError: false };
}
export type Summary = ReturnType<typeof empty>;

function aggregate(s: Summary, event: Event) {
  const { by, blocked, steps, replies } = event;
  const human = by === "user" || by === "timeout";
  s.total++;
  if (blocked) s.blocked++;
  if (by === "rule") blocked ? s.ruleBlock++ : s.ruleAllow++;
  if (by === "session") s.session++;
  if (by === "user") blocked ? s.reject++ : s.allow++;
  if (by === "timeout") s.timeout++;
  if (by === "no-ui") s.noUi++;
  function row(kind: Step["kind"], model: string) {
    const key = kind + ":" + model;
    if (!s.models.has(key)) s.models.set(key, { ...counters(), kind, model });
    return s.models.get(key)!;
  }
  for (const reply of replies) {
    const m = row("llm", reply.model);
    m.replies++;
    if (reply.nano !== undefined) { m.nano += reply.nano; m.priced++; }
  }
  for (const [i, step] of steps.entries()) {
    if (step.kind === "llm" && !replies.length) { s.noReply++; continue; }
    const m = row(step.kind, step.model);
    m.total++;
    m.ms += step.ms;
    if (step.error) m.errors++;
    if (i < steps.length - 1) m.next++;
    else if (human) m.ask++;
    else if (by === "no-ui") m.noUi++;
    else if (blocked) m.block++;
    else m.allow++;
  }
}

export function statsStore(dir: string, config: Config, budget?: BudgetReader) {
  let lost = 0;
  let command: string | undefined;
  const file = (day: string) => path.join(dir, day + ".jsonl");
  return {
    record(entry: Record<string, unknown>, replies: Reply[] = [], now = Date.now()) {
      try {
        const steps: Step[] = [];
        for (const item of (entry.steps ?? []) as Record<string, unknown>[]) {
          const kind = item.decider === "command" ? "command" : "classifier";
          const model = kind === "command" ? (command ??= commandName(config.command.argv)) : label(item.model) || "未知分类器";
          steps.push({ kind, model, error: "error" in item, ms: Number(item.ms) || 0 });
        }
        if (entry.llm) steps.push({ kind: "llm", model: replies.at(-1)?.model ?? "", error: "llmError" in entry,
          ms: Number((entry.llm as { ms: number }).ms) || 0 });
        const event: Event = { by: String(entry.by), blocked: entry.outcome === "block", steps, replies };
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const flags = fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW;
        const fd = fs.openSync(file(date(now)), flags, 0o600);
        try { fs.writeSync(fd, JSON.stringify(event) + "\n"); }
        finally { fs.closeSync(fd); }
      } catch { lost++; } // Never alter a decision on storage failure. Report it on the panel.
    },
    read(period: Period, now = Date.now()) {
      const s = empty();
      s.skipped = lost;
      const { dates, since, month } = range(period, now);
      for (const day of dates) {
        let text: string;
        try {
          if (!fs.lstatSync(file(day)).isFile()) { s.skipped++; continue; }
          text = fs.readFileSync(file(day), "utf8");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") s.skipped++;
          continue;
        }
        for (const line of text.split("\n")) {
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (typeof ev.by !== "string" || typeof ev.blocked !== "boolean" ||
              !Array.isArray(ev.steps) || !Array.isArray(ev.replies) ||
              ![...ev.steps, ...ev.replies].every(v => typeof v.model === "string" && label(v.model) === v.model) ||
              !ev.steps.every((v: Step) => ["command","classifier","llm"].includes(v.kind) && Number.isFinite(v.ms)) ||
              !ev.replies.every((v: Reply) => v.nano === undefined || Number.isSafeInteger(v.nano))) {
              s.skipped++; continue;
            }
            aggregate(s, ev);
          } catch { s.skipped++; }
        }
      }
      try { s.budget = budget?.(since, month); } catch { s.budgetError = true; }
      return s;
    },
  };
}
