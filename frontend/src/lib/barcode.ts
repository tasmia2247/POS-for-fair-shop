/**
 * Barcode symbologies drawn by the app for label printing. Both are plain 1-D codes read by
 * any USB retail scanner, which then "types" the encoded text followed by Enter.
 *  - EAN-13 for 13-digit numbers with a valid check digit (manufacturer codes and the
 *    in-house codes the system generates, which use the in-store prefix 20).
 *  - Code 128 for everything else (SKUs, alphanumeric codes, numbers that are not EAN-13).
 * Each function returns module widths: alternating bar, space, bar… starting with a bar.
 */

const EAN_L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const EAN_PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

export function ean13CheckDigit(first12: string): string {
  const sum = [...first12].reduce((s, ch, i) => s + Number(ch) * (i % 2 === 0 ? 1 : 3), 0);
  return String((10 - (sum % 10)) % 10);
}

export const isEan13 = (value: string): boolean => /^\d{13}$/.test(value) && ean13CheckDigit(value.slice(0, 12)) === value[12];

/** EAN-13 as a string of 95 modules ("1" = bar). */
function ean13Modules(value: string): string {
  const complement = (s: string) => [...s].map((c) => (c === "1" ? "0" : "1")).join("");
  const reverse = (s: string) => [...s].reverse().join("");
  const r = (d: number) => complement(EAN_L[d]);
  const g = (d: number) => reverse(r(d));
  const digits = [...value].map(Number);
  const parity = EAN_PARITY[digits[0]];
  let out = "101";
  for (let i = 1; i <= 6; i++) out += parity[i - 1] === "L" ? EAN_L[digits[i]] : g(digits[i]);
  out += "01010";
  for (let i = 7; i <= 12; i++) out += r(digits[i]);
  return out + "101";
}

// Code 128: widths of bar, space, bar, space, bar, space for symbol values 0–105, then the stop pattern.
const CODE128 = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213", "221312", "231212", "112232", "122132",
  "122231", "113222", "123122", "123221", "223211", "221132", "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212",
  "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313", "231113", "231311",
  "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331", "231131", "213113", "213311", "213131", "311123", "311321",
  "331121", "312113", "312311", "332111", "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111", "111242", "121142", "121241", "114212",
  "124112", "124211", "411212", "421112", "421211", "212141", "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113",
  "411311", "113141", "114131", "311141", "411131", "211412", "211214", "211232",
];
const CODE128_STOP = "2331112";
const START_B = 104;
const START_C = 105;

/** Symbol values for a text: code set C (digit pairs) for even-length numbers, otherwise code set B. */
export function code128Values(text: string): number[] {
  const numeric = /^\d+$/.test(text) && text.length % 2 === 0 && text.length >= 4;
  const data = numeric
    ? (text.match(/\d\d/g) ?? []).map(Number)
    : [...text].map((ch) => {
        const v = ch.charCodeAt(0) - 32;
        if (v < 0 || v > 94) throw new Error("Only printable ASCII characters can be encoded");
        return v;
      });
  const start = numeric ? START_C : START_B;
  const check = data.reduce((sum, v, i) => sum + v * (i + 1), start) % 103;
  return [start, ...data, check];
}

function widthsToModules(widths: string): string {
  let out = "";
  [...widths].forEach((w, i) => { out += (i % 2 === 0 ? "1" : "0").repeat(Number(w)); });
  return out;
}

export interface BarcodeModules { symbology: "EAN-13" | "CODE128"; modules: string }

/** Modules ("1" = bar, "0" = space) for a barcode value, or null when it cannot be drawn. */
export function barcodeModules(value: string): BarcodeModules | null {
  const text = value.trim();
  if (!text) return null;
  if (isEan13(text)) return { symbology: "EAN-13", modules: ean13Modules(text) };
  try {
    const modules = code128Values(text).map((v) => widthsToModules(CODE128[v])).join("") + widthsToModules(CODE128_STOP);
    return { symbology: "CODE128", modules };
  } catch {
    return null;
  }
}
