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

/** 書き出しのあいさつの文（宛名の後に続く定型の文） */
const OPENING_SENTENCE =
  /^(いつも(大変)?お世話になっております|お世話になっております|はじめまして|初めまして|((この度は|このたびは)?(悠三堂へ|弊社へ)?の?(お問い?合わせ|ご連絡|ご応募|メール|ご注文)(を|をいただき|いただき|頂き)(、)?(誠に|まことに)?ありがとうございます)|((株式会社)?悠三堂の.{0,8}(です|でございます))|Thank you (so much |very much )?for (your|reaching out|contacting|getting in touch)[^.!]*|Thanks for (your|reaching out|getting in touch)[^.!]*|I hope (this|you)[^.!]*|This is .{0,30}(from|at) Yusando)[。.!！]?$/i;

/** 行の先頭から、書き出しのあいさつの文を取り除く。残りがあれば返す */
function dropOpening(line: string): string {
  let rest = line.trim();
  for (let n = 0; n < 4 && rest; n++) {
    // 文の終わり（。！、または空白・行末が続く . ! ?。URL の中の . では区切らない）
    const m = rest.match(/^.*?(?:[。！]|[.!?](?=\s|$))/);
    const sentence = (m ? m[0] : rest).trim();
    if (!OPENING_SENTENCE.test(sentence)) break;
    rest = rest.slice(m ? m[0].length : rest.length).trim();
  }
  return rest;
}

/** 結びのあいさつ・名前だけの行 */
const CLOSING_LINE =
  /^((引き続き|今後とも)?(どうぞ|何卒|なにとぞ)?(よろしく|宜しく)お願い(いた|致)?し?ます[。.]?|(Best|Kind|Warm|Warmest)( regards)?,?|Regards,?|Sincerely,?|With (best|kind|warm) regards,?|Cheers,?|Thank you,?|礒﨑( 遼太郎)?|礒崎( 遼太郎)?|悠三堂|Ryotaro( Isozaki)?|Yusando( Inc\.)?)$/i;

/**
 * Claude の返信下書きから、チャット欄に入れる本文だけを取り出す。
 * 宛名・書き出しのあいさつ・結び・署名は、送るときにヘッダー・フッター・署名として付け直すので落とす
 */
export function bodyFromDraft(text: string, signatures: string[]): string {
  let t = text.replace(/\r\n?/g, "\n").trim();
  // 署名（設定にあるもの）を末尾から落とす
  for (const sig of signatures.map((s) => s.replace(/\r\n?/g, "\n").trim()).filter(Boolean)) {
    const i = t.lastIndexOf(sig);
    if (i >= 0 && t.slice(i + sig.length).trim() === "") t = t.slice(0, i).trim();
  }
  const lines = t.split("\n");
  let start = 0;
  // 宛名（〇〇様・〇〇御中・Dear 〇〇,）
  while (start < lines.length && !lines[start].trim()) start++;
  if (start < lines.length && /^(.{1,40}(様|さま|御中|殿)[、,]?|(Dear|Hi|Hello|Hey)\b.{0,40}[,，]?)$/i.test(lines[start].trim())) start++;
  // 書き出しのあいさつ（続く数行まで）。あいさつの後に用件が続く行は、用件から残す
  for (let n = 0; n < 4; n++) {
    while (start < lines.length && !lines[start].trim()) start++;
    if (start >= lines.length) break;
    const rest = dropOpening(lines[start]);
    if (rest === lines[start].trim()) break;
    if (rest) {
      lines[start] = rest;
      break;
    }
    start++;
  }
  let end = lines.length;
  // 結び・名前（末尾から）
  for (let n = 0; n < 6; n++) {
    while (end > start && !lines[end - 1].trim()) end--;
    if (end > start && CLOSING_LINE.test(lines[end - 1].trim())) end--;
    else break;
  }
  return lines.slice(start, end).join("\n").trim();
}
