# Upgrading, downgrading and compatibility

What Juggler promises about the files it keeps, and about the extension SDK,
when you move between versions. From version 1.0 on, a release that breaks
one of these promises is a bug.

## Newer versions open what older ones saved

Every version opens projects, conversations and settings saved by any earlier
version from 0.8 on, and brings them up to date as it saves them. There is
nothing to export or convert first.

## Older versions never damage what newer ones saved

You can go back to an older version: to compare behaviour, or because a
machine is behind. This holds for going back to any version that includes
this page; earlier versions predate the promise. What a newer version saved is
then treated in one of two ways, and in neither case is it overwritten in a
form the newer version can't read.

- **It opens.** Most releases only add things. An older version opens their
  projects and works as usual, and anything it doesn't understand is kept as
  it was, so the newer version finds it untouched:
  - in a project: the session file (`session.json`), the conversations, and
    everything in them;
  - in `~/.juggler`: `settings.json`, `accounts.json`, `credentials.json` and
    `mcp.json`, and the same `mcp.json` in a project.
- **It refuses, and says why.** When a release changes something in a way an
  older version would damage, the older version refuses instead. A project
  says *This project was last saved by Juggler <version>. Update Juggler to
  open it.*, and nothing in it is opened or written. Accounts say the same
  when you try to change them, and stay as they were.

Other files under `~/.juggler`, such as your default model or the desktop
app's window set, are small preferences. An older version may reset what it
doesn't understand in them.

## The extension SDK follows semantic versioning

An extension declares the SDK versions it works with in `engineApi`. Juggler
refuses to load one whose range excludes the running SDK, with a message, so
an incompatible extension never half-works. The SDK's major version goes up
only for a change that breaks an extension. What the version covers, and what
it doesn't, is described in the
[extension guide](./extension_guide.md#what-the-version-promise-covers).

## Not covered

These may change in any release:

- the format of the recorded model transactions inside each conversation
  folder (`txns/`), which Juggler reads only to show them;
- HTTP routes that are not documented, and the internal routes the app and
  its pages use between themselves;
- the text a command such as `juggler server sessions` prints, as opposed to
  the options it takes;
- anything an extension reaches outside the documented SDK surface.

See [The `~/.juggler` directory](./config-directory.md) for where each file
lives.
