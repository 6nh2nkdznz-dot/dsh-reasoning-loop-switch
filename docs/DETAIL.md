# Implementation notes

## Why the breaker sits on the stream

`agent/pre-step` only injects at a **step boundary**. By then the current model call is already running, so a soft reminder arrives after the loop has burned thousands of tokens.

The only place that can stop *this* attempt is the stream itself. The plugin wraps the upstream stream at `llm/stream`:

```
agent-loop.step()
  └─ while (true)                       ← every retry rebuilds the request
       ├─ llm.stream(request)           ← waterfall 'llm/stream' hooks here
       │    └─ guard(): accumulate reasoning-delta → detect loops
       │         └─ hit → yield finish{kind:'error'} → return
       ├─ live.finish === 'error'
       ├─ dispatch 'agent/request-error' → {kind:'retry'}
       └─ continue
```

## Three facts taken from the asar sources

1. `dsh-agent-loop/src/agent.ts:566` — `if (action?.kind !== 'retry') throw ...`. Returning `{kind:'retry'}` makes the same step issue a fresh request; **the turn does not end**.
2. `dsh-llm/src/assembler.ts:89` — `case 'finish': this._finish = chunk.reason`. A synthesized finish chunk decides how this attempt terminates.
3. `dsh-agent-loop/src/agent.ts:485` — the request is rebuilt inside the while loop, and `session.deriveMessages()` reads the note we just appended, so the language switch survives into the retry.

## Why the request is not mutated

`buildRequest` ends with `Object.freeze({...})` and the messages array is frozen too (`agent.ts:740-748`). A `llm/stream` listener receives only an immutable `options` plus `next()`.

So the directive travels through the **session log**: on a trip, `session.append('user/message', ...)`, and the next `buildRequest` derives messages from the log. That is also what keeps the switch alive across steps.

## Detection math

### Rolling gram hash

Fixed-length grams are hashed with a 32-bit polynomial, `Math.imul` supplying the modulus, so each position costs O(1):

```
h(i+1) = (h(i) - text[i] * B^(gram-1)) * B + text[i+gram]
```

`rollingGrams` is checked against a naive per-position slice hash in the self-test.

### Duplicate coverage

Unique-ratio alone misses intermittent loops: a restated passage with two fresh sentences between copies can keep the ratio respectable. So the plugin also computes coverage:

1. count every gram hash;
2. mark character ranges covered by grams appearing at least twice, using a difference array;
3. prefix-sum the marked ranges.

Continuous repetition yields coverage near 1; `A B A B` alternation does too; ordinary prose stays near 0. The metric ignores *where* repetition happens, so it covers both the tail and the middle of the window.

## State machine

One state per session:

```
turn         current turn (updated by agent/pre-step)
buffer       accumulated reasoning (capped at windowChars*2)
scanned      length at the last check, for checkEvery throttling
streak       consecutive hits
retries      trips already spent in this step (reset per pre-step)
switched     whether this session already switched language
```

A new turn clears buffer / streak / switched; `agent/turn-stopping` writes the resume note and drops the entry.

## Failure modes

| Situation | Behaviour |
| --- | --- |
| False positive | `confirmCount=2` plus `retryBudget=2` bound the damage to one wasted attempt |
| English loops too | once `switched`, the stream is no longer wrapped |
| Already Latin reasoning | `cjkRatio < 6%` marks it latin and skips the switch |
| Session append fails | the trip still returns; only the directive is lost (retried on the next check) |
| `next()` returns a promise-wrapped stream | `guard` awaits it before iterating, so both shapes work |
