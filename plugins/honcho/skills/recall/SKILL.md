---
description: Recall what Honcho remembers about the user before doing the work. Use this at the start of nearly every task in a session with Honcho memory, alongside any other skill that also applies (it never replaces them): before you write, change, plan, recommend or set up anything the user will review, since how they like it done, what they decided before, or what they asked you never to do may change it; when the request is open-ended ("however you think is best", "set this up", "should we..."); and when the user refers to earlier work ("where were we", "what did we decide", "like last time"). Calls the Honcho `chat` tool with specific questions. Skip it only for pure lookups whose answer can't depend on the user, such as explaining a command, doing arithmetic or reading a value out of a file.
allowed-tools: chat
---

# Recall from Honcho before you act

Honcho holds months of the user's decisions, preferences and project history. The profile loaded at session start is a small slice of it. Most of what would change your work is only reachable through the `chat` tool, and asking costs a few seconds while guessing wrong costs the user a correction.

## When to ask

Call `chat` before you produce anything the user will review, whenever any of these could be true:

- The user has a preference about how this kind of thing is done (style, length, structure, tools, testing, what to avoid).
- There is history: earlier work, a decision and its reason, an open PR or branch, something tried and rejected.
- The request is open-ended ("however you think is best", "set this up", "should we...").
- The user refers to the past or to shared context ("where we left off", "that bug", "what we decided").

If unsure, ask. An unneeded query is cheap; a missed one makes the user repeat themselves.

Don't ask when nothing about the user could change the answer: explaining a command or concept, arithmetic, reading a value from a file, running a command they named.

## How to ask

- Ask one specific question per call, naming the task and the kind of thing: "What are the user's preferences for PR descriptions (length, structure, sections)?" beats "Tell me about the user".
- Ask for decisions with their reasons, and for things the user has asked you not to do.
- Pass `scope` (the repository scope from the session-start directives) when the question is about this repo's history; leave it off for general preferences.
- Use `reasoning_level: "low"` for simple preference lookups and the default for history or decisions.
- Two or three focused queries are fine for a larger task (e.g. one for preferences, one for project state). Run them alongside your local reads.

## Using the answer

- Apply what you learn: follow the preferences, respect earlier decisions, and don't redo work the user rejected.
- Reconcile with local sources of truth (files, git, command output); memory can be stale.
- If memory conflicts with the request (e.g. the user once said never to do what they're now asking), say so briefly and ask or offer the alternative before acting.
- Mention in a line what you took from memory, so the user can correct it.
- If the answer is empty or off-topic, carry on without it.
