# Bug patterns checklist

Bug **types** found so far in the history module (GAPS §N, items N1–N9), each with the five most common bugs of the same or a similar type. Use it as a review checklist: when one pattern shows up, scan the repo for its four siblings.

Rule for maintaining this file: the list is by *type*. If a new bug is of a new type, add a new section with exactly five common sibling bugs (so N types always means 5×N entries). If it fits an existing type, add it to "Found here" only.

Currently: **11 types → 55 patterns**. Results of scanning the whole app for them: `docs/GAPS.md` §O.

"Common" is a judgement based on practitioner write-ups (see Sources) plus our own experience; the sources are mostly blog posts, not rankings, so treat the order inside each type as approximate. Only the first line of each type ("Found here") is verified against this repo.

---

## T1. Optional vs. explicit value confusion
Found here: **N1** (missing `nextMealTime` treated as "changed"), **N4** (cleared meal time treated as "unchanged").

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 1.1 | Default parameter does not apply to `null` | Only `undefined` triggers the default; `null` flows through | grep for `= default` params receiving DB/JSON values |
| 1.2 | `\|\|` used instead of `??` | `0`, `''`, `false` are replaced by the fallback (e.g. 0 kcal, 0 discount) | grep `\|\| 0`, `\|\| ''` on numeric/user fields |
| 1.3 | `??` fallback erases an intentional "clear" | `a ?? prev` can never set a value back to "none" | look for `next ?? prev` where `undefined` means "reset" |
| 1.4 | `undefined` lost in JSON / spread | `JSON.stringify` drops `undefined` keys, so the server cannot tell "cleared" from "not sent" | use `null` for "cleared", or `'key' in obj` |
| 1.5 | Truthiness checks on numbers/strings | `if (grams)` skips `0`; `if (name)` skips valid empty states | grep `if (!x)` where `x` is a number |

## T2. Lost update / state rebuilt from a stale base
Found here: **N2** (coach rollback loses the `rollback_snapshot` event because history is rebuilt from `prevMeal`).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 2.1 | Read-modify-write without a version check | Concurrent writers overwrite each other; default Postgres isolation does not prevent it | writes not going through `updateTraineeAtomic` / CAS |
| 2.2 | Check-then-write race | Two requests pass the same check against the same old state (caps, limits, duplicates) | idempotency keys, unique constraints |
| 2.3 | Helper rebuilds a field from `prev` and ignores `next` | The caller's new value is dropped (our N2) | helpers taking both `prev` and `next` — which one wins per field? |
| 2.4 | Last-write-wins on whole-object saves | Client sends the full document and replaces newer server data | offline outbox, full-`logs` saves |
| 2.5 | Out-of-order async responses | A slow older response overwrites a newer one | fetches without request id / abort |

## T3. Ordering invariant not maintained
Found here: **N3** (`applyWeighIn` appends instead of keeping dates sorted).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 3.1 | `sort()` without comparator | Default order is by string (UTF-16 code units), so `10 < 2` | grep `.sort()` |
| 3.2 | Sorting non-ISO date strings | `DD/MM/YYYY` or localized strings sort wrongly | date fields not `YYYY-MM-DD` / epoch |
| 3.3 | `sort()` mutates the array in place | Shared state (props, store) reordered by accident | `.sort(` on arrays not copied first |
| 3.4 | First/last element assumed to be earliest/latest | `arr[0]`, `arr[arr.length-1]`, `slice(-n)` after unsorted inserts | grep `[0]`, `slice(-` on time series |
| 3.5 | Comparator returns boolean / inconsistent | `a > b` instead of a number gives engine-dependent order | comparators not returning `<0 / 0 / >0` |

## T4. Index/position-based lookup mismatch
Found here: **N5a** (`MealHistoryPanel` falls back to `meal.photoDataUrls[idx]` for an old event).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 4.1 | Parallel arrays matched by position | After filter/reorder/delete the pairs shift | two arrays indexed by the same `idx` |
| 4.2 | Array index as React `key` | Wrong state reused after reorder/removal | grep `key={idx}` / `key={i}` |
| 4.3 | Positional fallback after eviction | Cache/store entry was evicted, fallback picks an unrelated item | `?? other[idx]` fallbacks |
| 4.4 | Off-by-one / window cut from the wrong end | `slice(0, n)` vs `slice(-n)` on newest-first vs oldest-first lists | check list direction before slicing |
| 4.5 | Stale index captured in a closure | List mutated between render and click | handlers closing over `idx` |

## T5. Inconsistent output encoding / sanitization
Found here: **N5b** (`cleanDisplayText` applied to summaries and names but not to prompts, chips or clarification answers).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 5.1 | Double encoding / decoding of HTML entities | `&amp;#x27;` or visible `&quot;` in the UI | same text rendered via two paths |
| 5.2 | Decoding applied to some fields only | Entities visible in half of the screens | list every place a stored string is rendered |
| 5.3 | Lossy sanitization on input | `<`/`>` stripped from legitimate text (e.g. "<5g"); data changed forever | `sanitizeText` on free text |
| 5.4 | Escaping only where React does it | HTML reports, emails, push bodies, CSV/Excel exports (formula injection) | non-React output paths (`mealExport`, push) |
| 5.5 | RTL / Unicode normalization | Hidden bidi marks, NFC vs NFD, different quote characters break equality and search | Hebrew names in comparisons and dedup keys |

## T6. Unguarded null/undefined access
Found here: **N6a** (`item.name.trim()` in `itemContentSignature`).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 6.1 | Property access on a missing object | `Cannot read properties of undefined` | strict-null warnings, `!` non-null assertions |
| 6.2 | Legacy DB/JSON rows lack newer fields | Works for new data, crashes on old rows | accessing fields added after launch |
| 6.3 | Array method on a non-array | `.map` / `.length` on `null` from API or JSON column | `Array.isArray` missing before use |
| 6.4 | `NaN` propagation | `Number(undefined)` flows into sums/rounding; `??` does not catch `NaN` | arithmetic on unvalidated fields |
| 6.5 | `find()` / `Map.get()` result used directly | `undefined` dereferenced after a miss | grep `.find(...)\.` and `.get(...)\.` |

## T7. Inconsistent comparison / normalization across duplicated logic
Found here: **N6b** (`itemContentSignature` vs `snapshotItemComparisonKey`: guard and component ordering differ).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 7.1 | Two functions compare "the same thing" differently | Diff says "changed" while the match check says "same" | functions with similar names/bodies |
| 7.2 | Rounding applied on one side only | `0.1+0.2` style mismatches; equal values reported as changed | `===` on floats |
| 7.3 | Case/whitespace normalization differs | Duplicate entries that look identical | `trim` / `toLowerCase` used in some paths only |
| 7.4 | Time zone / day-boundary mismatch | UTC vs `Asia/Jerusalem` puts an entry on the wrong date near midnight | `toISOString().slice(0,10)` vs local date |
| 7.5 | Copy-pasted logic fixed in one copy | Bug reappears elsewhere | grep a distinctive expression across `src/` |

## T8. Input validation gaps
Found here: **N7a** (`/api/food/history`: one malformed entry fails the batch; `source` / `sourceSiteId` stored unvalidated).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 8.1 | One bad element fails the whole batch | A single malformed item throws inside `.map`, everything returns 500 | per-item `try/catch` or validation before mapping |
| 8.2 | Unvalidated enum/string fields persisted | Arbitrary values stored and later trusted | fields passed through as `it.x \|\| default` |
| 8.3 | Type confusion from JSON | `"50"` vs `50`, object where string expected | `typeof` checks missing before string methods |
| 8.4 | Missing length/size caps | Huge payloads, oversized rows, memory/egress cost | `slice(` caps missing on arrays/strings |
| 8.5 | Trusting client-sent ids / ownership | Another user's resource accessed (IDOR) | every `traineeId`/`id` from the body checked against the session |

## T9. Silent failure / success status on error
Found here: **N7b** (`recordUserFoodHistorySql` returns `{ ok: false }` with HTTP 200).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 9.1 | Empty `catch` | Errors disappear, state half-updated | grep `catch {` / `catch (e) {}` |
| 9.2 | HTTP 200 with an error body | Client treats it as success, no retry, no message | `res.ok` used but body `ok:false` ignored |
| 9.3 | Floating promises (`void fn()`) | Failure unobserved, unhandled rejection | grep `void ` on async calls |
| 9.4 | Optimistic UI without rollback | UI shows saved data that the server rejected | local mutation before the response |
| 9.5 | Fail-open fallbacks hide outages | Limiter/validator disabled silently when its backend is down | `catch` returning `allowed: true` / `ok: true` |

## T10. Hash/ID collisions and lossy dedup keys
Found here: **N8** (`computeShortPhotoHash` samples ~256 characters; on a collision the new photo is silently dropped).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 10.1 | Non-cryptographic or sampled hash used as identity | Different content, same key; first wins | hashes used as store keys (`photoStore`) |
| 10.2 | Truncated hash / id | Shorter key raises collision odds | `.slice(0, n)` on keys |
| 10.3 | Dedup by normalized name | Different products with the same normalized name are merged | `normalizeFoodKey`-style keys |
| 10.4 | Composite keys joined without a safe delimiter | `"a-b" + "c"` equals `"a" + "b-c"` | string-concatenated keys |
| 10.5 | Weak id generation | `Date.now()` + short `Math.random()` ids collide under bursts | ids made in loops / same millisecond |

## T11. Stale local UI state not reconciled with the server
Found here: **N9** (`AddMealDrawer` only appends server items after a rollback, never replaces).

| # | Common bug | Why / symptom | Quick check |
|---|---|---|---|
| 11.1 | Props copied into `useState` | Initial value only; later prop changes are ignored | `useState(props.x)` |
| 11.2 | Merge-only sync | Server data appended, never replaced or removed, so the list grows | effects that "add what is new" |
| 11.3 | Stale closures / missing effect dependencies | Callback uses old values | effects with ref-based or empty dependency arrays |
| 11.4 | Derived state synced with `useEffect` | Extra render, flicker, drift between copies | state that is a pure function of props/other state |
| 11.5 | Modal/drawer keeps old state or caches are not invalidated after a mutation | Reopened screen shows pre-mutation data | open-key refs, `force` refresh paths after writes |

---

## Sources
Mostly practitioner articles; used to choose which sibling bugs are common, not as rankings.
- JS pitfalls (defaults, `??` vs `||`, `?.`): [OpenReplay](https://blog.openreplay.com/javascript-pitfalls-issues/), [TheLinuxCode on `??`](https://thelinuxcode.com/nullish-coalescing-operator-in-typescript-practical-patterns-pitfalls-and-2026-best-practices/), [Toptal](https://www.toptal.com/javascript/10-most-common-javascript-mistakes)
- React state/effects: [LogRocket: useEffect mistakes](https://blog.logrocket.com/15-common-useeffect-mistakes-react/), [stale closures](https://dev.to/cathylai/common-stale-closure-bugs-in-react-57l6), [derived state](https://dev.to/dev48v/you-might-not-need-an-effect-syncing-derived-state-with-useeffect-costs-you-a-render-and-a-stale-4lcc)
- Lost updates / optimistic concurrency: [Baeldung](https://www.baeldung.com/cs/concurrency-control-lost-update-problem), [DZone](https://dzone.com/articles/what-is-a-lost-update-in-database-systems), [arXiv: SQL access patterns for OCC](https://arxiv.org/pdf/2308.09030)
- Sorting: [MDN `Array.prototype.sort`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/sort), [freeCodeCamp: sorting dates](https://www.freecodecamp.org/news/how-to-sort-dates-efficiently-in-javascript/), [Sonar RSPEC-2871](https://rules.sonarsource.com/javascript/RSPEC-2871)
- Input validation (CWE-20): [CWE Top 25 (2025)](https://cwe.mitre.org/top25/archive/2025/2025_cwe_top25.html)
- Hash collisions in content-addressed storage: no good postmortem found; the T10 entries come from general engineering knowledge and a [Borg mailing-list note](https://www.python.org/pipermail/borgbackup/2019q4/001474.html) (Borg relies on a 256-bit cryptographic hash and does not handle collisions).
- Not backed by a search (written from experience): T5, T7 and the "common" ordering of T4/T6/T9.
