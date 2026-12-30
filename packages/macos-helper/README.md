# xTool MCP Helper

A small macOS menu bar app that lets the MCP server read and edit projects open in xTool Studio. It holds the
Accessibility permission itself, so Claude Code, Cursor, a terminal or whatever else runs the server does not need it.

Unofficial. Not made or endorsed by xTool or Makeblock. Check that your use of Studio's interface is allowed by its licence.

## Why a separate app

macOS cannot limit Accessibility access to one app: a program that has it can read and control everything on screen.
Granting it to the app that runs an AI tool gives it to everything that tool runs. The helper gives it to one small
program whose code you can read, and that code only acts on Studio.

macOS charges a permission to the *responsible* process. A program started as a child of your AI tool counts as that
tool. The server therefore asks macOS to open the helper with `open`, which makes the helper responsible for itself.

## Set up

Requires macOS 13 or later and Xcode or its command line tools.

```bash
./build.sh
```

1. Move `build/xTool MCP Helper.app` to `/Applications` or `~/Applications` and open it.
2. Choose **Set Up Access…** and turn on **xTool MCP Helper** under Accessibility.
   If you closed that window, open the app again or use its menu bar icon.
3. Use a Studio tool from your AI tool. The helper asks whether to allow that program. Choose **Allow**, then try again.

If you had turned on Accessibility for the app running the server, you can turn it off.

The build is signed ad hoc, so macOS treats each rebuild as a new app: remove the old entry under Accessibility and add
it again. Setting `SIGN_IDENTITY` to a Developer ID certificate avoids this. An app to hand out to other people also needs
notarizing, which `build.sh` does not do.

## What it can do

| Command | Effect in Studio |
| --- | --- |
| `status` | Reports whether Studio is running, its version and window titles |
| `snapshot` | Reads open projects: path, device, layers, selected object and settings |
| `preview` | Presses **Preview** |
| `save` | Presses the save button. `.xs` only |
| `selectLayer`, `selectObject` | Selects one item by its exact name |
| `renameLayer`, `moveObject` | Uses Studio's own menu for that layer or object |
| `parameter` | Sets power, speed or passes for the current selection |

There is no command to start, frame or pause a job, press a named button, type text, or choose another app. The two keys
it can send go to Studio's process, not to the app in front: Tab, which moves the focus into an editor whose controls
Studio has not made readable yet, and Return, which confirms a new layer name. Commands work only on the tab Studio is
showing, open its Layers panel when they need it, and stop if zero or several controls match. Studio itself can be behind
other windows.

Before each command the helper checks that the running Studio is signed by Makeblock.

## What this protects against, and what it does not

**It does**
- Keep the permission away from your AI tool and the programs it runs.
- Refuse other users on the Mac and anything on the network. It listens on a Unix socket in a folder only you can open.
- Ask you before any new program can use it. The answer covers that one process and is forgotten when it or the helper quits.
- Stop other programs loading code into it, through the hardened runtime.

**It does not**
- Prove who is asking. The server runs under `node`, which any program can run, so the question shows what macOS reports
  and leaves the decision to you.
- Protect against malware already running as you. It could change the server's files, or act through a server you allowed.
  The most it gains from the helper is the commands above.
- Make every edit safe. An allowed AI tool can change power, speed and passes and save over an `.xs` file. Check the
  project in Studio before you start a job.
- Limit what macOS lets the helper do. The limit to Studio is in this code, in
  [Studio.swift](Sources/HelperApp/Studio.swift) and [Command.swift](Sources/HelperCore/Command.swift).

If the helper is installed and refuses a command, the server reports the refusal. It does not try the older System Events
method instead.

## Turning it off

Untick **Allow Live Control** in its menu to refuse every command and forget past answers, or quit it. The server opens
an installed helper again when a Studio tool is used. To remove it, delete the app and its entry under Accessibility.

## When Studio changes

The helper was written against Studio 1.11.9. It finds controls by their labels in English and Chinese, and the few that
show only an icon by their identifier. Studio does not say which layer is selected, so `selectLayer` cannot confirm its
result. **Save Studio's Control List…** in the menu writes what
it can see to a file for a bug report. It includes project names and paths, so read it before sharing. Only you can choose
it: there is no command for it.

## Tests

```bash
swift test
```

These run without the Accessibility permission, against a stand-in for Studio's window.
