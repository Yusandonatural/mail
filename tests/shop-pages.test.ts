import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPublicText, rankPages, ShopifyStore } from "@/lib/shopify";

afterEach(() => vi.unstubAllGlobals());

describe("ストアのページ（LP）", () => {
  it("タイトルに当たるページを上にする", () => {
    const pages = [
      { title: "茶ツアー", text: "茶園を歩くツアーです。卸の方もどうぞ" },
      { title: "卸売のご案内", text: "飲食店・小売店さま向け" },
      { title: "会社案内", text: "悠三堂について" },
    ];
    expect(rankPages(pages, "卸").map((p) => p.title)).toEqual(["卸売のご案内", "茶ツアー"]);
    expect(rankPages(pages, "Wholesale")).toEqual([]);
  });

  it("公開ページの本文だけを読む", async () => {
    const html = `<html><header>メニュー</header><main><h1>花のお茶</h1><script>x()</script><p>10月・11月限定</p></main><footer>©</footer></html>`;
    const fake = (async () => new Response(html, { status: 200 })) as unknown as typeof fetch;
    expect(await fetchPublicText("https://yusando.com/pages/flower", fake)).toBe("花のお茶\n10月・11月限定");
    const ng = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    expect(await fetchPublicText("https://yusando.com/pages/none", ng)).toBe("");
  });

  it("Shopify からページを読み、URL と抜粋を返す。セクションで作ったページは公開ページを読む", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/graphql.json")) {
        const body = JSON.parse(String(init?.body));
        if (String(body.query).includes("primaryDomain")) {
          return Response.json({ data: { shop: { primaryDomain: { url: "https://yusando.com" } } } });
        }
        return Response.json({
          data: {
            pages: {
              nodes: [
                { title: "卸売のご案内", handle: "oroshi", body: "<p>飲食店・小売店さま向けの卸のご案内です。サンプルのご相談も承ります。お問い合わせはフォームから。</p>", bodySummary: "", isPublished: true, updatedAt: "" },
                { title: "花のお茶 特集", handle: "flower", body: "", bodySummary: "", isPublished: true, updatedAt: "" },
                { title: "下書き", handle: "draft", body: "<p>秘密</p>", bodySummary: "", isPublished: false, updatedAt: "" },
              ],
            },
          },
        });
      }
      if (u === "https://yusando.com/pages/flower") return new Response("<main><p>秋の花のお茶。カモミールと柿の葉</p></main>");
      return new Response("", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new ShopifyStore("x.myshopify.com", "token");
    const oroshi = await store.searchPages("卸");
    expect(oroshi).toContain("URL: https://yusando.com/pages/oroshi");
    expect(oroshi).toContain("サンプルのご相談");
    expect(oroshi).not.toContain("秘密");
    expect(await store.searchPages("カモミール")).toContain("https://yusando.com/pages/flower");
    // 当たらなければ一覧
    const none = await store.searchPages("存在しない語");
    expect(none).toContain("公開中のページの一覧");
    expect(none).toContain("- 花のお茶 特集: https://yusando.com/pages/flower");
    // 1時間は読み直さない
    const calls = fetchMock.mock.calls.length;
    await store.searchPages("卸");
    expect(fetchMock.mock.calls.length).toBe(calls);
  });
});
