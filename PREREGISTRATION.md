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
| `model` | Sends the edit's title, byte change, and the extracted change (added and removed lines, labelled -- see `src/wikidiff.mjs`, capped at 1,200 characters) to `openai/gpt-oss-120b` via Groq with a fixed prompt, which answers `SUSPICIOUS` or `FINE`. The prompt is frozen in `src/strategies/model.js` and will not be edited during the run. |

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

### 2026-11-26, 12:40 IST — no data collected yet

A 25-edit smoke test of the `model` arm, run before collection to check that the
arm worked mechanically, exposed a defect in how evidence reached the model.

**What was wrong.** The diff text was produced by stripping all HTML tags from
MediaWiki's `compare` output. MediaWiki renders a diff as a two-column table with
unchanged context repeated in both columns, so stripping tags yielded mostly
duplicated unchanged prose with no marker of which side was which. Mean payload was
~1,800 characters of that, and on larger edits up to 7,500. Truncated to the
pre-registered 1,000-character cap, the model frequently **never saw the change at
all** — on one measured −679 byte edit it received only template boilerplate.

**How it showed up.** The smoke test reported the model flagging **76%** of edits
against a measured base revert rate of 29.7%, and the two arms agreeing on only 28%
of cases. A flag rate 2.5x the base rate is the signature of an arm guessing.

**The fix.** `src/wikidiff.mjs` now extracts only the lines that changed, labelled
`ADDED` and `REMOVED`, instead of stripping tags. On the same sample this cut the
payload by 78% (mean 1,820 to 402 characters) while leaving 0 of 25 diffs without
extractable evidence. Re-running the smoke test on the fixed pipeline:

| | before | after |
|---|---|---|
| model flag rate | 76% | 44% |
| arms agreed | 28% | 60% |
| median evidence sent | ~1,000 chars (mostly context) | 214 chars (the change) |
| capped by the cap | 64% | 28% |
| mean tokens per call | 480 | 422 |

Two things changed in the body above as a result:

1. The `model` arm is described as receiving **the extracted change** rather than
   stripped diff text.
2. The diff cap moved from **1,000 to 1,200 characters**. Payloads shrank so much
   that a slightly larger cap costs less than the old one did.

**The prompt itself was not touched**, and is not being tuned. This was a fix to the
evidence pipeline, decided on the output distribution alone: at no point was the
model's output compared against `mw-reverted`, because that comparison is the
experiment. One structural fix was made and measurement stopped there. The 44% flag
rate is what the run proceeds with, whether or not it turns out to be favourable.

The 76% figure is recorded here rather than quietly replaced, because a reader
deserves to know the first attempt was broken and how it was caught.

**Budget.** At a measured mean of 422 tokens, 240 calls per day is ~101,000 tokens,
inside both the 150,000 self-imposed ceiling and the 200,000 hard limit. The largest
single call observed was 905 tokens; 240 such calls would exceed the hard limit, but
the budget guard reads actual usage from each response rather than an estimate and
halts at 150,000, so that path is unreachable. This is the reason the guard was
specified as measured rather than estimated.

### 2026-11-26, 13:46 IST — experiment created, still no data collected

The experiment "Rules vs model for revert prediction" was created and started in
Flagsmith at 13:40 IST on 26 November, with zero exposures recorded at that point.
Configuration as launched: no audience segment, **100% of eligible identities**
entering the experiment, and a **Control 50% / Variant_1 50%** split. Control carries
the value `rules`; Variant_1 carries the value `model`.

Three things became known at launch that the body above did not anticipate.

**1. Flagsmith attaches one metric to an experiment, not two.** `caught_revert` is the
experiment's primary metric and appears on its results page; `false_alarm` exists as a
metric with direction *lower is better*, but is not displayed there.

The guardrail is therefore **computed from the committed edit log** and reported
alongside the Flagsmith result. `false_alarm` events are still sent for every flagged
edit that was not reverted, so the metric is populated in the warehouse either way.

This does not change the decision rule. The primary metric is still decided by
Flagsmith's Bayesian engine, exactly as stated above; the guardrail remains a veto on
shipping, now counted from the log rather than read off a dashboard. The log is
committed to the repository, so the guardrail figure can be recomputed independently
by anyone who doubts it — arguably a stronger position than a number only we can see.

**2. The arms are labelled `Control` and `Variant_1` in Flagsmith's results table**,
while this document and the code call them `rules` and `model`. The labels are
cosmetic; the values the SDK returns are what the code reads. The variation name was
deliberately **not** edited, because the experiment was already running and altering a
flag mid-experiment is exactly the kind of change this document exists to prevent.
Reports and the demo will show the flag's value mapping alongside the results table so
the correspondence is visible.

Because it is not documented whether the SDK's `variant` field carries the label or
the value, the collector accepts either spelling and **halts on anything else** rather
than defaulting. An unrecognised label silently falling through to the control branch
would make both arms run the same strategy — an accidental A/A test producing no
error, no cost, and a meaningless result. Every row of the log records the raw label
Flagsmith returned, so assignments can be audited rather than trusted.

**3. Flagsmith states that "bucketing is deterministic on the SDK identifier; the same
identity always lands in the same variation."** This is the platform confirming the
reproducibility claim made above: assignment is a pure function of the revision ID, so
any reader holding the edit log can re-derive which arm each edit should have received
and verify that assignments were not made by hand.

### 2026-11-26, 16:06 IST — deviation found in running code, 46 edits already collected

This is the first amendment written after data existed, and it does not change the
design. It records a **defect in the implementation that contradicted the body of this
document**, how long it ran, what it affected, and what was done about it. The
correction brings the code back to what was pre-registered; it does not move the
goalposts.

**What this document says** (Assignment and pacing, above):

> Intake: one edit every 3 minutes. The first qualifying edit observed after each
> three-minute tick is admitted; **every other edit in that window is discarded without
> being assigned.**

**What the code did.** The poller appended every unseen qualifying edit to a queue and
the tick removed the oldest. Nothing was ever discarded. Qualifying edits arrive at
roughly 0.88/min against an intake of one per 3 minutes, so the backlog grew by about
half an edit per minute, and the age of the edit at the front of the queue grew with
it.

**Measured effect**, over the whole run to this point (46 edits, 13:51–16:04 IST):

| | |
|---|---|
| age of the edit when assigned, min / mean / max | 15.7 / 52.7 / **104.7 min** |
| assigned **after** their 60-minute revert window had already closed | **19 of 46 (41%)** |
| arm split of those 19 stale edits | 9 model / 10 rules |

**Why it matters.** Past 60 minutes the revert window has closed before the edit is
even assigned. The arm is then no longer predicting whether an edit *will* be
reverted; it is judging one that has already settled. That is a different question
from the one registered above, and it was being asked of 41% of the sample.

**What it does not affect.** Two things were checked rather than assumed:

1. **No information leaked to either arm.** The evidence shown to an arm comes from
   `action=compare` between the revision and its parent, which is immutable and
   contains no trace of any later revert. A stale edit looks exactly like a fresh one.
   The model was not told the answer.
2. **Neither arm was favoured.** Assignment is Flagsmith's, keyed on the revision ID,
   and is independent of how long an edit sat in the queue. The 19 stale edits split
   9/10 across the arms. The comparison between arms is unaffected.

So the data collected so far is real and internally valid. What it is *evidence for*
is narrower than intended.

**The correction.** The tick now empties the queue after taking from it, as this
document always said it should, and refuses outright to admit an edit already older
than the revert window. Age is logged on every line and shown on the monitor, so the
failure cannot recur silently. One residual case is accepted and disclosed: the first
tick after any restart draws from the startup backfill and may admit an edit up to
about 17 minutes old, well inside the window.

**How this is reported.** No row is deleted and no exposure is withdrawn — a
pre-registration that lets us drop inconvenient data is worth nothing. Every row
carries both `editedAt` and `assignedAt`, so any reader can split the log by intake
age without trusting us to do it. **Results will be reported both ways: over all
edits, and over the edits whose window was still open when they were assigned.** If
the two disagree, both get published and the disagreement is the finding.

For the record, the provisional position at the time of this amendment — well below
the 50-exposure reporting floor, so decisive of nothing:

| | exposures | precision | recall |
|---|---|---|---|
| **all 46 edits** — rules | 22 | 100% | 13% |
| **all 46 edits** — model | 24 | 17% | 50% |
| **window still open** — rules | 12 | 100% | 25% |
| **window still open** — model | 15 | 11% | 33% |

The direction is the same in both: the rules arm flags rarely and is right when it
does; the model arm flags often and is usually wrong. Nothing is concluded here. The
decision rule and the stop time stated above are unchanged.

### 2026-11-27, 11:51 IST — 244 edits already collected

**What happened.** The machine running the collector went to sleep and its Wi-Fi
dropped. Collection stopped after the edit assigned at `2026-11-26T21:10:46Z` and
resumed at `2026-11-27T05:59:02Z`: a single gap of **8 hours 48 minutes**. Two
shorter stalls preceded it — 25 minutes from `16:31:06Z` and 26 minutes from
`20:44:21Z` — as the connection began to fail. The process was not restarted by
hand. It suspended with the machine and resumed with it.

**What was not affected.** Nothing in the log was lost, truncated, or left
half-graded. Of the 240 rows that existed when collection stopped, every one had a
resolved outcome, and every conversion that was owed had been fired: 74 conversions
against 74 flagged-and-resolved rows, with `missed`
and `correctly quiet` firing nothing, as designed. That is not luck. Conversions are
sent with an explicit identifier rather than relying on an in-process identity, so
no grading depended on the collector being alive when the answer arrived. The outage
cost sample size, not integrity.

**What was affected, and it is not only volume.** Roughly 175 edits were not
collected. More importantly the missing window is a contiguous block of the clock,
02:40 to 11:29 IST, and the sample's coverage of the editing day is now visibly
uneven:

| IST hour of the edit | edits |
|---|---|
| 02:00–11:59 — 10 hours, 41.7% of the day | **9** |
| 12:00–01:59 — 14 hours, 58.3% of the day | 235 |

Hours 03:00 to 10:00 IST contain **zero** edits. Wikipedia's editing population and
its revert rate both vary by time of day, so this is a hole in the *composition* of
the sample, not only in its size. Any reader can reproduce this table from
`editedAt` in the log.

**It is not differential.** Assignment is per edit and independent of time, so the
outage removed edits from both arms in the same proportion. The comparison between
the arms is unaffected. What is reduced is power; what is skewed is how well the
sample represents a whole day of Wikipedia.

**Nothing in the body above changes.** The hypothesis, both metrics, the decision
rule, the reporting floor and the void condition are untouched.

**The stop time is not moved.** It remains 2026-11-28, 18:00 IST. Losing nine hours
is an obvious argument for running nine hours longer, and that argument is exactly
what a fixed stop time exists to refuse: a run extended after its data has been seen
is no longer the run that was pre-registered. The lost edits stay lost.

**The hole is repairable without changing anything.** Between this amendment and the
stop time there are about 30 hours, which covers 02:40–11:29 IST once more, on
28 November. If the collector runs uninterrupted the final sample will reach every
hour of the day at least once, and the table above will be a description of a
transient state rather than of the result. That depends on the machine not sleeping
again. If it does, the under-coverage above is what gets reported, and this
paragraph is the record of what was supposed to happen.

---

### 2026-11-27, 18:35 IST — 356 edits collected

Two unrelated things, both recorded because both touched the run.

#### 1. Network calls had no timeout. They do now.

Three of the four outbound HTTP calls in the collector were plain `fetch` with no
`signal`:

| call | purpose | timeout before |
|---|---|---|
| `src/wikipedia.mjs` | the edit feed and the revert check | none |
| `src/strategies.mjs` | Groq, i.e. the model arm's verdict | none |
| `src/flagsmith.mjs` | the kill-switch read | none |
| `src/notify.mjs` | phone alerts | 10s |

Node's `fetch` has no default timeout. When the laptop's Wi-Fi drops mid-request the
TCP connection is left half-open and the `await` does not settle until Windows gives
up on the socket. Measured in this run, that takes **14 to 23 minutes** — five to
eight lost ticks per drop. The gaps are in the log and anyone can list them from
`assignedAt`: 14.2 min, 21.1 min, 22.7 min, and 18.2 min ending 12:58:51Z.

All three now carry `AbortSignal.timeout(NET_TIMEOUT_MS)` with `NET_TIMEOUT_MS`
= 30 seconds, defined once in `src/config.mjs`. Thirty seconds is far longer than
any of these calls needs and far shorter than the three-minute tick, so a dropped
connection costs **one** tick instead of six, and the next tick opens a fresh socket.

**What this changes in the data.** Nothing about assignment, verdicts, metrics or
the decision rule. One second-order effect is worth stating: a Groq call that is
cut off at 30 seconds throws, and `modelArm` records a thrown call as an error row
rather than inventing a verdict. So timeouts can raise the model arm's recorded
error count. That was already true before this change — a hung call threw too, just
twenty minutes later — so this shortens an existing behaviour rather than
introducing one. The void condition (either arm above 5% errors) is unchanged and
still applies; the model arm stands at 1 error in 182 calls, or 0.5%.

#### 2. A second collector ran for 94 seconds by mistake.

While verifying that the patched modules still import cleanly, the check was written
as `import('./src/collect.mjs')`. Importing that module *starts* it. For 94 seconds
two collectors were running against the same log.

What it did, in full: it admitted **two** edits, both to the model arm —
rev `1388290766` (SUSPICIOUS, 817 tokens) at 13:00:17.798Z and rev `1388293058`
(FINE, 284 tokens) at 13:01:51.329Z — and it ran one reconcile pass that resolved 8
rows and fired 6 conversions. It was stopped as soon as it was noticed.

**The log is intact.** 356 lines, 356 parse cleanly, zero duplicate `revid`s. The
reconcile pass is idempotent and read-only against Wikipedia; conversions are keyed
by identifier, so a conversion fired twice is the same conversion.

**The two rows are kept, not deleted.** They are real edits, really assigned by
Flagsmith, really judged by the model arm, with real token cost. Deleting observed
data to tidy a protocol breach is the worse of the two faults. What is irregular is
only the admission *rate*: two edits in 94 seconds instead of one every three
minutes, both landing in the model arm, moving the split from 51.0/49.0 to
51.1/48.9. Intake rate is a design parameter, not a measurement, and assignment
remained Flagsmith's.

Anyone who wants the run without them can filter two revids. The numbers in this
repository include them.

**Nothing in the body above changes**, and the stop time remains 2026-11-28,
18:00 IST.

---

### 2026-11-27, 23:45 IST — 445 edits collected

The Flagsmith experiment was in the wrong environment for the whole run. Found by
finally reading the Management API, which is what the API token was obtained for.

#### What was wrong

The project has two environments. The collector's server-side key belongs to
**Production**. The experiment object — "Rules vs model for revert prediction",
status `running` since 2026-11-26T08:10:12Z — was created in **Development**.

| | Development | Production |
|---|---|---|
| experiment object | yes, running | **none** |
| variation allocation | **0%** | 50% |
| exposures received | **zero** | all 445 |

Development allocates 0% to the variation, so it would have served 100% control and
enrolled nobody. Production, where every exposure actually went, had no experiment
attached to aggregate them. Flagsmith's results endpoint returns, for both:

```json
{"variants": [], "statistics": {"winner": null, "p_value": 1,
 "recommendation": "No experiment data found"}}
```

The Development experiment also had only the **primary** metric attached. The
guardrail, `false_alarm`, was never bound to it. So even in the right environment,
Flagsmith would have scored only the metric the model wins and never the one that
vetoes it.

**Two sentences on the published page were therefore false** — "The winner is decided
by Flagsmith's Bayesian engine" and "Flagsmith's Bayesian engine calls the experiment
at 95%". Both are corrected in this commit. They were written as a description of the
intended design and never checked against the service.

#### What is unaffected

Assignment itself. Every one of the 445 rows carries the variant and value Flagsmith
returned, the split is 50.3/49.7 against a configured 50/50, and `inExperiment` gated
every admission. Flagsmith did the randomisation; what it did not do is the analysis.
Every figure published by this project is counted from `data/edits.jsonl` by
`src/analysis.mjs` and is reproducible by anyone holding the log.

#### What was changed, and the damage it did

A Production experiment was created at 2026-11-27T18:08:20Z (id 1476) with **both**
metrics bound — `caught_revert` (occurrence, up) and `false_alarm` (occurrence, down).

Creating it **reset the variation allocation to 0%**, despite the create payload
specifying 50%. For roughly 90 seconds Production would have served 100% control. The
allocation was restored to 50% through the v2 environment-feature-version endpoint and
verified. **No rows were lost**: the collector's SDK was still serving a cached
environment document, and the rows admitted during the window
(18:09:31Z onward) continued to assign to both arms. The trailing run after the
incident was 1.

This is disclosed rather than discovered later: a configuration write against a live
experiment, made deliberately, that briefly broke the thing it was meant to measure.
The baseline was recorded before the write, which is the only reason the restore was
exact.

#### What this means for the result

Experiment 1476 starts from empty. Flagsmith does not appear to backfill events
recorded before an experiment existed, so any verdict it produces covers only the
tail of the run — roughly the final 18 hours of a 54-hour collection, measured
differently from the whole. **It will not be used as the headline.** If it produces a
figure it will be reported as a partial, late-started measurement, labelled as such,
next to the full-run numbers counted from the log.

**Nothing in the body above changes.** The hypothesis, both metrics, the decision rule,
the reporting floor, the void condition and the stop time are untouched. The stop time
remains 2026-11-28, 18:00 IST.

---

### 2026-11-28, 00:35 IST — 459 edits collected

**Amendment 07 reached the wrong conclusion. This corrects it.**

Amendment 07 stated that the experiment object was created in the Development
environment, that it never saw a single exposure, and that Flagsmith's engine had no
verdict for this run and would not get one. **All three claims are false.** The
Development experiment (568) has been recording this run correctly since
2026-11-26T08:00Z.

#### What Flagsmith actually holds

Pulled from the Management API, snapshot `as_of 2026-11-27T18:54:34Z`, 28 hourly
buckets spanning 2026-11-26 08:00Z to 2026-11-27 18:00Z:

| | Flagsmith's own figures | counted from `data/edits.jsonl` |
|---|---|---|
| control / `rules` exposures | 223 | 221 |
| `Variant_1` / `model` exposures | 237 | 238 |
| control occurrence, `caught_revert` | **0.4%** | **0.5%** |
| variant occurrence, `caught_revert` | **16.0%** | **16.0%** |
| split | 48% / 52% | 48.1% / 51.9% |

The small differences are the snapshot being minutes older than the log. **Flagsmith's
independently computed occurrence rates reproduce the log-derived numbers.** Its
enrollment chart also shows the 27 Nov 00:00–05:00 hole, which is the laptop sleeping,
recorded here as amendment 05 before this dashboard was ever read.

#### How the error was made

Three mistakes, compounding:

1. **Misread the allocation.** Development's base feature state shows 0% allocation to
   the variation and Production's shows 50%, so the collector was assumed to be on
   Production. Wrong: while an experiment is running, the experiment's own rollout
   configuration governs, and 568's rollout is control 50% / Variant_1 50%.

2. **Misread `"No experiment data found"`.** That is the `/results/` endpoint saying
   there is not yet enough data for a *significance verdict*, which is what the
   dashboard means by "Collecting data". It was read as "no data exists".

3. **The decisive one.** The `/exposures/` endpoint returns `null` until a snapshot is
   requested through `/exposures/refresh/`. Experiment 568 was queried *before* that
   mechanism was understood, returned `null`, and the matter was treated as settled.
   The refresh mechanism was then discovered and used repeatedly against the
   Production experiment — and never pointed back at 568. The snapshot that disproved
   amendment 07 was produced by the Flagsmith UI requesting a refresh when the
   dashboard was opened by hand.

A conclusion was published without re-testing it with a tool acquired after the
conclusion was formed.

#### What amendment 07 got right, and still stands

- Production experiment **1476** was created at 2026-11-27T18:08:20Z, with metrics
  **1544** and **1545**. It was unnecessary — Production carries no traffic — and it
  exists because of the error above.
- Creating it **reset the Production variation allocation to 0%** for roughly 90
  seconds. Restored and verified. It is now clear that this could not have affected
  collection at all, since the collector is not on Production. Amendment 07 credited a
  cached SDK document for the absence of damage; the real reason is that the broken
  environment was not the one in use.
- The collector was restarted at 2026-11-28T00:13:34Z to refresh its environment
  document. Also unnecessary. Cost: about four minutes of intake.
- **Experiment 568 has only the primary metric bound.** `caught_revert` is attached;
  `false_alarm` is not. This remains true and matters: Flagsmith confirms the model
  wins the primary metric, and the guardrail veto is this project's own analysis,
  computed from the log. No Flagsmith output is evidence for the guardrail.

#### What changes on the published page

Amendment 07 caused two sentences to be written asserting that Flagsmith had no
verdict for this run. Those are corrected in the same commit as this amendment, and
Flagsmith's own figures are published alongside the log-derived ones so the two can be
compared directly.

**Nothing in the body above changes.** The hypothesis, both metrics, the decision rule,
the reporting floor, the void condition and the stop time are untouched. The stop time
remains 2026-11-28, 18:00 IST.

**Amendment 07 is left in place, uncorrected in situ.** It is wrong and it is public,
and removing it would make this log worthless as evidence — a reader could no longer
distinguish a project that made no mistakes from one that deleted them. It stands as
written, with this amendment immediately after it.

---

### 2026-11-28, 01:05 IST — 465 edits collected · cleanup note

The Production objects created under the mistaken conclusion of amendment 07 have been
removed. Recorded here because they were writes against the live Flagsmith account,
and because amendment 07 names them.

| object | action | result |
|---|---|---|
| experiment **1476**, Production | paused, then deleted | `200`, then `204` |
| metric **1544** "Caught a revert", Production | deleted | `204` |
| metric **1545** "False alarm", Production | deleted | `204` |

Flagsmith refuses to delete a running experiment (`400`) or a metric bound to one
(`409`), so the experiment was paused first. **`pause` was used rather than
`complete`**, because completing an experiment can apply a rollout decision and ship a
variant, which is not something to trigger casually against a live environment even
one carrying no traffic.

State afterwards, verified by reading it back:

- Production: no experiments, no metrics, variation allocation 50%, flag enabled
- Development: experiment 568 running, variation allocation 0% at the feature state
  while the experiment's own 50/50 rollout governs, flag enabled

Neither allocation changed during the deletion. **Nothing in Development was touched at
any point** — the environment the collector actually uses has not been modified since
before this run began, and experiment 568 continued recording throughout
(465 enrolments at 19:08Z, matching the log).

The Production allocation remains at 50% rather than being returned to whatever it was
before 2026-11-27T18:08:20Z, because the value before that write was also 50%. The
environment is back to its prior state.

**Nothing in the body above changes.** The stop time remains 2026-11-28, 18:00 IST.

---

### 2026-11-28, 08:05 IST — 531 edits collected

**Amendment 10 — a second sleep gap, 3 hours 42 minutes, and a collector that did not
come back.**

Collection stopped at **2026-11-27T22:34:40Z** (04:04 IST) and did not resume. The
cause is in the Windows event log, not in this code:

| time (IST) | Kernel-Power event |
|---|---|
| 04:04:40 | last edit admitted (rev 1388374310) |
| 04:06:46 | **the system is entering Modern Standby** |
| 04:06:53 | connectivity in standby: Disconnected — *Adaptive Connected Standby* |
| 04:27:46 | connectivity in standby: Disconnected — *Policy Setting* |
| 07:46:48 | the system is exiting Modern Standby |

This is the same failure as amendment 06's nine-hour gap, with one difference that
matters: `standby-timeout-ac` and `standby-timeout-dc` were **both already 0** when it
happened, having been set after that first gap. Zero timeouts prevent *idle* sleep.
They do not prevent sleep from a closed lid, and on this machine the lid-close action
is not exposed in the active power scheme, so it could not be read back or changed
without unhiding the setting. The machine was on AC at 87% throughout.

The second half is a slow resume, and the first account written here of it was wrong.
What actually happened, from the event log and the process table:

| time (IST) | |
|---|---|
| 07:46:48 | the system exits Modern Standby |
| ~07:50 | every gate checked from a *separate* process: kill switch `true`, budget `0/150000`, 32 qualifying edits from the Wikipedia API in 698 ms |
| 07:52:49 | **the original collector admits an edit** — rev 1388410182, model arm — roughly six minutes after wake |
| by 07:53:57 | that process (PID 17868, started 00:13:34) is **gone**; `Stop-Process` reports no such id. It exited on its own and why is not established |
| 07:53:57 | a fresh collector starts, PID 24248, queues 27 qualifying edits, and `reconcile` resolves 19 of the backlog (3 reverted) and fires 8 conversions |

So the process was not permanently wedged, as this amendment first recorded. Its timer
loop came back about six minutes behind the wake and produced one row before the
process ended. The restart was precautionary, and the old process had already exited
before the command ran. **Nothing was killed and no second collector existed at any
point** — verified against the process table and by **zero duplicate revision ids
across all 533 rows**.

The `AbortSignal.timeout` ceilings added in amendment 06 bound any single request.
Nothing bounds a timer loop that stops being scheduled across a three-and-a-half-hour
standby, and nothing in the collector noticed that intake had stopped. **That is the
real defect and it is not fixed.** With ten hours left on the clock, editing running
collection code to add a watchdog is a worse risk than watching it by hand.

Effect on the data, stated plainly:

- **No rows were lost or corrupted.** 531 rows before the gap, 531 after. The
  `reconcile` pass grades by revision id against Wikipedia on its own schedule, so the
  edits admitted before 04:04 were graded normally once the machine woke.
- **About 74 edits were never admitted** — 3 h 42 m at the observed intake of roughly
  20 per hour. They were never assigned, so no exposure exists for them in Flagsmith
  and neither arm is biased by their absence.
- The gap is **visible in the data**: `assignedAt` jumps from `22:34:40Z` to the
  restart. It is also visible in Flagsmith's own *Enrollment over time* chart, which is
  the second flat stretch on it.
- The projection at the stop falls from roughly 810 edits to roughly **730**.

The tally at the time of this amendment, unchanged in direction by the gap:

| | exposures | flagged | caught_revert | false_alarm |
|---|---|---|---|---|
| rules (control) | 251 | 13 | 2 | 10 |
| model (variant) | 280 | 171 | 47 | 117 |

**Nothing in the body above changes.** The stop time remains 2026-11-28, 18:00 IST —
it is not extended to compensate for the gap, because moving a pre-registered stop time
after seeing the data is exactly the thing pre-registration exists to prevent.

---

### 2026-11-28, 13:00 IST — 624 edits collected

**Amendment 11 — amendment 10 named the wrong cause. Modern Standby was not the
problem; being on battery was.**

Amendment 10 attributed this morning's 3 h 42 m gap to the machine entering Modern
Standby, and said the fix was to stop it sleeping (keep the lid open, set the lid-close
action to do nothing). **That diagnosis was wrong, and so was the fix.** It was
written from the standby events alone, without checking what else differed.

The counter-example arrived five hours later. Today at **12:11:42 the machine entered
Modern Standby again and stayed there until 12:41:22** — and collection did not even
flinch. Nine edits were admitted during those thirty minutes, on an exact
three-minute cadence:

```
2026-11-28T06:42:04Z rules     2026-11-28T06:54:04Z rules
2026-11-28T06:45:04Z model     2026-11-28T06:57:04Z model
2026-11-28T06:48:04Z model     2026-11-28T07:00:04Z model
2026-11-28T06:51:04Z model     2026-11-28T07:03:04Z rules
                               2026-11-28T07:06:04Z rules
```

So Modern Standby is survivable. What was different this morning is the **power
source**, and through it the Wi-Fi adapter.

| time (IST) | event |
|---|---|
| 02:53:38 | Kernel-Power **power source change** — the charger came out |
| 04:04:40 | last edit admitted |
| 04:06:46 | enters Modern Standby, **on battery** |
| 04:06:53 | **connectivity in standby: Disconnected — Adaptive Connected Standby** |
| 04:27:46 | **Disconnected again — Policy Setting** |
| 07:46:48 | **power source change** (charger back in), exits standby, connectivity **Connected** |

There were **no other connectivity-loss events all day**. The two that exist bracket
the gap exactly, and nothing was disconnected during the harmless midday standby.

The mechanism is one power-scheme setting, read back from this machine:

| Wireless Adapter Settings → Power Saving Mode | |
|---|---|
| on AC | `0x00000000` — **Maximum Performance** |
| on battery | `0x00000002` — **Medium Power Saving** |

On battery, Windows is permitted to power the Wi-Fi radio down during Modern Standby,
and at 04:06 it did. On AC it is not, which is why the midday standby cost nothing.
The battery also reads 87% at 07:55 and 100% now, which is only consistent with it
having run down overnight and been plugged back in at 07:46.

**What this changes.** Nothing about the data: the gap is the same gap, the ~74
un-admitted edits are the same edits, and no row is affected. What changes is the
cause, the fix, and one claim that should not stand uncorrected — amendment 10 said
"zero timeouts prevent idle sleep, not lid-close sleep", which pointed at a lid that
was never shown to be involved. The lid was a guess dressed as a finding.

The actual fix, applied now, is to stop treating the two power sources differently:

```
powercfg /setdcvalueindex SCHEME_CURRENT 19cbb8fa-5279-450e-9fac-8a3d5fedd0c1 12bbebe6-58d6-4636-95bb-3217ef867c1a 0
powercfg /setactive SCHEME_CURRENT
```

**Amendment 10 is left in place, uncorrected in situ**, for the same reason amendment
07 is. It was published, it was wrong, and deleting it would make this log a record of
what we happened to get right rather than a record of the run. The pattern it belongs
to is worth naming: both wrong amendments were written from the first evidence that
fit, before looking for evidence that would not.

**Nothing in the body above changes.** The stop time remains 2026-11-28, 18:00 IST.
