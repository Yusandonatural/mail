import { describe, expect, it } from "vitest";
import { chooseFrom } from "@/lib/drafts";
import { classifyByHeaders } from "@/lib/classify/stage1";
import { parseMessage } from "@/lib/mail/parse";
import { gmailMessage } from "./helpers/fake-mail";

describe("転送で取り込んだ外部のアドレス（Gmail・iCloud）", () => {
  const msg = parseMessage(
    gmailMessage({ id: "x1", from: "Friend <friend@example.com>", to: "someone@icloud.com", headers: { "Delivered-To": "owner@yusando.com" } }),
  );
  const addresses = [{ address: "someone@icloud.com", folder: "personal", contentDecides: true }];

  it("宛先のアドレスで個人フォルダに入り、内容で振り分け直す", () => {
    const r = classifyByHeaders(msg, [], addresses);
    expect(r).toMatchObject({ folder: "personal", source: "address", contentDecides: true, matchedAddress: "someone@icloud.com" });
  });

  it("送信元に登録してあれば、返信はそのアドレスから送る", () => {
    const business = new Set(["someone@icloud.com"]);
    expect(chooseFrom(msg, [{ name: "Me", email: "someone@icloud.com" }], business)).toEqual({ name: "Me", email: "someone@icloud.com" });
    // 送信元に未登録なら、ふだんのアドレスから送る
    expect(chooseFrom(msg, [], business)).toBeNull();
  });
});
