"use client";

import { barcodeModules } from "@/lib/barcode";
import { money } from "@/lib/format";

/** A barcode drawn as crisp SVG bars, with the encoded text underneath so it can also be typed. */
export function Barcode({ value, height = 44, moduleWidth = 1.6, showText = true }: { value: string; height?: number; moduleWidth?: number; showText?: boolean }) {
  const code = barcodeModules(value);
  if (!code) return <span className="text-xs text-red-700">This code cannot be drawn as a barcode</span>;
  const quiet = 10; // quiet zone on each side, in modules
  const width = (code.modules.length + quiet * 2) * moduleWidth;
  const bars: { x: number; w: number }[] = [];
  let i = 0;
  while (i < code.modules.length) {
    if (code.modules[i] === "1") {
      let j = i;
      while (j < code.modules.length && code.modules[j] === "1") j++;
      bars.push({ x: (i + quiet) * moduleWidth, w: (j - i) * moduleWidth });
      i = j;
    } else i++;
  }
  return (
    <span className="inline-flex flex-col items-center bg-white">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Barcode ${value}`} shapeRendering="crispEdges">
        <rect width={width} height={height} fill="#fff" />
        {bars.map((b) => <rect key={b.x} x={b.x} y={0} width={b.w} height={height} fill="#000" />)}
      </svg>
      {showText && <span className="font-mono text-[11px] leading-tight tracking-widest text-black">{value}</span>}
    </span>
  );
}

/** One shelf / pack label: product name, price and barcode. */
export function BarcodeLabel({ name, barcode, sellingPrice, mrp, note }: { name: string; barcode: string; sellingPrice?: string; mrp?: string; note?: string | null }) {
  return (
    <div className="flex w-[58mm] flex-col items-center gap-0.5 break-inside-avoid border border-dashed border-slate-300 bg-white p-2 text-center text-black">
      <p className="line-clamp-2 text-[11px] font-semibold leading-tight">{name}</p>
      {note && <p className="text-[10px] leading-tight">{note}</p>}
      <Barcode value={barcode} />
      {(sellingPrice || mrp) && (
        <p className="text-[11px] leading-tight">
          {sellingPrice && <span className="font-bold">৳{money(sellingPrice)}</span>}
          {mrp && Number(mrp) > Number(sellingPrice ?? mrp) && <span className="ml-2">MRP ৳{money(mrp)}</span>}
        </p>
      )}
    </div>
  );
}
