"use client";

import Link from "next/link";
import { useEffect } from "react";
import { businessDateOf, dateOnly, dateTime, timeOnly } from "@/lib/format";
import type { BusinessDayStatus } from "@/lib/types";
import { Alert, Badge } from "./ui";

/**
 * Keeps a figure current without the user reloading the page: refetches when the tab gets
 * the focus back and on a slow timer (the business date changes at midnight even while a
 * screen is left open).
 */
export function useLiveReload(reload: () => void, everyMs = 60_000) {
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") reload();
    };
    const timer = window.setInterval(onVisible, everyMs);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload, everyMs]);
}

/** The business date a transaction posted now will carry. */
export function BusinessDayBadge({ status }: { status: BusinessDayStatus }) {
  if (!status.open) return <Badge tone="red">{status.state === "CLOSED" ? "Business day closed" : "Previous day not closed"}</Badge>;
  return <Badge tone={status.backdated ? "amber" : "green"}>{status.backdated ? "Backdated day" : "Business date"} · {dateOnly(status.businessDate)}</Badge>;
}

/** Says, in words, anything unusual about the business day — nothing when today is simply open. */
export function BusinessDayNotice({ status, canManage, what = "transactions" }: { status: BusinessDayStatus; canManage: boolean; what?: string }) {
  const manage = canManage ? <Link className="font-semibold underline" href="/day-close">Open Daily Closing</Link> : null;
  if (status.backdated) {
    return (
      <Alert tone="amber">
        A backdated business day is open: everything posted now is dated <b>{dateOnly(status.businessDate)}</b>, not today ({dateOnly(status.today)}).{" "}
        {canManage ? <>Close it to return to today. {manage}</> : "Tell a manager if this is not intended."}
      </Alert>
    );
  }
  if (status.state === "ROLLOVER") {
    return (
      <Alert tone="blue">
        New {what} are dated <b>{dateOnly(status.today)}</b>. The business day of {dateOnly(status.pendingDate)} has not been counted and closed yet — it will be ended at its book balance when
        the first transaction of today is posted. {canManage && <>To record a cash count for it, close it first. {manage}</>}
      </Alert>
    );
  }
  if (status.state === "PREVIOUS_DAY_OPEN") {
    return (
      <Alert tone="red">
        The business day of <b>{dateOnly(status.pendingDate)}</b> is still open. It must be counted and closed before {what} can be posted for {dateOnly(status.today)}.{" "}
        {manage ?? "Ask a manager to close it."}
      </Alert>
    );
  }
  if (status.state === "CLOSED") {
    return (
      <Alert tone="red">
        Today&apos;s business day ({dateOnly(status.today)}) has already been closed, so {what} cannot be posted until tomorrow.{" "}
        {canManage ? <>An authorised user can reopen it. {manage}</> : "Ask a manager if it has to be reopened."}
      </Alert>
    );
  }
  return null;
}

/**
 * A record's business date with the time it was actually posted. When a record was posted on
 * another calendar day than its business date (a backdated or late-closed day), that is shown.
 */
export function DateCell({ date, at }: { date: string | null | undefined; at?: string | null }) {
  if (!date) return <>{at ? dateTime(at) : "—"}</>;
  const postedOn = at ? businessDateOf(at) : null;
  return (
    <span className="whitespace-nowrap">
      {dateOnly(date)}
      {at && postedOn === date && <span className="ml-1.5 text-xs text-slate-500">{timeOnly(at)}</span>}
      {at && postedOn !== date && <span className="block text-xs text-amber-700" title="Posted on a different calendar day than its business date">posted {dateTime(at)}</span>}
    </span>
  );
}
