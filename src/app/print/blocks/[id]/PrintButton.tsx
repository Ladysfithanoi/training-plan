'use client'

/** "In / Lưu PDF" — opens the browser's print dialog; hidden on paper. */
export function PrintButton() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="shrink-0 rounded-lg bg-ink px-4 py-2 text-sm font-semibold text-paper hover:bg-ink/85 print:hidden"
    >
      In / Lưu PDF
    </button>
  )
}
