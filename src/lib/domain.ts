/**
 * 業務カテゴリ・フォルダ・状態ラベルの定義（仕様書 4章・7章）。
 * フォルダは Gmail ラベル「悠三堂/<フォルダ名>」と 1 対 1 に対応する。
 */

export const CATEGORIES = [
  "keiri",
  "wholesale",
  "order",
  "tour",
  "intern",
  "press",
  "product",
  "sake",
  "kyokai",
  "cafe",
  "backer",
  "general",
  "info",
] as const;

export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
  keiri: "経理・支払・請求書",
  wholesale: "卸売",
  order: "注文・配送",
  tour: "茶ツアー",
  intern: "インターン",
  press: "取材・コラボ",
  product: "商品・淹れ方",
  sake: "酒",
  kyokai: "協会",
  cafe: "カフェ",
  backer: "リターン",
  general: "一般・取引先",
  info: "情報・ニュースレター",
};

/** 個人アドレス宛てで、まだ業務フォルダが決まっていないメールの置き場 */
export const PERSONAL_FOLDER = "個人";

export type Folder = Category | typeof PERSONAL_FOLDER_KEY;
export const PERSONAL_FOLDER_KEY = "personal" as const;

export const FOLDER_KEYS: Folder[] = [...CATEGORIES, PERSONAL_FOLDER_KEY];

/** 送信者ルールの行き先のうち、フォルダではなく「届いたら迷惑メールへ」を表す値 */
export const BLOCK_RULE = "blocked" as const;

/** 送信者ルールの行き先を表示用の名前にする */
export function ruleTargetName(target: string): string {
  if (target === BLOCK_RULE) return "迷惑メール（自動）";
  return isFolder(target) ? folderName(target) : target;
}

export function folderName(folder: Folder): string {
  return folder === PERSONAL_FOLDER_KEY ? PERSONAL_FOLDER : CATEGORY_LABELS[folder];
}

export function isCategory(value: unknown): value is Category {
  return typeof value === "string" && (CATEGORIES as readonly string[]).includes(value);
}

export function isFolder(value: unknown): value is Folder {
  return value === PERSONAL_FOLDER_KEY || isCategory(value);
}

export const LABEL_ROOT = "悠三堂";
export const STATUS_LABEL_ROOT = "状態";

export function folderLabelName(folder: Folder): string {
  return `${LABEL_ROOT}/${folderName(folder)}`;
}

export const STATUS_LABELS = {
  needsReply: `${STATUS_LABEL_ROOT}/要返信`,
  draftReady: `${STATUS_LABEL_ROOT}/下書きあり`,
  needsReview: `${STATUS_LABEL_ROOT}/要確認`,
  done: `${STATUS_LABEL_ROOT}/対応済`,
  freee: `${STATUS_LABEL_ROOT}/freee送信済`,
} as const;

export type StatusLabelKey = keyof typeof STATUS_LABELS;

export const LANGUAGES = ["ja", "en", "fr", "zh"] as const;
export type Language = (typeof LANGUAGES)[number];

export const LANGUAGE_LABELS: Record<Language, string> = {
  ja: "日本語",
  en: "English",
  fr: "Français",
  zh: "中文",
};

/**
 * 差出人の種類。person は人が悠三堂に向けて個別に書いたもの（フォームから届いた問合せ・応募の内容も含む）。
 * notification はサービスの自動通知（受付・発送・決済・規約変更など）、promotion は宣伝・メルマガ・営業。
 * 受信箱では、notification・promotion は返信が要るもの・至急・支払期限のあるもの以外を出さない。
 */
export const SENDER_TYPES = ["person", "notification", "promotion"] as const;
export type SenderType = (typeof SENDER_TYPES)[number];

/** noreply などの自動送信用アドレスか（分類に失敗したとき・既存のメールの判定に使う） */
export function isAutomatedSender(email: string): boolean {
  const local = email.slice(0, email.lastIndexOf("@")).toLowerCase();
  if (/no[-_.]?reply|do[-_.]?not[-_.]?reply/.test(local)) return true;
  return /^(notifications?|notify|alerts?|mailer(-daemon)?|bounces?|postmaster|newsletters?|news|automated|system|marketing|campaign|promo(tion)?s?|mailmagazine|magazine|mag)([+._-].*)?$/.test(local);
}

export const URGENCIES = ["high", "normal", "low"] as const;
export type Urgency = (typeof URGENCIES)[number];

/** 日程候補の種別（仕様書 4章 dates[]） */
export const DATE_KINDS = ["visit", "interview", "payment_due", "delivery", "event"] as const;
export type DateKind = (typeof DATE_KINDS)[number];

export const DATE_KIND_LABELS: Record<DateKind, string> = {
  visit: "訪問・来客",
  interview: "面談・面接",
  payment_due: "支払期日",
  delivery: "納期",
  event: "イベント",
};

/** 分類の信頼度がこれ未満なら「要確認」を付ける（仕様書 4章） */
export const REVIEW_CONFIDENCE_THRESHOLD = 0.7;

export const MESSAGE_STATUSES = ["new", "draft_ready", "replied", "done", "archived", "skipped"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const TIMEZONE = "Asia/Tokyo";
