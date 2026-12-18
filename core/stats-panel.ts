import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { periods, type Period, type Summary } from "./stats.ts";

const money = (nano: number) => "$" + (nano / 1e9).toFixed(9).replace(/0{1,7}$/, "");
const options = Object.keys(periods) as Period[];
const kinds = { command: "本地", classifier: "分类", llm: "复审" };
const percent = (n: number, all: number) => all ? (100 * n / all).toFixed(2) + "%" : "—";

export function panel(tui: TUI, theme: Theme, done: () => void, read: (period: Period) => Summary, initial: Period) {
  let period = initial;
  let s = read(period);
  let selected = 0;
  let top = 0;
  let height = 1;
  let follow = true;
  let rows: { text: string; model?: number }[] = [];
  const expanded = new Set(s.models.size <= 2 ? s.models.keys() : []);
  let tabs: { start: number; end: number; period: Period }[] = [];
  const accent = (text: string) => theme.fg("accent", text);
  const dim = (text: string) => theme.fg("dim", text);
  const order = () => [...s.models.entries()].sort(([, a], [, b]) =>
    Number(a.kind === "llm") - Number(b.kind === "llm") || b.total - a.total || a.model.localeCompare(b.model));
  function reload(next: Period) {
    period = next;
    s = read(period);
    selected = top = 0;
    follow = true;
  }
  function move(offset: number) {
    follow = false;
    top = Math.max(0, Math.min(rows.length - height, top + offset));
  }
  function toggle() {
    const key = order()[selected]?.[0];
    if (!key) return;
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    follow = true;
  }
  return {
    invalidate() {},
    render(width: number) {
      const w = Math.max(1, width - 2);
      rows = [];
      function line(text: string, model?: number) {
        for (const part of wrapTextWithAnsi(text, w)) rows.push({ text: part, model });
      }
      const manual = s.allow + s.reject + s.timeout;
      line(theme.bold("审批 " + s.total) + "   放行 " + (s.total - s.blocked) + "   阻止 " + s.blocked +
        "   自动处理 " + percent(s.total - manual, s.total));
      line(dim("规则放行 " + s.ruleAllow + "   规则阻止 " + s.ruleBlock + "   会话授权 " + s.session));
      if (s.noReply || s.noUi) line(theme.fg("warning", "复审无响应 " + s.noReply + "   无界面处理 " + s.noUi));
      if (!s.total) line(dim("尚无审批记录 · 仅统计启用后的操作"));
      line("");
      line(accent("模型明细") + dim("  ·  同一操作可经过多个阶段"));
      if (!s.models.size) line(dim("  该周期暂无模型记录"));
      for (const [i, [key, m]] of order().entries()) {
        const open = expanded.has(key);
        const title = (open ? "▾ " : "▸ ") + kinds[m.kind] + "  " + m.model;
        const suffix = "  " + m.total + " 次";
        const space = w - visibleWidth(title) - visibleWidth(suffix);
        const header = title + " ".repeat(Math.max(0, space)) + suffix;
        line(i === selected ? theme.bold(accent(header)) : header, i);
        if (!open) continue;
        line("  放行 " + m.allow + "   阻止 " + m.block + "   转人工 " + m.ask + (m.next ? "   转下一级 " + m.next : ""), i);
        if (m.noUi) line("  无界面处理 " + m.noUi, i);
        if (m.kind === "llm") {
          const cost = m.priced ? money(m.nano) + (m.priced < m.replies ? "（部分）" : "") : "未提供";
          line("  收到响应 " + m.replies + "   费用 " + cost, i);
        }
        line(dim("  异常 " + m.errors + "   平均耗时 " + (m.total ? Math.round(m.ms / m.total) + " ms" : "—")), i);
      }
      line("");
      line(accent("人工审批") + "   允许 " + s.allow + "   拒绝 " + s.reject + "   超时 " + s.timeout);
      const b = s.budget;
      if (s.budgetError) line(theme.fg("warning", "账本不可用，费用和余额未知"));
      if (b) {
        line("");
        line(accent("周期账单") + "   " + b.requests + " 笔已计费请求   " + money(b.billed));
        const used = b.monthSpent + b.held;
        const n = Math.max(4, Math.min(32, w - 10));
        const fill = Math.max(0, Math.min(n, Math.round(n * used / b.limit)));
        line(accent("本月预算") + "   " + money(used) + " / " + money(b.limit) + "   余 " + money(Math.max(0, b.limit - used)));
        line(theme.fg("success", "━".repeat(fill)) + dim("─".repeat(n - fill)) + "  " + percent(used, b.limit));
        if (b.held) line(dim("含未核销预留 " + money(b.held)));
        line(dim("账单含历史请求，旧记录不推算模型或审批结果"));
      }
      if (s.skipped) line(theme.fg("warning", "记录不完整 · 读写异常 " + s.skipped));
      height = Math.max(1, tui.terminal.rows - 6);
      if (follow) {
        const first = rows.findIndex(r => r.model === selected);
        if (first >= 0) {
          let last = first;
          while (rows[last + 1]?.model === selected) last++;
          top = Math.min(first, Math.max(top, last - height + 1));
        }
        follow = false;
      }
      move(0);
      const index = options.indexOf(period);
      tabs = [];
      let x = 1;
      const tabLine = options.map((p, i) => {
        const text = i === index ? accent("[" + periods[p] + "]") : dim(periods[p]);
        const end = x + visibleWidth(text);
        if (w >= 32) tabs.push({ start: x, end, period: p });
        x = end + 2;
        return text;
      }).join("  ");
      const hint = rows.length > height ? "  " + (top + 1) + "–" + Math.min(top + height, rows.length) + "/" + rows.length : "";
      const keys = w >= 52 ? "←→ 周期  ↑↓ 选择  Enter 展开  PgUp/Dn 滚动  R 刷新  Esc 关闭" : "←→ 周期  ↵ 展开  Esc 关闭";
      return [theme.bold(accent("自动审批统计")) + dim("  UTC+8" + hint), w < 32 ? accent(periods[period]) : tabLine,
        ...rows.slice(top, top + height).map(r => r.text), dim(keys)].map(t => truncateToWidth(" " + t, width));
    },
    handleInput(data: string) {
      if (matchesKey(data, "escape") || data === "q") return done();
      const index = options.indexOf(period);
      if (matchesKey(data, "left") || matchesKey(data, "right") || matchesKey(data, "tab"))
        reload(options[(index + (matchesKey(data, "left") ? -1 : 1) + options.length) % options.length]);
      else if (data === "r" || data === "R") reload(period);
      else if (matchesKey(data, "enter") || data === " ") toggle();
      else if (matchesKey(data, "pageUp")) move(-height);
      else if (matchesKey(data, "pageDown")) move(height);
      else if (matchesKey(data, "up") || matchesKey(data, "down")) {
        const delta = matchesKey(data, "up") ? -1 : 1;
        if (selected + delta < 0 || selected + delta >= s.models.size) move(delta);
        else { selected += delta; follow = true; }
      } else return;
      tui.requestRender();
    },
    handleMouse(event: TuiMouseEvent) {
      if (event.type === "wheel") move(event.wheelDelta ?? 0);
      else if (event.type === "click" && event.button === "left" && event.y === 1) {
        const tab = tabs.find(t => t.start <= event.x && event.x < t.end);
        if (!tab) return;
        reload(tab.period);
      } else if (event.type === "click" && event.button === "left" && event.y >= 2 && event.y < height + 2) {
        const model = rows[top + event.y - 2]?.model;
        if (model === undefined) return;
        selected = model;
        toggle();
      } else return;
      return { handled: true, render: true };
    },
  };
}
