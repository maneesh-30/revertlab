# revertlab

**An A/B test whose answer key comes from Wikipedia, an hour late.**

Two strategies compete at one job: look at a Wikipedia edit the moment it happens and
say whether it will be reverted. One is a fixed byte-count rule. The other is a
language model. Flagsmith assigns each edit to one of them, records the exposure, and
scores the conversions. Sixty minutes later Wikipedia tells us who was right.

Built for [Toggle Wars](https://wemakedevs.org), Track 01 — *Test Something Real*.

**→ [Watch the 3-minute demo](https://www.youtube.com/watch?v=6G_lHZ1VgiA)** — the
whole experiment, from the question to why no winner could be declared.

**→ [RESULTS.md](RESULTS.md)** — the finished write-up: 722 real edits graded by an
outside source, and why the pre-registration still says no winner can be declared.

**→ [Live results](https://maneesh-30.github.io/revertlab/)** — the same data as a page.
Nothing to install, nothing to run.

---

## What we found

> **722 real Wikipedia edits, graded by Wikipedia.** Collection ran for two and a half
> days and stopped at the pre-registered time, **2026-11-28 18:00 IST**. Full write-up:
> **[RESULTS.md](RESULTS.md)**.

### The answer key is not ours

Most A/B tests score themselves: the thing being measured and the thing doing the
measuring belong to the same team. This one does not.

Every edit is graded by whether **Wikipedia** reverted it within 60 minutes. Wikipedia
cannot see which arm an edit was assigned to, does not know the experiment exists, and
would have reverted exactly the same edits if we had never run it. We cannot move the
answer key, and neither can the model.

That is checkable rather than assertable. The integrity gate runs an **A/A test on the
answer key itself** — if the two arms' underlying revert rates ever diverged, the
grading would be contaminated and nothing else here would mean anything. They agree:
**17.2% against 19.4%, p = 0.464**.

### What the log contains

| | exposures | flagged | `caught_revert` · primary | `false_alarm` · guardrail | precision | recall |
|---|---|---|---|---|---|---|
| **byte-count rule** | 348 | 20 (5.7%) | **4** | **16** | 20.0% | 6.7% |
| **language model** | 374 | 228 (61.0%) | **51** | **177** | 22.4% | 70.8% |

The model found twelve times as many reverts — and was barely more precise doing it:
**22.4% against 20.0%**. Of every hundred edits it flagged, **78 had not been reverted
by anyone**. Measured against a coin flagging at each arm's own rate, both score
**1.16x**.

The pre-registration called this shape before seeing it: *"an arm that flags
everything scores the same primary as a perfect arm. The guardrail is what separates
them."*

### And why that is still not a result

51 against 4 looks decisive. It is not a verdict, and saying so is the point of
having written the rule down first.

The control arm finished **one conversion short** of the floor this project fixed
before it had any data — *">= 50 identities and >= 5 conversions"* per arm,
*"otherwise underpowered, with no winner declared."* It ended on **4**.

Flagsmith declares no winner either: `winner: null`, `significant: false`,
`lift: "N/A"`, captured raw in
[`data/flagsmith-evidence.json`](data/flagsmith-evidence.json).

So the guardrail vetoed nothing — the pre-registration forbids reading the guardrail
when the primary is inconclusive. **"We could not tell" is the result.** Three days
was not enough, and a rule written before the data is what says so rather than
whoever was looking at the numbers afterwards.

### Would we pay for it anyway?

On this evidence, no. Projected onto Wikipedia's measured volume that is **+541 false
alarms a day** and **3.4 wasted reviews for every extra revert caught**. But that is
judgement, labelled as such here and in
[RESULTS.md](RESULTS.md#what-a-decision-maker-should-do-with-this) — not the
pre-registered verdict.

---

## The question this is actually about

> We added an AI step to our pipeline. Is it earning its keep over the cheap heuristic
> it replaced?

Most teams cannot answer that. Not because it is hard to run two code paths, but
because **nobody has the right answers to score against.** You can measure latency and
cost on day one; measuring whether the AI is *correct* needs ground truth you do not
have.

Wikipedia has ground truth and gives it away. Every edit either gets reverted or it
does not, the API says which, and the verdict arrives about an hour late. That delay is
the interesting part: it is exactly the shape of a real conversion funnel, where the
thing you care about happens long after the thing you measured.

So this is a working answer to "is the AI worth it?", built on a problem where the
scoreboard is public and nobody can tilt it.

## The hypothesis, committed before any data existed

**The model will catch more reverted edits than the rule, at the cost of more false
alarms.**

That is written in [PREREGISTRATION.md](PREREGISTRATION.md), along with the metrics,
the stopping time and the decision rule. It is not a README promise — it is a git
commit:

| | |
|---|---|
| Pre-registration committed | `415d5f0`, 2026-11-26 **00:52 IST** |
| First exposure recorded in Flagsmith | 2026-11-26 **13:51 IST** |
| Gap | **12 h 59 min** |

`git log 415d5f0` is the proof. The hypothesis could not have been chosen to fit the
result, because the result did not exist yet. Every later change to that document is
appended as a dated amendment, including one written *after* data existed — see
"What went wrong", below.

## Watch it run

```
npm run monitor      # then open http://127.0.0.1:4000
```

A live, read-only view: both arms side by side, the running precision and recall, and
a feed of the last 60 edits with each arm's call, the outcome, and a link to the real
diff on Wikipedia so you can check any row yourself.

The monitor imports neither the Flagsmith SDK nor the budget module, deliberately. A
viewer is not a participant — opening this page records no exposure and spends no
tokens. It needs no API keys at all.

## How Flagsmith is used

Not as a config file with an if-statement around it. Flagsmith is the experiment.

**1. Assignment.** Each Wikipedia revision becomes one Flagsmith identity, keyed by its
revision ID. `getExperimentFlag()` both buckets the identity and records the exposure.
We implement no bucketing of our own, so anyone can replay our assignments from the
revision IDs in `data/edits.jsonl`.

**2. Exposures.** Recorded by Flagsmith at assignment. The code checks
`experiment.inExperiment` rather than trusting the variant string, and treats `false`
as fatal — an un-enrolled identity is data that silently does not exist.

**3. Conversions, delayed and out of order.** The verdict arrives 60 minutes after the
exposure, by which time the SDK's "current" identity is some other edit entirely.
`trackEvent(metric, { identifier })` with an explicit identifier is what makes this
possible, and it is the single API detail the whole design rests on.

**4. Two metrics, one of them a veto.**

| | Metric | Fires when |
|---|---|---|
| Primary | `caught_revert` | the arm said suspicious **and** the edit was reverted |
| Guardrail | `false_alarm` (down) | the arm said suspicious **and** it was not |

**5. The decision.** Flagsmith's Bayesian engine decides, at 95% or above / 5% or
below win probability. We compute no statistics of our own. Between those bounds we
report **inconclusive**, and mean it.

**6. A kill switch.** `collection_enabled` is checked every tick as a plain REST read,
not through the SDK — any identity-scoped read *creates* that identity, and asking
through `identify()` would mint a junk identity every three minutes for three days.

### Why two metrics and not one

A single metric is gameable, and the two cheats are obvious:

| Degenerate strategy | Primary (`caught_revert`) | Guardrail (`false_alarm`) | Verdict |
|---|---|---|---|
| Flag **everything** | maxed — catches every revert | maxed — flags every good edit | rejected by the guardrail |
| Flag **nothing** | zero | zero | rejected by the primary |

Neither can win. That is the whole reason there are two, and it is stated in the
pre-registration rather than discovered in the results.

One honest consequence, also pre-registered: the primary is capped at the underlying
revert rate, so "flag everything" scores the *same primary* as a perfect arm. The
guardrail is the only thing separating them.

## The two arms

| Flagsmith variation | Arm | What it does |
|---|---|---|
| `control` | **rules** | Flags if net byte change is at most −500, or absolute change is at least 1000. No model call, no cost. |
| `Variant_1` | **model** | Sends the title, byte change and the extracted diff (1,200 chars max) to `openai/gpt-oss-120b` via Groq with a frozen prompt. Answers `SUSPICIOUS` or `FINE`. |

Both emit the same binary label, so they are directly comparable.

> **The variation names are a trap, and worth your attention if you build on this.**
> Measured on the live experiment, and true of every row in the log without exception:
>
> | | `flag.variant` | `flag.value` |
> |---|---|---|
> | control | `"control"` | `"rules"` |
> | treatment | `"Variant_1"` | `"model"` |
>
> The configured value **is** returned — but in `value`, not in `variant`. That is the
> whole trap: the obvious code, `flag.variant ?? flag.value`, reaches for `variant`
> *first* and gets `"Variant_1"` or `"control"`, neither of which matches an arm name.
> Both fall through to the control branch, every edit runs the rules strategy, and the
> run becomes an accidental A/A test: no error, no tokens spent, no symptom, and three
> days of data measuring nothing. See the comment in `src/flagsmith.mjs`. The code now
> recognises either spelling and **refuses to guess** at anything else.
>
> Check it yourself rather than taking our word for it: every row in
> [`data/edits.jsonl`](data/edits.jsonl) carries `flagsmithVariant` and
> `flagsmithValue` exactly as Flagsmith returned them.

## Which edits count

`en.wikipedia.org` only · namespace 0 (articles) · `type: edit` · not a bot · **editor
is an anonymous IP** · **edit summary empty**.

The last two conditions raise the revert rate enough to reach a conclusion in three
days. **This is a filtered slice, not Wikipedia as a whole, and no result here
generalises to all edits.**

Measured against the live stream: en.wikipedia produces about 366 changes/min, of
which about 5.7/min are anonymous non-bot article edits, of which about 1.3/min have
no edit summary. We admit **one edit every three minutes** — roughly 26% of our own
population — and discard the rest, by design.

## Running it yourself

Node 20+. One dependency.

```
npm install
cp .env.example .env
```

Then fill in the two blank values in `.env`.

**Pre-flight checklist.** Each of these is a way to collect three days of nothing:

- [ ] Flagsmith **server-side** key (`ser.` prefix), not the client-side one.
- [ ] Local evaluation **off** (the default). Local evaluation buckets in-process and
      records **zero exposures** — it looks exactly like working code.
- [ ] `enableEvents: true`, or `getExperimentFlag` degrades to a plain flag read and
      records nothing.
- [ ] A multivariate flag `revert_strategy` with two keyed variations at 50/50, and
      **the experiment actually started in the dashboard.** Not started means
      `inExperiment: false` on every identity.
- [ ] A boolean flag `collection_enabled`, on.
- [ ] Check which strings your variations return before trusting them. See the trap
      above.

Then:

```
npm run dry
```

```
npm start
```

```
npm run monitor
```

`npm run dry` is one pass with no writes and no exposures. `npm start` is the
collector. `npm run monitor` is the live view, in a second terminal.

> **On Flagsmith environments.** This runs in the project's **Development**
> environment. That is not laziness: experiments are configured per environment, and
> Development is the one with the experiment started and the 50/50 split live. A
> judge reproducing this should start their own experiment in whichever environment
> their server-side key belongs to, and check `inExperiment` on the first identity
> rather than assuming.

## Do not take our word for any of it

```
npm run gate
```

Six checks that try to prove this experiment is broken. They run **before** any
result is printed, and if one fails the gate prints the failures, refuses to print the
tally, and exits `1`. That ordering is the whole point: a check you run after seeing a
result you like is a check you have already stopped reading.

Standard library only — no install, no key, no network. Everything it reads is
committed to this repo.

| check | what it would catch |
|---|---|
| **assignment balance** | a lopsided split, meaning the flag is not really assigning (sample ratio mismatch) |
| **arm labels** | a silent fallback routing every edit to the control strategy — an A/A test wearing an A/B costume |
| **log vs Flagsmith, hour by hour** | our count and Flagsmith's own count disagreeing, in either direction |
| **no duplicate revisions** | one edit counted twice, which is what two collectors running at once looks like |
| **exposure accounting** | a row with no exposure behind it, which is impossible by construction and so would mean a real defect |
| **answer key independent of arm** | the two arms having been shown systematically different edits, which would make the comparison meaningless |

The last one is the one we would most like you to look at. Wikipedia cannot see which
arm we assigned, so the share of edits that actually get reverted **must** be the same
in both arms. If it is not, nothing downstream compares like with like. It is the A/A
check this design never had, run against the ground truth instead of against a
synthetic arm.

A worked example of the third check, from the run: Flagsmith and our log agree exactly
on 34 of 36 closed hours. The two hours that differ each show **one extra control
exposure on Flagsmith's side**, and that direction is the only one physically possible —
the collector records the exposure, then runs the arm, then writes the row, so dying in
between leaves an exposure with no row and never the reverse. The gate fails if the log
is ever ahead, because that would mean a row we cannot account for.

### The gate can fail, and here is the proof

```
npm run gate:test
```

Nine deliberately broken fixtures — a duplicated revision, a 90/10 split, a label the
code has never heard of, reverts correlated with the arm, a log ahead of Flagsmith —
each asserting the exit code **and** that the right check is the one that fires. A gate
nobody has tried to break is decoration.

Writing those tests caught one flaw in the gate itself: on a passing gate, a failure
while *printing* the tally exited `1`, which would have told a reader that a check had
failed when none had. Reporting is now wrapped, so the exit code reports the gate and
nothing else.

### What this gate is not

**It was written on the final day of collection, with the results already visible.** A
gate written before any data existed is stronger evidence, and at least one other entry
in this hackathon did exactly that. This one cannot claim the same, and anyone weighing
the two should weigh that difference.

What it still buys is that the checks are mechanical and public. The numbers are no
longer our word for it — and the checks that could have embarrassed us are the ones we
wrote.

## What went wrong, and how you can tell

Three defects were found and fixed during the build, and one outage hit the run.
They are documented here rather than quietly patched, because a clean-looking repo is
not evidence of a careful experiment — a legible one is.

**1. The model was blindfolded.** The diff text was built by stripping HTML from
MediaWiki's `compare` output, which renders a two-column table with unchanged context
repeated in both columns. The model was receiving mostly duplicated boilerplate and
often **never saw the actual change**. The signature was a flag rate 2.5 times the
base revert rate — an arm guessing. Caught in a pre-collection smoke test. Fixed
before any data existed; amendment 02.

**2. The arm labels.** See the trap above. Caught by measuring the live experiment
instead of trusting the SDK's obvious form. Fixed before collection; commit `48f619d`.

**3. The intake queue grew without bound** — and this one got into the data. The
poller appended every qualifying edit to a queue and each tick took the oldest, so the
backlog grew by about half an edit per minute. By the time it was caught, edits were
being assigned **104 minutes** after they were made, and **19 of 46 rows (41%)** had
been assigned *after* their 60-minute revert window had already closed. Those rows are
not predictions; they are judgements of settled edits.

The pre-registration had said, from the start, that the backlog should be *discarded*.
So this was a bug against the sealed document, not a design change — and the fix was
to make the code do what the document already said.

What was done about it:

- No row deleted, no exposure withdrawn. A pre-registration that lets you drop
  inconvenient data is worth nothing.
- Two things checked rather than assumed: **no information leaked** (the evidence comes
  from `action=compare` of a revision against its parent, which is immutable and
  carries no trace of a later revert — a stale edit looks exactly like a fresh one),
  and **neither arm was favoured** (the 19 stale rows split 9 model / 10 rules).
- Every row carries both `editedAt` and `assignedAt`, so any reader can split the log
  by intake age without trusting us to do it.
- **Results will be reported both ways:** over all edits, and over only those whose
  window was still open when they were assigned. If the two disagree, both get
  published and the disagreement is the finding.
- The age of every edit at assignment is now logged on every line and shown as a
  column on the monitor, so this class of failure cannot recur silently.

Full detail: amendment 04 in [PREREGISTRATION.md](PREREGISTRATION.md).

**4. The laptop went to sleep.** Not a defect — an outage, and the only one that was
nobody's code's fault. Collection stopped for **8 hours 48 minutes** overnight on
26–27 November when the machine slept and its Wi-Fi dropped. Nothing was lost or
half-graded: of the 240 rows that existed at that moment, every one had a resolved
outcome and all 74 owed conversions had fired. That is a consequence of the design
rather than luck — conversions carry an explicit identifier, so no grading depended
on the process being alive when the answer arrived.

The cost was about 175 edits, and something less obvious: the gap is a contiguous
block of the clock (02:40–11:29 IST), so the sample's coverage of the editing day went
lopsided. Hours 03:00–10:00 IST held **zero** edits afterwards. It hit both arms in
the same proportion, so it costs statistical power rather than validity — and you can
redraw that table yourself from `editedAt`. **The stop time was not moved to
compensate**, because a run extended after its data has been seen is not the run that
was pre-registered. Full detail: amendment 05.

## Why this transfers

Wikipedia is the test rig, not the subject. The subject is a question most teams
running an AI step cannot answer: **is it earning its keep over the cheap thing it
replaced?** Wikipedia was chosen because it is the rare case where the right answers
are free, public, and arrive on a delay — not because anyone needs a better revert
detector.

### The result has a price, and the price is the point

"The guardrail failed" is abstract. Here is the same finding in operational terms,
using the edit supply this project measured itself (0.88 qualifying edits/minute,
≈1,267/day — see [CALIBRATION.md](CALIBRATION.md)):

| per day, at measured en.wikipedia volume | byte-count rule | language model |
|---|---|---|
| edits flagged | 52 | **765** |
| real reverts caught | 6 | **217** |
| false alarms raised | 46 | **548** |
| tokens consumed | 0 | **≈610,000** |

> **Deploying the model would catch ≈211 more reverts per day and raise ≈501 more
> false alarms doing it — about 2.4 wasted investigations per additional catch.**

At 30 seconds of a reviewer's attention per false alarm that is **≈4.2 hours per day,
or ≈1,525 hours per year**, on a platform that runs on donated time.

**This table is a projection, not a measurement.** The flag rates and precisions are
observed; the daily volume is measured; the 30-second review cost is an assumption and
is marked as one. Nothing in it was collected at that scale.

### The shape of problem this fits

Standard A/B tooling assumes the outcome you care about arrives when you measure it.
Often it does not:

| domain | the decision | the truth arrives |
|---|---|---|
| payments | flag a transaction | chargeback, ~60 days |
| moderation | remove a post | appeal, ~a week |
| support | route a ticket | resolution, days |
| sales | score a lead | deal closes, a quarter |
| clinical triage | escalate a patient | outcome, days |
| **this project** | **flag an edit** | **revert, 60 minutes** |

Sixty minutes was chosen because it is long enough to be genuinely delayed and short
enough to iterate on in a weekend. Everything built around it assumes the delay is
real: conversions are keyed by identifier rather than by the currently-identified
user, so an answer arriving later still lands on the right subject. That is why an
8 h 48 m outage mid-run cost sample size and nothing else — every row that existed was
still graded correctly afterwards (amendment 05).

### What you would swap to reuse it

Four things change. Everything else is the method:

| swap | here | yours |
|---|---|---|
| the oracle | Wikipedia's revert API | your chargeback feed, appeal queue, resolution log |
| the two arms | byte-count rule vs LLM | your heuristic vs your model |
| the window | 60 minutes | however late your truth arrives |
| the population | anon, ns0, no summary | whatever slice you are deciding about |

What ports unchanged is the part that makes the answer trustworthy: a hypothesis
committed to git before any data exists, a primary metric paired with a guardrail that
can veto it, conversions that survive arriving late and out of order, an oracle nobody
on the team controls, and amendments that are appended rather than edited.

Every number this project publishes is counted from `data/edits.jsonl` by
`src/analysis.mjs`. Clone the repository and recount them.

## Limitations

Stated in advance, in the pre-registration, so they cannot be presented later as
discoveries.

1. **Reverted is not the same as vandalism.** Good-faith mistakes and content disputes
   get reverted too. We predict "will this be reverted" and claim nothing more. The
   oracle is noisy.
2. **Bots revert within seconds.** For blatant cases we may be re-deriving an existing
   bot's rules. Bot-performed and human-performed reverts are counted separately.
3. **One model, one prompt.** The hypothesis is about this configuration, not about
   language models in general.
4. **A filtered slice.** See "Which edits count".
5. **Three days.** Short runs find large effects and miss small ones. Inconclusive
   means "we could not tell", not "no difference exists".

## Repo map

| | |
|---|---|
| [PREREGISTRATION.md](PREREGISTRATION.md) | The sealed design, plus every dated amendment. Read this first. |
| [CALIBRATION.md](CALIBRATION.md) | Measurements taken before collection: supply rate, revert rate, power, window length. |
| `src/collect.mjs` | The loop: poll, admit one, assign, run the arm, log. |
| `src/flagsmith.mjs` | Assignment, exposures, delayed conversions, kill switch. |
| `src/reconcile.mjs` | Asks Wikipedia the answer 60 minutes later and fires conversions. |
| `src/strategies.mjs` | Both arms. The rule and the frozen prompt. |
| `src/wikidiff.mjs` | Diff extraction — the thing that was wrong in defect 1. |
| `src/monitor.mjs`, `monitor/` | The live view. Read-only, keyless. |
| `src/budget.mjs` | Measured token accounting and the daily halt. |
| `data/edits.jsonl` | Every row, one JSON object per line. The raw evidence. |
| `calibration/integrity-gate.mjs` | The six checks. Runs before any result is printed. `npm run gate` |
| `calibration/integrity-gate.test.mjs` | Nine broken fixtures proving the gate fails when it should. `npm run gate:test` |
| `calibration/flagsmith-evidence.mjs` | Pulls Flagsmith's own exposure and result figures. Needs the API token. |

The read-only half of this repo — the monitor, the tally, the calibration scripts that
need no keys — runs with **no `.env` at all**. Clone it and look.

## Status

**Collection complete.** Stopped at the pre-registered time, **2026-11-28 18:00 IST**,
with **722 rows** — fixed in advance so it could not be stopped the moment the numbers
looked pleasing, and deliberately *not* extended when a 3 h 42 m outage cost about 74
edits.

All six integrity-gate checks pass on the published rows (`npm run gate`).

- **[RESULTS.md](RESULTS.md)** — the full write-up, including why no winner is declared.
- **[Live results page](https://maneesh-30.github.io/revertlab/)** — regenerated with
  `npm run publish`; no server, no client-side JavaScript.
- **[`data/edits.jsonl`](data/edits.jsonl)** — every row, raw, including the ones that
  make the result worse.
- **[`data/flagsmith-evidence.json`](data/flagsmith-evidence.json)** — Flagsmith's own
  API responses, committed because the dashboard is not public.
