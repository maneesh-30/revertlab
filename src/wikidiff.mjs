// Turn MediaWiki's diff HTML into the text the `model` arm is shown.
//
// WHY THIS EXISTS. The obvious approach -- strip all HTML tags from the diff
// body -- is wrong, and wrong in a way that silently destroys the experiment.
// MediaWiki renders a diff as a two-column table: old text on the left, new
// text on the right, with UNCHANGED context lines repeated in both columns.
// Stripping tags therefore produces mostly duplicated unchanged prose, with
// no marker saying which side is which. On a typical edit that came to ~7,500
// characters of boilerplate; truncated to fit a prompt, the model routinely
// never saw the actual change.
//
// What we want instead is only the lines that changed, labelled by direction.
// For the same edit that is ~600 characters and actually contains the edit.

const TAG = /<[^>]+>/g;

const ENTITIES = {
  "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " ", "&amp;": "&",
};

function decode(s) {
  // &amp; last, so "&amp;lt;" does not become "<"
  let out = s;
  for (const [k, v] of Object.entries(ENTITIES)) {
    if (k !== "&amp;") out = out.replaceAll(k, v);
  }
  return out.replaceAll("&amp;", "&");
}

function cells(html, cls) {
  // class attributes carry several names, e.g. class="diff-addedline diff-side-added"
  const re = new RegExp(`<td[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>(.*?)</td>`, "gs");
  return [...html.matchAll(re)]
    .map((m) => decode(m[1].replace(TAG, "")).replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function inline(html, tag) {
  const re = new RegExp(`<${tag}[^>]*class="[^"]*\\bdiffchange\\b[^"]*"[^>]*>(.*?)</${tag}>`, "gs");
  return [...html.matchAll(re)]
    .map((m) => decode(m[1].replace(TAG, "")).replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * @param {string} body  the `compare.body` HTML from action=compare
 * @param {number} maxChars  hard cap on the returned text
 * @returns {{text: string, added: string[], removed: string[], truncated: boolean, rawLen: number}}
 */
export function extractChange(body, maxChars = 1200) {
  const rawLen = body.length;

  // whole lines that were added or removed
  let added = cells(body, "diff-addedline");
  let removed = cells(body, "diff-deletedline");

  // some diffs only mark changed words inline, with no added/removed line rows
  if (!added.length && !removed.length) {
    added = inline(body, "ins");
    removed = inline(body, "del");
  }

  const parts = [];
  if (removed.length) parts.push(`REMOVED:\n${removed.join("\n")}`);
  if (added.length) parts.push(`ADDED:\n${added.join("\n")}`);

  // A diff with no extractable change is not evidence. Say so rather than
  // sending an empty prompt and letting the model invent a verdict.
  let text = parts.length ? parts.join("\n\n") : "(no textual change could be extracted from this diff)";

  const truncated = text.length > maxChars;
  if (truncated) {
    // keep the head of each side rather than the head of the whole thing, so a
    // long REMOVED block cannot starve ADDED of all its room
    if (removed.length && added.length) {
      const half = Math.floor(maxChars / 2) - 12;
      text = `REMOVED:\n${removed.join("\n").slice(0, half)}\n\nADDED:\n${added.join("\n").slice(0, half)}`;
    } else {
      text = text.slice(0, maxChars);
    }
  }

  return { text, added, removed, truncated, rawLen };
}
