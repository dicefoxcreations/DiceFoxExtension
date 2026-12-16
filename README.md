<p align="center"><img src="extension/icons/icon128.png" width="96" alt=""></p>

<h1 align="center">DiceFox</h1>

<p align="center">A browser extension that brings the D&amp;D content <b>your D&amp;D Beyond account unlocks</b> into a world of
<a href="https://github.com/dicefoxcreations/AnotherWorldbuilder">AnotherWorldbuilder</a> — monsters, spells,
items, classes, books — as linked documents.</p>

> **Unofficial.** DiceFox is not affiliated with, endorsed, sponsored or approved by D&D
> Beyond or Wizards of the Coast. It reads only what your own D&D Beyond account opens in
> your own browser, and sends it to the app on the same computer — nothing goes to the
> author or anyone else. The content stays the property of its rights holders and is
> licensed to you under D&D Beyond's terms; you are responsible for using it within them.
> Do not share it.

<p align="center"><img src="media/01-select.png" width="720" alt="The DiceFox side panel with categories and selected monsters"></p>

## What it does

- Lists what you can open on D&D Beyond — classes with their subclasses, backgrounds,
  species, feats, spells, equipment, magic items, monsters, the rules glossary and the
  books of your library — and lets you check whole categories, single books or single
  entries.
- Imports the selection into a world you are the GM of, entry by entry: stat blocks,
  properties, pictures and the links between entries. Books keep their chapters, tables
  and contents.
- Checks the world's types before it starts and adds what is missing — the D&D 5e
  template of the app.
- Leaves what is there alone: a second import adds only what is new. With
  *Update existing entries* it replaces entries with the current D&D Beyond text —
  changes you made to those entries in your world are overwritten.

DiceFox works on D&D Beyond only, and sends only to AnotherWorldbuilder on the same
computer.

## You need

- **Chrome** or another Chromium browser, version 130 or later.
- **[AnotherWorldbuilder](https://github.com/dicefoxcreations/AnotherWorldbuilder/releases/latest)**,
  the latest version, with *Options → External access → Allow the browser extension*
  turned on. DiceFox finds the app on this computer by itself — no pairing, no code.
- A D&D Beyond account, signed in in the same browser.

## Install

Until DiceFox is in the Chrome Web Store:

1. Download this repository (*Code → Download ZIP*) and unpack it to a folder that stays
   where it is — Chrome loads the extension from there.
2. Open `chrome://extensions`, turn on *Developer mode*, choose *Load unpacked* and pick
   the `extension` folder.
3. Pin DiceFox in the browser's extension menu.

## Use

1. Open D&D Beyond and click DiceFox. Its side panel opens and reads the category lists
   by itself.
2. Check what you want — a category, a book or single entries. Each category has a
   search field.
3. Choose **Export…**, pick the world, look at the template check and choose
   **Export now**.

<p align="center"><img src="media/02-check.png" width="400" alt="Choosing a world and checking its templates">
<img src="media/03-export.png" width="400" alt="An export in progress"></p>

The export goes on while the side panel is closed. **Pause** stops it; reopening DiceFox
offers to resume in the same world.

## Permissions

| Permission | What for |
| --- | --- |
| Access to `dndbeyond.com` | Read the lists and pages your account opens. |
| Access to `media-waterdeep.cursecdn.com` | Load the pictures of those pages, which D&D Beyond serves from there. |
| Access to `127.0.0.1` | Talk to AnotherWorldbuilder on this computer. |
| Side panel | Show the selection beside the page. |
| Tabs, scripting | Open D&D Beyond pages in a minimized window of their own and read them. |
| Offscreen document | Convert pages and keep the export running while the side panel is closed. |
| Storage, unlimited storage | Remember the category lists, your selection, the progress of an export and the pages read for it. |
| Alarms | Keep a long export alive in the background. |

## Privacy

DiceFox talks only to D&D Beyond (as you, in your browser) and to AnotherWorldbuilder on
this computer (`127.0.0.1`). It has no server and sends nothing to the author or anyone
else — no analytics, no tracking. Pictures go straight to the app. Your browser keeps the
category lists, your selection, the progress of an export and the texts of the pages read,
compressed, so a second export into another world need not ask D&D Beyond again. The export
dialog shows how many pages are kept; **Forget** deletes them. Removing the extension
removes all of it.
The full [privacy policy](PRIVACY.md).

## License

The code: MIT — see [LICENSE](LICENSE). It gives no rights to any content you import.
D&D Beyond and Dungeons & Dragons are trademarks of Wizards of the Coast LLC.
