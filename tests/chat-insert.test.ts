import { describe, expect, it } from "vitest";
import { bodyFromDraft } from "@/lib/chat-reply";

const SIG = "─────────────\n株式会社悠三堂　礒﨑遼太郎\nWeb: https://yusando.com\n─────────────";

describe("Claude の下書きから本文だけを取り出す", () => {
  it("宛名・書き出し・結び・署名を落とす", () => {
    const draft = `山田 花子様\n\nお問い合わせいただきありがとうございます。悠三堂の礒﨑です。\n\n茶園見学は12月6日（土）10:00〜でご案内できます。\n駐車場もございます。\n\nどうぞよろしくお願いいたします。\n\n${SIG}`;
    expect(bodyFromDraft(draft, [SIG, "Ryotaro"])).toBe("茶園見学は12月6日（土）10:00〜でご案内できます。\n駐車場もございます。");
  });

  it("あいさつの後に用件が続く行は、用件から残す", () => {
    const draft = "山田様\n\nいつもお世話になっております。ご注文の件、本日発送いたしました。\n追跡番号は【要確認：追跡番号】です。\n\nよろしくお願いいたします。\n礒﨑";
    expect(bodyFromDraft(draft, [])).toBe("ご注文の件、本日発送いたしました。\n追跡番号は【要確認：追跡番号】です。");
  });

  it("英語の下書き", () => {
    const draft = "Dear Matthias,\n\nThank you for your wholesale application. Here is our wholesale page: https://yusando.com/pages/wholesale\n\nWe will send samples soon.\n\nBest regards,\nRyotaro\n\nRyotaro Isozaki\nYusando Inc.";
    expect(bodyFromDraft(draft, ["Ryotaro Isozaki\nYusando Inc."])).toBe(
      "Here is our wholesale page: https://yusando.com/pages/wholesale\n\nWe will send samples soon.",
    );
  });

  it("定型の無い下書きはそのまま", () => {
    expect(bodyFromDraft("承知しました。\n明日伺います。", [])).toBe("承知しました。\n明日伺います。");
  });
});

import { vi } from "vitest";
import { eq } from "drizzle-orm";
import { drafts, messages, type User } from "@/lib/db/schema";
import { setDb } from "@/lib/db";
import { makeUser, testDb } from "./helpers/db";
import { FakeMail } from "./helpers/fake-mail";

const current: { user: User | null; mail: FakeMail } = { user: null, mail: new FakeMail() };
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({ redirect: () => undefined, unstable_rethrow: () => undefined }));
vi.mock("@/lib/session", () => ({ requireUser: async () => current.user }));
vi.mock("@/lib/services", () => ({
  mailFor: () => current.mail,
  draftDeps: () => {
    throw new Error("not used");
  },
  pipelineDeps: () => {
    throw new Error("not used");
  },
}));

describe("チャットから送ったら、使わなかった Claude の下書きを片付ける", () => {
  it("アプリの下書きは Gmail から消し、人が Gmail で作った下書きは残す", async () => {
    const db = await testDb();
    const user = await makeUser(db);
    const mail = new FakeMail();
    current.user = user;
    current.mail = mail;
    setDb(db);
    await db.insert(messages).values({
      userId: user.id,
      gmailMessageId: "g1",
      gmailThreadId: "t1",
      fromEmail: "guest@example.jp",
      subject: "s",
      folder: "tour",
      source: "address",
      summary: "",
      receivedAt: new Date(),
    });
    const ai = await mail.createDraft("Subject: a\r\n\r\nYQ==", "t1");
    const human = await mail.createDraft("Subject: b\r\n\r\nYg==", "t1");
    const chat = await mail.createDraft("Subject: c\r\n\r\nYw==", "t1");
    const base = { userId: user.id, gmailThreadId: "t1", replyToMessageId: "g1", bodyHash: "h" };
    await db.insert(drafts).values([
      { ...base, gmailDraftId: ai.draftId, generatedBy: "auto" },
      { ...base, gmailDraftId: human.draftId, generatedBy: "gmail" },
    ]);
    const [chatRow] = await db.insert(drafts).values({ ...base, gmailDraftId: chat.draftId, generatedBy: "chat" }).returning();
    // ブラウザが送信すると Gmail の下書きは消える
    await mail.deleteDraft(chat.draftId);
    const { markSentAction } = await import("@/app/actions/mail");
    expect(await markSentAction(chatRow.id)).toEqual({ ok: true });
    expect(mail.drafts.has(ai.draftId)).toBe(false);
    expect(mail.drafts.has(human.draftId)).toBe(true);
    const rows = await db.select().from(drafts).where(eq(drafts.gmailThreadId, "t1"));
    expect(rows.find((r) => r.id === chatRow.id)?.status).toBe("sent");
    expect(rows.filter((r) => r.status === "ready")).toEqual([]);
    setDb(null);
  });
});
