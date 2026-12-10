import { describe, expect, it } from "vitest";
import { dealTotals, DealFormSchema, type DealForm } from "@/lib/deals/types";
import { createDeal, dealsForThread, splitName } from "@/lib/deals/run";
import { createFreeeInvoice, freeeInvoiceBody, type FreeeInvoiceApi } from "@/lib/deals/freee-invoice";
import { proposalFrom, type Extraction } from "@/lib/deals/extract";
import { provinceCode, type DraftOrderInput, type ShopWriter } from "@/lib/shopify";
import { messages } from "@/lib/db/schema";
import { putSetting } from "@/lib/settings";
import { makeUser, testDb } from "./helpers/db";

const form = (over: Partial<DealForm> = {}): DealForm => ({
  customer: {
    name: "山田 花子",
    company: "株式会社サンプル",
    email: "hanako@example.jp",
    phone: "03-0000-0000",
    postalCode: "630-8000",
    province: "奈良県",
    city: "奈良市",
    address1: "一条1-1",
    address2: "",
    countryCode: "JP",
  },
  currency: "JPY",
  lines: [
    { description: "ほうじ茶 100g", quantity: 10, unitPrice: 1080, variantId: "gid://shopify/ProductVariant/11", taxRate: 8, unit: "袋" },
    { description: "急須", quantity: 1, unitPrice: 5500, variantId: null, taxRate: 10, unit: "" },
  ],
  shippingFee: 1100,
  taxIncluded: true,
  dueDate: "2026-12-31",
  subject: "12月のご注文",
  note: "のし不要",
  ...over,
});

class FakeShop implements ShopWriter {
  created: DraftOrderInput[] = [];
  async findVariants(q: string) {
    return q.includes("ほうじ茶")
      ? [{ variantId: "gid://shopify/ProductVariant/11", label: "ほうじ茶（100g）", price: 1080, sku: "H100", available: true }]
      : [];
  }
  async createDraftOrder(input: DraftOrderInput) {
    this.created.push(input);
    return { id: "gid://shopify/DraftOrder/9", name: "#D9", adminUrl: "https://admin.shopify.com/store/x/draft_orders/9", invoiceUrl: "https://x.myshopify.com/inv/abc" };
  }
}

class FakeFreee implements FreeeInvoiceApi {
  partners: Array<{ id: number; name: string }> = [];
  bodies: Array<Record<string, unknown>> = [];
  async findPartner(_c: number, name: string) {
    return this.partners.find((p) => p.name === name) ?? null;
  }
  async createPartner(_c: number, name: string) {
    const p = { id: 100 + this.partners.length, name };
    this.partners.push(p);
    return { id: p.id };
  }
  async createInvoice(body: Record<string, unknown>) {
    this.bodies.push(body);
    return { id: 555, invoice_number: "INV-0001" };
  }
}

async function setup() {
  const db = await testDb();
  const user = await makeUser(db);
  const [row] = await db
    .insert(messages)
    .values({
      userId: user.id,
      gmailMessageId: "g1",
      gmailThreadId: "t1",
      fromEmail: "hanako@example.jp",
      subject: "注文",
      folder: "order",
      source: "address",
      summary: "",
      receivedAt: new Date(),
    })
    .returning();
  return { db, user, row };
}

describe("合計", () => {
  it("税込みの単価から、税率ごとに税額を出す（送料は10%）", () => {
    const t = dealTotals(form());
    // 8%: 10800 → 税 800 / 10%: 5500 + 1100 = 6600 → 税 600
    expect(t.byRate).toEqual([
      { rate: 10, base: 6000, tax: 600 },
      { rate: 8, base: 10000, tax: 800 },
    ]);
    expect(t).toMatchObject({ subtotal: 16000, tax: 1400, total: 17400 });
  });

  it("税抜きの単価・海外向け（0%）", () => {
    const t = dealTotals(form({ taxIncluded: false, shippingFee: 0, lines: [{ description: "x", quantity: 3, unitPrice: 1000, variantId: null, taxRate: 8, unit: "" }] }));
    expect(t).toMatchObject({ subtotal: 3000, tax: 240, total: 3240 });
    const intl = dealTotals(form({ currency: "USD", shippingFee: 20, lines: [{ description: "x", quantity: 2, unitPrice: 12.5, variantId: null, taxRate: 0, unit: "" }] }));
    expect(intl).toMatchObject({ subtotal: 45, tax: 0, total: 45 });
  });

  it("入力を検証する", () => {
    expect(DealFormSchema.safeParse(form()).success).toBe(true);
    expect(DealFormSchema.safeParse(form({ lines: [] })).success).toBe(false);
    expect(DealFormSchema.safeParse({ ...form(), lines: [{ ...form().lines[0], variantId: "javascript:alert(1)" }] }).success).toBe(false);
  });
});

describe("名前・都道府県", () => {
  it("姓名を分け、都道府県を Shopify のコードにする", () => {
    expect(splitName("山田 花子")).toEqual({ lastName: "山田", firstName: "花子" });
    expect(splitName("Hanako Yamada")).toEqual({ firstName: "Hanako", lastName: "Yamada" });
    expect(splitName("山田")).toEqual({ lastName: "山田", firstName: "" });
    expect(provinceCode("JP", "奈良県")).toBe("JP-29");
    expect(provinceCode("JP", "東京")).toBe("JP-13");
    expect(provinceCode("US", "CA")).toBe("CA");
    expect(provinceCode("US", "California")).toBeUndefined();
  });
});

describe("作る", () => {
  it("Shopify の下書き注文を作り、記録する", async () => {
    const { db, user, row } = await setup();
    const shop = new FakeShop();
    const r = await createDeal({ db, shop, freee: null }, user, row, "shopify_invoice", form());
    expect(r).toMatchObject({ reference: "#D9", payUrl: "https://x.myshopify.com/inv/abc", total: 17400, kind: "shopify_invoice" });
    const input = shop.created[0];
    expect(input.lines[0]).toMatchObject({ variantId: "gid://shopify/ProductVariant/11", quantity: 10, unitPrice: 1080 });
    expect(input.lines[1]).toMatchObject({ variantId: null, title: "急須" });
    expect(input.shippingAddress).toMatchObject({ lastName: "山田", firstName: "花子", province: "奈良県", countryCode: "JP" });
    expect(input.tags).toContain("請求書");
    expect((await dealsForThread(db, user.id, "t1")).length).toBe(1);
  });

  it("freee の請求書：取引先が無ければ作り、税率ごとの明細を送る", async () => {
    const { db, user, row } = await setup();
    await putSetting(db, "freee", { refreshTokenEnc: "x", companyId: 42, companyName: "悠三堂", companies: [], connectedBy: "", connectedAt: "" });
    const api = new FakeFreee();
    const r = await createFreeeInvoice(db, api, form(), "2026-12-10");
    expect(r).toMatchObject({ id: "555", invoiceNumber: "INV-0001", partnerCreated: true });
    const body = api.bodies[0];
    expect(body).toMatchObject({
      company_id: 42,
      billing_date: "2026-12-10",
      payment_date: "2026-12-31",
      tax_entry_method: "in",
      partner_id: 100,
      partner_title: "御中",
      partner_address_zipcode: "630-8000",
      partner_address_prefecture_code: 28,
    });
    expect(body.lines).toEqual([
      { type: "item", description: "ほうじ茶 100g", quantity: 10, unit_price: "1080", tax_rate: 8, reduced_tax_rate: true, unit: "袋" },
      { type: "item", description: "急須", quantity: 1, unit_price: "5500", tax_rate: 10 },
      { type: "item", description: "送料", quantity: 1, unit_price: "1100", tax_rate: 10 },
    ]);
    // 2回目は同じ取引先を使う
    await createFreeeInvoice(db, api, form(), "2026-12-10");
    expect(api.partners.length).toBe(1);
    expect(api.bodies[1].partner_id).toBe(100);
    // 個人宛ては「様」
    expect(freeeInvoiceBody(form({ customer: { ...form().customer, company: "" } }), 42, 1, "2026-12-10").partner_title).toBe("様");
  });

  it("PDF の請求書は番号を振り、印刷用の画面を記録する", async () => {
    const { db, user, row } = await setup();
    const r = await createDeal({ db, shop: null, freee: null, now: new Date("2026-12-10T03:00:00Z") }, user, row, "pdf_invoice", form());
    expect(r.reference).toBe(`20261210-${String(r.id).padStart(4, "0")}`);
    expect(r.url).toBe(`/print/invoice/${r.id}`);
  });

  it("連携していなければ作らない", async () => {
    const { db, user, row } = await setup();
    await expect(createDeal({ db, shop: null, freee: null }, user, row, "shopify_order", form())).rejects.toThrow(/Shopify/);
    await expect(createDeal({ db, shop: null, freee: null }, user, row, "freee_invoice", form())).rejects.toThrow(/freee/);
  });
});

describe("読み取った内容から画面の初期値を作る", () => {
  const ex: Extraction = {
    customer: { name: "山田 花子", company: "", email: "", phone: "", postal_code: "", province: "", city: "", address1: "", address2: "", country_code: "jp" },
    currency: "jpy",
    items: [
      { description: "ほうじ茶 100g", product_query: "ほうじ茶", quantity: 3.4, unit: "袋", unit_price: null },
      { description: "特別なもの", product_query: "なにか", quantity: 1, unit: "", unit_price: null },
    ],
    shipping_fee: null,
    tax_included: true,
    due_date: "来月末",
    subject: "注文",
    note: "",
    missing: ["送り先の住所"],
  };

  it("Shopify の候補を選び、価格を入れ、分からないものを挙げる", async () => {
    const p = await proposalFrom(ex, { kind: "shopify_order", shop: new FakeShop(), customerEmail: "hanako@example.jp", customerName: null });
    expect(p.form.customer).toMatchObject({ email: "hanako@example.jp", countryCode: "JP" });
    expect(p.form.currency).toBe("JPY");
    expect(p.form.lines[0]).toMatchObject({ variantId: "gid://shopify/ProductVariant/11", unitPrice: 1080, quantity: 3, taxRate: 8 });
    expect(p.form.lines[1]).toMatchObject({ variantId: null, unitPrice: 0 });
    expect(p.form.dueDate).toBeNull();
    expect(p.missing).toEqual(["送り先の住所", "「特別なもの」の単価"]);
    expect(DealFormSchema.safeParse(p.form).success).toBe(true);
  });

  it("Shopify を使わない請求書では候補を探さない", async () => {
    const p = await proposalFrom(ex, { kind: "pdf_invoice", shop: null, customerEmail: "hanako@example.jp", customerName: "Hanako" });
    expect(p.candidates).toEqual([[], []]);
    expect(p.form.lines[0].unitPrice).toBe(0);
  });
});
