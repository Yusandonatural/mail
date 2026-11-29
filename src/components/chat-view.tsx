"use client";

import { useEffect, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";

export type ThreadView = "chat" | "mail";

/** 「チャット / メール」の切り替え。選んだ表示は cookie に覚えておく（次に開くメールも同じ表示） */
export function ViewToggle({ view }: { view: ThreadView }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const choose = (v: ThreadView) => {
    if (v === view) return;
    document.cookie = `threadView=${v}; path=/; max-age=31536000; samesite=lax`;
    start(() => router.refresh());
  };
  return (
    <div className="view-toggle" role="group" aria-label="やり取りの表示" aria-busy={pending}>
      {(["chat", "mail"] as const).map((v) => (
        <button key={v} type="button" aria-pressed={view === v} className={view === v ? "on" : undefined} onClick={() => choose(v)}>
          {v === "chat" ? "チャット" : "メール"}
        </button>
      ))}
    </div>
  );
}

/** チャット表示を開いたら、一番新しい吹き出し（下端）までスクロールしておく */
export function ChatScroll({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  return (
    <div ref={ref} className="chat" tabIndex={0} aria-label="やり取り（古い順）">
      {children}
    </div>
  );
}
