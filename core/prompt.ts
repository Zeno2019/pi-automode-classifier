// Only Pi shows this dialog. Keep the English reason for the log, the agent and other hosts.
// Build translations from the original fields, never by editing an assembled prompt.
import { clip } from "./util.ts";

export type Message = { en: string; "zh-CN": string };
export type PromptLanguage = keyof Message;
export const text = (en: string, zh: string): Message => ({ en, "zh-CN": zh });

export interface Reason {
  reason: string;
  promptReason?: Message;
}
export const explain = (value: Message | string): Reason => typeof value === "string" ? { reason: value } : { reason: value.en, promptReason: value };

export interface Failure {
  error: string;
  promptError?: Message;
}
export const failure = (en: string, zh: string): Failure => ({ error: en, promptError: text(en, zh) });
export const noAnswer = (ms: number) => failure(`no answer in ${ms} ms`, `${ms} 毫秒内未收到答复`);

type Action = "once" | "session" | "block" | "wider" | "always";
interface Option {
  action: Action;
  label: string;
}

// Pi returns a label. Accept exactly one match among the actions actually offered by this prompt.
export function selectedAction(options: Option[], choice?: string): Action | undefined {
  if (!choice || typeof choice !== "string") return undefined;
  const matches = options.filter(({ label }) => label === choice);
  return matches.length === 1 ? matches[0].action : undefined;
}

export function approvalPrompt(language: PromptLanguage, tool: string, subject: string, verdict: Reason & { dir?: string; pattern?: string; fromAsk?: boolean }, notice?: string) {
  const { dir, pattern, fromAsk } = verdict;
  const heading = text(`Auto mode: allow ${tool}?`, `自动模式：是否允许 ${tool}？`);
  const why = verdict.promptReason?.[language] ?? verdict.reason;
  const preview = language === "zh-CN" && subject.length > 1200 ? `${subject.slice(0, 1200)} ...（共 ${subject.length} 个字符）` : clip(subject, 1200);
  const title = `${heading[language]}\n${why}\n\n${preview}${notice ? `\n\n${notice}` : ""}`;
  const options: Option[] = [
    { action: "once", label: text("Allow once", "仅允许这一次")[language] },
    { action: "session", label: text("Allow for this session", "本会话允许此操作")[language] },
    { action: "block", label: text("Block", "拒绝")[language] },
  ];
  // A pattern from an ask rule is available only for this session. Saving it would cancel the ask.
  const covers = dir ? text(`changes in ${dir}`, `修改 ${dir} 中的文件`) : pattern ? text(`"${pattern}"`, `匹配“${pattern}”的命令`) : undefined;
  if (covers) {
    options.push({ action: "wider", label: text(`Allow ${covers.en} for this session`, `本会话允许${covers["zh-CN"]}`)[language] });
    if (!fromAsk) options.push({ action: "always", label: text(`Always allow ${covers.en}`, `始终允许${covers["zh-CN"]}`)[language] });
  }
  return { title, options };
}
