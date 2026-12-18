# Flater

Makes flats from comic ink: open an ink page and save a flat PNG to use as a magic-wand selection layer in Photoshop or Clip Studio Paint.

- What it can do: [FEATURES.md](FEATURES.md)
- The words we use for its parts: [GLOSSARY.md](GLOSSARY.md)

## Run it

Double-click `index.html`. It opens in Chrome, Edge or Firefox; no install or server is needed.

## Workflow

1. Open an ink page.
2. Check the flat Flater makes from it.
3. Fix by hand what the automatic pass missed.
4. Save the flat (and the project, to keep editing later).

## Firefox

Two things work differently in Firefox:

- **Saving makes a new file every time.** Firefox doesn't let a web page write back to a file, so each **Save project** (Ctrl+S) is a new download: `page.flater`, then `page(1).flater`, and so on. Open the newest one to carry on. To replace the same file each time, turn on *Always ask you where to save files* in Firefox's settings (General › Files and Applications) and pick the old file when it asks. Chrome and Edge overwrite the file without asking.
- **Ctrl+D bookmarks the page.** Firefox's own Ctrl+D shortcut has to be removed for Ctrl+D to deselect in Flater. Esc clears the selection too, with no change to Firefox.

## Files

- `index.html`, `style.css`, `app.js`: the app.
- `engine.js`: the segmentation engine. It runs in a Web Worker and can also be loaded in Node.
- `FEATURES.md`: every feature, the settings and the keys.
- `GLOSSARY.md`: the words used for Flater's parts (area, flat, locked area, lasso selection, …).
- `samples/` (not in the repository): put test pages here. When the folder is served over http (e.g. `python -m http.server`), `index.html?sample=samples/page.jpg` opens a page automatically.
