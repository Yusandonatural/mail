"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createDealAction, extractDealAction } from "@/app/actions/deals";
import {
  DEAL_KIND_LABELS,
  dealTotals,
  formatMoney,
  shippingTaxRate,
  type DealForm,
  type DealKind,
  type DealLine,
  type VariantOption,
} from "@/lib/deals/types";

export interface DealHistoryItem {
  id: number;
  kind: DealKind;
  reference: string;
  url: string | null;
  payUrl: string | null;
  total: number;
  currency: string;
  createdAt: string;
}

export interface DealKindOption {
  kind: DealKind;
  /** 使えないときの理由 */
  disabled: string | null;
}

const INVOICE_KINDS: DealKind[] = ["freee_invoice", "shopify_invoice", "pdf_invoice"];
const INVOICE_WHERE: Record<string, string> = {
  freee_invoice: "freee",
  shopify_invoice: "Shopify（支払いリンク）",
  pdf_invoice: "PDF",
};

/** チャットの返信欄に文を入れる（chat-composer が受け取る） */
function insertIntoReply(text: string) {
  window.dispatchEvent(new CustomEvent("chat-insert", { detail: text }));
}

/**
 * やり取りから Claude に注文の登録・請求書の作成を頼む欄。
 * 読み取り → 内容を直す → 作る（もう一度押して確定）。相手への送付はしない
 */
export function DealPanel({ rowId, options, history }: { rowId: number; options: DealKindOption[]; history: DealHistoryItem[] }) {
  const router = useRouter();
  const byKind = new Map(options.map((o) => [o.kind, o]));
  const firstInvoice = INVOICE_KINDS.find((k) => !byKind.get(k)?.disabled) ?? "pdf_invoice";
  const [mode, setMode] = useState<"order" | "invoice">("order");
  const [invoiceKind, setInvoiceKind] = useState<DealKind>(firstInvoice);
  const kind: DealKind = mode === "order" ? "shopify_order" : invoiceKind;
  const [form, setForm] = useState<DealForm | null>(null);
  const [formKind, setFormKind] = useState<DealKind | null>(null);
  const [candidates, setCandidates] = useState<VariantOption[][]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<{ kind: DealKind; reference: string; url: string | null; payUrl: string | null } | null>(null);
  const [pending, start] = useTransition();
  const totals = useMemo(() => (form ? dealTotals(form) : null), [form]);
  const unavailable = byKind.get(kind)?.disabled ?? null;
  const usesShop = formKind === "shopify_order" || formKind === "shopify_invoice";

  const read = () =>
    start(async () => {
      setError(null);
      setResult(null);
      setConfirming(false);
      const r = await extractDealAction(rowId, kind);
      if (!r.ok || !r.data) {
        setError(r.ok ? "読み取れませんでした" : r.error);
        return;
      }
      setForm(r.data.form);
      setCandidates(r.data.candidates);
      setMissing(r.data.missing);
      setFormKind(kind);
    });

  const create = () => {
    if (!form || !formKind) return;
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    start(async () => {
      setError(null);
      const r = await createDealAction(rowId, formKind, form);
      if (!r.ok || !r.data) {
        setError(r.ok ? "作れませんでした" : r.error);
        return;
      }
      setResult({ kind: formKind, ...r.data });
      setForm(null);
      router.refresh();
    });
  };

  const setCustomer = (k: keyof DealForm["customer"], v: string) => form && setForm({ ...form, customer: { ...form.customer, [k]: v } });
  const setLine = (i: number, patch: Partial<DealLine>) =>
    form && setForm({ ...form, lines: form.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const num = (v: string) => {
    const n = Number(v.normalize("NFKC").replace(/[,¥\s]/g, ""));
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  return (
    <section className="panel stack deal-panel" aria-labelledby="deal-head">
      <h2 id="deal-head">
        Claude に頼む
        <span className="meta">注文・請求書</span>
      </h2>
      <p className="meta">やり取りを読んで、注文の登録や請求書の作成を手伝います。作る前に内容を確かめて直せます。相手には送りません。</p>

      <div className="deal-choose">
        <div className="view-toggle" role="group" aria-label="作るもの">
          <button type="button" aria-pressed={mode === "order"} className={mode === "order" ? "on" : undefined} onClick={() => setMode("order")}>
            注文を登録
          </button>
          <button type="button" aria-pressed={mode === "invoice"} className={mode === "invoice" ? "on" : undefined} onClick={() => setMode("invoice")}>
            請求書を作る
          </button>
        </div>
        {mode === "invoice" ? (
          <label className="deal-where">
            <span>作る場所</span>
            <select value={invoiceKind} onChange={(e) => setInvoiceKind(e.target.value as DealKind)}>
              {INVOICE_KINDS.map((k) => (
                <option key={k} value={k} disabled={Boolean(byKind.get(k)?.disabled)}>
                  {INVOICE_WHERE[k]}
                  {byKind.get(k)?.disabled ? "（未連携）" : ""}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button type="button" className="primary" disabled={pending || Boolean(unavailable)} onClick={read}>
          {form ? "読み取り直す" : "Claude で読み取る"}
        </button>
      </div>
      {unavailable ? <p className="meta">{unavailable}</p> : null}
      {pending && !form ? <div className="status busy">やり取りを読んでいます…（数十秒かかることがあります）</div> : null}
      {error ? (
        <div className="status error" role="alert">
          {error}
        </div>
      ) : null}

      {result ? (
        <div className="deal-result" role="status">
          <strong>✓ {DEAL_KIND_LABELS[result.kind]}を作りました{result.reference ? `（${result.reference}）` : ""}</strong>
          <div className="actions">
            {result.url ? (
              <a className="button" href={result.url} target="_blank" rel="noreferrer">
                {result.kind === "pdf_invoice" ? "請求書を開く（印刷・PDF に保存）" : result.kind === "freee_invoice" ? "freee 請求書を開く" : "Shopify で開く"}
              </a>
            ) : null}
            {result.payUrl ? (
              <button type="button" onClick={() => insertIntoReply(`お支払いは下記のリンクからお願いいたします。\n${result.payUrl}`)}>
                支払いリンクを返信欄に入れる
              </button>
            ) : null}
          </div>
          <p className="meta">
            {result.kind === "shopify_order"
              ? "Shopify の「下書き注文」にあります。内容を確かめて、管理画面で注文を完了してください。"
              : result.kind === "shopify_invoice"
                ? "Shopify の下書き注文です。支払いリンクを返信に入れて送るか、管理画面から請求書を送ってください。"
                : result.kind === "freee_invoice"
                  ? "freee 請求書に「未送付」で作りました。freee で確かめてから送付・発行してください。"
                  : "開いた画面で印刷（PDF に保存）し、返信に添付して送ってください。"}
          </p>
        </div>
      ) : null}

      {form && formKind ? (
        <div className="deal-form stack">
          <div className="deal-form-head">
            <strong>{DEAL_KIND_LABELS[formKind]}の内容</strong>
            <span className="meta">Claude が読み取った内容です。違うところは直してください。</span>
          </div>
          {missing.length ? (
            <div className="ph-box">
              <div className="ph-head">
                <strong>メールに無かったこと</strong>
              </div>
              <ul className="deal-missing">
                {missing.map((m, i) => (
                  <li key={i}>{m}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <fieldset className="plain">
            <legend>{formKind.endsWith("invoice") ? "請求先" : "お客様・送り先"}</legend>
            <div className="grid2">
              <Field label="会社名・店名" value={form.customer.company} onChange={(v) => setCustomer("company", v)} />
              <Field label="お名前" value={form.customer.name} onChange={(v) => setCustomer("name", v)} />
              <Field label="メール" value={form.customer.email} onChange={(v) => setCustomer("email", v)} />
              <Field label="電話" value={form.customer.phone} onChange={(v) => setCustomer("phone", v)} />
              <Field label="郵便番号" value={form.customer.postalCode} onChange={(v) => setCustomer("postalCode", v)} />
              <Field label="都道府県・州" value={form.customer.province} onChange={(v) => setCustomer("province", v)} />
              <Field label="市区町村" value={form.customer.city} onChange={(v) => setCustomer("city", v)} />
              <Field label="番地" value={form.customer.address1} onChange={(v) => setCustomer("address1", v)} />
              <Field label="建物名など" value={form.customer.address2} onChange={(v) => setCustomer("address2", v)} />
              <Field label="国（JP・US など）" value={form.customer.countryCode} onChange={(v) => setCustomer("countryCode", v.toUpperCase().slice(0, 2))} />
            </div>
          </fieldset>

          <fieldset className="plain">
            <legend>品目</legend>
            <div className="deal-lines">
              {form.lines.map((l, i) => (
                <div key={i} className="deal-line">
                  <input aria-label={`品目${i + 1}の品名`} value={l.description} placeholder="品名" onChange={(e) => setLine(i, { description: e.target.value })} />
                  {usesShop ? (
                    <select
                      aria-label={`品目${i + 1}の Shopify の商品`}
                      value={l.variantId ?? ""}
                      onChange={(e) => {
                        const v = (candidates[i] ?? []).find((c) => c.variantId === e.target.value);
                        setLine(i, v ? { variantId: v.variantId, unitPrice: l.unitPrice || v.price } : { variantId: null });
                      }}
                    >
                      <option value="">商品と結びつけない（自由入力）</option>
                      {(candidates[i] ?? []).map((c) => (
                        <option key={c.variantId} value={c.variantId}>
                          {c.label} ¥{c.price.toLocaleString("ja-JP")}
                          {c.available ? "" : "（売り切れ）"}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <div className="deal-line-nums">
                    <label>
                      数量
                      <input type="number" min={1} value={l.quantity} onChange={(e) => setLine(i, { quantity: Math.max(1, Math.round(num(e.target.value))) })} />
                    </label>
                    <label>
                      単価
                      <input inputMode="decimal" value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: num(e.target.value) })} />
                    </label>
                    <label>
                      税率
                      <select value={l.taxRate} onChange={(e) => setLine(i, { taxRate: Number(e.target.value) as DealLine["taxRate"] })}>
                        <option value={8}>8%（軽減）</option>
                        <option value={10}>10%</option>
                        <option value={0}>0%（輸出など）</option>
                      </select>
                    </label>
                    <span className="deal-line-amount">{formatMoney(l.unitPrice * l.quantity, form.currency)}</span>
                    <button
                      type="button"
                      className="link-button"
                      disabled={form.lines.length <= 1}
                      onClick={() => {
                        setForm({ ...form, lines: form.lines.filter((_, j) => j !== i) });
                        setCandidates(candidates.filter((_, j) => j !== i));
                      }}
                    >
                      削除
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() => {
                setForm({
                  ...form,
                  lines: [...form.lines, { description: "", quantity: 1, unitPrice: 0, variantId: null, taxRate: form.customer.countryCode === "JP" ? 8 : 0, unit: "" }],
                });
                setCandidates([...candidates, []]);
              }}
            >
              ＋ 品目を足す
            </button>
          </fieldset>

          <div className="grid2">
            <label>
              送料（税率 {shippingTaxRate(form.lines)}%）
              <input inputMode="decimal" value={form.shippingFee} onChange={(e) => setForm({ ...form, shippingFee: num(e.target.value) })} />
            </label>
            <label>
              通貨
              <input value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase().slice(0, 3) })} />
            </label>
            {formKind.endsWith("invoice") ? (
              <label>
                支払期限
                <input type="date" value={form.dueDate ?? ""} onChange={(e) => setForm({ ...form, dueDate: e.target.value || null })} />
              </label>
            ) : null}
            <label>
              件名
              <input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} />
            </label>
          </div>
          <label className="inline">
            <input type="checkbox" checked={form.taxIncluded} onChange={(e) => setForm({ ...form, taxIncluded: e.target.checked })} /> 単価は税込み
          </label>
          <label>
            メモ
            <textarea rows={2} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </label>

          {totals ? (
            <dl className="deal-totals">
              <div className="deal-total-row">
                <dt>小計（税抜）</dt>
                <dd>{formatMoney(totals.subtotal, form.currency)}</dd>
              </div>
              {totals.byRate
                .filter((g) => g.rate > 0)
                .map((g) => (
                  <div key={g.rate} className="deal-total-row">
                    <dt>消費税 {g.rate}%</dt>
                    <dd>{formatMoney(g.tax, form.currency)}</dd>
                  </div>
                ))}
              <div className="deal-total-row deal-grand">
                <dt>合計</dt>
                <dd>{formatMoney(totals.total, form.currency)}</dd>
              </div>
            </dl>
          ) : null}

          <div className="actions">
            <button type="button" className={`primary${confirming ? " confirming" : ""}`} disabled={pending} onClick={create}>
              {pending ? "作成中…" : confirming ? "もう一度押すと作ります" : `${DEAL_KIND_LABELS[formKind]}を作る`}
            </button>
            {confirming ? (
              <button type="button" onClick={() => setConfirming(false)}>
                やめる
              </button>
            ) : (
              <button type="button" className="link-button" onClick={() => setForm(null)}>
                閉じる
              </button>
            )}
          </div>
        </div>
      ) : null}

      {history.length ? (
        <div className="deal-history">
          <div className="meta">このやり取りで作ったもの</div>
          <ul>
            {history.map((h) => (
              <li key={h.id}>
                <span>{DEAL_KIND_LABELS[h.kind] ?? h.kind}</span>
                <span className="meta">
                  {h.reference} ・ {formatMoney(h.total, h.currency)} ・ {h.createdAt}
                </span>
                {h.url ? (
                  <a href={h.url} target="_blank" rel="noreferrer">
                    開く
                  </a>
                ) : null}
                {h.payUrl ? (
                  <button type="button" className="link-button" onClick={() => insertIntoReply(`お支払いは下記のリンクからお願いいたします。\n${h.payUrl}`)}>
                    支払いリンクを返信欄へ
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function Field({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label>
      {label}
      <input value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
