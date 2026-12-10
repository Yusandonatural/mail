"use client";

/** 印刷の画面を開く（送り先で「PDF に保存」を選ぶと PDF になる） */
export function PrintButton() {
  return (
    <button type="button" className="primary" onClick={() => window.print()}>
      印刷・PDF に保存
    </button>
  );
}
