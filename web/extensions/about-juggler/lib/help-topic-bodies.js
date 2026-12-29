//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The help guide's topic bodies: markdown for people learning Juggler, keyed
 * by topic id. The conventions (the `### More` section, action markers, no
 * backticks) are in `help-topics.js`; checking them against the source before
 * a release is `REGEN-CORPUS.md`'s "The help guide".
 * @module about-juggler/lib/help-topic-bodies
 */

// ── First steps ──

const FIRST_MESSAGE = `Ask for anything you would ask a colleague who has the project open: explain a file, fix a failing test, add a small feature.

Type it in the [message box](juggler:show/composer) at the foot of the conversation and press Enter. Shift+Enter starts a new line. If you would rather Enter started a new line, change **Send and new line** in Settings › Keyboard shortcuts; then ⌘Enter sends on a Mac, Ctrl+Enter elsewhere.

The agent reads the files it needs and works in steps. Each step shows in the conversation: a file read, an edit, a command. Click one to see what it did, in a column to the right.

To start with an example, [put one in the message box](juggler:draft?text=Explain%20how%20this%20project%20is%20laid%20out.) and press Enter.

Before it edits a file or runs a command, it asks you. That is the next topic, [approvals](juggler:help/approvals).

### Writing a good request

- Name the file, the screen or the behaviour you mean.
- Say how you will know it is done: "the login test passes", "the button is disabled while saving".
- One job per message. A second job can go in a second conversation.

The clock beside **Send** holds a message until a time you choose, or until the current run ends.`;

const APPROVALS = `The agent asks before it edits a file or runs a command. A card appears in the conversation with the exact command or change, and the agent waits for you.

- **Yes** runs this one call.
- **Yes + Don't Ask Again** runs it and saves a rule, shown on the button, so calls that match it run without asking. A tool can offer more than one, narrowest first.
- **No** refuses this call and every other call waiting with it.

Under the message box, the permissions button reads **Edits on** or **Edits off**. With edits on, the agent changes files in the folders you have allowed without asking each time. The Toggle file edit permission shortcut flips it for this conversation.

### More with approvals

If you approve the same kind of call all day, there are three ways to be asked less:

- Save a rule with **Yes + Don't Ask Again** (see [Don’t ask again](juggler:help/permissions)).
- Switch strategy. Once you have approved several calls in one turn, the card offers Auto-approve or YOLO.
- Add a hook for what must always ask, such as anything touching migrations. A hook can make a call ask you whatever the strategy, YOLO included.

Click any finished call to see what it ran and what came back.`;

const STOP_AND_STEER = `Use this when the agent heads the wrong way: it misread the task, or it is about to rewrite a file you wanted left alone.

While a turn runs, a strip at the foot of the conversation shows two buttons:

- **[Stop](juggler:show/stop-button)** cancels what is in progress. Escape does the same.
- **Pause** lets the current step finish, then waits before the next model call. Nothing is cancelled. Shift+Escape pauses. **Resume** carries on.

To steer without stopping, type while it works and send. Your message waits under **Queued** and reaches the agent at its next step, usually right after the tool call it is making. Each queued message can be moved back to the message box or removed.

After a stop, everything done so far stays in the conversation. Say what to do differently and send; it carries on from there.

### More with stopping and steering

**Escape key** in Settings › Keyboard shortcuts chooses what Escape does while a turn runs: stop, pause, pause then stop, press twice to stop, or never stop. Shift+Escape always does whichever of pause and stop the plain key does not.

When nothing is running, Escape clears the message box. Undo brings the text back.`;

const CONTEXT = `Every turn, the model reads the whole conversation again. The longer it gets, the more each turn costs and the slower it is, and in the end it reaches the model's limit.

The [meter](juggler:show/context-meter) in the conversation footer shows how much the last turn read, how much of that came from the cache, and a bar against the model's limit when the limit is known. Click it to see where the tokens go: tools, MCP servers, instructions, the conversation itself.

When a conversation fills up, Juggler compacts it: older turns fold into a summary, and the most recent part stays word for word. You can do it yourself:

- **[/compact](juggler:command/compact)** folds older turns now. **/compact all** folds everything.
- **/clear** empties the conversation. Its instruction files and memory stay.
- **/handoff** starts a new conversation from a summary (see [Hand off to a fresh conversation](juggler:help/hand-off#more-with-hand-offs)).

Undo reverses /compact and /clear.

### More with context

- A new task belongs in a new conversation. It starts small, and the old one is still there.
- Settings › Conversations has **Automatic compaction** and **Keep recent conversation**, the share kept word for word (30% unless you change it).
- **Fresh Context**, off until you turn it on in Settings › Extensions, gives the agent a tool to replace its own context with a note to itself and carry on in the same conversation.`;

// ── Everyday ──

const CONVERSATIONS = `Start another conversation when you have a second task: one fixes a bug while the other writes the docs. Each has its own history, and they run at the same time.

**New conversation**, at the top of the conversation list, starts one. So do [/new](juggler:command/new) and the New conversation shortcut. A conversation started from inside a workspace is made in that workspace.

When one of them needs you, the Jump to conversation needing attention shortcut takes you there, to the approval it is waiting on.

Click the name of the conversation you are in to rename it, or press F2. Right-click a tab for Rename, Duplicate, Copy Conversation to Clipboard, Export as HTML… and, while it is not running, Move to Bin.

The **Bin** at the foot of the list keeps binned conversations until you restore or delete them. Nothing in it is deleted on its own.

### More with conversations

- A new conversation does not see the others. Put what it needs in its first message, or in AGENTS.md if every conversation needs it.
- To carry a long conversation's work into a new one, use /handoff.
- To try another direction from part-way through, fork it (see [Branch a conversation](juggler:help/branching)).`;

const STRATEGIES = `A strategy decides how much the agent does without asking you. Change it when the job changes: Read-only to ask about code with nothing at risk, Auto-approve for a long task you do not want to sit through.

The [strategy picker](juggler:show/strategy-picker) is the first control under the message box. Shift+Tab opens it; keep Shift held and press Tab to move down the list, and let go to choose.

- **Default Strategy** asks before anything you have not allowed.
- **Auto-approve** has a cheap model approve the routine calls it is sure are safe, and asks you about the rest.
- **Read-only** refuses anything that might change files.
- **YOLO** approves every call. At your own risk.
- **Chat**, from the Chat extension, is a plain conversation with web search and no access to the project.

Each column has its own strategy, so a sub-thread can stay Read-only while the conversation edits.

### More with strategies

- Switching also decides calls already waiting, under the new strategy's rules.
- If switching would make the model read a large conversation again without its cache, Juggler asks first.
- YOLO still stops for plans and for questions the agent asks you, and a hook can still make a call ask.
- Auto-approve judges with the decision model if you add one, otherwise with the cheap model (Settings › Models).`;

const MODELS = `Pick the model for the job: a fast, cheap one to rename things across a file, a stronger one for a design problem or a bug nobody can find.

The [model picker](juggler:show/model-picker) is the last control under the message box. Its menu has a group for each account you have added. A change applies from the next model call, so you can switch part-way through a conversation. The Switch model shortcut opens the menu; press it again with the keys held to step back through the models you used recently.

Models that can think before answering show a thinking chip. Click it to set the level, or use the Switch thinking level shortcut. More thinking is slower and costs more.

New conversations start on **Default model for new conversations**, in [Settings › Models](juggler:settings/models).

### More with models

- A sub-thread can run on a different model from its conversation. Change it in the thread's own column.
- The first turn on a new model cannot use the old model's cache, so it reads the whole conversation at full price.
- Side work such as naming conversations uses a cheap model of its own (see [Cheaper models for side work](juggler:help/model-tiers)).`;

const THREADS = `Use a sub-thread for a side task that would clutter the conversation: read up on a library, review a diff, try an approach on its own. It works in a context of its own, so its reading does not fill yours.

There are two ways to start one:

- **Ask the agent.** It starts sub-threads itself and gets back each one's last message, not everything it read.
- **Start one yourself** with [/thread](juggler:command/thread), or the Create a new sub-thread button in the message box, and talk to it directly.

A sub-thread opens as a [column](juggler:show/thread-columns) to the right of the conversation. You can read along, approve its calls, answer its questions, or type to steer it. When it finishes, it comes to rest. Send it another message and it carries on.

A sub-thread does not see the conversation it came from. Its first message has to say everything it needs.

### More with sub-threads

- A sub-thread can have its own model and strategy: change them in its column. Routine checks can run on a cheaper model (see [Cheaper models for side work](juggler:help/model-tiers)).
- Carry on a sub-thread the agent started, and what it does next reaches the agent too.
- A sub-thread you start with /thread does not wake the conversation when it finishes.
- Your own commands can run in a sub-thread with a model and strategy of their own (see [Your own commands](juggler:help/custom-commands)).`;

const PINBOARD = `The Pinboard keeps things beside the conversation while you work: a file you are checking, the git changes, the commands that are running, the plan.

Open it with the **Toggle Pinboard** button in the header, or its shortcut. Pins sit in a [rail](juggler:show/pinboard-rail) down the board's edge. The rail's **+** lists every kind: a file, Web preview, Project files, Search, Git, Running tasks, Terminal, Plan, Todos, GitHub, Memory, Environment, Soundscape Lab and Help.

**Dock to side** puts the board beside the conversation instead of over it; **Float on top** puts it back. **Pop out** opens it in a window of its own.

A pin is for you to look at. Pinning a file does not show it to the agent. The agent can open pins for you, though: ask it to pin a file, or to show you the changes it made.

### More with the Pinboard

- The board belongs to the project, so every window on the project sees the same pins.
- An HTML file shows as the rendered page. Ask the agent to write a report or a mock-up as HTML and pin it.
- The Git pin has Changes, History, Compare and Refs.
- A Web preview pin shows the app a dev server is serving (see [Web preview](juggler:help/web-preview)).`;

const TRANSCRIPT = `Choose how much of the agent's work the conversation shows. A long turn can run to dozens of steps, reading files, running commands and thinking aloud, before it answers. You can keep all of it in view, or fold it away and read what was said.

The [Transcript detail](juggler:show/transcript-detail) button in the header opens a menu of three ways to show a conversation:

- **Detailed** shows every step, as it happened.
- **Grouped** folds each run of consecutive tool uses into one item.
- **Quiet** folds everything a turn did into one item, leaving your message and the answer. The context a conversation starts with (system prompt, agents files, memory) folds into one small item above the first message.

Select a folded item to open its steps in the next column, the way a sub-thread opens. Nothing is removed: the agent still sees every step, and switching back shows them all again.

Quiet never hides what needs you. A tool call waiting for your approval, a question, or a sub-thread with one of those inside stays in sight, and so does an error the turn ended on.

### More with transcript detail

- While a turn runs, its folded item shows what the agent last said it was doing, and its count of steps grows. Once the turn is over, it names the tools the turn used.
- The choice belongs to the window. Another window, or a phone viewing remotely, keeps its own.
- A strategy can set the transcript detail for its conversations. The button then shows that setting, and cannot change it.
- The Cycle transcript detail shortcut steps through the three (see [Keyboard shortcuts](juggler:help/shortcuts)).
- Delete or Backspace on a folded item deletes the steps it stands for, and one undo brings them back. A turn still at work is left alone.`;

const WEB_PREVIEW = `A Web preview pin shows the page a dev server on this machine is serving, live, beside the conversation. It works wherever you reach Juggler from: on another computer or your phone, the page comes through Juggler's own server, so the dev server's port stays closed.

Ask the agent to start the app and show it to you. It starts the server in the background and pins the page. You can open one yourself too:

- Click a link to localhost in the conversation, in a command's output or in a terminal. Hold a modifier key to open it in your browser instead.
- In the **[Running tasks](juggler:pin/tasks)** pin, each port a task is listening on is a button.
- Type [/preview](juggler:command/preview) and the port: /preview 5173, or /preview 3000 /about for a page of it.
- Choose **Web preview…** from the board's **+**. It offers the ports already listening.

The toolbar reloads the page, sets its width, opens it in your browser and copies its address. From another device it also has Back and Forward, and the address bar follows the page as you click through it. Removing the pin leaves the server running: stop it in Running tasks.

### More with Web preview

- From another device, an app served from the root of its port loads, but a single-page app can't route by path. Start it with its base path set to the address the pin names, and the pin says how for Vite and Next.js. The agent does this for you.
- Commands Juggler runs get that base in JUGGLER_PREVIEW_PREFIX: an app on port 5173 uses $JUGGLER_PREVIEW_PREFIX/5173/.
- A window that reached Juggler over a peer-to-peer link can't show a page. Open Juggler at its network address, or through a tunnel.
- Listening ports are found on macOS and Linux. On Windows, type the port.`;

const WORKSPACES = `Use a workspace to keep work apart: a feature on its own branch while the main checkout stays clean, or a risky change in a copy you can throw away.

**New workspace or group**, at the foot of the conversation list, makes one. Choose a kind:

- **Group** keeps related conversations together. Nothing changes on disk.
- **Git Worktree** is another branch, checked out in a folder of its own. Ports, databases and the machine are shared, and the first build there is a full one.
- **Scratch Copy** is a copy of the project to try something risky in. Files that .gitignore leaves out are left out of the copy.
- **Subfolder** has conversations work in one folder of the project, such as one package of a monorepo.

A workspace shows as a box in the conversation list. Its **+** starts a conversation in it. Drag a conversation's tab into a box to move it there; if that changes the folder it works in, Juggler asks first.

### More with workspaces

- Several conversations can share one workspace.
- Select a box to open its panel, with the ways to finish it. A worktree can commit its changes, land them in the branch it came from, close and keep the worktree, or close and delete it. A scratch copy can apply its changes back to the project, close and keep the copy, or be thrown away. Applying copies whole files, and refuses any file the project changed since unless you choose Apply, overwriting.
- Closing a worktree or scratch copy bins its conversations, and the Bin restores them. Ungrouping a group returns its conversations to the project.`;

const ATTACHMENTS = `Show the agent what you are looking at: a screenshot of a broken layout, an error dialog, a log file, a spec.

- Paste an image into the message box.
- Drop files on the message box, or on the conversation around it.
- Or click the paperclip, **Attach files**, and choose them.

A text file up to 512 KB goes into your message as a copy, so later edits to the file do not change what the agent was shown. A PDF is turned into text the same way.

Anything larger, or a file that is not text, is saved in the project under .juggler-drops, and the agent reads it from there with its tools. That folder has a .gitignore of its own, so nothing in it is committed. It is safe to delete.

How large an image can be depends on the provider: up to 5 MB for Anthropic and Claude Code, 20 MB for OpenAI and Gemini, and 25 MB for the rest. The images in one message can come to 50 MB in all.`;

const BRANCHING = `Branch a conversation to try another direction without losing the one you have: a different fix, or the same question put another way.

Click a message to open its details in the column to the right.

- On one of your messages, **Fork a new conversation from here** makes a new conversation that stops just before it, with your message back in the message box to edit and send.
- On a reply, **Fork a new conversation after this reply** keeps everything up to and including that reply.

The original stays as it was. Forking works from the main conversation, not from inside a sub-thread.

To copy a whole conversation, use /duplicate, or Duplicate on the tab's right-click menu. A copy of a running conversation starts stopped.

### More with branching

**Rewind to this message**, on the same panel, takes this conversation back to that message instead of making a new one. Fork when you want to keep both.`;

// ── Teaching it your project ──

const INSTRUCTION_FILES = `AGENTS.md tells the agent what a new colleague would need to know: how to build, how to run the tests, where things live, what to leave alone. Every conversation in the project starts by reading it.

**[/init](juggler:command/init)** (Draft an AGENTS.md) asks the agent to write one from what it finds in the project. Read what it writes: you know things it does not.

Juggler reads AGENTS.md, and also the files other tools use, such as CLAUDE.md and .cursorrules, so a project set up for one of those works as it is. Every one of them that exists is read.

- **The project's own**, in the project folder, is read when a conversation starts.
- **Yours**, an AGENTS.md in ~/.juggler (~/.config/juggler on Linux) or ~/.agents, applies to every project. It is read first, so the project's file has the last word.
- **A subfolder's** is read the first time the agent reads or edits a file in that folder.

A conversation keeps the files as they were when it started. After you change AGENTS.md, start a new conversation to use the change.

### More with AGENTS.md

- Keep it short. It goes with every request the conversation makes. /doctor warns about instruction files over 40,000 characters.
- Put a package's own commands in an AGENTS.md in that package's folder.
- The test commands it lists decide how long every check takes (see [Fast test commands](juggler:help/fast-tests)).
- Facts that turn up while you work belong in [memory](juggler:help/memory).`;

const MEMORY = `Memory holds facts the agent should keep from one conversation to the next: the dev server runs on port 4000, the staging database is read-only, you want small commits.

Tell the agent: "remember that the API tests need Docker running". It saves the fact with its memory tool in .juggler/MEMORY.md, and every new conversation in this project starts with it. To drop a fact, ask the agent to forget it.

The **[Memory](juggler:pin/memory)** pin lists the facts. **Forget this** on a row deletes one. To reword a fact, edit MEMORY.md and press Refresh on the pin.

A conversation keeps the memory it started with. A fact saved now reaches the next conversation, not this one.

### More with memory

- Memory is for facts that turn up as you work. What every conversation must know from the start, such as how to build and test, belongs in AGENTS.md.
- MEMORY.md is part of the [project's local state](juggler:help/storage#the-project-s), not one of the files meant to be committed. If you keep project state outside the project ([Settings › Project files](juggler:settings/project-files)), it moves with the rest.
- /doctor reviews your instruction files and memory, and suggests fixes for you to approve.`;

const FAST_TESTS = `An agent checks its work by running tests. If the only test command it knows runs the whole suite, it runs the whole suite after every small change: ten minutes to check a one-line fix, several times over in one task. Told how to run only the tests a change affects, it checks the same fix in seconds.

The agent learns its commands from the project's instruction files, so that is where this goes. Add a section like this to AGENTS.md, with your project's real commands:

    ## Tests
    - One test file: npm test -- src/cart.test.js
    - Tests whose name matches: npm test -- -t "applies discount"
    - The whole suite takes about ten minutes. Run it once, before you finish.

Write the commands exactly. The agent runs what you write. Or [ask the agent to draft the section](juggler:draft?text=Add%20a%20Tests%20section%20to%20AGENTS.md%20that%20says%20how%20to%20run%20one%20test%2C%20and%20the%20tests%20a%20change%20affects%2C%20instead%20of%20the%20whole%20suite.) from the project's build files, and check each command before you keep it.

A conversation reads AGENTS.md when it starts, so the new section applies from the next conversation. In a project with several packages, an AGENTS.md in each package's folder is read the first time the agent works there, so each package can name its own commands.

### More with fast test commands

- The same goes for builds and linters: name the quick form, and say when the full one is worth it.
- A slow command can run in the background while the agent carries on (see [Background tasks](juggler:help/background-tasks)).`;

const SKILLS = `A skill is a folder of instructions for one kind of task, such as writing release notes, a house style for migrations, or how to use an internal tool. The agent sees each skill's name and description, and loads the rest only when a task needs it, so a skill costs nothing until it is used.

[Settings › Skills](juggler:settings/skills) has two views. **Discover** browses published skills, and **Install** puts one in one of three places: Shared with all agents, Juggler only, or This project (committed). **Installed** lists the skills you have.

To write one, make a folder holding a SKILL.md: a name and a description at the top, then the instructions.

    ---
    name: release-notes
    description: Write release notes from the commits since the last tag.
    ---
    List the commits since the last tag, group them by area...

The folder name must match the name. Juggler looks in .juggler/skills and .agents/skills in the project, then in ~/.juggler/skills (~/.config/juggler/skills on Linux) and ~/.agents/skills.

To use a skill yourself, type $ and its name in the message box.

### More with skills

- Add disable-model-invocation: true at the top to keep a skill out of the agent's list. Then only $name starts it.
- A conversation keeps the list of skills it started with.
- The .agents folders follow the Agent Skills standard, so other agents that use it share those skills.`;

// ── When it is slow or stuck ──

const BACKGROUND_TASKS = `A dev server, a long build or a file watcher would hold the agent up if it waited for each one. It can start them in the background instead, carry on, and read their output when it needs it.

Ask for it in plain words: "start the dev server in the background". The agent can also follow a command's output as it comes, such as the errors from a build watcher, and those lines reach the conversation as they appear.

The **[Running tasks](juggler:pin/tasks)** pin lists every command this project's conversations are running. Each row has **Stop**. Click a row to go to the tool call that started it.

Clicking a command in the conversation also shows **Stop task**, or **Stop command** for one the agent is waiting on.

### More with background tasks

The slowest part of a turn is often a test suite run in full after every change. Telling the agent how to run only the affected tests usually saves more time than anything else (see [Fast test commands](juggler:help/fast-tests)).`;

const MODEL_TIERS = `Not every model call needs your best model. Naming a conversation, writing a commit message or judging a routine command can go to a small, fast model, and a sub-thread that checks files can use a mid-range one.

In [Settings › Models](juggler:settings/models):

- **Cheap model** runs background jobs: naming conversations, suggesting prompts, commit messages, Auto-approve's judgements. You do not pick it for a conversation, though an agent may run a sub-thread on it. Automatic picks the small model of the provider you are using, such as Claude Haiku on Anthropic. Off means no cheap model.
- **Decision model** answers yes-or-no and multiple-choice questions; Auto-approve uses it to judge calls. Without one, the cheap model does that.

In [Settings › Sub-agents](juggler:settings/sub-agents):

- **Standard model** and **Advanced model** are what the agent gets when it asks for one for a sub-thread or a new conversation. On Automatic, advanced is the conversation's own model. Standard is too, except that a premium model steps down to its maker's everyday one.
- **Let agents choose a model** is Off, Cheap and standard models (the default), or Any model.

### More with model tiers

A command of your own that runs in a sub-thread can name a tier on its model line: cheap, standard, advanced or default. The Let agents choose setting does not apply to commands you write.`;

const HAND_OFF = `A hand-off carries a long conversation's work into a fresh one. Use it when the conversation has done a lot, the meter is high, and the task is not finished.

Type **[/handoff](juggler:command/handoff)**. Juggler copies the conversation into a new one, marked "(continued)" until it gets a name of its own, and switches to it. The copy's history is folded into a summary, which becomes its first message. It waits there: press **Continue**, or add what to do next.

The original conversation is left exactly as it was.

/handoff will not start while a turn is running: wait for it to finish, or stop it first.

### More with hand-offs

- /compact keeps the same conversation and folds its older turns. /handoff makes a new conversation, so you keep the long one to look back at.
- Read the summary before you continue. If it left out something that matters, add it to your next message.`;

const PERMISSIONS = `When the agent runs the same kind of command over and over, such as the tests or git status, approving each one is noise. Allow it once.

On the approval card, **Yes + Don't Ask Again** runs the call and saves a rule. The button shows the rule, such as a command pattern, a folder or file edits, and calls that match it run without asking from then on. When a tool offers several, the narrowest comes first.

The permissions button under the message box (it reads **Edits on** or **Edits off**) lists what you have allowed:

- **Allowed paths**: folders the agent may work in.
- **Shell command patterns**: commands that run without asking.
- **MCP tools approved**: MCP tools that run without asking, once you have allowed one.

You can add a path or pattern there, or delete one. Each row you added has a scope button that chooses this conversation, its workspace, or all conversations.

### More with permissions

- A rule is narrower than a strategy. Auto-approve or YOLO stop the asking everywhere; a rule allows one kind of call.
- A hook can still make a matching call ask you, and a hook that denies a call wins over any rule.`;

// ── Make it yours ──

const SLASH_COMMANDS = `Type / at the start of the message box for a menu of commands. They act on Juggler itself, not on your code: start a conversation, fold a long one, check your setup.

- **/new** starts a conversation. **/duplicate** copies this one.
- **/compact** folds older turns into a summary. **/clear** empties the conversation.
- **/handoff** carries the work into a new conversation from a summary.
- **/thread** opens a sub-thread you talk to yourself.
- **/init** drafts an AGENTS.md. **/doctor** checks your setup: providers, MCP servers, instruction files. The agent offers fixes and changes nothing you have not agreed to.
- **/export** saves the conversation as an HTML page.
- **/preview** and a port, such as /preview 5173, pins a live view of a dev server's page (see [Web preview](juggler:help/web-preview)).
- **/shell** runs a command yourself, with no approval and no model call. Starting a message with ! does the same: ! npm test.
- **/commands** manages commands of your own. **/mcp** lists MCP servers.

### More with slash commands

- /compact typed while a turn runs waits for the turn to finish. /clear asks to stop the turn first, and /handoff will not start until it has finished.
- A command you run with ! shows as a call in the conversation, and the agent sees it with your next message.
- Type / and a name that does not exist yet to make it a command of your own (see [Your own commands](juggler:help/custom-commands)).`;

const CUSTOM_COMMANDS = `If you keep typing the same request, such as "review the staged changes" or "write a changelog entry for this", save it as a command and run it with /name.

Three ways to make one:

- Type / and a new name in the message box, then choose **New command “/name”…**.
- Open **[/commands](juggler:command/commands)**, or [Settings › Slash commands](juggler:settings/commands), and choose **New command…**.
- Ask the agent to save one. It shows you the whole command before it writes it.

A command is a markdown file: settings at the top, then the prompt.

    ---
    description: Review the staged changes
    run: subthread
    model: cheap
    ---
    Review the staged changes for bugs and missing tests. Focus on $ARGUMENTS.

$1 to $9 are the words typed after the name, $ARGUMENTS is all of it, and $$ is a dollar sign. **run** is send (the default), draft (puts the prompt in the message box for you to edit), or subthread, which can name its own model and strategy.

Commands for this project live in .juggler/commands, where they can be committed; commands for all your projects in ~/.juggler/commands (~/.config/juggler/commands on Linux). A project command wins over one of yours with the same name, and a built-in command wins over both. Saving the file is enough; there is nothing to reload.`;

const MCP = `An MCP server gives the agent tools for another system: an issue tracker, a database, a browser. Add one when you find yourself copying things between that system and the conversation.

[Settings › MCP servers](juggler:settings/mcp) › **Add server**:

- **Name**, and **Scope**: Global (all projects) or This project only.
- **Transport**: Local process (stdio) for a program on this machine, with its **Command**, **Arguments** and **Environment variables**; or Remote (HTTP) or Remote (SSE), with its **URL** and **Headers**.

A remote server that needs a sign-in waits until you press **Sign in** on its row. Each row also has Restart, Log, Edit and Delete.

A server listed in a project's .juggler/mcp.json does nothing until you trust it, and asks again if its command, address or headers change. That stops a cloned repository from starting programs on your machine unasked.

**/mcp** in the message box lists the servers; /mcp restart and a name restarts one.

### More with MCP

- Every tool a server offers is described to the model on each request. Click the context meter to see what each server costs. A server you rarely use can be switched off: Edit, then clear Enabled.
- A token does not have to be written into mcp.json. Put it in the project's .juggler/env.local.json, which is kept out of git, and write its name in the entry as \${NAME}.`;

const PROVIDERS = `Juggler uses models from the providers you already have: an API key, a subscription you are signed in to, or a model running on your own machine.

[Settings › Providers](juggler:settings/providers) › **Add account** offers four kinds:

- **Subscriptions**: Anthropic (Claude Code CLI), OpenAI Codex (ChatGPT plan), GitHub Copilot.
- **API keys**: Anthropic (API), OpenAI ChatGPT, Google Gemini, Mistral AI, Moonshot Kimi, DeepSeek, Z.AI GLM, OpenRouter, OpenCode Zen, Requesty, Straitly, Hugging Face, and Jev (TypeSafe), which answers yes-or-no and choice questions for Auto-approve and cannot chat.
- **Local servers**: Ollama, LM Studio, llama.cpp, LocalAI.
- **Custom**: an OpenAI-compatible endpoint, such as a company gateway, with its Base URL, an API key if it needs one, and request headers.

Logins already on this machine are listed first, ready to add with one click. A provider can have several accounts, except a local server.

Each account is its own group in the model menu, so a conversation uses whichever account's model you pick.

Keys are kept in credentials.json in ~/.juggler (~/.config/juggler on Linux), a file only your user can read.

Agents that speak the Agent Client Protocol are set up separately, in [Settings › ACP agents](juggler:settings/acp).`;

const HOOKS = `A hook is a rule that applies around every tool call, whatever the strategy: "ask me before anything touches migrations/, even in YOLO", or "run the linter before you finish".

The simplest hook is a markdown file in ~/.juggler/hooks (~/.config/juggler/hooks on Linux). The top says when it applies; the text below is what it says.

    ---
    description: Ask before anything touches migrations
    event: beforeTool
    input: migrations/
    verdict: ask
    ---
    Migrations are shared with production.

A hook applies at one of three points:

- **beforeTool**, before a call runs: deny it, make it ask you, or add a note for the agent.
- **afterTool**, after it runs: add a note to its result.
- **beforeFinish**, when the agent is about to finish: hold it for one more turn with something to act on.

A hook file cannot run anything itself. To have a formatter run after each edit, a beforeFinish hook can tell the agent to run it, or an extension hook can run it with code. A hook file can never allow a call either; that stays with you, your saved rules, and code.

Hook files are yours alone: a project cannot bring its own. Saving a file applies it at once.

### More with hooks

**Second look**, a built-in hook that is off by default (Settings › Extensions), has runs without you watching revisit uncertain decisions before they finish.`;

const EXTENSIONS = `Almost everything in Juggler is an extension: the tools, the commands, the strategies, the pins. Extensions of your own add more.

[Settings › Extensions](juggler:settings/extensions) lists every extension and what it provides. You can turn an extension, or one thing it provides, on or off for this project, and change its settings. Juggler Core, Juggler MCP, Chat, Web Search Services, GitHub and About Juggler come built in.

Your own extensions go in ~/.juggler/extensions (~/.config/juggler/extensions on Linux). The juggler command installs one from a repository, showing the permissions it asks for before you confirm:

    juggler ext add github.com/owner/repo

### More with extensions

To write one, no source checkout is needed:

- juggler ext init and a name makes an extension that loads as it is.
- juggler ext link and its folder loads it in development, reloading as you save.
- juggler ext validate checks it the way Juggler will.

An extension is a folder with a manifest and one file per thing it provides. Ask the agent how to write one: it can read Juggler's extension SDK and the built-in extensions' source.`;

// ── Reference ──

const SHORTCUTS = `Every shortcut is listed below, with the keys for this computer. The ones you have used are marked, and so are the ones whose keys you changed.

To change a shortcut, click its keys in Settings › Keyboard shortcuts and press the keys you want. A key another command has can be taken from it, and the same dialog removes a shortcut or puts back the original. Every pin type has an Open command there too: Git, Project files and Terminal come with keys, the rest are yours to give one.

Shortcuts belong to the computer, not the project. In the desktop app a change reaches every window; a browser keeps its own. What Enter does (**Send and new line**) and what Escape does while a turn runs (**Escape key**) are set on the same page.`;

const STORAGE = `Juggler keeps two kinds of things: what is yours, wherever you work, and what belongs to one project.

### Yours

In your Juggler folder: ~/.juggler on macOS and Windows, ~/.config/juggler on Linux. JUGGLER_CONFIG_DIR moves it.

- settings.json, your settings.
- accounts.json, your provider accounts, without secrets; credentials.json, the keys, readable only by you.
- mcp.json, MCP servers for all projects; env.json, variables every command gets.
- commands, hooks, skills and extensions folders.
- cache, which is safe to delete. On Linux it is ~/.cache/juggler instead.

Logs are kept somewhere else (see [Logs](juggler:help/logs)).

### The project's

In the project's .juggler folder. Some files are meant to be committed and shared: commands, skills, env.json, mcp.json and acp.json.

The rest is this machine's: conversations, MEMORY.md, env.local.json (the place for secrets, kept out of git for you), bash output, scratch copies and the bin. Juggler does not add .juggler to .gitignore; decide what to commit yourself.

Settings › Project files › **Keep project state outside the project** moves this machine's part to a folder of its own the next time the project opens. The files meant to be committed stay.

Files dropped into a message that are too large or not text go to .juggler-drops, which ignores itself in git and is safe to delete.`;

const LOGS = `Logs record what Juggler did. You need them when something goes wrong, and when you report a problem.

[Settings › Logs](juggler:settings/logs) shows the logs for the current session. Pick a file to see its latest lines, or press **Pin to Pinboard** to follow it live in a file pin, with the whole file to scroll through. Each file can be opened, its path copied, or its folder shown in your file manager.

They are kept outside your Juggler folder:

- macOS: ~/Library/Logs/Juggler
- Windows: %LOCALAPPDATA%\\Juggler\\Logs
- Linux: ~/.local/state/juggler/logs

There is app.log for the app, and a folder per project with server.log and a log for each conversation. A file is rotated at 10 MB, and logs untouched for 14 days are deleted when Juggler starts.

To report a problem, make it happen again, then zip the logs folder and attach it.`;

// ── Reference: fixing a problem ──

const TROUBLESHOOTING = `Find what you are seeing, and what to do about it.

### Nothing answers when I send

The agent needs a model to talk to. Check that [Settings › Providers](juggler:settings/providers) has an account, then pick one of its models in the [model picker](juggler:show/model-picker) under the message box (see [More providers](juggler:help/providers)).

**[/doctor](juggler:command/doctor)** checks your setup: providers, MCP servers, instruction files. The agent offers fixes and changes nothing you have not agreed to.

### It seems stuck

If a card in the conversation is asking you to approve a call, the agent is waiting for your answer (see [Approve what the agent does](juggler:help/approvals)).

Otherwise it may be running a long command. You can type while it works, and your message reaches it at its next step. Or [stop it](juggler:show/stop-button): everything done so far stays (see [Stop or steer a turn](juggler:help/stop-and-steer)).

### It is slow

Turns get slower as a conversation gets longer, because the model reads all of it every turn. The [context meter](juggler:show/context-meter) shows how full it is, and [/compact](juggler:command/compact) folds older turns into a summary (see [Watch the context meter](juggler:help/context)).

If the time goes on tests, run one test instead of the whole suite (see [Fast test commands](juggler:help/fast-tests)). A long command can run in the background while the agent carries on (see [Background tasks](juggler:help/background-tasks)).

### It keeps asking me to approve

Save a rule with **Yes + Don't Ask Again**, so calls like that one run without asking (see [Don’t ask again](juggler:help/permissions)). Or change how much the agent may do on its own with the [strategy picker](juggler:show/strategy-picker) (see [Strategies](juggler:help/strategies)).

### It did the wrong thing

[Stop it](juggler:show/stop-button), say what to do differently, and send. To try again from an earlier message, branch the conversation there (see [Branch a conversation](juggler:help/branching)).

### Something else went wrong

The logs record what Juggler did. To report a problem, make it happen again, then zip the logs folder and attach it (see [Logs](juggler:help/logs)).`;

// ── Reference: what's new ──

const WHATS_NEW = `Things worth knowing about, some new and some easy to miss.

<!-- Picked by hand from CHANGELOG.md before each release (REGEN-CORPUS.md, "The help guide"): highlights, not the latest entries, and no version numbers. -->

### Getting help

- **This guide** suggests what you have not tried yet. ⌘/ on a Mac, Ctrl+/ elsewhere, opens it on [Keyboard shortcuts](juggler:help/shortcuts).
- **[/doctor](juggler:command/doctor)** checks your setup (providers, MCP servers, instruction files) and offers fixes. It changes nothing you have not agreed to.

### While you work

- **Quiet transcripts.** Fold each turn's work into one item and read just your messages and the answers; open the item when you want the steps (see [Transcript detail](juggler:help/transcript)).
- **Your own shortcuts.** Change the keys of a shortcut, and open Git, Project files or a terminal from the keyboard (see [Keyboard shortcuts](juggler:help/shortcuts)).
- **Hear your agents work.** Choose Soundscape on the header's bell to hear your agents working as quiet ambient sound, with a call when one needs you. Pick a soundscape in [Settings › Notifications](juggler:settings/notifications).
- **See where the tokens go.** Click the [context meter](juggler:show/context-meter) to see what each turn reads: tools, MCP servers, instructions, the conversation itself (see [Watch the context meter](juggler:help/context)).
- **Cheaper models for side work.** Sub-threads, conversations the agent opens and your own commands can run on a cheap, standard or advanced model (see [Cheaper models for side work](juggler:help/model-tiers)).

### On the Pinboard

- **A terminal.** The [Terminal pin](juggler:pin/terminal) is a shell in the project that keeps its history when Juggler restarts.
- **Search.** The [Search pin](juggler:pin/search) finds text in the project's files or in past conversations. ⇧⌘F on a Mac, Ctrl+Shift+F elsewhere, opens it.
- **GitHub.** The [GitHub pin](juggler:pin/github) lists issues, pull requests and Actions runs, and hands one to an agent to investigate, fix or review.
- **See your app running.** A Web preview pin shows a dev server's page live, from any device (see [Web preview](juggler:help/web-preview)).

### Setting up

- **ACP agents like any model.** An agent that speaks the Agent Client Protocol shows in the model picker with the models it offers, and asks for its approvals in the conversation. One from a project waits until you trust it ([Settings › ACP agents](juggler:settings/acp)).
- **Other devices.** [Settings › Connectivity](juggler:settings/connectivity) shows the ways in, new devices and who can connect. A device pairs with a password, a one-time code, or by asking. One paired at an IP address moves onto this computer's .local name, so an IP change does not break it.`;

/**
 * Markdown bodies by topic id. English, and not translated messages.
 * @type {Readonly<Record<string, string>>}
 */
export const TOPIC_BODIES = Object.freeze({
  'first-message': FIRST_MESSAGE,
  'approvals': APPROVALS,
  'stop-and-steer': STOP_AND_STEER,
  'context': CONTEXT,
  'conversations': CONVERSATIONS,
  'strategies': STRATEGIES,
  'models': MODELS,
  'threads': THREADS,
  'pinboard': PINBOARD,
  'web-preview': WEB_PREVIEW,
  'transcript': TRANSCRIPT,
  'workspaces': WORKSPACES,
  'attachments': ATTACHMENTS,
  'branching': BRANCHING,
  'instruction-files': INSTRUCTION_FILES,
  'memory': MEMORY,
  'fast-tests': FAST_TESTS,
  'skills': SKILLS,
  'background-tasks': BACKGROUND_TASKS,
  'model-tiers': MODEL_TIERS,
  'hand-off': HAND_OFF,
  'permissions': PERMISSIONS,
  'slash-commands': SLASH_COMMANDS,
  'custom-commands': CUSTOM_COMMANDS,
  'mcp': MCP,
  'providers': PROVIDERS,
  'hooks': HOOKS,
  'extensions': EXTENSIONS,
  'shortcuts': SHORTCUTS,
  'troubleshooting': TROUBLESHOOTING,
  'whats-new': WHATS_NEW,
  'storage': STORAGE,
  'logs': LOGS,
});
