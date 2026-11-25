# Pre-registration

**Written: 2026-11-26, 00:51 IST**

This document was committed to git **before any data was collected**. The commit
timestamp on this file predates the first exposure recorded in Flagsmith. It states
what we are testing and how the winner is decided, so that neither can be chosen
after the results are known.

See "Amendments" at the bottom for every change made to it and when.

---

## The question

Does a language model predict which Wikipedia edits will be reverted better than a
fixed rule does?

This is a stand-in for a question many developers actually face: **we added an AI
step — is it earning its keep over the cheap heuristic it replaced?** That question
is normally unanswerable because nobody has the right answers to score against.
Wikipedia supplies them for free, a little late.

## Hypothesis

**Arm B (model) will catch more reverted edits than Arm A (rules), at the cost of
more false alarms.**

Reasoning: the rule can only see the shape of an edit — how many bytes moved, whether
a summary was left. The model sees the actual text that was added or removed. Most
vandalism is identifiable from content, not size, so the model should catch cases the
rule structurally cannot.

We may be wrong. A plausible alternative outcome is that bulk deletions dominate the
reverted population, in which case the byte-size rule captures nearly all of the
signal and the model adds nothing but noise and latency. **We consider that a useful
result, not a failure.**

## The two arms

Flagsmith feature flag: `revert_strategy` (multivariate, two keyed variations).

| Variation key | What it does |
|---|---|
| `rules` | No model call. Flags an edit as suspicious if the net byte change is **<= -500** (large removal) **or** the absolute byte change is **>= 1000** (large unexplained change). Otherwise: fine. |
| `model` | Sends the edit's title, byte change, and diff text (truncated to 1,000 characters) to `openai/gpt-oss-120b` via Groq with a fixed prompt, which answers `SUSPICIOUS` or `FINE`. The prompt is frozen in `src/strategies/model.js` and will not be edited during the run. |

Both arms emit the same binary label, so they are directly comparable.

`openai/gpt-oss-120b` was chosen over the smaller `openai/gpt-oss-20b` because Groq's
free tier grants both models identical quotas, and because a negative result ("the
rule beat the model") is only interesting if the model was not handicapped.

## Assignment and pacing

Each Wikipedia revision is one Flagsmith identity, keyed by its revision ID.
Assignment is Flagsmith's own, via `getExperimentFlag(revisionId)`, which both buckets
the identity and records the exposure. We do not implement our own bucketing, so any
judge can replay our assignments from the revision IDs.

**Intake: one edit every 3 minutes.** The first qualifying edit observed after each
three-minute tick is admitted; every other edit in that window is discarded without
being assigned. The stream offers far more qualifying edits than we admit, so this is
a time-based sample of the filtered population, not a census of it.

**Pacing and the token budget are enforced before assignment, never per-arm.** Arm A
is a free rule; Arm B depends on a third-party quota. If the limits were applied
per-arm, Arm A would keep accruing exposures after Arm B had exhausted its budget, the
arms would diverge, and Flagsmith would report a sample ratio mismatch that voids the
comparison. Both arms are gated together: **if Arm B cannot be served, no edit enters
the experiment at all.**

## Token budget

Groq's free tier allows `openai/gpt-oss-120b` 30 requests/minute, 1,000 requests/day,
8,000 tokens/minute and **200,000 tokens/day**. Tokens per day is the binding limit,
not requests — at roughly 400 tokens per call the request ceiling is unreachable.

At one edit every three minutes, Arm B receives ~240 calls per day for ~97,000 tokens,
about half the daily allowance. Tokens per minute is a non-issue at this pace (~70
against a ceiling of 8,000).

Token usage is **read from each Groq response, not estimated**, and intake halts for
the day at a self-imposed ceiling of **150,000 tokens** — well short of the hard limit,
so a mis-estimate cannot cause a mid-run failure. Every halt stops both arms and is
logged.

## Which edits count

Included:

- `en.wikipedia.org` only
- namespace 0 (articles)
- `type: edit` (not page creations, not log entries)
- `bot: false`
- the editor is an anonymous IP address
- the edit summary is empty

The last two conditions are deliberate: unexplained anonymous edits are reverted far
more often than the overall population, which raises the event rate and lets the
experiment reach a conclusion in the time available. **This is a filtered
population, not Wikipedia as a whole, and no result here generalises to all edits.**

Excluded: everything else, plus any revision we cannot re-query later.

## Metrics

**Primary — `caught_revert`.** Fires when the arm labelled an edit suspicious **and**
that revision carries the `mw-reverted` tag within the window. An arm that labels
everything "fine" therefore scores zero.

**Guardrail — `false_alarm`, direction: down.** Fires when the arm labelled an edit
suspicious and the revision was **not** reverted within the window. An arm that
labels everything "suspicious" therefore maximises this.

Neither degenerate strategy can win. This is the whole reason there are two metrics.

Note a known property of this design: the primary metric is capped at the underlying
revert rate, so an arm that flags everything scores the same primary as a perfect arm.
The guardrail is what separates them. We state this in advance rather than discover
it in the results.

**Reverted means:** the revision carries `mw-reverted` when queried **60 minutes**
after the edit timestamp, via the MediaWiki API
(`action=query&prop=revisions&rvprop=tags`). A revert that happens later is counted as
"not reverted". This cutoff is arbitrary but fixed now, and applies identically to
both arms.

## How the winner is decided

Flagsmith's Bayesian engine decides. We do not compute our own statistics.

- **Win probability >= 95%** on the primary metric -> that arm wins.
- **<= 5%** -> that arm loses.
- **Anything in between -> inconclusive, and we report inconclusive.**

The guardrail is a veto, not a tiebreaker: an arm that wins the primary but is
materially worse on `false_alarm` is reported as "won on detection, rejected on noise"
and is not shipped. If the primary is inconclusive we do **not** go looking for a
result in the guardrail. The guardrail is reported descriptively either way.

## When we stop

**Collection stops 2026-11-28 at 18:00 IST**, whatever the numbers look like at that
moment. Fixed now so that we cannot stop the moment the result looks pleasing.

Flagsmith will not report until each arm has **>= 50 identities and >= 5 conversions**.
If that floor is unmet at the stop time, the result is reported as **underpowered,
with no winner declared.**

At the pacing above, two and a half days yields roughly 1,200 edits, ~600 per arm —
about twelve times the exposure floor.

## What would invalidate the run

- **Sample ratio mismatch.** If Flagsmith reports an SRM p-value below 0.01, the
  assignment was uneven and the comparison is void. We report that instead of a result.
- **Arm B outages.** Every failed model call is logged. If failures exceed 5% of
  Arm B's exposures, the run is reported as compromised, because a failed call is an
  exposure that could never convert and silently biases Arm B downward.
- **Quarantined identities.** Any revision Flagsmith reports as seen in both
  variations is excluded by Flagsmith and reported in the final count.

## Limitations we already know about

Stated now so they cannot be presented later as discoveries.

1. **Reverted is not the same as vandalism.** Good-faith mistakes and content
   disputes get reverted too. We predict "will this be reverted", and claim nothing
   more. The oracle is noisy.
2. **Anti-vandalism bots act within seconds.** For blatant cases we may be
   re-deriving an existing bot's rules rather than discovering anything. Bot-performed
   and human-performed reverts are counted separately in the final report.
3. **One model, one prompt.** A different model or a better prompt could change the
   outcome entirely. The hypothesis is about this specific configuration, not about
   language models in general.
4. **A filtered slice.** See "Which edits count".
5. **Three days.** Short runs find large effects and miss small ones. An
   inconclusive result means "we could not tell", not "no difference exists".

## Amendments

Changes are appended here with a timestamp and whether data had already been
collected. **From the first recorded exposure onward, the body above is frozen and
changes appear only here.**

### 2026-11-26, 01:02 IST — no data collected yet

Groq's published documentation does not state free-tier rate limits, so the first
version of this document guessed at pacing. The account's own limits page was then
read, and gives `openai/gpt-oss-120b` and `openai/gpt-oss-20b` identical free-tier
quotas: 30 requests/minute, 1,000 requests/day, 8,000 tokens/minute, 200,000
tokens/day.

Three changes followed. All were made before any exposure existed, so they were
applied to the body above rather than struck through here:

1. **Intake slowed from one edit per 10 seconds to one per 3 minutes.** The original
   pacing implied roughly 4,300 model calls per day against a budget that supports
   about 490. It would have exhausted the daily token allowance in under an hour and
   then failed continuously for the rest of the run.
2. **A measured token-budget guard was added**, with a self-imposed 150,000-token
   daily ceiling, placed at intake so that exhausting Arm B's budget also stops Arm A.
   Without it, Arm A would have run on alone overnight and produced a sample ratio
   mismatch that voids the comparison.
3. **Arm B's model changed from `openai/gpt-oss-20b` to `openai/gpt-oss-120b`**,
   since the free tier grants both the same quota and a larger model makes a negative
   result harder to dismiss.

The binding limit is tokens per day, not requests per day. That distinction only
became visible after reading the account's actual limits, and it is the reason this
amendment exists.
