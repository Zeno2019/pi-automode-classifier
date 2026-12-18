import type { ModelRow, Summary } from "./stats.ts";

export const money = (nano: number) => "$" + (nano / 1e9).toFixed(9).replace(/0{1,7}$/, "");
export const kinds = { command: "本地", classifier: "分类", llm: "复审" };
export const percent = (n: number, all: number) => all ? (100 * n / all).toFixed(2) + "%" : "—";
export const orderedModels = (s: Summary) => [...s.models.entries()].sort(([, a], [, b]) =>
    Number(a.kind === "llm") - Number(b.kind === "llm") || b.total - a.total || a.model.localeCompare(b.model));
export const responseCost = (m: ModelRow) => m.priced ? money(m.nano) + (m.priced < m.replies ? "（部分）" : "") : "未提供";
