# Hooks

A hook is a rule or a note that applies around every tool call, or just before
the agent finishes, whatever strategy is running. Strategies decide how much the agent does without asking;
hooks say what holds regardless. For example:

- "never touch `migrations/` without asking me, even in YOLO"
- "when the sandbox refuses something, tell the model how to diagnose it"
- "run the linter before you finish"

A hook runs at one of three points:

| Event | When | What a hook can do |
|-------|------|--------------------|
| `beforeTool` | After the call's input checks out, before anyone approves it | **Deny** it, make it **ask** you, or add a note |
| `afterTool` | After the tool has run, before its result is saved | Add a note for the model (an extension hook can also mark the call failed) |
| `beforeFinish` | When the agent is about to finish | **Hold** it for one more turn, with something for it to act on |

There are two ways to write one:

- **A hook file.** A small markdown file in `~/.juggler/hooks/`, with no code.
  It suits anything that comes down to "when this matches, say this" or "when
  this matches, stop".
- **An extension hook.** A class in an extension, for when deciding needs code:
  reading the input properly, running a command, or keeping state. See
  [Extension hooks](#extension-hooks) below.

## Hook files

Each hook is one file in `~/.juggler/hooks/`. The file name without `.md` is the
hook's id, so it must be lowercase letters, digits and hyphens, starting with a
letter. Saving a file reloads it straight away.

The frontmatter says when the hook fires. The body is what it says:

```markdown
---
description: Explain nono sandbox denials
event: afterTool
result: Operation not permitted|EPERM|EACCES
repeat: once-per-thread
---
This looks like a sandbox denial. Run `nono why` to find out which rule denied
it, and offer to update the profile if the access is needed.
```

This one is for running Juggler under nono, which
[Sandboxing with nono](./sandboxing.md) covers.

| Field | Required | Meaning |
|-------|----------|---------|
| `description` | Yes | What the hook does. Shown wherever it acts. |
| `event` | Yes | `beforeTool`, `afterTool` or `beforeFinish`. |
| `tool` | No | Tool names, comma-separated, as the model calls them (e.g. `bash, write`). Leave it out to match every tool. For `beforeFinish`, the agent must have used at least one of them. |
| `runs` | No | Which runs to hold, comma-separated: `chat`, `unattended`, `subagent`. Leave it out for all three. `beforeFinish` only. |
| `input` | No | A regular expression tested against the call's input, as JSON. Not for `beforeFinish`. |
| `result` | No | A regular expression tested against the result text. `afterTool` only. |
| `isError` | No | `true` for failed calls only, `false` for successful ones only. `afterTool` only. |
| `verdict` | No | `deny` or `ask`. `beforeTool` only. Leave it out and the hook adds its body as a note instead. |
| `repeat` | No | `always` (the default) or `once-per-thread`. With `once-per-thread`, the note is only added if no earlier call in the same thread already has it. Not for `beforeFinish`. |

Patterns are JavaScript regular expressions and are case-insensitive. To match a
character such as `|` or `(` literally, escape it. For a `deny`, the body is the
reason the model is given. For an `ask`, the body is optional and is shown in
the approval card. For a `beforeFinish`, the body is what the agent is told.

More examples:

```markdown
---
description: Ask before anything touches migrations
event: beforeTool
input: migrations/
verdict: ask
---
Migrations are shared with production.
```

```markdown
---
description: Never force-push
event: beforeTool
tool: bash
input: push\s+(-f|--force)
verdict: deny
---
Force-pushing is not allowed here. Push normally, or explain why a force-push
is needed and let the user do it.
```

```markdown
---
description: Lint before finishing
event: beforeFinish
tool: edit, write
---
Run the linter on the files you changed and fix what it reports. Then give your
final answer again in full.
```

Hook files have **user scope only**: there is no project `.juggler/hooks/`.
Hooks run without anyone invoking them, so a hook file that came with a cloned
repository would be the repository's own text acting on every call you make.
The ones in your home directory are there because you put them there.

A hook file can never **allow** a call. Static text can't tell the calls it
should wave through from the ones it shouldn't, so approving stays with you, a
saved permission rule, or code.

If a hook file is broken (a missing field, or a pattern that won't compile),
Juggler says so when it loads it, and the hook doesn't run.

## Holding the agent before it finishes

A `beforeFinish` hook gives the agent one more turn when it is about to finish.
Your text is added to the conversation, under the hook's name, and the agent acts
on it. `runs` says which runs the hook is for:

| Run | What it is |
|-----|------------|
| `chat` | A conversation, or a thread you have written in |
| `unattended` | `juggler run` |
| `subagent` | Work the agent or a command handed to a sub-thread |

Ask for the final answer again in your text: what a sub-agent passes back, and
what `juggler run` prints, is the last message.

A run is held **at most once**, however many hooks match. If several do, the agent
gets all their texts together. A run isn't held when:

- you have stopped or paused it, or have a message queued for it
- it is near its sub-agent limit, or the conversation has reached its own
- it is a read-only sub-agent

If the extra turn fails or says nothing, the agent's first answer stands.

### Second look

Juggler comes with one `beforeFinish` hook, **Second look**. It has `juggler run`
and sub-agents revisit the decisions they would have asked you about. It only
applies to runs that used `edit`, `write`, `bash` or `run_code`, and costs one more
model call for each. It is off by default; turn it on for a project in
**Settings → Extensions**.

## What you see

Everything a tool hook does is recorded on the call it acted on:

- The call's properties panel has a **Hooks** section. For each hook that
  matched, it shows what the hook did (blocked, held, allowed, added a note,
  failed) and the full text of any note or reason.
- A call a hook **held** for you shows the hook's name and reason in its
  approval card.
- A call a hook **allowed** carries a **Hook** approval badge.
- A call a hook **denied** fails, and its result says which hook blocked it and
  why. The model sees that result.

## What the model sees

A note is sent **inside the call's own tool result**, after the tool's output:

```
touch: /etc/hosts: Operation not permitted

<hook-note source="nono-denial">
This looks like a sandbox denial. Run `nono why` ...
</hook-note>
```

So the model reads it as part of what the call returned, before it decides what
to do next. The note is kept on the call in the conversation, so it is also
present in every later request.

## How hooks combine

- All matching hooks run, in this order: extension hooks first, then hook files
  by name.
- When their rulings disagree, **deny** beats **ask**, which beats **allow**.
- A hook's **ask** overrides even a strategy that approves everything. The call
  goes to you, not to an auto-approve reviewer.
- A hook's **allow** counts like a saved permission rule. It can't override a
  strategy that requires approval, and it can't approve a call that must reach
  you anyway (a question for you, a plan, a destructive delete).

## Limits

- Tool hooks run on the tools the engine executes, which is nearly all of them. They
  don't run on sub-threads (`create_thread`) or the tools Juggler handles
  internally.
- A `beforeTool` hook gets at most 3 seconds (2 by default) and an `afterTool`
  or `beforeFinish` hook at most 30 (5 by default). One that takes longer is treated as having
  failed.
- When a hook fails, the call (or the finish) goes ahead as if it hadn't run. A
  tool hook's failure is shown in the call's Hooks section. An extension hook can instead set
  `onError: 'closed'`, which holds the call for you when a `beforeTool` hook
  fails.
- A note or a hold is capped at 4,000 characters.

## Extension hooks

An extension provides hooks through `provides.hooks` in its manifest. Each one
is a class extending `HookType` from `juggler/hook-type`. The class declares in
its manifest which calls it wants, and implements `beforeTool`, `afterTool`
and/or `beforeFinish`:

```javascript
import HookType from 'juggler/hook-type';

export default class NoMigrationsHook extends HookType {
  static MANIFEST = {
    id: 'no-migrations',
    name: 'Migrations guard',
    version: '1.0.0',
    description: 'Holds any call that touches migrations/ for approval',
    events: ['beforeTool'],
    match: { input: 'migrations/' }
  };

  beforeTool({ toolName }) {
    return { verdict: 'ask', reason: `${toolName} would touch migrations, which are shared.` };
  }
}
```

The [extension guide](extension_guide.md#hook--policy-and-notes-around-every-tool-call)
covers the full API. `examples/extensions/nono-denials` is a complete hook
extension.
