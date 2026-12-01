"use client";

import { useEffect, useRef, useState } from "react";
import { api, Page, qs } from "@/lib/api";
import { money, qty } from "@/lib/format";
import type { Employee, Product } from "@/lib/types";
import { useDebounced } from "./data";
import { cx, Input } from "./ui";

/** Type-ahead search with keyboard navigation (↑ ↓ Enter Esc), built for fast POS entry. */
function SearchPicker<T extends { id: string }>({
  fetchUrl, onPick, renderItem, placeholder, inputRef, autoFocus, ariaLabel, onEnterExact, onEnter,
}: {
  fetchUrl: (term: string) => string; onPick: (item: T) => void; renderItem: (item: T) => React.ReactNode; placeholder: string;
  inputRef?: React.RefObject<HTMLInputElement | null>; autoFocus?: boolean; ariaLabel: string;
  /** Called on Enter before the list is consulted (barcode scanners type a code then Enter). Return true if handled. */
  onEnterExact?: (term: string) => Promise<boolean>;
  /**
   * Scanner-safe Enter handling: the field is cleared at once and the text handed over
   * together with the highlighted suggestion, so the next scan can start immediately.
   */
  onEnter?: (term: string, highlighted: T | undefined) => void;
}) {
  const [term, setTerm] = useState("");
  // Results are stored with the search text they answer; stale or cleared searches show nothing.
  const [found, setFound] = useState<{ term: string; items: T[] }>({ term: "", items: [] });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const debounced = useDebounced(term, 200);
  const box = useRef<HTMLDivElement>(null);
  const items = term.trim() && found.term === debounced ? found.items : [];
  const setItems = (list: T[]) => setFound({ term: debounced, items: list });

  useEffect(() => {
    const query = debounced.trim();
    if (!query) return;
    let cancelled = false;
    api.get<Page<T>>(fetchUrl(query)).then(
      (r) => {
        if (!cancelled) {
          setFound({ term: debounced, items: r.data });
          setActive(0);
        }
      },
      () => !cancelled && setFound({ term: debounced, items: [] }),
    );
    return () => {
      cancelled = true;
    };
    // fetchUrl is recreated on every render; only the debounced text should trigger a search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const pick = (item: T) => {
    onPick(item);
    setTerm("");
    setItems([]);
    setOpen(false);
  };

  const onKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Escape") {
      setOpen(false);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const value = term.trim();
      if (!value) return;
      if (onEnter) {
        const highlighted = items[active];
        setTerm("");
        setItems([]);
        setOpen(false);
        onEnter(value, highlighted);
        return;
      }
      if (onEnterExact && (await onEnterExact(value))) {
        setTerm("");
        setItems([]);
        setOpen(false);
        return;
      }
      if (items[active]) pick(items[active]);
    }
  };

  return (
    <div ref={box} className="relative">
      <Input
        ref={inputRef}
        autoFocus={autoFocus}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={term}
        autoComplete="off"
        onChange={(e) => {
          setTerm(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      {open && items.length > 0 && (
        <ul role="listbox" className="absolute z-30 mt-1 max-h-72 w-full overflow-y-auto rounded-md border border-slate-200 bg-white shadow-lg">
          {items.map((item, i) => (
            <li key={item.id} role="option" aria-selected={i === active}>
              <button type="button" onMouseEnter={() => setActive(i)} onClick={() => pick(item)}
                className={cx("block w-full px-3 py-2 text-left text-sm", i === active ? "bg-brand-50" : "bg-white")}>
                {renderItem(item)}
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && term.trim().length > 0 && debounced === term && found.term === debounced && items.length === 0 && (
        <div className="absolute z-30 mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-500 shadow-lg">No match</div>
      )}
    </div>
  );
}

export function EmployeePicker({ onPick, inputRef, autoFocus }: {
  onPick: (e: Employee) => void; inputRef?: React.RefObject<HTMLInputElement | null>; autoFocus?: boolean;
}) {
  return (
    <SearchPicker<Employee>
      ariaLabel="Search employee"
      placeholder="Employee ID or name…"
      inputRef={inputRef}
      autoFocus={autoFocus}
      fetchUrl={(term) => `/employees${qs({ search: term, status: "ACTIVE", pageSize: 8 })}`}
      onPick={onPick}
      renderItem={(e) => (
        <span className="flex items-center justify-between gap-3">
          <span><span className="font-semibold">{e.employeeCode}</span> — {e.name}<span className="block text-xs text-slate-500">{e.department ?? ""}</span></span>
          <span className="text-right text-xs text-slate-600">Available<br /><span className="font-semibold tabular-nums">৳{money(e.availableCredit)}</span></span>
        </span>
      )}
    />
  );
}

export function ProductPicker({ onPick, branchId, inputRef, autoFocus, onEnter, placeholder = "Scan barcode / SKU or type a product name…" }: {
  onPick: (p: Product) => void; branchId?: string; inputRef?: React.RefObject<HTMLInputElement | null>; autoFocus?: boolean; placeholder?: string;
  /** When given, Enter hands the typed/scanned code to the caller instead of looking it up here. */
  onEnter?: (code: string, highlighted: Product | undefined) => void;
}) {
  return (
    <SearchPicker<Product>
      ariaLabel="Search product"
      placeholder={placeholder}
      inputRef={inputRef}
      autoFocus={autoFocus}
      fetchUrl={(term) => `/products${qs({ search: term, status: "ACTIVE", branchId, pageSize: 10 })}`}
      onEnter={onEnter}
      // A scanned barcode or typed SKU adds the product immediately, without picking from the list.
      onEnterExact={async (term) => {
        const exact = await api.get<Page<Product>>(`/products${qs({ code: term, status: "ACTIVE", branchId, pageSize: 2 })}`).catch(() => null);
        if (exact?.data.length === 1) {
          onPick(exact.data[0]);
          return true;
        }
        return false;
      }}
      onPick={onPick}
      renderItem={(p) => (
        <span className="flex items-center justify-between gap-3">
          <span>{p.name}<span className="block text-xs text-slate-500">{p.sku}{p.barcode ? ` · ${p.barcode}` : ""}{p.trackLots ? " · lots" : ""}</span></span>
          <span className="text-right text-xs">
            <span className="font-semibold tabular-nums">৳{money(p.sellingPrice)}</span>
            {Number(p.mrp) > Number(p.sellingPrice) && <span className="ml-1 text-slate-400 line-through tabular-nums">{money(p.mrp)}</span>}
            {p.stockQuantity !== undefined && (
              <span className={cx("block", Number(p.stockQuantity) <= 0 ? "text-red-600" : "text-slate-500")}>Stock {qty(p.stockQuantity)} {p.unitCode}</span>
            )}
          </span>
        </span>
      )}
    />
  );
}
