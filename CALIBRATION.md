# Calibration

Everything in [PREREGISTRATION.md](PREREGISTRATION.md) was a design decision before
it was a measured one. Before collecting a single exposure, each of those decisions
was checked against real Wikipedia data to see whether it held up.

**All four held. No amendment to the pre-registration was needed.**

Measured **2026-11-26, between 06:00 and 11:45 UTC**, on live English Wikipedia.
Nothing here is simulated. Re-run any of it yourself:

```
node calibration/supply.mjs    # how fast qualifying edits arrive
node calibration/power.mjs     # revert rate, and whether conversions can accrue
node calibration/window.mjs    # how long reverts take, and who performs them
node calibration/probe.mjs     # one real edit end to end (needs GROQ_API_KEY)
```

---

## 1. Is there enough traffic for one edit every 3 minutes?

`supply.mjs`, 70-minute window:

| | |
|---|---|
| anonymous non-bot article edits | 500 (7.1/min) |
| of those, no edit summary | 62 (**12%**) |
| qualifying arrival rate | **0.88/min** — one every 1.1 min |
| intake we need | 0.33/min |
| **headroom** | **2.6x** |

The filter is narrow — only 12% of anonymous article edits leave no summary — but
supply still exceeds intake by a wide margin. Projected: ~480 edits/day, ~552 per arm
by the Saturday stop, about eleven times the 50-exposure floor.

**Decision: 3-minute pacing stands.**

## 2. Will conversions actually accrue?

`power.mjs`, 286 qualifying edits aged 2-6 hours:

| | |
|---|---|
| reverted | 85/286 = **29.7%** |

That is roughly six times the revert rate of Wikipedia edits in general. The
population filter is doing real work, and the class-imbalance problem the
pre-registration worried about is far milder than feared.

The `rules` arm, scored on that same real data:

| | |
|---|---|
| flags | 18/286 = **6.3%** |
| of flagged, reverted (precision) | 8/18 = **44%** |
| of unflagged, reverted | 77/268 = 29% |
| share of all reverts caught (recall) | **9%** |
| projected primary conversions per arm | **~15** |

44% precision against a 29.7% base rate means the rule carries genuine signal — it
is a fair control, not a strawman. It also misses 91% of reverts, which is precisely
the gap the model arm is hypothesised to close.

**Decision: thresholds stand.** ~15 projected conversions clears the floor of 5
roughly threefold.

### The degenerate strategy, measured

Loosening the rule until it flags everything:

| thresholds | flags | precision | conversions/arm |
|---|---|---|---|
| `<= -500` or `>= 1000` (pre-registered) | 6% | **44%** | 15 |
| `<= -200` or `>= 500` | 12% | 36% | 23 |
| `<= -100` or `>= 300` | 17% | 32% | 31 |
| `<= -50` or `>= 150` | 26% | 27% | 39 |
| `<= -1` or `>= 1` (flag everything) | 93% | **30%** | **154** |

An arm that flags everything scores **ten times** the primary conversions of the
pre-registered rule, at exactly the base-rate precision of 30% — it has learned
nothing. This is the failure mode the guardrail metric exists to catch, and it is
why the primary metric alone could not decide this experiment. Confirmed on real
data rather than argued from theory.

It is also why the thresholds were left alone. Widening them would raise conversion
counts while *lowering* precision — making the control weaker and flattering the
model arm. Tuning a control to lose is not a tradeoff worth making for narrower
credible intervals.

## 3. Is 60 minutes the right revert window?

`window.mjs`, 57 reverted edits aged 6-12 hours, tracing the reverting revision:

| | |
|---|---|
| median time to revert | **2.6 min** |
| 75th percentile | 11.4 min |
| 90th percentile | 48.2 min |

| caught within | share of reverts |
|---|---|
| 1 min | 37% |
| 5 min | 58% |
| 15 min | 82% |
| 30 min | 89% |
| **60 min** | **91%** |
| 120 min | 95% |
| 360 min | 100% |

A 60-minute cutoff captures 91% of reverts and costs almost nothing: the effective
revert rate for the metric is 29.3%, against 32.1% ever-reverted.

**Decision: 60 minutes stands.** The pre-registration called this cutoff "arbitrary
but fixed". It turns out to be near the knee of the curve — which was luck, now
replaced by evidence.

## 4. Are we just re-deriving a bot's rules?

Pre-registered limitation 2 worried that anti-vandalism bots revert within seconds,
so the experiment might be learning ClueBot's rules rather than anything new.

| reverted by | share |
|---|---|
| bots | 7 (**12%**) |
| humans | 50 (**88%**) |

The concern is largely unfounded. 88% of reverts in this population are performed by
human editors, so the ground truth is overwhelmingly human editorial judgement. The
limitation stays in the pre-registration, and bot-performed and human-performed
reverts will still be reported separately — but the headline is that this predicts
what people do, not what a bot does.

## 5. Does the Groq leg work, and what does a call really cost?

`probe.mjs`, one real edit — revid `1387978169`, article *Obokano*, +187 bytes:

| | |
|---|---|
| model | `openai/gpt-oss-120b` |
| HTTP | 200 in 1,477 ms |
| prompt tokens | 355 |
| completion tokens | 119 (includes 542 chars of reasoning, billed as output) |
| **total per call** | **474** |

Against the free-tier allowance of 200,000 tokens/day and the self-imposed 150,000
ceiling: 240 calls/day is **113,760 tokens**, comfortably inside both. The
pre-registration estimated ~400 tokens per call; the measurement is 1.2x that, and
still safe.

**Decision: budget and ceiling stand.**

### A first sign the arms will diverge

On that one edit the two arms disagreed — `rules` said FINE, `model` said SUSPICIOUS.
Worth noting because an experiment whose arms always agree cannot find anything. One
edit proves nothing statistically, but it is evidence the comparison is live.

---

## Caveat

These figures come from a single weekday-morning window on 2026-11-26. Weekend
traffic patterns, vandalism rates and editor activity may differ from what the run
actually encounters. The measurements justify the design choices; they are not
predictions of the result.
