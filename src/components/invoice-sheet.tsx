import type { InvoiceIssuer } from "@/lib/db/seed";
import { dealTotals, formatMoney, shippingTaxRate, type DealForm } from "@/lib/deals/types";
import { formatJst } from "@/lib/time";

/** 請求書の紙面（インボイス制度：登録番号・税率ごとの対象額と税額・軽減税率の印） */
export function InvoiceSheet({ form, issuer, reference, issuedAt }: { form: DealForm; issuer: InvoiceIssuer; reference: string; issuedAt: Date }) {
  const totals = dealTotals(form);
  const c = form.customer;
  const billTo = c.company || c.name;
  const honorific = c.company ? "御中" : "様";
  const shipRate = shippingTaxRate(form.lines);
  const yen = (v: number) => formatMoney(v, form.currency);
  const row = { reference, createdAt: issuedAt };
  return (
    <article className="invoice-sheet" lang="ja">
      <header className="inv-head">
        <h1>請求書</h1>
        <dl className="inv-meta">
          <div>
            <dt>請求書番号</dt>
            <dd>{row.reference}</dd>
          </div>
          <div>
            <dt>発行日</dt>
            <dd>{formatJst(row.createdAt, false)}</dd>
          </div>
          {form.dueDate ? (
            <div>
              <dt>お支払期限</dt>
              <dd>{form.dueDate.replace(/^(\d{4})-(\d{2})-(\d{2})$/, (_, y, m, d) => `${y}年${Number(m)}月${Number(d)}日`)}</dd>
            </div>
          ) : null}
        </dl>
      </header>

      <section className="inv-parties">
        <div className="inv-to">
          <p className="inv-to-name">
            {billTo} {honorific}
          </p>
          {c.company && c.name ? <p>{c.name} 様</p> : null}
          {c.postalCode ? <p>〒{c.postalCode}</p> : null}
          {c.province || c.city || c.address1 ? (
            <p>
              {c.province}
              {c.city}
              {c.address1}
            </p>
          ) : null}
          {c.address2 ? <p>{c.address2}</p> : null}
          {form.subject ? <p className="inv-subject">件名：{form.subject}</p> : null}
          <p className="inv-lead">下記のとおりご請求申し上げます。</p>
          <p className="inv-amount">
            ご請求金額 <strong>{yen(totals.total)}</strong>
            <span>（税込）</span>
          </p>
        </div>
        <div className="inv-from">
          <p className="inv-from-name">{issuer.name}</p>
          {issuer.address ? <p className="pre">{issuer.address}</p> : null}
          {issuer.contact ? <p className="pre">{issuer.contact}</p> : null}
          {issuer.registrationNumber ? <p>登録番号：{issuer.registrationNumber}</p> : null}
        </div>
      </section>

      <table className="inv-lines">
        <thead>
          <tr>
            <th>品名</th>
            <th className="num">数量</th>
            <th className="num">単価{form.taxIncluded ? "（税込）" : "（税抜）"}</th>
            <th className="num">金額</th>
          </tr>
        </thead>
        <tbody>
          {form.lines.map((l, i) => (
            <tr key={i}>
              <td>
                {l.description}
                {l.taxRate === 8 ? <span className="inv-reduced"> ※</span> : null}
              </td>
              <td className="num">
                {l.quantity}
                {l.unit}
              </td>
              <td className="num">{yen(l.unitPrice)}</td>
              <td className="num">{yen(l.unitPrice * l.quantity)}</td>
            </tr>
          ))}
          {form.shippingFee > 0 ? (
            <tr>
              <td>送料</td>
              <td className="num">1</td>
              <td className="num">{yen(form.shippingFee)}</td>
              <td className="num">{yen(form.shippingFee)}</td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <table className="inv-totals">
        <tbody>
          {totals.byRate.map((g) => (
            <tr key={g.rate}>
              <th>
                {g.rate === 0 ? "不課税・免税 対象" : `${g.rate}%対象${g.rate === 8 ? "（軽減税率）" : ""}`}
              </th>
              <td className="num">{yen(g.base)}</td>
              <th>消費税</th>
              <td className="num">{yen(g.tax)}</td>
            </tr>
          ))}
          <tr className="inv-grand">
            <th colSpan={3}>合計（税込）</th>
            <td className="num">{yen(totals.total)}</td>
          </tr>
        </tbody>
      </table>
      {form.lines.some((l) => l.taxRate === 8) ? <p className="inv-note">※ は軽減税率（8%）の対象です。</p> : null}
      {form.shippingFee > 0 ? <p className="inv-note">送料は {shipRate}% の対象です。</p> : null}

      {issuer.bankAccount ? (
        <section className="inv-bank">
          <h2>お振込先</h2>
          <p className="pre">{issuer.bankAccount}</p>
        </section>
      ) : null}
      {form.note ? (
        <section className="inv-memo">
          <h2>備考</h2>
          <p className="pre">{form.note}</p>
        </section>
      ) : null}
      {issuer.footer ? <p className="inv-footer pre">{issuer.footer}</p> : null}
    </article>
  );
}
