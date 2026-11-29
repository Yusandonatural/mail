import { stripQuoted } from "./parse";

const DECORATION = /^[\s\-_=＝━─—*＊~〜・]{10,}$/;

/**
 * チャット表示の吹き出しに入れる本文。引用（> の行・「On … wrote:」・Outlook の「From: / Sent:」以降）と
 * 署名（「-- 」の区切り、末尾の飾り罫線で囲まれた部分）を落として、そのメールで新しく書かれた部分だけにする。
 * 元の全文は吹き出しの「元のメール」で読める。
 */
export function chatText(text: string): string {
  const lines = (stripQuoted(text) || text).replace(/\r\n?/g, "\n").split("\n");
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines.slice(i + 1, i + 4).join("\n");
    // 折り返された引用の見出し「On Fri, … Name <\nmail> wrote:」「2026年11月20日(金) 10:00 山田 <\nmail>:」
    if (/^On .{6,}/.test(line) && /wrote:\s*$/m.test(next)) {
      end = i;
      break;
    }
    if (/^\d{4}年\d{1,2}月\d{1,2}日/.test(line) && /(>:|書きました[:：]?)\s*$/m.test(next)) {
      end = i;
      break;
    }
    // Outlook の転送・返信の見出し
    if (/^(From|差出人|送信者)\s*[:：]/i.test(line) && /^(Sent|Date|送信日時|日付|日時)\s*[:：]/im.test(next)) {
      end = i;
      if (i > 0 && /^_{8,}\s*$/.test(lines[i - 1])) end = i - 1;
      break;
    }
    // 署名の区切り（RFC 3676）
    if (line === "-- " || line === "--") {
      end = i;
      break;
    }
  }
  let kept = lines.slice(0, end);
  // 後ろ半分にある飾り罫線から下（または罫線で囲まれた部分）は署名とみなす
  const half = Math.floor(kept.length / 2);
  for (let i = half; i < kept.length; i++) {
    if (DECORATION.test(kept[i]) && kept.length - i <= 15 && kept.slice(0, i).join("").trim()) {
      kept = kept.slice(0, i);
      break;
    }
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 本文中の URL を分ける（吹き出しの中でリンクにするため） */
export function splitLinks(text: string): Array<{ text: string; href?: string }> {
  const out: Array<{ text: string; href?: string }> = [];
  const re = /https?:\/\/[^\s<>"'（）「」、。]+/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    // 文末の句読点や閉じ括弧はリンクに含めない
    const url = m[0].replace(/[.,;:!?)\]]+$/, "");
    const start = m.index ?? 0;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: url, href: url });
    last = start + url.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
