import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { periods, type ModelRow, type Period, type Summary } from "./stats.ts";
import { kinds, money, orderedModels, percent, responseCost } from "./stats-format.ts";

// Some RPC hosts drop notify(). Keep the information in the question itself.
// Use compact, numbered choices so even similarly named models can be selected.
const pageSize = 4;
const close = "关闭统计";
const refresh = "刷新";
const change = "切换周期";
const back = "返回概览";
const prev = "上一页";
const next = "下一页";

function overview(s: Summary) {
  const manual = s.allow + s.reject + s.timeout;
  const lines = [
    `审批 ${s.total} · 放行 ${s.total - s.blocked} · 阻止 ${s.blocked} · 自动处理 ${percent(s.total - manual, s.total)}`,
    `规则放行 ${s.ruleAllow} · 规则阻止 ${s.ruleBlock} · 会话授权 ${s.session}`,
    `人工允许 ${s.allow} · 拒绝 ${s.reject} · 超时 ${s.timeout}`,
  ];
  if (!s.total) lines.push("尚无审批记录，仅统计启用后的操作");
  if (s.noReply || s.noUi) lines.push(`复审无响应 ${s.noReply} · 无界面处理 ${s.noUi}`);
  if (s.skipped) lines.push(`记录不完整 · 读写异常 ${s.skipped}`);
  if (s.budgetError) lines.push("账本不可用，费用和余额未知");
  const b = s.budget;
  if (b) {
    const used = b.monthSpent + b.held;
    lines.push(`周期账单 ${money(b.billed)} · ${b.requests} 笔已计费请求（含历史）`,
      `本月预算 ${money(used)} / ${money(b.limit)} · 余 ${money(Math.max(0, b.limit - used))}`);
    if (b.held) lines.push(`含未核销预留 ${money(b.held)}`);
  }
  return lines;
}

function detail(m: ModelRow) {
  const lines = [
    `${kinds[m.kind]} · ${m.model}`,
    `审批 ${m.total} · 放行 ${m.allow} · 阻止 ${m.block} · 转人工 ${m.ask}`,
  ];
  if (m.next) lines.push(`转下一级 ${m.next}`);
  if (m.noUi) lines.push(`无界面处理 ${m.noUi}`);
  if (m.kind === "llm") lines.push(`收到响应 ${m.replies} · 费用 ${responseCost(m)}`);
  lines.push(`异常 ${m.errors} · 平均耗时 ${m.total ? Math.round(m.ms / m.total) + " ms" : "—"}`);
  return lines;
}

export async function rpcStats(ctx: ExtensionContext, read: (p: Period) => Summary, period: Period) {
  let summary = read(period);
  let page = 0;
  const select = (lines: string[], options: string[]) =>
    ctx.ui.select([`自动审批统计 · ${periods[period]} · UTC+8`, ...lines].join("\n"), options, { signal: ctx.signal });

  while (!ctx.signal?.aborted) {
    const models = orderedModels(summary);
    const offset = page * pageSize;
    const rows = models.slice(offset, offset + pageSize);
    const labels = rows.map(([, m], i) => `${offset + i + 1}. ${kinds[m.kind]} · ${m.model} · ${m.total} 次`);
    const lines = overview(summary);
    const options = [close, change, refresh, ...labels];
    if (models.length > pageSize) lines.push(`模型明细 · 第 ${page + 1}/${Math.ceil(models.length / pageSize)} 页`);
    if (page > 0) options.push(prev);
    if (offset + pageSize < models.length) options.push(next);
    const choice = await select(lines, options);
    if (!choice || choice === close || !options.includes(choice) || ctx.signal?.aborted) return;
    if (choice === next) { page++; continue; }
    if (choice === prev) { page--; continue; }
    if (choice === change) {
      const keys = Object.keys(periods) as Period[];
      const selected = await select(["选择查询周期"], [...keys.map(k => periods[k]), back, close]);
      if (selected === back) continue;
      const key = keys.find(k => periods[k] === selected);
      if (!key || ctx.signal?.aborted) return;
      period = key;
    } else if (choice !== refresh) {
      const model = rows[labels.indexOf(choice)][1];
      if (await select(detail(model), [back, close]) !== back) return;
      continue;
    }
    page = 0;
    summary = read(period);
  }
}
