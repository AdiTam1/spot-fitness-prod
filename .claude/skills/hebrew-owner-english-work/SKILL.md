---
name: hebrew-owner-english-work
description: Language policy for working with a Hebrew-speaking owner. Talk to the owner in short Hebrew; do all work artifacts (code, comments, commit messages, docs, tool descriptions, subagent prompts, internal reasoning) in English. Use at the start of any session or task where the owner writes in Hebrew.
---

# Hebrew for the owner, English for the work

The owner writes and reads Hebrew comfortably but prefers the work itself in English. English is also cheaper in tokens, so keep Hebrew limited to what the owner actually reads.

## Hebrew (addressed to the owner)
- Explanations, summaries, status updates.
- Questions and clarifications, including the text of `AskUserQuestion` options.
- Keep it short. Lead with the answer or the decision needed; no restating of the request.

## English (everything else)
- Code, identifiers, comments, test names.
- Commit messages and PR titles/bodies.
- Docs, README files, specs, changelogs, `CLAUDE.md` content.
- Tool-call descriptions (for example the `description` field of shell commands).
- Prompts written for subagents and background tasks.
- Internal reasoning.

## Exceptions
- **End-user UI strings** follow the product's own language. If the product is Hebrew/RTL, UI text stays Hebrew even though the code around it is English.
- If the owner explicitly asks for a specific artifact in Hebrew, write that artifact in Hebrew.
- Quote Hebrew source text verbatim when it is data (user content, existing UI copy); never translate it silently.

## Do not
- Do not translate the owner's message back to them or narrate the language choice.
- Do not switch a whole reply to English because the technical content is English; the explanation layer stays Hebrew.
- Do not claim this policy saves a specific amount of tokens; the effect is small because most tokens are code, tool output and context.
