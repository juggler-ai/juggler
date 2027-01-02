# Changelog

All notable changes to Juggler are recorded here. 
- We only list high level changes which are *of interest to users*
- We only include changes *from the last release* (not within the current release).
- The most important user-facing features come first in each list; trivial fixes come last
The project follows semantic versioning.

## [Unreleased]

- Enrich button (⌘I) rewrites your prompt with detail and context before sending
- Headless Linux download: the server with its own Node, no desktop libraries needed
- Conversations the agent opens start on the default strategy; Settings → Sub-agents can inherit it or the model
- ACP agents can use Juggler's tools via `toolOverrides`; `juggler acp-hook` refuses their own
- `juggler run` gives bash commands two minutes by default, up from 30 seconds
- Fixed TaskOutput waits over five minutes failing in `juggler run`
- A failed `create_thread` call now reports its error to the model
- Fixed ACP sub-agents not receiving the question they were asked
- Fixed Anthropic tool calls with garbled arguments running with none instead of retrying
- Fixed Claude Code turns failing when the model shortened Juggler's tool names
- Fixed out-of-quota errors from OpenAI-compatible providers being retried as rate limits
- Fixed emoji counting double toward the conversation and workspace name limit
- Fixed `env.local.json` not being kept out of git in a linked worktree or submodule
- Fixed quitting on a busy machine losing unsaved drafts
- Fixed a slow desktop start being killed as a window that never appeared

## [0.9.1] - 2026-12-31

- Quiet transcript mode folds each turn's work away, leaving messages and answers
- Keyboard shortcuts are editable in Settings; new keys open Git, Project files, Terminal
- Experimental feature: Soundscapes: hear your agents working as ambient sound (enable it from the bell button)
- Gemini Helium supported, with its five thinking levels from minimal to xhigh
- Hugging Face provider, using the Inference Providers router and HF_TOKEN
- `juggler run` takes `--model`, `--thinking` and `--shell-timeout`, reports token usage, and writes ATIF trajectories
- Custom endpoints can declare their reasoning levels and send reasoning back to the model
- Connectivity shows ways in, new devices and who can connect at a glance
- Devices can pair with a password, or skip pairing on LAN after a warning
- Paired phones follow this computer's .local name, surviving IP changes
- Says when macOS blocks Juggler from the local network, with a link to fix it
- ACP agents work like any model: pick them in the picker, approve their actions in chat
- A project's ACP agents wait until you trust them before they run
- Reading a background task's output waits for it to finish, instead of the agent polling
- Fixed very large conversations taking minutes to open
- Fixed long conversations stalling the agent and leaving viewers stuck on "Receiving"
- Compacting no longer copies the conversation's whole history again each time
- Viewers resume loading a large conversation after a dropped link, not restart
- Warns when a conversation grows very large, and offers a hand-off
- Remote viewers get Download for files, in place of Open and Reveal
- First-run setup spots Ollama or LM Studio and says what's left to start them
- Fixed a failed bin or delete hiding a conversation that still exists
- Fixed Claude Sonnet 5.6 failing every request when thinking is set to off
- Fixed grep and symbol search being several times slower than needed on Windows
- Fixed images never reaching GLM-5.4, GLM-5.3 Flash and GPT Daybreak models
- Fixed images never reaching Gemma models on Gemini
- OpenCode Zen's newest Claude, GPT-6, Gemini 4 and Kimi models use their full context windows
- Fixed GitHub pin's Refresh leaving an open run's jobs out of date
- GitHub pin cancels Actions runs in progress, and keeps its place across tab switches
- New conversations warn when project memory is large, and say how to trim it
- Attaching an image for a model that can't see images now says so
- Fixed a typed message sometimes vanishing when switching conversations
- Fixed Running tasks pin's graphs restarting whenever another pin was shown
- New conversations offer a large Help button in place of rotating tips
- The agent is told when project memory grows past 40,000 characters and duped memory items
- Fixed closed pinboard windows reopening at launch in windows on a paired server
- Fixed a project's window sometimes stuck on "Opening…", mostly on remote servers
- Alerts now sound for conversations whose tabs haven't been opened yet
- Grouped transcripts keep approvals and questions in sight instead of inside tool groups
- MCP and ACP settings fields no longer autocorrect or capitalise commands and arguments
- Fixed Enter not sending on touchscreen laptops with a trackpad or mouse

## [0.9.0] - 2026-12-21

- LaTeX math in replies renders as formulas: `$…$`, `$$…$$`, `\(…\)` and `\[…\]`
- GitHub pin: open issues, pull requests and Actions runs, each one click from an agent
- Terminal pin: shells on the Pinboard that keep their history across restarts
- Running tasks pin shows the machine's OS, CPU, memory, disk and network
- Web preview pin: see a dev server's page live, even from another device
- Search pin (⇧⌘F): find text in the project's files or across past conversations
- LAN, tunnel and proxy access ask each new device to pair; your own Tailscale devices connect directly
- Rename files and folders in the project files browser (F2 or right-click)
- Fixed Claude Code sub-threads reporting a false "Compaction can't make room" error
- Fixed Claude Code usage meters missing with Claude Code 2.1.352 and later
- OpenAI-compatible endpoints pick up image support and reasoning levels from their model lists
- Requesty and Straitly providers, with Requesty's monthly spend and limit
- Fixed window shortcuts like ⌘K and ⇧⌘J not working while the Pinboard is open
- The Pinboard opens and closes with ⌘P / Ctrl+P instead of ⌥⌘P
- The Pinboard reopens on the tab it was showing when the window closed
- New projects' pinboards start with Project files, Git, Running tasks, Terminal and Help
- ⌘1–9 now switch between windows, remote servers' included, rather than sessions
- The Pinboard's file editor matches each file's indentation and can wrap long lines
- The file editor has a status line, a Markdown/HTML preview (⇧⌘V), and an unsaved-changes dot
- Leaving the file editor with unsaved changes offers to save them, not just discard
- File pins follow growing logs live, even outside the project or in ignored folders
- File pins keep your scroll position when the file changes, and show terminal colours
- File pins open files over 10 MB at their end instead of refusing them
- Conversation footer's log button and Settings → Logs pin the log to follow live
- Fixed the context meter showing the pre-compaction size until the next turn
- Fixed ctrl-click in the files browser opening the file as well as its menu on macOS
- Fixed Move to Trash failing on Windows for folders that contain subfolders
- DuckDuckGo is listed with the other search services, under Web Search Services
- Show or hide a provider's models all at once, or just those matching the filter
- Remote windows show the Relaunch button too when a new build is installed

## [0.8.7] - 2026-12-15

- GPT-6.2 and GPT-6.3 models available through Codex (ChatGPT plan)
- Response speed (tokens per second) shown in the Usage card and transaction view
- Lots of UI/UX improvements to the git client
- Lots of UI/UX improvements to the project files preview panel, including file deletion
- New /doctor command checks your setup and offers fixes
- macOS: windows reopen on their own Spaces after quitting, with the same displays
- A mistyped slash command stays in the message box for correcting
- Clicking a suggestion over a typed message keeps it in history and undo
- Empty thinking rows such as a lone `" "` from DeepSeek are hidden
- Fixed a tool bottleneck on a busy Mac

## [0.8.6] - 2026-12-11

- Remote MCP servers can sign in through your browser (OAuth)
- MCP server configs can read secrets from variables, written `${NAME}`
- Remote MCP servers from a project's mcp.json wait until you trust them
- Clicking the token meter shows where tokens go: MCP servers, tools, instructions, provider
- Files pinned on the pinboard can be edited and saved in place
- New conversations show their starting token cost when tools make it large
- Plan approvals let you add a note for the agent when you approve
- Optional Fresh Context lets agents swap their context for a note (Settings › Extensions)
- Enter can start a new line instead of sending; ⌘/Ctrl+Enter always sends
- Agents can run threads and new conversations on your cheap, standard or advanced model
- Commands can name a model tier, such as `model: cheap`
- Commands whose model is unavailable stop instead of using the conversation's model
- Settings, accounts and MCP servers saved by newer versions survive using older ones
- Starter prompts suit the project's git state; long conversations suggest a hand-over
- Linux: the desktop app updates itself in place, like macOS and Windows
- macOS: windows return to their own Spaces when Juggler restarts or updates
- macOS: the Dock icon's right-click menu has New Window
- Settings' default-model picker lists accounts added since the panel opened
- A half-filled MCP server or ACP agent form survives closing Settings
- Settings' Defaults tab is split into Models, Conversations and Sub-agents tabs
- `$` skills and `/` commands match anywhere in names, then descriptions
- Z.AI conversations start on GLM-5.4 by default, not GLM-4.5
- GPT-6.3 Astra supported, with its full context window and reasoning levels
- Fixed compaction failing with "final call returned no summary"
- Fixed conversations growing with every compaction until they could no longer open
- Fixed /compact timing out on long conversations
- A long conversation compacting or opening no longer pauses your other conversations
- Closing the window stops a conversation copy, and a stopped copy leaves nothing behind
- A loaded skill's own files are readable without granting its folder
- Fixed skills installed as symlinked folders not being found
- Fixed Enter sending the message while confirming Japanese, Chinese or Korean input
- Fixed the agent pinning a second copy of something you'd already pinned
- Git Review is clearer, stays up to date, and History compares commits in place
- The Git pin keeps its Refs sidebar at more sizes, with fewer layout glitches
- Markdown and HTML file pins have a Source button in their toolbar
- SVG previews scale to fit the view, and zoom by pinch, Ctrl/⌘-scroll or buttons
- Fixed agents refusing to open threads inside threads you nested yourself
- Fixed Claude Code turns stalling when an MCP server starts mid-turn
- Fixed Claude Code moving large tool results to files sub-agents can't read
- Fixed stopping a background task leaving the processes it started running

## [0.8.5] - 2026-12-04

- Conversations the agent opens start with the opener's strategy, model, permissions and loaded skills
- A group's panel sets the model, strategy, prompt, file edits and start skills its new conversations get
- Permissions can be granted for a whole group, besides one conversation or all of them
- Hooks can hold a finishing agent for one more turn
- OpenRouter conversation cost shows in the context meter's tooltip; extensions can read it
- Sub-agents and `juggler run` can recheck unsure decisions: Settings → Extensions → Juggler Core → Hooks → Second look
- Git pin's changed files are grouped by folder
- Git pin can delete a branch from its remote, from the branch's menu
- Git history can move a commit up or down, from its menu or Alt+↑/↓
- Copying or promoting to a new tab also carries the strategy and system prompt
- A background command's row keeps pulsing until the command finishes
- Fixed the $ skill menu offering skills added after the conversation began
- Fixed a skill loaded twice in one conversation adding its instructions twice
- Fixed approval buttons such as "Discuss further" taking focus from the message box
- Pinboard tab names get room to show in full; the kept-open list is resizable
- `/new` opens the new conversation in the group it was typed in
- New projects' pinboards also start with the Project files and Environment tabs
- Fixed zooming in letting a wide pinboard cover the whole window
- Compaction summaries keep your requests in your own words, and what was already ruled out
- Automatic compaction prefers to run between todo items or plan steps
- While a command runs, the footer shows its own time as well as the turn's
- The footer says how long the last turn worked
- Fixed the turn timer counting approval waits, sleep, and time since a stopped turn
- Fixed long conversations with many sub-threads slowing the whole app down
- Extension settings say when web search isn't using a service you've set up
- Fixed deleting from a stopped conversation asking to stop the current turn
- Fixed saving a long conversation to a slow disk holding up the whole project

## [0.8.4] - 2026-11-30

- LAN servers can be listed and opened from https://juggler.studio/sessions in any browser on your network
- Pinboard redesigned: colour-coded side rail, card picker, tabs in a popped-out board's title bar
- Pinboard can be docked beside the conversation and stay open across launches
- Question cards let you add a note to the option you pick
- Downloads and binaries are less than half their former size!
- Any queued message can be moved back into the message box to edit
- Git pin's conflict banner can hand the conflicts to a new conversation
- Git pin's Refs list nests repositories, colour-codes refs, and shows tracking
- Large or binary dropped files are saved to the project for the agent to read
- Video uploads and conversation imports over 32 MB are now allowed
- Fixed the switcher's new-window button in windows connected to another computer
- Fixed sessions stopping under app windows left in the background or asleep
- Fixed tools on a busy machine failing just as they started running
- Fixed Escape leaving a heavy command running after marking it stopped
- Quit, update-restart and relaunch prompts name the background tasks they would stop
- The agent pinning a file it already pinned reveals that pin instead of adding a copy

## [0.8.3] - 2026-11-26

- Import Claude Code, Codex, Pi and OpenCode conversations on first launch.
- Coloured window borders can be enabled to tell projects apart
- Added a "Chat" strategy: web-searching conversations with their own identity that can't change the project
- Loads of improvements and fixes to the new Git client pinboard panel
- JUGGLER_SERVER_DIR variable can be used to run a separate server, sharing config, e.g. one per sandbox
- Extension SDK: `services.git` is gone; call the git tool through `services.ops.client`
- Switching strategy asks first when it would re-read a long conversation's cache
- Long conversations use much less disk space
- The Usage card shows usage for a second Codex, OpenRouter, DeepSeek or Z.AI account
- Fixed problems loading conversations on slow disks, and
- Optimised save time for often-compacted conversations
- Compacting during one long task frees most of it, not just a few thousand tokens
- Replies budget at most 64k output unless you set Max output, so compaction starts later
- Filenames on read, edit, write, search and file cards open on the Pinboard
- No more repeated compaction attempts when tools fill the window; a notice explains instead
- Windows opening while the computer is busy no longer show "This session stopped"
- "Preparing request" says when the engine is busy or slow, instead of looking stuck
- On Windows, Ctrl+Shift+N opens one window, not two
- Sub-agent runs no longer occasionally fail the moment they start
- Settings → Project files can delete transaction records older than a chosen age
- Claude models via OpenRouter use prompt caching, and show cache writes
- Extension SDK: strategies can hide controls; extensions can ship identity presets
- Attaching a video says the model can't take video, instead of "Couldn't read"
- Threads using different models no longer cancel each other's replies
- Shell commands typed as `! cmd` or `/shell cmd` can be scheduled to run later

## [0.8.2] - 2026-11-20

- The Git pin has grown into a full git client: staging, commits, branches, worktrees, push/pull, commit graph, reword/squash/drop, blame, reflog undo, conflict resolution, auto-generated commit messages
- Web search can now use Tavily, Brave, SearXNG, DeepSeek, Bocha or Zhipu, in your order
- Added a prompt history button: search, reuse or delete past prompts; ⌘S/Ctrl+S sets a draft aside
- Windows: Update & restart reopens Juggler; an update that fails offers the installer
- Launching Juggler while it runs opens a new window; Windows taskbar menu adds New Window
- Skills with 'disable-model-invocation: true' are yours to start with $name, never the model's
- Open projects in another window directly from the project chooser
- Clearing a prompt with Escape keeps its images in the prompt history
- Pinboard Pop-out works in windows connected to another machine's server
- Popped-out pinboards reopen only on the machine that popped them out
- Deleting a conversation keeps its popped-out pinboards open, dropping only its Plan and Todo tabs
- Popped-out pinboard windows have their own zoom buttons
- Ctrl+Tab switches between pinboard tabs while the pinboard is open or popped out
- /compact during a running turn waits for it to finish instead of stopping it
- An app and another machine's server that don't fit say which to update, not "Not Found"
- About shows the desktop app's version beside the server's when they differ
- An in-app update can be cancelled mid-download, or its download discarded
- Leftover wails-update-* folders beside the app are cleaned up at launch
- Closing a tab no longer makes a later tab jump past a workspace box
- Pressing a menu's button again closes the menu instead of reopening it
- Exa now answers WebSearch, replacing its separate exa_search tool; your key carries over
- Settings → Connectivity says where the server is and places clients relative to it
- Remote windows show the LAN address or tunnel link they came in by
- The sessions page header has zoom, theme, and Settings for this computer
- Settings → Project files: "Keep project state outside the project" saves again

## [0.8.1] - 2026-11-15

- Faster loading and much lighter traffic over remote and slow connections
- Add several accounts per provider and choose one per conversation
- On Windows and Linux, double-clicking the title bar maximises or restores the window
- Reads AGENTS.md from subfolders as the agent works there, plus .local and global ones
- Pinned or mentioned folders inside a gitignored directory no longer show as empty
- Project files and pinned folders are a file browser: click to preview, sizes, git status, filter
- A stalled engine whose reload fails is reloaded again, instead of staying dead
- A command re-run after an engine reload no longer runs twice; Stop ends every copy
- A heavily loaded Mac no longer gets its tool engine reloaded mid-command
- A tool call finishing in under half a second shows "0s", not a blank time
- Background commands and monitors show how long they ran, not how long they took to start
- Quitting or restarting to update asks first when background tasks are running
- Closing the last window asks first, as quitting does, when work is running
- Background tasks keep running after their project's window is closed
- Worktree panel shows unlanded commits, and lands work by rebase or merge, submodules included
- Long-running conversations tell the model when the date changes
- Theme and zoom are per window again; changing one window no longer restyles the others
- Option to keep conversations and other local state outside the project folder
- A window on another computer's server shows that computer's name, not its IP
- A connection that keeps dropping no longer hides Stop trying or reconnects forever
- Claude Opus, Sonnet and Haiku 5.5 no longer fail on Continue or forced tool calls
- A pinned HTML page fills the pinboard's height instead of a fixed share of the window
- Serving Juggler under a reverse proxy's path works again; `--base-path` for proxies without `X-Forwarded-Prefix`
- The sessions page works behind a reverse proxy that requires signing in
- `--port-strict` makes the server fail on a busy port instead of moving
- @-mentioned and tool-read PDFs reach the model as text, instead of a "fake worker" error
- With Claude Code CLI models, the token count updates during a turn, not only after
- The busy spinner's clubs catch fire once a conversation's context passes 250k tokens
- PDFs dropped into the composer are attached as their text
- The agent can rename or move its project folder; windows follow it there
- Dropping a file no longer warns of a cache miss that doesn't happen
- Dropped files taken out of context or folded by /compact can be restored by the agent
- OpenAI Responses tool calls no longer lose their arguments and run empty
- A long OpenAI reasoning stream cut off by the server is retried instead of failing
- An OpenAI conversation interrupted mid-reasoning can be continued instead of failing every request
- Images a tool showed the model appear in that call's properties panel
- Re-checking a provider's sign-in shows the result even when the check is slow
- YOLO mode no longer starts asking for approval partway through a conversation
- Persistent monitors run until stopped instead of being killed after 20 minutes

## [0.8.0] - 2026-11-08

- Total refactor of juggler's server/network stack - instead of running a server per session, there's a server per machine and this manages multiple sessions
- Each project has a stable link, so bookmarks and other devices always find it
- `! command` (or /shell) posts a bash call you run yourself, no model call
- Running bash calls have a Stop command button in their properties panel
- New Slash commands settings page lists built-in and custom commands, with editing
- Improvements to UI layout of the composer box, column handling and mobile layouts
- Undo and Redo buttons move from the header to the conversation's footer
- File paths in your messages, thread summaries and bash commands are now clickable
- Reasoning from Mistral-hosted models shows as thinking instead of raw JSON
- Anthropic model lists include every model, not just the API's first page
- One Undo after compacting a long conversation restores its full history again
- /compact keeps recent turns verbatim, set in Settings; `/compact all` folds everything
- /compact in a sub-thread compacts that sub-thread, and long sub-threads offer it
- Quick successive edits, and a reply with its tool calls, undo as one step even when busy
- Long files are no longer shown cut short in a panel about 100 lines tall
- Double-clicking Duplicate or Fork makes one copy, and shows "Duplicating…" meanwhile
- Codex no longer rejects non-JWT access tokens as expired
- A rejected Codex sign-in says how to sign in again, not to check an API key
- `JUGGLER_CODEX_BASE_URL` points the Codex provider at another endpoint
- `SSL_CERT_FILE`/`SSL_CERT_DIR` now replace the system certificate store on macOS and Windows
- An update that can't fully replace Juggler.app restores the old app instead of leaving it empty
- Each in-app update logs its steps to `update-helper.log`, beside `app.log`
- Clicking Juggler's Dock icon no longer opens a blank window whose Quit ends a session
- Logging out of macOS waits for Juggler to shut down instead of being cancelled
- A bash command killed by its timeout always reports the timeout, never a clean finish
- On Linux without a session D-Bus, Juggler starts instead of exiting
- On a very busy machine, Juggler waits for its engine to load instead of quitting
- Mouse back/forward buttons no longer navigate desktop windows off their page
- A window showing a non-Juggler page gets a bar to move it and return to Juggler
- Resizing a window no longer drags the window beneath it as the pointer crosses it
- Juggler's windows on Windows show the Juggler icon in Alt-Tab and the taskbar
- Juggler's windows on Linux have a thin border, so light themes don't merge into the desktop
- The Linux tarball's `install.sh` adds Juggler, with its icon, to the application menu
- Editing an MCP server's config restarts it; the agent can restart servers too
- Subfolder workspaces can be closed from their right-click menu or panel
- An agent's pin of a file outside the project offers a Show button
- Tapping the strategy, model or thinking shortcut leaves its menu open for the arrow keys
- Asked for threads you'll steer yourself, the agent creates threads, not new tabs
- Conversations the agent opens can no longer exceed the 100-open-tab limit

## [0.7.9] - 2026-10-28

- Usage-limit errors that give a reset time offer to auto-continue then
- File paths in replies are clickable and open the file on the Pinboard
- Long conversations offer Compact and Hand off buttons beside the context meter
- New /init drafts an AGENTS.md; projects without one are offered it
- Occasional hints for features you haven't found, gone once you use them
- Custom endpoints suggest models.dev providers, filling the URL and each model's limits
- Running tasks pin lists every conversation's commands, foreground too; click to jump
- After repeated approvals, the approval card suggests switching to Auto-approve or YOLO
- Claude Code conversations recover from a lost tool result instead of hanging; Stop always works
- The interface is available in Japanese, Korean, German, French, Spanish, Brazilian Portuguese and Simplified Chinese, under Settings → Language
- Up to 100 windows can be open at once, up from 11 (or 2 on Windows)
- A window whose server fails to start says why instead of never appearing
- A window whose remote server has been gone a minute shows "Can't reach the server"
- Per-project environment variables for every command, set in files or the Environment pin
- New-workspace dialog: found trees no longer add a second Tab stop to the list
- Background bash runs open the Running tasks pin from their panel or selected badge
- The message box stays short on phones; an expand button opens it full-height
- GLM, DeepSeek, Kimi and local models see their own earlier reasoning across tool calls
- Ctrl+Tab returns to the last-used conversation; hold Ctrl to pick from recent ones
- Images are left out for models that can't take them, instead of failing the request
- GLM-5.2 and GLM-5.3 get their full 128k Max output
- `juggler run` offers no tools that wait for a user, and refuses calls that would
- A `juggler run` reply cut off at Max output before acting is told to continue
- A model call still streaming output is no longer cut off after 30 minutes
- run_code and query_code programs no longer stall for seconds on busy Windows machines
- Windows commands run in Git Bash when installed, falling back to WSL
- `juggler run` no longer hangs when its new conversation syncs before it opens
- `juggler run` no longer sometimes refuses its prompt as "no provider configured"
- One undo always takes back a finished sub-thread's reply together with its result
- A duplicated conversation can no longer open empty in another window
- Unreachable servers and locked projects open a normal, draggable window explaining why
- API errors from GLM and other OpenAI-compatible providers show the provider's reason
- Custom endpoint headers can include `{{sessionId}}`, a per-conversation ID
- Fork a new conversation after any assistant reply, not only at your messages
- Auto-approve waits longer for a slow or busy reviewer; deciding yourself cancels it
- Resumed Claude Code sub-threads no longer start out of budget, or with an empty reply
- Scheduled sends now fire from the server, even with every window closed
- Your own send-mode slash commands can be scheduled; others say why they can't
- Queued messages left behind by a restart now get answered
- Settings shows long model names in full, in a wider models and limits list
- Deleting items mid-turn asks before stopping the turn; running tools are deletable
- A server whose main thread recovers from a long stall is no longer restarted

## [0.7.8] - 2026-10-23

- Dropped connections, cut-off streams and provider server errors now retry automatically
- A retried reply replaces the half-answer the failed attempt had shown
- Simplified Chinese translation; choose it under Settings → Language
- Settings has a Language tab, first and marked 文A, listing each language in itself
- Session ▸ Connect to Server… opens a window onto another machine's server, reopened at launch
- Windows and Linux: the “…” menu has app commands and Exit, which restores all windows
- Quitting, or signing out of Windows, reopens every window next launch, not just some
- `@` mentions skip code and paths that don't exist, so `@scope/package` attaches nothing
- Large images are scaled down before they're sent, so photo batches no longer stall
- Long image-heavy conversations leave out their oldest images to keep requests sendable
- A request over the provider's size limit no longer compacts history trying to fit
- The context meter counts tool-only calls, so it no longer shows stale sizes
- Models reporting no output limit get a larger Max output on large windows, up to 64k
- Settings shows the number Max output's "auto" resolves to, and how it was derived
- An output-limit notice explains a derived Max output and the context window it came from
- A reply cut off at Max output offers a one-off retry with double the limit
- While a reply streams, the status shows its tokens against Max output
- Auto-approve can judge tool calls with a decision model chosen in Settings
- Extension op `decide` asks a decision model yes/no, choice and score questions
- Theme and zoom are per machine, and survive reconnecting to another server
- Long-pressing text on Android no longer opens a Copy menu over the selection
- Resizing a column no longer resizes every other column; widths are kept per depth
- Double-tapping the composer's ⋮ or / button no longer opens two menus
- Cancelling or deleting a sub-agent beside running siblings now stops its model calls
- A window whose server dies now restarts it instead of reconnecting forever
- Slow startups, like logging in with apps reopening, no longer shut the server down
- Extension ops `stat`, `mkdir`, `getTree`, `expandDirectory` and `fileHash` accept an AbortSignal
- Extension shell ops take camelCase ids (`taskId`, `shellId`, `convId`); snake_case still works
- Packagers can set `JUGGLER_UPDATES_MANAGED_BY` to hand updates to their package manager
- WebSearch retries when DuckDuckGo rate-limits it, and says so if that persists
- Firefox: undo now reverts a large paste in the prompt box
- Extension SDK adds `formatTokens`, menu-keyboard and live-task-output helpers, and `hasStrategy`
- A failed auto-name toast says why, such as an expired login and how to renew it
- Usage meters no longer show a reset window's old figure, and flag failed refreshes
- A conversation that never pauses, like a long streaming turn, is still saved every 10s
- Windows with WSL: worktree workspaces show their git status instead of "No git repository"

## [0.7.7] - 2026-10-17

- New run_code tool: a mutating version of query_code, to give full "code mode" features
- New --allow-host flag serves Juggler behind a reverse proxy such as tailscale serve
- Export a conversation as a self-contained HTML page to share, from its tab menu or /export
- Copy a whole conversation as Markdown from its tab menu or footer
- New sidebar progress card shows plan and todo progress; click to open in the Pinboard
- Under the hood, refactored the codebase ready for i18n
- Sub-agent run budget is now settable in Settings → Defaults, and defaults to 1M tokens
- Git pin reviews any scope: staged, unstaged, branch, last commit, or a git diff range
- batch_read's properties panel lists files with open, copy, reveal and pin buttons
- LAN servers answer to local names like `juggler` or `mymac.local`, not just IPs
- A refused hostname's error names it and gives the `--allow-host` flag that admits it
- Turns cut off by a provider's server mid-stream are now retried automatically
- Fixed a turn started while a conversation loaded getting the wrong strategy's tools
- Fixed tools briefly "unavailable" after toggling a plugin or reloading an extension
- Denying a tool call also stops approved calls still waiting their turn
- Remote viewers keep their own sound, Escape and diff settings instead of changing the desktop's
- Fixed Claude Code cutting long tool descriptions short; the model now sees them whole
- Fixed auto-compaction stalling when a file or other context item was added mid-conversation
- query_code says what is already in scope when a script reaches for Node's modules
- Re-running a tool mid-turn stops the turn first, then continues from the new result
- A still-running tool can no longer be deleted on its own from its panel
- Fixed query_code rewriting the text "import(" inside a script's strings
- run_code and query_code programs can show the model images with `image()`
- MCP tools' images now reach the model instead of an `[image]` placeholder
- WebFetch on an image URL returns the image itself, not garbled text
- Fixed a message queued while busy rarely losing its image or vanishing
- Screen readers announce the composer's command, skill and actions menus as menus
- Fixed busy conversations jumping down the list when an agent started a new one
- New conversations' tips can be turned off; "Suggest prompts" now covers starter prompts too
- Pre-approve a global MCP server in Settings so its tools never ask
- "Don't ask again" on an MCP tool now covers every conversation in the project
- The automatic cheap model runs at its lowest reasoning level, so auto-approve answers in time
- A cheap model that reasons away its whole budget says so instead of silently declining

## [0.7.6] - 2026-10-09

- Tool hooks: deny, hold or annotate any tool call, from extensions or `~/.juggler/hooks`
- Fixed the Bin count dropping by two when restoring or deleting one conversation
- A send refused for having no model no longer locks undo and New Thread
- Arrow keys in a diff's context dropdown no longer also move the conversation selection
- Alt+Up/Down move the conversation selection, even while typing in the message box
- On Linux, an MCP server added in Settings reaches the model without a restart
- Escape now stops a running query_code script instead of letting it run on
- query_code returns what a script prints with `console.log`, even when it fails
- `@` file completion lists the conversation's workspace, not the project
- Git status card and Git pin name the workspace whose tree they show

## [0.7.5] - 2026-10-06

- Improved the file attach icon and made non-images join as text snapshots
- Hovering a cut-off conversation or workspace name in the sidebar shows it in full
- Every menu, right-click ones included, shares one tighter, less rounded style
- Right-clicking a tab group offers Ungroup and Delete group
- Image viewer zooms with trackpad pinch, Ctrl-scroll, keys or toolbar, and drags to pan
- Claude Code without its CLI installed greys out instead of failing every turn
- A missing-CLI error offers another model and Provider settings, not just Retry
- The claude CLI is found in nvm, fnm, bun, pnpm, volta, mise and asdf installs
- Ollama models now honour a raised Max output tokens instead of stopping at 4096
- Auto-approve's reviewer can be set to balanced, relaxed, or your own custom policy
- Extension settings gain a multi-line text type and can appear on a capability's page
- Usage meters only redden past pace, and less so early in the window
- Run through a symlink, juggler still finds the desktop app, so w opens a window
- Re-mentioning a changed file updates its snapshot instead of adding a second copy
- A re-invoked sub-agent's elapsed timer starts from zero, not its previous run
- Strategy SDK's continueConversation into a sub-thread now resolves when that thread answers
- A juggler-app window opened with --url switches projects in place instead of failing silently
- A crash inside one turn now stops that turn with an error, not the whole app
- Adding AI assistant files now says what it added, or that nothing was new
- Tips moved from a sidebar card to new conversations, with ‹ › to browse them
- Maximised or fullscreen windows on Linux and Windows no longer show resize edges
- In the desktop app, Add context item → File Content opens the native file chooser directly
- Popped-out pinboards no longer count as other connected clients
- A pinboard pop-out the app fails to open now says so instead of doing nothing
- Rewinding or deleting a single item now offers Undo too
- Undo keeps working after a delete or autocorrect next to a pasted-text pill

## [0.7.4] - 2026-10-02

- Codex and Copilot subscription providers can now be switched off in Provider settings
- Ollama models that can think now offer thinking levels, including off
- On Windows, a slow-starting WSL no longer leaves commands failing until restart
- LocalAI pointed at an LM Studio server says so and offers a one-click switch
- Provider model lists are easier to find, and open when a context window is assumed
- Token-limit columns have headings, and their tooltips explain where each figure came from
- The file viewer plays video and audio, and shows BMP, AVIF, TIFF and HEIC images
- Binary files over 10 MB open in the file viewer instead of reading as missing
- Images the read tool opens now reach the model, instead of failing to upload with HTTP 404
- Redesigned the tab UIs
- On touch, hold a tab or workspace to reorder it, or release in place for its menu
- The automatic default model on Codex is now Sol, not the pricier Astra
- GPT-6.1 Sol on the ChatGPT plan now offers thinking levels

## [0.7.3] - 2026-09-30

- New workspace type "Group" for organising conversations, with no worktree or copy behind it
- Usage meters now redden by pace against the window, not by how much of the quota is gone
- The composer's "⋮" menu now appears on touch devices, where it had never been shown
- On touch, strategy, model and permissions move to a line of text above the message box
- A very narrow column no longer pushes the model and send buttons off its edge
- On a phone the tab drawer always leaves a strip of page to tap it away
- Windows no longer fight tiling window managers that park them off-screen
- An @-mentioned file is frozen as sent, so editing it no longer re-reads the conversation
- Shift+Page Up and Shift+Page Down move the current conversation up or down the list
- A failed rename to a name containing "409" or "400" now reports the real error
- Long sub-thread answers are trimmed according to the caller's context window, not a fixed 24k characters
- Deleting a sandbox stops tasks running in it, fixing "directory not empty" errors
- The model picker and compaction now say when a context window was assumed, linking to its setting
- New LM Studio provider reads the context window each model is loaded with
- LocalAI no longer mistakes an LM Studio server for LocalAI
- A custom provider at a local address assumes an 8k context window, not 128k

## [0.7.2] - 2026-09-28

- A first launch with no provider now walks you through setup, finding what is already installed
- Setup says when Claude Code needs its separate CLI, and that Codex works on a free ChatGPT account
- An empty window now offers to create a project folder, so there is no trip to the Finder
- A folder dropped on an empty window, or on the Dock icon, opens as the project
- The welcome panel now lists recent projects, says whether a provider is connected, and can create a new folder
- Improvements to the way windows and property panels are sized and scrolled, to make them more discoverable and navigable
- The skill button now stays put with no skills installed, its menu pointing at the Skills page
- Notification sounds are now on by default, with six new chime voices, six new patterns and a Random button
- A stray drag no longer highlights the whole page: a selection stays in the column it began in

## [0.7.1] - 2026-09-27

- Fixes for conversation dragging order when workspaces are there, and for conversation flashing colours
- Lots of workspace panel UX improvements and snagging
- A diff can now be shown side by side, wherever there is room for two columns
- A diff can now show more or less of the file around each change, up to all of it
- Both diff choices can be changed on a specific diff, or as a default in Settings → Defaults
- OpenRouter presets now appear in the model list, carrying the context window of the model they route to
- A workspace box now carries the same drag grip its tabs do, so a finger can reorder one
- Dragging a mid-turn conversation to another workspace now refuses at the drop, instead of after asking
- The "+" and New workspace rows now fade aside for a drag, so neither is left lit by a tab passing over

## [0.7.0] - 2026-09-24

- New feature: **workspaces**: Types of workspace include git worktrees, throwaway scratch copies, or subfolders. More types of workspace will be added, such as ssh servers, etc.
- The ChatGPT plan now lists GPT-6 Sol and Luna, and drops the GPT-5.4 pair the backend retired
- GPT-6 Sol and Luna are now sized at their real million-token window, and offer every reasoning level
- LocalAI is now a provider of its own, reading each model's real context window from the server
- A refused or timed-out bash command now tells the agent why, not just "exit code 1"
- `dd` reading a file is no longer refused; writing to a raw disk device still is
- A plan or todo panel now offers a pin button, putting the live list on the pinboard
- An OpenAI-compatible endpoint that publishes model capabilities is no longer assumed to be 128k
- An OpenRouter model now takes its context window from the endpoint that serves it, not the router's maximum
- Newer OpenCode Zen models now use their real context window instead of a 200k assumption
- A context-limit error now says whether its input figure was measured or only estimated
- Attaching a file partway through a conversation no longer rebuilds the whole prompt cache
- A conversation no longer compacts repeatedly, or summarizes history it had room for, after one mismeasured turn
- A file no viewer can show now reports its kind, size and modification time instead of nothing

## [0.6.4] - 2026-09-14

- Fixed a macOS window on a second display being pulled back to the main one on every drop
- An SVG or HTML block in a reply now finishes drawing as it streams, instead of stalling part-way
- Binning a conversation drops the replayed prompts from its round-trips, reclaiming most of its disk

## [0.6.3] - 2026-09-12

- The Git pin is now a review: read each changed file's diff, comment on lines, paste the lot into the prompt
- The Changed files pin is gone, replaced by review over the whole working tree
- Pinboard extensions no longer receive a services.fileEdits; git review replaces it
- Right-click a selection in any file, diff or code block to get options including pasting a reference to it into the prompt
- A grep reading its patterns or exclusions from a file outside the project now asks first
- Claude Code turns count the tokens every paused tool round-trip was billed for, not just the last
- The footer's conversation spend total is gone; it counted re-sent cached context, not cost
- The spend ceiling counts only input a conversation hasn't already paid for, and now defaults to 10M
- Past the spend ceiling, a WebFetch you asked for runs without a sub-thread instead of being refused
- Double-click a file in the Project files pin to pin it to the Pinboard

## [0.6.2] - 2026-09-11

- The footer states what the whole conversation has spent, every thread included
- Past a user-settable spend ceiling, delegated threads are asked to report what they have and no more are started
- A conversation sitting idle offers things you might say next; clicking one drafts it, never sends it
- Settings gathers the cheap model and the background jobs that spend it into one section
- Syntax highlighting for C, C++, Rust, Java, C#, Ruby, PHP, Swift, Kotlin, YAML, TOML, SQL and Sass
- Build files are highlighted too: Makefile, CMakeLists.txt, Dockerfile, .ini, .env, Gradle
- The Git pin shows line counts, upstreams, renames, conflicts, stashes and file actions
- Project memory entries can be deleted directly from the Memory pin
- Code blocks in replies are syntax-highlighted, as are diffs, in the language of the file
- A block comment or multi-line string keeps its colour across every line it covers
- A file in the Changed files pin opens onto everything this conversation did to it, as one diff
- A usage limit now stops the conversation once, saying when it resets, instead of every thread retrying
- A window that starts up off-screen is now brought back, instead of running where you can't see it
- Linux Window edges are easier to grab, and show a resize cursor over buttons and the composer
- Typing while a thread runs no longer waits on the whole transcript to relayout
- Prevented accidentally binning the conversation by hitting ctrl+backspace too many times when editing
- Exa search returns the passages that match, not whole pages, and can no longer flood the context
- Codex, DeepSeek, Mistral and Z.AI now offer a cheap model, so tab naming works out of the box
- A provider with no cheap tier borrows one from your default model's provider instead
- Ollama and llama.cpp re-use the model you're running, since a local one costs nothing
- The cheap model can be turned off outright, and the setting no longer claims one when there is none
- A background task with no cheap model to run on now says so, once, instead of silently not running
- The Pinboard can be read from the keyboard: arrows step along the tabs and scroll the pin
- A plan or todo list draws its progress as a bar: what's done, what's running, what failed
- Sub-agents run a few at a time now, instead of every one a turn asked for at once
- A sub-agent that has run long is asked for its report rather than left to carry on
- Denying one call in a batch now refuses the rest, instead of asking again about each

## [0.6.1] - 2026-09-09

- GPT-6 Astra is selectable on a ChatGPT plan, with its reasoning and speed options
- Any number of custom OpenAI-compatible endpoints, each set up alongside the built-in providers
- Any model's context window and output limit can now be corrected in Provider Settings
- Model token limits now come from the provider itself, with every stale figure corrected
- A large file no longer loses its middle to a second, silent trim on the way to the model
- A read's footer now names exactly the lines it returned, so paging a file misses nothing
- batch_read gives each file its own share instead of dropping the ones in the middle
- Tool results scale with the model's window, so a large window reads a large file in one call
- Tab auto-naming now avoids your other tab titles, so similar tasks stop getting near-identical names
- Page Up and Page Down step through your conversations
- Auto-approve retries a review its model was too slow to answer, and says so in plain English
- Plugins can bound a generateText call with timeoutMs; a timed-out call now reports 504, not 502
- A connection that keeps dropping now eases off instead of reconnecting three times a second
- Emptying the bin no longer races a project switch with its background delete
- Bash tiles no longer waste their line on a `cd` into the folder the shell already starts in
- Enabling or disabling extensions no longer stops working while a tool approval waits for you
- The Extensions list shows only capabilities that actually loaded, rather than dead filename rows
- A capability switched off and then no longer loaded can be switched back on, instead of being stuck off
- Threads starting together now share one plugin load instead of each running their own
- Windows windows now appear reliably and recover from stale off-screen positions
- A plugin with an incomplete manifest is now rejected the same way everywhere, and named

## [0.6.0] - 2026-09-04

- New Pinboard feature, accessible from a header bar button. This shows pinned files, plan, todos, memory, git, changed files and running tasks. Multiple pinboards can be detached in windows or browser tabs
- Open file and Reveal now say when the system refuses, instead of appearing to do nothing
- Reveal now selects the file in the Linux file manager rather than only opening its folder
- Background tasks are now stopped when you switch project or quit, instead of being left running
- Hand edits to the project memory file are noticed while you are looking at it
- An expired Claude Code sign-in now says how to fix it, with a settings shortcut
- Improvements to the UX and features in the slash commands menu and editor panels
- The cache-miss caution now follows the model each thread actually ran, and clears again in sub-threads
- Auto-compaction now triggers on measured token counts, never estimates, and no longer loops
- Compaction summaries merge into one thread instead of stacking, and leave a notice at the tail
- Compaction now says what it kept, badges its summary tile, and no longer steals your column
- The model picker says a change reaches the turn already running, so there is no need to stop it
- Pause now stops the column it was pressed in and everything under it, siblings included.
- A pause holds until you lift it, and the footer says Paused with a Resume button
- Switching model no longer carries a paid serving tier onto the model you switched to
- Shift-Option-Command-M opens the model picker and leaves it open, to read rather than cycle
- Whole-file writes no longer need a prior read, since their approval shows the full diff

## [0.5.9] - 2026-08-29

- Read-only sub-agents now run in parallel, each column with its own spinner and timer
- Tool badges now use meaningful families, with striped summaries for folded runs
- Programs launched from Juggler can now request microphone access on macOS
- Added a step-by-step tutorial for writing an extension, ending in working code
- Copyable example extensions covering every capability type, in `examples/`
- `juggler run "<prompt>"` does one prompt unattended and exits with a status
- MCP servers connect at startup, so the first turn of a session can use their tools
- The extension guide now covers info cards, file viewers, settings and secrets
- A message or Continue on an idle thread no longer waits behind a busy sibling
- Lots of work on making remote connections over slow networks more efficient and robust
- Lots of work on handling stuck tools, and improving logging when things do go wrong
- Settings now shows what a strategy tells the model, verbatim, or that it says nothing

## [0.5.8] - 2026-08-24

- A tab marked while you were away stays marked until you look at it
- GPT models now describe their work beside the spinner instead of adding thinking items
- Each provider now lets you hide models from the list that is shown
- Tool lists and MCP errors now say why a tool never reached the model
- Pressing Send repeatedly on a slow connection no longer posts the message several times
- A message sent while the connection is down stays in the box instead of vanishing
- A Windows build from source no longer leaves a console window open behind the app
- The wails submodule clones over HTTPS, so building from source needs no SSH key
- Instances reached at a `<project>.localhost` hostname now work instead of refusing every request
- LM Studio models now report the context window they are loaded with, not a conservative 8K
- A reply cut off at the output limit now says so, instead of being retried three times
- A background command's properties now show its live output and exit code, and can stop it
- A premium serving speed now shows on the model button and can be set as the default
- The composer and Settings now share one model picker, with type-to-filter and keyboard navigation
- A message can now be scheduled for the end of the current turn, not just a delay
- A stalled tool engine is now noticed and revived, instead of failing every tool until restart
- The Docker image runs the engine in Node, so it needs no virtual display
- The Node engine host now starts on every supported Node 22, not just 22.7 and later
- A sub-agent is no longer offered the tools it could only have failed to call
- A resting conversation now says when it was last updated, at the end of the transcript
- Find no longer counts hidden text, and reveals the match itself rather than the message holding it

## [0.5.7] - 2026-08-19

- Extensions can ship a sub-agent: a tool running under a strategy the tool itself owns
- New Explore and Research tools investigate in their own context, returning only the answer
- Refactored to simplify sub-threads and to make them resumable sessions. An LLM can now append to an existing subthread and get subsequent results from it. Removed the concept of summarising threads or marking them closed.
- Big revamp of the transaction panel
- Binning a conversation offers a few seconds of Undo above the Bin
- Each item's properties header shows its token cost, exact when that info is available
- Edited extensions now hot-reload for real, with a Reload button on the Extensions page
- New settings allow you to turn off tab highlighting, or floating to the top when a conversation needs attention
- llama.cpp models report the context window the server really serves, multi-model setups included
- The transaction view stays open as you browse, following whichever item is selected
- The explore_code tool is now query_code, shown as "Script"; existing conversations keep working
- An extension that fails to reload now says so instead of quietly vanishing
- Auto-approval follows `cd`, judging relative paths where the command actually runs
- An unreachable update server is only reported when you asked for the check yourself
- An approval arriving mid-sentence no longer steals the keyboard from your draft
- A context-cache rebuild now stands in the transcript where it happened, instead of flashing past
- Switching model, provider or thinking level now warns that the next send re-reads the whole context
- Some claude code improvements to avoid leaving processes running, and better resuming
- Quitting no longer discards a draft you had only just typed; drafts also save on leaving the composer
- Zoom and theme changed on a phone stay on that phone instead of following the desktop home
- The System Prompt item now lists every tool the model can call, grouped by server
- Tools a strategy withholds are shown struck through, so a missing tool isn't a mystery
- A configured MCP server that isn't serving says so next to the tools it isn't providing
- The transaction panel's tool list is now readable per tool, not one schema dump
- Clicking the footer's token count opens the round-trip those numbers came from
- MCP config accepts a pasted server block's "type" key as a synonym for "transport"
- A remote MCP entry missing its transport now says so, instead of reporting a missing command
- New MCP documentation covering config paths, remote servers, tokens and troubleshooting

## [0.5.6] - 2026-08-14

- The Escape key's behaviour is now a setting: stop, pause, two-step, press-twice, or clear only
- Hidden conversation tabs release their transcript DOM, preventing memory growth in large projects
- Tool-use grouping now has a keyboard shortcut (⌥⌘G / Ctrl+Alt+G)
- Window titles show the project's directory name, which survives taskbar and menu truncation
- Linux windows now carry their project name in the taskbar and window switcher instead of all reading "Juggler"
- Codex ChatGPT-plan requests send a session_id header, eliminating random prompt-cache misses
- Cache token stats distinguish provider-reported zero from not-reported (shown as unknown)
- Deleting or rewinding past several items offers an Undo in that column's footer
- Span deletes now cancel a running turn and undo as a single step, not several
- Auto-approve now says why it left a tool call parked for you, and no longer gives up when a turn parks several tool calls at once
- Auto-approve is told which permissions you already granted, so it stops re-asking about work you sanctioned
- An overloaded provider is reported in minutes instead of hanging forever, and the spinner admits it is retrying
- A Claude model that botches a tool call now retries it instead of ending the conversation without explanation

## [0.5.5] - 2026-08-11

- Added a togglable mode that collapses runs of consecutive tool uses into group items
- Alt+N starts a new conversation, a key browsers leave alone unlike Ctrl+N
- PDF files render page-by-page in the properties panel, and their text is read by the model
- Extensions can add file viewers, teaching Juggler to display and read new file formats
- Images stream from disk instead of round-tripping through the conversation, keeping documents smaller
- Binary files no viewer can display now explain themselves instead of a fixed warning
- Duplicating a conversation no longer hijacks its running monitors, so output stays with the original
- Clicking an item's badge in the properties panel opens the extension that provides it in Settings
- Tab auto-naming retries an overloaded model instead of silently leaving "Untitled", and says so if it gives up
- Various fixes and improvements to the compaction invocation and feedback while summarising

## [0.5.4] - 2026-08-08

- Added a create-new-conversation tool that LLMs can use to create new tabs with prompts. You might use this to get the agent to fan out tasks, or to hand over to a fresh tab
- Added an optional Exa.ai extension (an agent-oriented web search tool)
- Extensions can make authenticated server-side HTTP requests through the host operations API
- Headless Linux servers can run the Node engine without an X or Wayland session
- Claude Code usage stats load in projects awaiting workspace trust
- Claude Code flashes a warning when a large conversation misses its context cache
- Handing off a conversation auto-names the continued tab from its summary, leaving tabs you named alone
- Fixed focus stranding after answering an approval or question, so you can type straight away

## [0.5.3] - 2026-08-06

- Oversized shell output now spills the full log to a readable file instead of dropping the middle
- Typing '$' allows the user to pick a skill to manually inject into the conversation
- A warning is shown when your next message will cause a context cache miss (strategy switch, edited or deleted history)
- Automatic compaction can now be turned off in Settings, keeping full transcripts until the context limit is hit
- Edit and write tools refuse files never read this session or changed on disk since reading
- Reading an image file now shows it to multimodal models instead of a binary-file warning
- MCP servers can now hide individual tools via per-server allow/deny lists, editable as checkboxes in Settings
- MCP servers can fix default arguments that are merged into every call and hidden from the model
- Claude Code usage polls no longer load user-level plugins or hooks, so unrelated tools don't fire on every quota refresh
- Context-item extensions can implement `static onTurnEnd()` to run a side-effect (e.g. retain a memory) once per turn
- Fixed an auto-instantiate context item that implements `execute()` failing to seed, so its standing context reached the prompt
- Fixed YOLO auto-approving plan submissions — plans now still wait for your review before execution begins
- @-mention filename completion searches the whole project for dashed and short queries

## [0.5.2] - 2026-08-01

- File search tools (grep, glob, tree) now respect nested .gitignore files, with a per-conversation toggle to search everything
- Added a todo checklist tool for frictionless progress tracking; plan is now reserved for approval-gated proposals
- Large pastes collapse to inline expandable placeholders in the composer
- Info cards (Tips, Usage, Git status) are now extension plugins, toggled in the Extensions catalog and re-shown from a new sidebar menu
- Fixed compaction piling up summary threads
- Fixed compaction requests duplicating large edit snapshots and missing prompt caches
- More reliable tool-command delivery via a simpler level-based re-drive

## [0.5.1] - 2026-07-29

- Reading files with very long lines (e.g. one-paragraph-per-line Markdown) no longer truncates mid-character or too eagerly
- Editing a long prose paragraph no longer gets bounced to the write tool
- Added proxy support — uses your system/env proxy by default, with a manual override in Settings → Network
- Fixed the Claude Code CLI re-opening its login page in the background when it wasn't the active provider
- Fixed YOLO auto-approving AskUserQuestion — questions now still wait for your answer
- Fixed various UI niggles, including some mobile layout problems
- Fixed some more multi-line bash parsing edge-cases

## [0.5.0] - 2026-07-26

- Added an 'auto-approve' strategy that uses a cheap model to approve any obviously safe commands that would otherwise have needed user approval
- New conversations now name their own tab from your first message
- Added a "cheap model" setting — a small, fast model for background micro-tasks like tab naming
- Plugins can now request short out-of-band model completions via a generateText op
- Added Mistral AI provider, with vision models and Magistral reasoning levels
- Added OpenCode Zen provider — a multi-model gateway (Claude, GPT, Gemini, DeepSeek, and more)
- Some minor fixes for thinking mode names, a few UI issues, light/dark mode on linux
- Handling for bash commands with newlines inside string literals
- "Don't ask again" approval patterns can now be edited in place before saving
- New Thread no longer interrupts an active agent turn
- Font size and theme are now remembered per project; a new empty window inherits the size and theme of the window you opened it from
- Recent models are promoted only after sending a message with them
- Added an option to default new conversations to have file editing allowed

## [0.4.5] - 2026-07-24

- Added Cmd+/ and Ctrl+/ shortcut to show keyboard shortcuts
- Fixed ⌥⌘M / ⌥⌘T being lost when focus was outside the composer
- Fixed the model cycler doing nothing on the first use after a page load
- Had a rehash of the buttons in the user message box, to make their layout more balanced and stable at different sizes
- Added a sidebar card showing active provider quota usage
- Added a flag for providers which can't handle the forced tool option, which was breaking auto-compaction
- Made the theme selector tri-state: light/dark/system

## [0.4.4] - 2026-07-23

- Sub-threads can no longer spawn their own subthreads (threads you create with /thread still can)
- GitHub Copilot now works with GitHub Enterprise Cloud (*.ghe.com): reuses your editor login and can sign in to your tenant
- New shortcuts: ⌥⌘M / Ctrl+Alt+M cycles recent models, ⌥⌘T / Ctrl+Alt+T cycles thinking level (hold opens the menu)
- Model and thinking menus now stay stable and readable while selecting levels
- Fix for some token count estimation errors that would make the auto-compact kick in much too soon
- Added GLM5.2 1m token option

## [0.4.3] - 2026-07-21

- User messages now render Markdown you typed or pasted (links, formatting, code) instead of raw source
- Connectivity settings now let you start LAN access or a WAN tunnel automatically on launch
- Local and keyless OpenAI-compatible providers now work without an API key
- Subthreads now show how they were set up (system prompt, memory, skills)
- Long conversations no longer crash when they outgrow the model's limit — Juggler trims old history and retries automatically
- Juggler now respects each model's real context and output limits (including Ollama's actual window), so it won't fire off requests that are doomed to fail
- /compact and /handoff now cope with even very large conversations
- Fixed Claude Code sessions getting stuck in plan mode when other Claude CLI sessions were open in the same folder
- Added an F2 key shortcut for renaming the current tab (also pressing return when the tab panel has keyboard focus will rename the tab)
- Fixed double-insertion of agent.md files if there are synlinks involved
- Fallback for some image-pasting pasting in desktop app when the clipboard is async

## [0.4.2] - 2026-07-18

- Added moonshot/KIMI, Copilot and llama.cpp providers, refactored and fixed other providers like ollama, codex
- Made it possible to disable auto-update
- Fixes for some MCP and extension loading bugs
- Fixed a bug where changing the project folder would leave a stale folder in the javascript that the explore_code uses

## [0.4.1] - 2026-07-17

- Added a Skills marketplace to discover and install Agent Skills from GitHub registries
- Made lots of fixes/improvements to skill handling and the skill-related items in a conversation
- Bin now shows its on-disk size on the Bin button and Empty-Bin action
- Write approvals now enforce project-path containment on all platforms
- Writes outside the project folder always prompt, with a clear warning
- Pre-approval write validation no longer creates directories or files
- Windows absolute paths now display correctly in approval dialogs

## [0.4.0] - 2026-07-16

- Added per-model thinking-level control to the model chooser
- Added Agent Skills: discovery across native roots, plus a skill tool to load them on demand
- Added ACP client support
- Added workarounds for some Firefox bugs when using the WAN client
- Fixed failure to save settings in the generic openAI provider
- Made sure .md files are previewed as markdown, not syntax-highlighted text
- Followed XDG Base Directory spec for config/cache on Linux

## [0.3.8] - 2026-07-15

- Added a generic openAI provider which can use any URL
- Made the provider connection timeout customisable
- Attached images now render again instead of showing as broken links
- Fix for deepseek thinking, and Ollama
- Headless Linux servers now auto-relaunch under xvfb-run when no display exists
- Linux no-display errors now give exact, distro-specific install commands
- On headless linux servers without GTK, it will now fall back to using node/bun as its javascript engine

## [0.3.7] - 2026-07-14

- Recovered locked project sessions safely and explained unrecoverable lock conflicts.
- Added Pause (shift+Escape / footer button): stop the LLM loop as soon as possible without cancelling in-flight operation.

## [0.3.6] - 2026-07-13

- Assistant replies now support Markdown, HTML, and mixed Markdown/HTML content, including declarative inline SVG
- Added a /handoff command which summarises the current conversation into a new tab
- Added auto-update for Windows

## [0.3.5] - 2026-07-12

- Added ability for extension items to spawn a subthread, and used this to make the webfetch tool run sub-prompts to filter its results
- Injecting queued user messages now pushes them into the thread sooner
- Added alt+up/down shortcuts to skip between user messages in the thread

## [0.3.4] - 2026-07-11

- Added user-defined slash commands with a UI editor and sub-thread execution
- Made juggler able to explain how to use itself
- Clear per-OS error with fix-it steps when no display or webview runtime is available, instead of a silent exit.
- Fixed some UTF16 handling issues
- Reviewed and updated some command-line args

## [0.3.3] - 2026-07-11

- Fixed a MIME type error that could mess things up on Windows under some circumstances

## [0.3.2] - 2026-07-11

- Improved model shortlist sorting and filtering
- Improved the notification chime settings

## [0.3.1] - 2026-07-10

- Added GPT5.6 support
- Used the saved theme hint earlier to avoid startup background flashes.

## [0.3.0] - 2026-07-10

- Made the model chooser list able to hide some providers
- Added ⌘F find-in-conversation with a floating search bar and match navigation

## [0.2.3] - 2026-07-10

- Linux desktop window now uses the app's own title bar with custom caption buttons, matching macOS/Windows.
- Fixed Finder/Dock-launched app inheriting a stripped PATH, so the bash tool now sees the user's full shell PATH.
- Improved Codex sign-in diagnostics with checked auth-file paths.
- Fixed file context-item titles showing the full path on Windows instead of just the filename.

## [0.2.2] - 2026-07-07

- Added MCP server support: stdio tools surface as context items with live status and approval.
- Added a Git status info card summarising changed/staged files per repo.
- Show other connected clients (count in header; origin and connect time in connectivity settings).
- @-mention completion now finds deeply nested files instantly via a whole-tree path index.

## [0.2.1] - 2026-07-06

- Misc UI improvements, and some auto-update UX fixes

## [0.2.0] - 2026-07-06

It took over 6 months of chaotic churn to get to this point, so I will spare
everyone the 2000 commits and changes that got here, and arbitrarily start the
changelist from this point...
