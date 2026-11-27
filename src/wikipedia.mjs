// Read-only access to English Wikipedia. We never write, ever.
import { WIKI_API, WIKI_USER_AGENT, RC_PARAMS, NET_TIMEOUT_MS } from "./config.mjs";
import { extractChange } from "./wikidiff.mjs";

const REVERT_TAGS = new Set(["mw-reverted", "mw-manual-revert"]);
const REVERTING_TAGS = new Set(["mw-undo", "mw-rollback", "mw-manual-revert"]);

async function api(params) {
  // URLSearchParams renders undefined as the string "undefined", which the
  // API rejects with an unhelpful error. Strip empties first.
  const clean = Object.fromEntries(
    Object.entries({ format: "json", formatversion: "2", ...params })
      .filter(([, v]) => v !== undefined && v !== null && v !== ""),
  );
  const res = await fetch(`${WIKI_API}?${new URLSearchParams(clean)}`, {
    headers: { "User-Agent": WIKI_USER_AGENT },
    signal: AbortSignal.timeout(NET_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`wikipedia HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`wikipedia API error: ${json.error.code}`);
  return json;
}

/**
 * Recent edits matching the pre-registered population:
 * en.wikipedia, namespace 0, type edit, anonymous, not a bot, no edit summary.
 * The first four are server-side filters; the empty summary is applied here.
 */
export async function recentQualifyingEdits() {
  const rc = await api(RC_PARAMS);
  return (rc.query?.recentchanges ?? [])
    .filter((c) => !(c.comment || "").trim())
    .map((c) => ({
      revid: c.revid,
      pageid: c.pageid,
      title: c.title,
      user: c.user,
      timestamp: c.timestamp,
      delta: c.newlen - c.oldlen,
    }));
}

/** The text evidence for one edit: what was added and what was removed. */
export async function fetchChange(revid, maxChars) {
  const cmp = await api({ action: "compare", fromrev: String(revid), torelative: "prev" });
  const body = cmp.compare?.body ?? "";
  return extractChange(body, maxChars);
}

/**
 * Has this revision been reverted? Checked after the pre-registered window.
 * Returns null when the revision cannot be read back at all (deleted page,
 * suppressed revision) -- null is "unknown", never "not reverted".
 */
export async function isReverted(revid) {
  const r = await api({
    action: "query", prop: "revisions",
    revids: String(revid), rvprop: "ids|tags",
  });
  const page = (r.query?.pages ?? [])[0];
  const rev = (page?.revisions ?? [])[0];
  if (!rev) return null;
  return (rev.tags ?? []).some((t) => REVERT_TAGS.has(t));
}

/** Batched form of isReverted. Up to 50 revids per call. */
export async function revertedMap(revids) {
  const out = new Map();
  for (let i = 0; i < revids.length; i += 50) {
    const batch = revids.slice(i, i + 50);
    const r = await api({
      action: "query", prop: "revisions",
      revids: batch.join("|"), rvprop: "ids|tags",
    });
    for (const page of r.query?.pages ?? []) {
      for (const rev of page.revisions ?? []) {
        out.set(rev.revid, (rev.tags ?? []).some((t) => REVERT_TAGS.has(t)));
      }
    }
  }
  return out;
}

/**
 * Who undid this edit, and when. Used only for reporting the bot/human split
 * that pre-registered limitation 2 commits to. Never feeds a metric.
 */
export async function findReverter(revid, pageid, title) {
  try {
    const r = await api({
      action: "query", prop: "revisions",
      ...(pageid ? { pageids: String(pageid) } : { titles: title }),
      rvstartid: String(revid), rvdir: "newer", rvlimit: "12",
      rvprop: "ids|timestamp|tags|user",
    });
    const revs = (r.query?.pages ?? [])[0]?.revisions ?? [];
    const hit = revs.find((rv) => rv.revid !== revid &&
      (rv.tags ?? []).some((t) => REVERTING_TAGS.has(t)));
    if (!hit) return null;
    const u = (hit.user || "").toLowerCase();
    return { user: hit.user, timestamp: hit.timestamp, isBot: u.includes("bot") };
  } catch {
    return null;
  }
}
