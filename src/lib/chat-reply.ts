import type { ReplyTemplate } from "./db/seed";

/** チャットからの返信の言語。日本語以外は英語のヘッダー・フッター・署名を使う */
export type ChatReplyLang = "ja" | "en";

export function chatReplyLang(language: string | null | undefined): ChatReplyLang {
  return language === "ja" ? "ja" : "en";
}

/**
 * 宛名の初期値。表示名から「様」「御中」などの敬称、Google グループの「via 茶ツアー」、
 * 引用符を外す。アドレスしか無ければ空（ヘッダーではご担当者様／Sir or Madam になる）。
 */
export function greetingName(name: string | null | undefined): string {
  const n = (name ?? "")
    .replace(/^["'\s]+|["'\s]+$/g, "")
    .replace(/\s+via\s+.+$/i, "")
    .replace(/\s*(様|さま|御中|殿)$/, "")
    .trim();
  return n.includes("@") ? "" : n;
}

/** 本文の前後にヘッダー・フッター・署名を付けて、送る文面にする */
export function composeChatReply(input: {
  body: string;
  lang: ChatReplyLang;
  name: string;
  template: ReplyTemplate;
  signature: string;
}): string {
  const lf = (v: string) => v.replace(/\r\n?/g, "\n").trim();
  const name = input.name.trim() || (input.lang === "ja" ? "ご担当者" : "Sir or Madam");
  const header = input.lang === "ja" ? input.template.jaHeader : input.template.enHeader;
  const footer = input.lang === "ja" ? input.template.jaFooter : input.template.enFooter;
  return [lf(header).replaceAll("{name}", name), lf(input.body), lf(footer), lf(input.signature)].filter(Boolean).join("\n\n");
}
