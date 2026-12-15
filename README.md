# Flater

Makes flats from comic ink. Open an ink page and you get a flat PNG the same pixel size as the ink. Each enclosed area gets its own solid colour, with no anti-aliasing and no unfilled pixels, and each colour is used for one area only. Area borders are placed in the middle of the ink lines, so they don't show once the ink is on top. Use the flat as a magic-wand selection layer in Photoshop or Clip Studio Paint.

Everything runs in the browser on your computer. Nothing is uploaded.

## Run it

Double-click `index.html`. It opens in Chrome, Edge or Firefox; no install or server is needed.

## Workflow

1. **Open…** (or drag a file onto the window, or paste it). Accepts PNG, JPG, WebP and BMP ink, and `.flater` projects. Transparent PNG ink is treated as ink on white.
2. Flats are generated straight away. Defaults scale with the page size.
3. Check the result. Click an area, or click a colour in the right panel, to highlight where that colour is used. Double-click a colour to zoom to its area.
4. Fix what the automatic pass missed (see below).
5. **Save flat** writes `<name>_flat.png`. **Save clean ink** writes `<name>_ink.png`: the ink as pure black and white at the current threshold. Both PNGs carry the DPI in the box at the top (read from the source file when it has one). That way *Place* in Photoshop doesn't rescale them.

## Projects

**Save project** (Ctrl+S) writes `<name>.flater` so you can come back later and keep editing before the final export. Open it with **Open…** or by dropping it on the window.

- A project holds the original ink file unchanged, the settings, gap lines, seeds and merges, the undo history, the zoom and view, and a snapshot of the finished flat. It reopens exactly as saved, without re-flatting.
- If a later version of Flater flats differently, an old project still opens from its snapshot. Press **Generate flats** to re-flat it with the current version.
- In Chrome and Edge the first save asks where to put the file and later saves overwrite it. Ctrl+Shift+S (or Shift-click) saves a copy under a new name. Firefox downloads a new copy each time (see [Firefox](#firefox)).
- A dot on **Save project** and in the tab title means there are unsaved changes. Until you save, the latest state is also kept in this browser's storage. If the tab closes or crashes, Flater offers to restore it the next time it opens.

## Settings

| Setting | What it does |
|---|---|
| Ink threshold | Pixels darker than this become ink (pure black); everything else becomes paper (pure white). **Auto** picks a threshold from the image. |
| Close gaps up to | Breaks in an outline up to this width still separate two areas. Raise it if colours leak through broken lines. Lower it if small areas get swallowed. |
| Smallest area | Areas smaller than this (px²) join the neighbour they share the longest border with. This removes specks from texture, hatching and debris. |
| Solid blacks thicker than | Large solid ink blocks become one area of their own instead of being split between neighbours. 0 turns this off. |
| Ignore lines up to | Lines this thin (hatching, texture) can't split areas. Only use it when outlines are clearly thicker than detail lines, or outlines vanish too. |
| Join areas that only meet across open paper | Rejoins paper that was cut in two at a narrow neck by gap closing. |

## Fixing by hand

| Tool | Key | Use |
|---|---|---|
| Pick | V | Click to find an area's colour; drag to pan. Shift-click more areas (on the page or in the colour list), then press **Merge**, Enter or Ctrl+E to make them one colour. The first area picked keeps its colour, and the merged area is locked. |
| Merge | M | Drag across areas that should be one colour. The result is locked. |
| Gap line | B | Draw over a break in an outline. Areas re-split along the line. Gap lines are guides only and are never exported. |
| Erase | E | Remove gap lines and seeds. |
| Seed | S | Click inside a small area that was swallowed by a neighbour to give it its own colour. |
| Lasso | L | Outline any shape to make it a new area with a colour no other area uses. Click to add straight lines, or hold and drag to draw freehand; you can let go at any time and the path (marching ants) waits for your next click, with a dashed line showing where it would go. The start point lights up when the cursor is close enough: click it (or press Enter, or double-click) to close the loop. Ctrl+Z takes back the last click or stroke, also right after closing, which opens the loop again. Esc or Ctrl+D throws the lasso away, and so does switching tools. Trace along the middle of the ink so the edge hides under the lines. If the lasso cuts an area in two, the smaller piece gets its own colour (or joins a neighbour when it is below **Smallest area**). The new area is locked. |

Other keys: Space-drag or middle-drag to pan, scroll wheel to scroll up and down, Shift + scroll to scroll sideways, Ctrl + scroll (or pinch) to zoom, F to fit the page, 1 for 100%, `[` and `]` to change the brush size, I to toggle the ink, Esc or Ctrl+D to clear the selection (Ctrl+D also drops a lasso you are drawing), K to lock or unlock the selection, Ctrl+Z / Ctrl+Shift+Z to undo / redo, Enter or Ctrl+E to merge the selected areas, Ctrl+S to save the project, Ctrl+O to open.

Merges are remembered by position, so they survive when you change settings or add gap lines.

## Locking

A locked area keeps its exact shape and colour: sliders, **Generate flats** and reopening the project never recalculate it, and the generated areas are worked out around it. Locked areas are listed first in the colour list, under **Locked**, above the generated colours.

- **Lock by hand:** select one area, or Shift-click several, and press **Lock** (or K). Each keeps its own colour.
- **Locked automatically:** merges (Merge button, Enter, Ctrl+E or the Merge tool) and closed lassos. Ctrl+Z right after first moves the area back to the generated colours, still merged; a second Ctrl+Z undoes the merge (or opens the lasso again).
- **Changing a locked area:** merge it with other areas to grow it, or lasso across it to cut a new locked area out of it. A gap line, seed or eraser stroke inside a locked area re-flats just that area with the next flat and locks the pieces again; the piece covering most of it keeps its colour. (A lasso area is not split by a gap line.)
- **Unlock:** select it and press **Unlock** (or K). It goes back to the generated colours without the merges and lassos that made it, so it is worked out from scratch.

Locks are saved in the project file and reopen exactly as they were.

## Firefox

Two things work differently in Firefox:

- **Saving makes a new file every time.** Firefox doesn't let a web page write back to a file, so each **Save project** (Ctrl+S) is a new download: `page.flater`, then `page(1).flater`, and so on. Open the newest one to carry on. To replace the same file each time, turn on *Always ask you where to save files* in Firefox's settings (General › Files and Applications) and pick the old file when it asks. Chrome and Edge overwrite the file without asking.
- **Ctrl+D bookmarks the page.** Firefox's own Ctrl+D shortcut has to be removed for Ctrl+D to deselect in Flater. Esc clears the selection too, with no change to Firefox.

## Files

- `index.html`, `style.css`, `app.js`: the app.
- `engine.js`: the segmentation engine. It runs in a Web Worker and can also be loaded in Node.
- `samples/` (not in the repository): put test pages here. When the folder is served over http (e.g. `python -m http.server`), `index.html?sample=samples/page.jpg` opens a page automatically.
