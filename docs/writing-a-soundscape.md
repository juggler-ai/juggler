# Writing a soundscape

A soundscape is one way Juggler's Soundscapes can sound: the quiet sound of agents
at work, and the moments that need you (a question, a failure, a finished turn)
standing out from it. Each conversation is a **desk** in one room. The room
decides what happens and when; your soundscape decides only how it sounds.

This page is the way to write one: start from the kit's starter, and tune it in
the **Soundscape Lab**, where every sound is a button. The reference for every
call is in the [extension guide](extension_guide.md#soundscape--the-voices-of-ambient-activity-sounds).

Not a programmer? You can still make sounds for Juggler: see
[Send sounds without writing code](#send-sounds-without-writing-code).

## 1. Start from the starter

With the `juggler` command:

```bash
juggler ext init --soundscape rain
juggler ext link ./rain
```

That makes `rain/` with a manifest that provides one soundscape,
`sounds/rain-soundscape.js` (the kit's starter: a soft tick while an agent
works, a bell when one needs you) and a README, and links it into Juggler.

**Without the command** (the macOS app does not put `juggler` on your PATH),
make the folder yourself and put it in your extensions folder:

| Platform | Extensions folder |
|---|---|
| macOS | `~/.juggler/extensions/` |
| Windows | `%USERPROFILE%\.juggler\extensions\` |
| Linux | `~/.config/juggler/extensions/` (`$XDG_CONFIG_HOME/juggler/extensions/` when that is set) |

It needs two files:

- `juggler.extension.json`:

  ```json
  {
    "id": "@local/rain",
    "name": "Rain",
    "version": "0.1.0",
    "author": "you",
    "engineApi": "^1.9.0",
    "permissions": [],
    "provides": { "soundscapes": ["sounds/*-soundscape.js"] }
  }
  ```

- `sounds/rain-soundscape.js`: copy the example from the header of
  `web/sdk/soundscape-kit.js` (it is also in Juggler's source on GitHub), and
  change its `id` and `name`.

`engineApi` `^1.9.0` is the first SDK with soundscapes; ask for no less, or an
older Juggler loads the extension with nothing to play it.

A running Juggler picks the folder up at once, and reloads it whenever one of
its code files (`.js`), its manifest or its translations change. Audio files
are not watched: see [Recordings](#5-build-it-from-the-kit). If it ever misses
a change, **Reload extensions** in the extension catalog reads every extension
from disk again.

## 2. Open the Soundscape Lab

Open it from the Pinboard's add menu, or ask the agent to "open the Soundscape
Lab on Rain". It has two tabs.

- **Explore** is the listener's side: each sound with what it means, and
  example sequences of everyday work played through the soundscape.
- **Build** is where you work:
  - **Levels.** A meter per bus (texture, gesture, signal, bed) and on the mix,
    with the band where the kit's `LEVELS` put each bus's voices and a red line
    at its limit. "Too loud" becomes a number you can give the agent.
  - **How each sound is played.** **Played by** plays every sound as a
    conversation's main agent or as a sub-thread beside it. **Room** plays it
    **Alone**, in an empty room, or with **Others working**, against two busy
    agents, the way it will be heard.
  - **Sounds.** Every sound a soundscape makes, with the character it must
    have. A sound's button moves while you can hear it, and rests while it
    plays but is quiet (a state between its notes). A sound the soundscape
    plays as silence (idle and waiting, by the rules) says so and can't be
    played. **Workload**, over the states, sets how busy the agent is, which
    changes its working sounds. **Trouble**, on Going round in circles, sets
    how long the same thing has kept failing. **Repeat** (or <kbd>R</kbd>)
    plays the last sound you clicked again, as it was played: save an edit,
    press <kbd>R</kbd>, hear it.
  - **Example sequences.** Everyday stretches of work (a single turn, a long build, a
    question left waiting) played through the room as they would happen. A
    log under the one playing names each sound it sends, and says when the
    room held one back. **Save as WAV** renders one offline, as the lab plays
    it, to a file you can share or compare outside the app. That file is a
    **reference mix**, at full volume: a recording of what the soundscape did,
    not the soundscape. Nobody can install it; to share the soundscape itself,
    share its folder ([step 6](#6-share-it)).
  - **Rules** and **Check.** See [step 4](#4-check-it).

Save `sounds/rain-soundscape.js` and the lab reloads it at once, silently. While
the lab plays, your live soundscape is muted in every window, so you can tune with
agents running. The lab stops by itself once what you played has finished, or
when you look away from it; **Stop all** stops it at once.

## 3. Work on it with the agent

Each sound has **Copy** for the agent, and so does Check: a self-contained
description of what was played, by which agent, in which room,
what the room did with it, and the module it came from. Paste it into a
conversation and say what is wrong ("too bright", "this should feel like
someone knocking"). The agent edits the module; you hear the change on your
next press.

## 4. Check it

**Check** renders the soundscape offline and measures it against the rules
every soundscape keeps, then lists each one it breaks in plain words:

- **Never silent while an agent works:** no gap longer than 8 seconds in any
  running state (15 while stalled), even at the quietest, in a crowd.
- **Quiet while it waits:** a waiting or idle desk goes silent, and the
  `waiting` signal never calls. The call comes as `call`.
- **A call that stops:** it repeats twice, 45 seconds apart, then is silent
  until answered.
- **Every sound sounds:** each gesture the manifest declares and each signal
  starts when it is played; `answered` changes what you hear.
- **A silent restore:** a window that opens while agents work takes up their
  states with no entry sound.
- **Levels:** each bus peaks within the kit's `PEAK_LIMITS`.
- **Offline-safe:** it schedules only at the times it is given (it never reads
  `currentTime`), and connects only to the buses it is handed.

The same check is `checkSoundscape(Class)` in `juggler/soundscape-kit`, for a
test of your own. It is what every built-in soundscape is held to.

## 5. Build it from the kit

`juggler/soundscape-kit` holds what every soundscape shares, so yours is only
its mapping from activity to sound:

- **Levels** (`LEVELS`, `level()`): take every level from here and yours is as
  loud as every other.
- **Pitch:** the shared key, D, so desks never clash; scales, chords, and a
  desk's own register from its seed.
- **Sound:** noise, bursts, pings, thumps, tones, struck notes, drones, slow
  swings and generated rooms, each kept inside the band small speakers play.
- **Manners:** `createPacer` keeps the liveness rule for you, and
  `createRecaller` plays the call and its recalls.

**Recordings.** Put the file beside the module, name it in `static SAMPLES`,
and play it with `sampleOr`, which plays a synthesised stand-in until it loads
(or if it never does). Use Opus in WebM at 48 kHz: the one compressed format
every Juggler web view decodes with nothing extra installed (WAV works
everywhere too, at several times the size: fine for a short loop).

- **Which take you hear.** While the lab plays, its status line names each slot
  in `SAMPLES` as **recording** or **synthesised stand-in**, and a file that
  failed to load is listed under its faults with the reason.
- **Replacing a file.** Saving a new take over an old one reloads nothing by
  itself: press **Reload extensions** in the extension catalog (or save the
  module), and the lab plays the new take. Reloading the window is not enough,
  since the old file may still be cached.
- **Loops.** Set `loopStart`/`loopEnd` inside the audio rather than at its very
  ends: no web view promises to trim Opus's start-up padding exactly.

**Your own DSP.** A soundscape that runs an AudioWorklet, or WASM compiled from
Faust, Rust or C++, loads it in `static async prepare(ctx)`. Every host awaits
it before building the soundscape, on live and offline contexts alike, so the
lab, Check and Save as WAV hear exactly what plays live.

## 6. Share it

A soundscape is an extension: push its folder to a git repository, and anyone
can install it with `juggler ext add github.com/you/rain`, or drop the folder
into their extensions folder ([step 1](#1-start-from-the-starter)). They choose
it from the bell menu or **Settings → Notifications**. Their choice is stored as
`<extension id>/<soundscape id>`, so keep both once it is out.

## Send sounds without writing code

The built-in soundscapes synthesise most of what they play, and each names
**recording slots** a real take can fill: Zen garden's `stream`, `drop`,
`bamboo-knock` and `rin`, for example (listed in each soundscape's module).
If you make sounds, you can send takes and a maintainer wires them into the Lab
and the soundscape; you never touch code.

Send, for each take:

- **The audio:** WAV (any sample rate; 24-bit is welcome), one file per take,
  named for what it is (`zen-stream-loop.wav`, `question-call-2.wav`).
- **A note** saying:
  - which sound it is for: the soundscape and the cue (the names in the Lab's
    Explore tab, such as *Asking you a question*), or the slot;
  - for a loop, its loop points in samples, if it is not meant to loop from
    end to end;
  - where it came from: recorded by you, synthesised by you, or from a library
    (name it and its licence);
  - how you would like to be credited;
  - that you can let it be redistributed under Apache-2.0, the licence of
    Juggler's bundled soundscapes, including in Juggler's official builds.
    Sounds from libraries that forbid redistributing the raw files (most
    "royalty-free" packs) can't be used.

Zip the files and the note together, and attach the zip to a
[GitHub issue](https://github.com/juggler-ai/juggler/issues/new) titled
"Sounds: …" (GitHub does not take `.wav` attachments directly), or post it in
the [Discord](https://discord.gg/HyqZwKvSMd).

Sending sounds this way is not a code contribution. If you would rather open a
pull request that adds the files or changes a soundscape yourself, that is
contributing to the repository, and it follows
[CONTRIBUTING.md](../CONTRIBUTING.md#licensing-and-contributor-agreements)
(a one-time contributor licence agreement and a sign-off on each commit).

Two places to start:

1. **A question and an approval that cut through a busy room without
   startling.** Two short calls (under two seconds each), clearly different
   from each other: a question that sounds open and unresolved, an approval
   that sounds like a knock. They must be heard over six agents working, at a
   level that would not make you jump in a quiet room. Listen to the Lab's
   *Call in a busy room* first.
2. **Water and bamboo for Zen garden.** A seamless stream loop (ten to thirty
   seconds, no audible seam or obvious repeat, gentle enough to sit under work
   for an hour), and three or four bamboo knocks (a shishi-odoshi's hollow
   *tock*), each a little different, for a finished turn.
