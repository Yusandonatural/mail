import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { composeChatReply, greetingName, chatReplyLang } from "@/lib/chat-reply";
import { prepareChatReply } from "@/lib/chat-send";
import { DEFAULT_REPLY_TEMPLATE } from "@/lib/db/seed";
import { drafts, messages } from "@/lib/db/schema";
import { parseMessage } from "@/lib/mail/parse";
import { putSetting } from "@/lib/settings";
import { makeUser, testDb } from "./helpers/db";
import { FakeMail, gmailMessage } from "./helpers/fake-mail";

describe("チャットの返信の文面", () => {
  it("ヘッダー・本文・フッター・署名の順に組み立て、{name} を宛名にする", () => {
    const text = composeChatReply({
      body: "駐車場はございます。\r\n当日お待ちしております。",
      lang: "ja",
      name: "山田",
      template: DEFAULT_REPLY_TEMPLATE,
      signature: "--\n悠三堂",
    });
    expect(text).toBe(
      "山田様\n\nいつもお世話になっております。\n悠三堂の礒﨑です。\n\n駐車場はございます。\n当日お待ちしております。\n\nどうぞよろしくお願いいたします。\n\n--\n悠三堂",
    );
  });

  it("宛名が無いときはご担当者様／Sir or Madam、空のヘッダー・フッターは付けない", () => {
    expect(composeChatReply({ body: "OK", lang: "ja", name: " ", template: DEFAULT_REPLY_TEMPLATE, signature: "" })).toMatch(/^ご担当者様\n/);
    expect(
      composeChatReply({ body: "Sure.", lang: "en", name: "", template: { ...DEFAULT_REPLY_TEMPLATE, enFooter: "" }, signature: "Ryotaro" }),
    ).toBe("Dear Sir or Madam,\n\nThank you for your email.\n\nSure.\n\nRyotaro");
  });

  it("宛名の初期値から敬称・via・アドレスを外す", () => {
    expect(greetingName("山田 花子 様")).toBe("山田 花子");
    expect(greetingName('"株式会社サンプル御中"')).toBe("株式会社サンプル");
    expect(greetingName("Hanako Yamada via 茶ツアー")).toBe("Hanako Yamada");
    expect(greetingName("guest@example.jp")).toBe("");
    expect(greetingName(null)).toBe("");
    expect(chatReplyLang("ja")).toBe("ja");
    expect(chatReplyLang("fr")).toBe("en");
  });
});

describe("チャットから返信の下書きを作る", () => {
  async function setup() {
    const db = await testDb();
    const user = await makeUser(db);
    const mail = new FakeMail();
    mail.add(
      gmailMessage({
        id: "g1",
        threadId: "t1",
        from: "山田 花子 <hanako@example.jp>",
        to: "tour@yusando.com",
        subject: "茶園見学",
        messageId: "<g1@example.jp>",
      }),
    );
    const [row] = await db
      .insert(messages)
      .values({
        userId: user.id,
        gmailMessageId: "g1",
        gmailThreadId: "t1",
        fromEmail: "hanako@example.jp",
        fromName: "山田 花子",
        subject: "茶園見学",
        folder: "tour",
        source: "address",
        summary: "",
        receivedAt: new Date(),
      })
      .returning();
    return { db, user, mail, row };
  }

  it("相手への返信として、ヘッダー・フッター・署名付きの下書きを作る", async () => {
    const { db, user, mail, row } = await setup();
    await putSetting(db, "signatures", { ja: "悠三堂 礒﨑", en: "Ryotaro", byAddress: {} });
    const r = await prepareChatReply({ db, mail }, user, row, { body: "駐車場はあります。", name: "山田", lang: "ja" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const d = await mail.getDraft(r.gmailDraftId);
    const m = parseMessage(d!.message);
    expect(m.to).toEqual([{ name: "山田 花子", email: "hanako@example.jp" }]);
    expect(m.subject).toBe("Re: 茶園見学");
    expect(m.text.replace(/\r\n/g, "\n").trim()).toBe(
      "山田様\n\nいつもお世話になっております。\n悠三堂の礒﨑です。\n\n駐車場はあります。\n\nどうぞよろしくお願いいたします。\n\n悠三堂 礒﨑",
    );
    expect(d!.message.payload?.headers?.find((h) => h.name === "In-Reply-To")?.value).toBe("<g1@example.jp>");
    const [row2] = await db.select().from(drafts).where(eq(drafts.id, r.draftRowId));
    expect(row2).toMatchObject({ generatedBy: "chat", status: "ready", gmailThreadId: "t1", replyToMessageId: "g1" });
  });

  it("送り直すときは同じ下書きを差し替え、空の本文と【要確認】は断る", async () => {
    const { db, user, mail, row } = await setup();
    const first = await prepareChatReply({ db, mail }, user, row, { body: "一回目", name: "", lang: "ja" });
    if (!first.ok) throw new Error(first.error);
    const second = await prepareChatReply({ db, mail }, user, row, { body: "二回目", name: "", lang: "ja", draftRowId: first.draftRowId });
    if (!second.ok) throw new Error(second.error);
    expect(second.gmailDraftId).toBe(first.gmailDraftId);
    expect(mail.drafts.size).toBe(1);
    expect(second.text).toContain("二回目");
    expect(await prepareChatReply({ db, mail }, user, row, { body: "  ", name: "", lang: "ja" })).toMatchObject({ ok: false });
    expect(await prepareChatReply({ db, mail }, user, row, { body: "【要確認：日付】に伺います", name: "", lang: "ja" })).toMatchObject({
      ok: false,
    });
  });
});
