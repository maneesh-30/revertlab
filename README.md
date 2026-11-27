# revertlab

**An A/B test whose answer key comes from Wikipedia, an hour late.**

Two strategies compete at one job: look at a Wikipedia edit the moment it happens and
say whether it will be reverted. One is a fixed byte-count rule. The other is a
language model. Flagsmith assigns each edit to one of them, records the exposure, and
scores the conversions. Sixty minutes later Wikipedia tells us who was right.

Built for [Toggle Wars](https://wemakedevs.org), Track 01 — *Test Something Real*.

**→ [Live results](https://maneesh-30.github.io/revertlab/)** — updated as the run goes on.
Nothing to install, nothing to run.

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

The read-only half of this repo — the monitor, the tally, the calibration scripts that
need no keys — runs with **no `.env` at all**. Clone it and look.

## Status

**[Live results page](https://maneesh-30.github.io/revertlab/)** — regenerated with
`npm run publish`, no server and no client-side JavaScript.

Collection runs until **2026-11-28 18:00 IST**, fixed in advance so it cannot be
stopped the moment the numbers look pleasing. Final figures, Flagsmith's own raw API
response as committed evidence, and the both-ways analysis will land in `RESULTS.md`.

Provisional, at **130 edits, 2026-11-26 20:24 IST** — both arms past Flagsmith's
50-identity reporting floor, decisive of nothing yet:

| | exposures | flags | precision | recall |
|---|---|---|---|---|
| rules | 64 | 3 | 33% | 8% |
| model | 66 | 41 | 24% | 80% |

Base revert rate 20.6%. Model failures 1 of 66 (1.5%), against a pre-registered 5%
void threshold.
