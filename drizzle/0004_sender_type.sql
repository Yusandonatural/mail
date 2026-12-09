ALTER TABLE "messages" ADD COLUMN "sender_type" text;--> statement-breakpoint
-- 既存のメールの差出人の種類：ニュースレターに入れたものは宣伝、noreply などのアドレスからのものは自動通知。
-- それ以外は未判定（人からのメールとして受信箱に出す）。設定の「通知・宣伝を判定し直す」で Claude に判定させられる
UPDATE "messages" SET "sender_type" = 'promotion' WHERE "sender_type" IS NULL AND "folder" = 'info';
--> statement-breakpoint
UPDATE "messages" SET "sender_type" = 'notification'
WHERE "sender_type" IS NULL
  AND (
    lower(split_part("from_email", '@', 1)) ~ '(no[-_.]?reply|do[-_.]?not[-_.]?reply)'
    OR lower(split_part("from_email", '@', 1)) ~ '^(notifications?|notify|alerts?|mailer(-daemon)?|bounces?|postmaster|newsletters?|news|automated|system|marketing|campaign|promo(tion)?s?|mailmagazine|magazine|mag)([+._-].*)?$'
  );
