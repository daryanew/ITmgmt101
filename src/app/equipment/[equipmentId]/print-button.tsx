"use client";

export function PrintButton() {
  return (
    <button className="button-primary equipment-print-button" onClick={() => window.print()} type="button">
      Печать QR-кода
    </button>
  );
}
