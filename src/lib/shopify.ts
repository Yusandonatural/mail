/**
 * Shopify Admin API（読み取りのみ）。返信下書きを書く Claude が、必要なときに
 * 商品（価格・在庫・ページ）、相手の注文、ストアの規約（配送・返品）を調べるのに使う。
 * SHOPIFY_STORE_DOMAIN と SHOPIFY_ADMIN_TOKEN が無ければ使わない。
 */
export interface ShopInfo {
  /** キーワードで商品を探す（価格・在庫・バリエーション・ページの URL） */
  searchProducts(query: string): Promise<string>;
  /**
   * お客様（返信相手）の注文を探す。注文番号を指定しても、そのお客様の注文だけを返す
   * （メール本文に他人の注文番号を書かれても、他のお客様の注文内容が下書きに入らないように）
   */
  findOrders(q: { customerEmail: string; orderNumber?: string }): Promise<string>;
  /** 配送・返品・支払いなどストアの規約 */
  policies(): Promise<string>;
  /** オンラインストアのページ（LP・案内ページ）を探す。URL と内容の抜粋 */
  searchPages?(query: string): Promise<string>;
}

interface PageNode {
  title: string;
  handle: string;
  body: string;
  bodySummary: string;
  isPublished: boolean;
  updatedAt: string;
}

const PAGES = `query Pages($q: String) {
  pages(first: 100, query: $q, sortKey: UPDATED_AT, reverse: true) {
    nodes { title handle body bodySummary isPublished updatedAt }
  }
}`;

const SHOP_DOMAIN = `query { shop { primaryDomain { url } } }`;

/** 検索語でページを並べる（タイトルに当たるものを重く）。日本語は分かち書きできないので語の出現で数える */
export function rankPages<T extends { title: string; text: string }>(pages: T[], query: string): T[] {
  const norm = (v: string) => v.normalize("NFKC").toLowerCase();
  const terms = norm(query)
    .split(/[\s、,・/]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 || /[^\x00-\x7f]/.test(t));
  if (!terms.length) return [];
  const scored = pages
    .map((p) => {
      const title = norm(p.title);
      const text = norm(p.text);
      let score = 0;
      for (const t of terms) {
        if (title.includes(t)) score += 5;
        if (text.includes(t)) score += 1;
      }
      return { p, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.map((x) => x.p);
}

interface OrderNode {
  name: string;
  email?: string | null;
  createdAt: string;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  totalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
  lineItems: { nodes: Array<{ name: string; quantity: number }> };
  fulfillments: Array<{ status: string; trackingInfo: Array<{ number: string | null; company: string | null }> }>;
}

interface VariantNode {
  title: string;
  price: string;
  sku: string | null;
  availableForSale: boolean;
  inventoryQuantity?: number | null;
}

interface ProductNode {
  title: string;
  status: string;
  productType: string | null;
  onlineStoreUrl: string | null;
  totalInventory?: number | null;
  tracksInventory?: boolean;
  variants: { nodes: VariantNode[] };
}

const ORDERS = `query Orders($q: String!) {
  orders(first: 5, query: $q, sortKey: CREATED_AT, reverse: true) {
    nodes {
      name email createdAt displayFinancialStatus displayFulfillmentStatus
      totalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 10) { nodes { name quantity } }
      fulfillments(first: 3) { status trackingInfo { number company } }
    }
  }
}`;

const PRODUCTS = (withInventory: boolean) => `query Products($q: String!) {
  products(first: 8, query: $q, sortKey: RELEVANCE) {
    nodes {
      title status productType onlineStoreUrl ${withInventory ? "totalInventory tracksInventory" : ""}
      variants(first: 10) { nodes { title price sku availableForSale ${withInventory ? "inventoryQuantity" : ""} } }
    }
  }
}`;

const POLICIES = `query { shop { name currencyCode shopPolicies { type title body } } }`;

export function formatOrders(nodes: OrderNode[]): string | null {
  if (!nodes.length) return null;
  return nodes
    .map((o) => {
      const items = o.lineItems.nodes.map((i) => `${i.name}×${i.quantity}`).join("、");
      const tracking = o.fulfillments
        .flatMap((f) => f.trackingInfo.map((t) => `${t.company ?? ""} ${t.number ?? ""}`.trim()))
        .filter(Boolean)
        .join("、");
      return [
        `注文 ${o.name}（${o.createdAt.slice(0, 10)}）`,
        `  金額: ${o.totalPriceSet.shopMoney.amount} ${o.totalPriceSet.shopMoney.currencyCode}`,
        `  支払: ${o.displayFinancialStatus ?? "不明"} / 発送: ${o.displayFulfillmentStatus ?? "不明"}`,
        `  商品: ${items}`,
        tracking ? `  追跡: ${tracking}` : null,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

export function formatProducts(nodes: ProductNode[]): string | null {
  if (!nodes.length) return null;
  return nodes
    .map((p) => {
      const stock = (v: VariantNode) => {
        if (!v.availableForSale) return "販売停止・売り切れ";
        if (typeof v.inventoryQuantity === "number" && p.tracksInventory !== false) {
          // 在庫切れでも販売を続ける設定（予約・取り寄せ）では 0 以下になる
          return v.inventoryQuantity > 0 ? `在庫 ${v.inventoryQuantity}` : "販売中（在庫数 0・取り寄せや予約の扱い）";
        }
        return "販売中";
      };
      const variants = p.variants.nodes
        .map((v) => `  - ${v.title === "Default Title" ? "標準" : v.title}: ${v.price}円${v.sku ? `（SKU ${v.sku}）` : ""} / ${stock(v)}`)
        .join("\n");
      return [
        `${p.title}${p.status !== "ACTIVE" ? `（${p.status === "DRAFT" ? "非公開" : "アーカイブ"}）` : ""}${p.productType ? ` [${p.productType}]` : ""}`,
        variants,
        p.onlineStoreUrl ? `  ページ: ${p.onlineStoreUrl}` : null,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", yen: "¥", amp: "&" };

/** 規約の本文（HTML）を読める長さのテキストにする */
export function htmlToPlain(html: string, max = 1500): string {
  const text = html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<li\b[^>]*>/gi, "\n・")
    .replace(/<(br|\/p|\/div|\/tr|\/h\d)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    // &amp; を最後に戻す（&amp;lt; を「<」にしてしまわないよう、一度に置き換える）
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
      if (code[0] === "#") {
        const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
        return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[code.toLowerCase()] ?? m;
    })
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…（以下省略）` : text;
}

/**
 * 注文検索の条件（Shopify の検索構文）。全角の「＃１００１」も直し、値は引用符で囲んで
 * 空白や記号で検索構文が崩れないようにする。注文番号は数字だけなら「#」を付ける。
 */
export function orderSearchQuery(q: { email?: string; orderNumber?: string }): string | null {
  const quote = (v: string) => `"${v.replace(/["\\]/g, "")}"`;
  const terms: string[] = [];
  const num = q.orderNumber?.normalize("NFKC").replace(/\s+/g, "").replace(/^(注文番号|order)[:：]?/i, "");
  if (num) terms.push(`name:${quote(/^\d+$/.test(num) ? `#${num}` : num)}`);
  const email = q.email?.normalize("NFKC").trim().toLowerCase();
  if (email) terms.push(`email:${quote(email)}`);
  return terms.length ? terms.join(" OR ") : null;
}

export class ShopifyError extends Error {}

/** 注文・請求書のために選べる商品（バリエーション） */
export interface ShopVariant {
  variantId: string;
  label: string;
  price: number;
  sku: string | null;
  available: boolean;
}

export interface DraftOrderInput {
  email: string | null;
  phone: string | null;
  currency: string;
  lines: Array<{ title: string; quantity: number; unitPrice: number; variantId: string | null; variantPrice: number | null; taxable: boolean }>;
  shippingFee: number;
  shippingAddress: {
    firstName: string;
    lastName: string;
    company: string;
    phone: string;
    zip: string;
    province: string;
    city: string;
    address1: string;
    address2: string;
    countryCode: string;
  } | null;
  note: string;
  tags: string[];
  taxExempt: boolean;
}

export interface DraftOrderResult {
  id: string;
  name: string;
  adminUrl: string;
  invoiceUrl: string | null;
}

/** Shopify に書き込む操作（下書き注文を作るだけ。完了・請求書メールの送信はしない） */
export interface ShopWriter {
  findVariants(query: string): Promise<ShopVariant[]>;
  createDraftOrder(input: DraftOrderInput): Promise<DraftOrderResult>;
}

const VARIANTS = `query Variants($q: String!) {
  products(first: 5, query: $q, sortKey: RELEVANCE) {
    nodes {
      title status
      variants(first: 10) { nodes { id title price sku availableForSale } }
    }
  }
}`;

const DRAFT_ORDER_CREATE = `mutation DraftOrderCreate($input: DraftOrderInput!) {
  draftOrderCreate(input: $input) {
    draftOrder { id name legacyResourceId invoiceUrl }
    userErrors { field message }
  }
}`;

/** 日本の都道府県名を Shopify の provinceCode（JP-13 など）にする */
export const JP_PREFECTURES = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県", "茨城県", "栃木県", "群馬県",
  "埼玉県", "千葉県", "東京都", "神奈川県", "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県",
  "岐阜県", "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県",
  "鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県", "香川県", "愛媛県", "高知県", "福岡県",
  "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
];

export function provinceCode(countryCode: string, province: string): string | undefined {
  const p = province.trim();
  if (!p) return undefined;
  if (countryCode === "JP") {
    const i = JP_PREFECTURES.findIndex((name) => name === p || name.replace(/[都道府県]$/, "") === p.replace(/[都道府県]$/, ""));
    return i >= 0 ? `JP-${String(i + 1).padStart(2, "0")}` : undefined;
  }
  // 州のコード（CA・NY など）が書かれていればそのまま使う
  return /^[A-Z]{2,3}$/.test(p) ? p : undefined;
}

export class ShopifyStore implements ShopInfo, ShopWriter {
  private policyCache: { at: number; text: string } | null = null;
  private pageCache: { at: number; base: string; pages: Array<{ title: string; url: string; text: string }> } | null = null;

  constructor(
    private domain: string,
    private token: string,
    private version = process.env.SHOPIFY_API_VERSION || "2026-07",
  ) {}

  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`https://${this.domain}/admin/api/${this.version}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": this.token },
      body: JSON.stringify({ query, variables }),
      // 応答が無いまま下書き全体が止まらないように
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new ShopifyError(`Shopify API ${res.status}`);
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) throw new ShopifyError(json.errors.map((e) => e.message).join(" / "));
    if (!json.data) throw new ShopifyError("Shopify から空の応答");
    return json.data;
  }

  async searchProducts(query: string): Promise<string> {
    const q = query.trim().slice(0, 100);
    // 公開中の商品だけを探す（メール本文から「status:draft」などを混ぜられても、未発表の商品を出さない）
    const search = `(${q.replace(/[()]/g, " ")}) AND status:active`;
    let nodes: ProductNode[];
    try {
      nodes = (await this.gql<{ products: { nodes: ProductNode[] } }>(PRODUCTS(true), { q: search })).products.nodes;
    } catch (err) {
      // 在庫を読む権限（read_inventory）が無いトークンでは、在庫抜きで探し直す
      if (!(err instanceof ShopifyError) || !/inventory|access/i.test(err.message)) throw err;
      nodes = (await this.gql<{ products: { nodes: ProductNode[] } }>(PRODUCTS(false), { q: search })).products.nodes;
    }
    return formatProducts(nodes.filter((n) => n.status === "ACTIVE")) ?? `「${q}」に当たる商品は見つかりませんでした。`;
  }

  async findOrders(q: { customerEmail: string; orderNumber?: string }): Promise<string> {
    const customer = q.customerEmail.normalize("NFKC").trim().toLowerCase();
    // 注文番号があれば番号で、無ければお客様のメールアドレスで探す
    const query = orderSearchQuery(q.orderNumber ? { orderNumber: q.orderNumber } : { email: customer });
    if (!query) return "お客様のメールアドレスがありません。";
    const data = await this.gql<{ orders: { nodes: OrderNode[] } }>(ORDERS, { q: query });
    const mine = data.orders.nodes.filter((o) => (o.email ?? "").trim().toLowerCase() === customer);
    if (!mine.length && data.orders.nodes.length && q.orderNumber) {
      return `注文番号 ${q.orderNumber} は見つかりましたが、このお客様（${customer}）の注文ではないため内容は出しません。【要確認：注文番号とご注文時のメールアドレス】として尋ねてください。`;
    }
    return formatOrders(mine) ?? "このお客様の注文は見つかりませんでした。";
  }

  async findVariants(query: string): Promise<ShopVariant[]> {
    const q = query.trim().slice(0, 100).replace(/[()]/g, " ");
    if (!q) return [];
    const data = await this.gql<{
      products: { nodes: Array<{ title: string; status: string; variants: { nodes: Array<{ id: string; title: string; price: string; sku: string | null; availableForSale: boolean }> } }> };
    }>(VARIANTS, { q: `(${q}) AND status:active` });
    return data.products.nodes
      .filter((p) => p.status === "ACTIVE")
      .flatMap((p) =>
        p.variants.nodes.map((v) => ({
          variantId: v.id,
          label: v.title === "Default Title" ? p.title : `${p.title}（${v.title}）`,
          price: Number(v.price),
          sku: v.sku,
          available: v.availableForSale,
        })),
      )
      .slice(0, 12);
  }

  async createDraftOrder(input: DraftOrderInput): Promise<DraftOrderResult> {
    const currency = input.currency;
    const money = (amount: number) => ({ amount: amount.toFixed(currency === "JPY" ? 0 : 2), currencyCode: currency });
    const addr = input.shippingAddress;
    const variables = {
      input: {
        email: input.email || undefined,
        phone: input.phone || undefined,
        presentmentCurrencyCode: currency,
        note: input.note || undefined,
        tags: input.tags,
        taxExempt: input.taxExempt,
        // 管理画面で確かめてから、人が請求書を送る・注文を完了する
        visibleToCustomer: false,
        lineItems: input.lines.map((l) =>
          l.variantId
            ? {
                variantId: l.variantId,
                quantity: l.quantity,
                // 卸値など、商品の価格と違う単価にしたときだけ上書きする
                ...(l.variantPrice === null || Math.abs(l.variantPrice - l.unitPrice) > 0.001 ? { priceOverride: money(l.unitPrice) } : {}),
              }
            : { title: l.title, quantity: l.quantity, originalUnitPriceWithCurrency: money(l.unitPrice), taxable: l.taxable, requiresShipping: true },
        ),
        ...(input.shippingFee > 0 ? { shippingLine: { title: "送料", priceWithCurrency: money(input.shippingFee) } } : {}),
        ...(addr
          ? {
              shippingAddress: {
                firstName: addr.firstName || undefined,
                lastName: addr.lastName || undefined,
                company: addr.company || undefined,
                phone: addr.phone || undefined,
                zip: addr.zip || undefined,
                city: addr.city || undefined,
                address1: addr.address1 || undefined,
                address2: addr.address2 || undefined,
                countryCode: addr.countryCode,
                provinceCode: provinceCode(addr.countryCode, addr.province),
              },
            }
          : {}),
      },
    };
    let data: { draftOrderCreate: { draftOrder: { id: string; name: string; legacyResourceId: string; invoiceUrl: string | null } | null; userErrors: Array<{ field: string[] | null; message: string }> } };
    try {
      data = await this.gql(DRAFT_ORDER_CREATE, variables);
    } catch (err) {
      if (err instanceof ShopifyError && /access|scope|permission/i.test(err.message)) {
        throw new ShopifyError("Shopify のトークンに下書き注文を作る権限（write_draft_orders）がありません。Shopify のアプリ設定で権限を足してください");
      }
      throw err;
    }
    const r = data.draftOrderCreate;
    if (r.userErrors.length || !r.draftOrder) {
      throw new ShopifyError(`Shopify が受け付けませんでした：${r.userErrors.map((e) => e.message).join(" / ") || "不明"}`);
    }
    const store = this.domain.replace(/\.myshopify\.com$/, "");
    return {
      id: r.draftOrder.id,
      name: r.draftOrder.name,
      adminUrl: `https://admin.shopify.com/store/${store}/draft_orders/${r.draftOrder.legacyResourceId}`,
      invoiceUrl: r.draftOrder.invoiceUrl,
    };
  }

  /**
   * 公開中のページ（LP）を1時間ごとに読み直す。本文がテーマのセクションで作られていて
   * Admin API の本文が空に近いページは、公開ページを読んで内容を取る
   */
  private async loadPages(): Promise<{ base: string; pages: Array<{ title: string; url: string; text: string }> }> {
    if (this.pageCache && Date.now() - this.pageCache.at < 3600_000) return this.pageCache;
    const [shop, data] = await Promise.all([
      this.gql<{ shop: { primaryDomain: { url: string } } }>(SHOP_DOMAIN),
      this.gql<{ pages: { nodes: PageNode[] } }>(PAGES, { q: "published_status:published" }),
    ]);
    const base = shop.shop.primaryDomain.url.replace(/\/$/, "");
    const pages = await Promise.all(
      data.pages.nodes
        .filter((p) => p.isPublished)
        .map(async (p) => {
          const url = `${base}/pages/${p.handle}`;
          let text = htmlToPlain(p.body || p.bodySummary || "", 3000);
          if (text.length < 80) text = (await fetchPublicText(url)) || text;
          return { title: p.title, url, text };
        }),
    );
    this.pageCache = { at: Date.now(), base, pages };
    return this.pageCache;
  }

  async searchPages(query: string): Promise<string> {
    const { pages } = await this.loadPages();
    if (!pages.length) return "公開中のページはありません。";
    const hits = rankPages(pages, query).slice(0, 4);
    if (!hits.length) {
      // 当たらなければ、ページの一覧（タイトルと URL）を返して選ばせる
      return [
        `「${query}」に当たるページは見つかりませんでした。公開中のページの一覧：`,
        ...pages.slice(0, 60).map((p) => `- ${p.title}: ${p.url}`),
      ].join("\n");
    }
    return hits
      .map((p) => [`## ${p.title}`, `URL: ${p.url}`, p.text ? p.text.slice(0, 1500) : "（本文を読めませんでした）"].join("\n"))
      .join("\n\n");
  }

  async policies(): Promise<string> {
    if (this.policyCache && Date.now() - this.policyCache.at < 3600_000) return this.policyCache.text;
    const data = await this.gql<{
      shop: { name: string; currencyCode: string; shopPolicies: Array<{ type: string; title: string; body: string }> };
    }>(POLICIES);
    const text =
      data.shop.shopPolicies.map((p) => `## ${p.title}\n${htmlToPlain(p.body)}`).join("\n\n") || "ストアの規約は登録されていません。";
    this.policyCache = { at: Date.now(), text };
    return text;
  }
}

/**
 * 公開中のストアのページを読んで本文だけにする（テーマのセクションで作った LP 用）。
 * ヘッダー・フッター・スクリプトは落とし、<main> があればその中だけ使う。読めなければ空文字
 */
export async function fetchPublicText(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "YusandoMail/1.0" } });
    if (!res.ok) return "";
    const html = await res.text();
    const main = html.match(/<main\b[\s\S]*?<\/main>/i)?.[0] ?? html;
    const cleaned = main
      .replace(/<(header|footer|nav|form|svg|noscript)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
    return htmlToPlain(cleaned, 3000);
  } catch {
    return "";
  }
}

let store: ShopifyStore | null | undefined;

/** 下書き注文を作れる Shopify（設定されていなければ null） */
export function shopWriterFromEnv(): ShopWriter | null {
  shopFromEnv();
  return store ?? null;
}

export function shopFromEnv(): ShopInfo | null {
  if (store !== undefined) return store;
  const domain = process.env.SHOPIFY_STORE_DOMAIN;
  const token = process.env.SHOPIFY_ADMIN_TOKEN;
  store = domain && token ? new ShopifyStore(domain, token) : null;
  return store;
}
