// Run with `npm test` (Node's built-in test runner; no browser needed).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { paymentLimit, purchaseDueCells, readSettlement } from "./purchase-settlement.ts";

const complete = {
  purchaseTotal: "10000.00", vendorAmount: "10000.00", initialPayment: "4000.00", initialDue: "6000.00", subsequentPayments: "2500.00",
  returnCredits: "300.00", creditApplied: "200.00", paidToDate: "6500.00", remainingDue: "3000.00", status: "PARTIALLY_PAID",
};

describe("purchase list — settlement sent by the API", () => {
  it("complete settlement: every figure is shown as sent", () => {
    const cells = purchaseDueCells({ paidAmount: "4000.00", settlement: complete });
    assert.deepEqual(cells, { available: true, paidAtPurchase: "4000.00", paidLater: "2500.00", credits: "500.00", remainingDue: "3000.00", status: "PARTIALLY_PAID" });
  });

  it("historical purchase (nothing paid later, no credits): zeros are real zeros", () => {
    const old = { ...complete, initialPayment: "0.00", initialDue: "10000.00", subsequentPayments: "0.00", returnCredits: "0.00", creditApplied: "0.00", paidToDate: "0.00", remainingDue: "10000.00", status: "UNPAID" };
    assert.deepEqual(purchaseDueCells({ paidAmount: "0.00", settlement: old }), { available: true, paidAtPurchase: "0.00", paidLater: "0.00", credits: "0.00", remainingDue: "10000.00", status: "UNPAID" });
  });

  it("fully paid purchase", () => {
    const paid = { ...complete, subsequentPayments: "6000.00", returnCredits: "0.00", creditApplied: "0.00", paidToDate: "10000.00", remainingDue: "0.00", status: "PAID" };
    assert.equal(purchaseDueCells({ settlement: paid }).status, "PAID");
    assert.equal(purchaseDueCells({ settlement: paid }).remainingDue, "0.00");
  });
});

describe("purchase list — settlement missing, null or incomplete", () => {
  for (const [name, settlement] of [["missing", undefined], ["null", null], ["not an object", "x"], ["empty object", {}]] as const) {
    it(`${name}: the row renders, and unknown amounts stay unknown`, () => {
      const cells = purchaseDueCells({ paidAmount: "5000.00", settlement });
      assert.equal(cells.available, false);
      assert.equal(cells.status, "UNKNOWN");
      // What the purchase itself records is still shown …
      assert.equal(cells.paidAtPurchase, "5000.00");
      // … but nothing is worked out or assumed for the rest: not zero, not "total − paid".
      assert.equal(cells.paidLater, null);
      assert.equal(cells.credits, null);
      assert.equal(cells.remainingDue, null);
    });
  }

  it("a settlement with a missing or non-numeric figure is not half-trusted", () => {
    const withoutDue: Record<string, unknown> = { ...complete };
    delete withoutDue.remainingDue;
    assert.equal(readSettlement(withoutDue), null);
    assert.equal(readSettlement({ ...complete, subsequentPayments: "abc" }), null);
    assert.equal(readSettlement({ ...complete, subsequentPayments: null }), null);
    assert.equal(readSettlement({ ...complete, status: "SETTLED" }), null);
    assert.equal(readSettlement({ ...complete, initialPayment: "" }), null);
  });

  it("no purchase row at all carries data: nothing is invented, nothing throws", () => {
    assert.deepEqual(purchaseDueCells({}), { available: false, paidAtPurchase: null, paidLater: null, credits: null, remainingDue: null, status: "UNKNOWN" });
  });

  it("numbers are accepted as well as decimal strings", () => {
    assert.equal(readSettlement({ ...complete, remainingDue: 3000 })?.remainingDue, "3000");
  });
});

describe("payment limit", () => {
  it("a chosen purchase limits the payment to its remaining due", () => {
    assert.equal(paymentLimit({ settlement: complete }, "99999.00", []), 3000);
  });
  it("without the purchase's figures there is no limit to show — the server still enforces its own", () => {
    assert.equal(paymentLimit({ settlement: undefined }, "99999.00", []), null);
    assert.equal(paymentLimit(undefined, undefined, null), null);
    assert.equal(paymentLimit(undefined, undefined, [{ settlement: complete }, {}]), null);
  });
  it("no purchase chosen: the vendor's balance, or the sum of what its open purchases owe", () => {
    assert.equal(paymentLimit(undefined, "1037.00", [{ settlement: complete }]), 1037);
    assert.equal(paymentLimit(undefined, undefined, [{ settlement: complete }, { settlement: { ...complete, remainingDue: "500.00" } }]), 3500);
  });
});
