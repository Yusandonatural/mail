import { describe, expect, it } from "vitest";
import { chatText, splitLinks } from "@/lib/mail/chat";

describe("チャット表示の本文", () => {
  it("引用と折り返された引用の見出しを落とす", () => {
    expect(chatText("ありがとうございます。\n\nOn Fri, Nov 20, 2026 at 10:00 AM Taro <\ntaro@example.jp> wrote:\n> 前のメール")).toBe("ありがとうございます。");
    expect(chatText("承知しました。\n\n2026年11月20日(金) 10:00 山田 <\nyamada@example.jp>:\n> 前のメール")).toBe("承知しました。");
  });

  it("Outlook の見出し以降を落とす", () => {
    expect(chatText("了解です。\n________________\nFrom: 山田 <y@example.jp>\nSent: Friday\nSubject: test\n\n前")).toBe("了解です。");
    expect(chatText("了解です。\n\n差出人: 山田\n送信日時: 2026年11月20日\n件名: test")).toBe("了解です。");
  });

  it("署名を落とす", () => {
    expect(chatText("よろしくお願いします。\n-- \n山田太郎\n株式会社サンプル")).toBe("よろしくお願いします。");
    const body = ["本文1", "本文2", "本文3", "本文4", "━━━━━━━━━━━━", "株式会社サンプル", "山田"].join("\n");
    expect(chatText(body)).toBe("本文1\n本文2\n本文3\n本文4");
  });

  it("本文の途中の罫線は残す", () => {
    const body = ["お見積り", "━━━━━━━━━━━━", "煎茶 100g × 10", "━━━━━━━━━━━━", "以上です", "よろしく", "お願いします", "山田"].join("\n");
    expect(chatText(body)).toContain("煎茶 100g × 10");
  });

  it("URL を分ける（句読点・閉じ括弧は含めない）", () => {
    expect(splitLinks("こちら https://yusando.com/pages/oroshi。です")).toEqual([
      { text: "こちら " },
      { text: "https://yusando.com/pages/oroshi", href: "https://yusando.com/pages/oroshi" },
      { text: "。です" },
    ]);
    expect(splitLinks("(see https://a.example/x).")).toEqual([
      { text: "(see " },
      { text: "https://a.example/x", href: "https://a.example/x" },
      { text: ")." },
    ]);
  });
});
