# Flater features

Everything Flater can do, grouped by task. The words used here are defined in [GLOSSARY.md](GLOSSARY.md).

## The flat

- Each enclosed area of the ink gets its own solid colour, and each colour is used by one area only.
- The flat is the same pixel size as the ink, with no anti-aliasing and no unfilled pixel.
- Area borders run down the middle of the ink lines, so they don't show once the ink is on top.
- It works as a magic-wand selection layer in Photoshop or Clip Studio Paint.
- Everything runs in the browser on your computer. Nothing is uploaded.

## Opening a page

- **Open…** (Ctrl+O), drag a file onto the window, or paste an image.
- Opens PNG, JPG, WebP and BMP ink, and `.flater` projects.
- Transparent PNG ink is treated as ink on white.
- The flat is made straight away. The default settings scale with the page size.

## Making the flat

The flat is remade whenever a setting changes while **Auto** is ticked, or when you press **Generate flats**.

| Setting | What it does |
|---|---|
| Ink threshold | Pixels darker than this become ink (pure black); everything else becomes paper (pure white). **Auto** picks a threshold from the image. |
| Close gaps up to | Breaks in an outline up to this width still separate two areas. Raise it if colours leak through broken lines. Lower it if small areas get swallowed. |
| Smallest area | Areas smaller than this (px²) join the neighbour they share the longest border with. This removes specks from texture, hatching and debris. |
| Solid blacks thicker than | Large solid ink blocks become one area of their own instead of being split between neighbours. 0 turns this off. |
| Ignore lines up to | Lines this thin (hatching, texture) can't split areas. Only use it when outlines are clearly thicker than detail lines, or outlines vanish too. |
| Join areas that only meet across open paper | Rejoins paper that was cut in two at a narrow neck by gap closing. |

## Checking the result

- **Colour list:** the right panel lists every colour with its size: groups first (see [Groups](#groups)), then the locked areas in no group, then the generated ones.
- **Highlighting:** click an area on the page, or a colour in the list, to highlight where that colour is used. Double-click a colour to zoom to its area.
- **Selection:** Shift-click more areas on the page or in the list to select several. Marching ants go round the whole selection, and its rows are highlighted in the colour list.
- **Selection panel:** while areas are selected, a slim panel floats over the page. Its top line shows the area's name or colour code (or how many areas), the total size and how many are locked. Below, in one row, are **Merge** (two or more areas), **Lock** (or **Unlock** once all are locked, like K), **Group**, **Ungroup** (when a group is selected) and **Deselect**. Drag it by its top bar to move it. It stays inside the page area, and it comes back where you left it, even after a reload (the place is kept in this browser).
- **Status bar:** pointing at an area shows its colour, its size and (for a named locked area) its name.
- **Views:** Flat + original ink, Flat, Clean ink and Original. Ink opacity sets how strongly the ink shows over the flat. Keys: A Flat + original ink, F Flat, C Clean ink, O Original. The status bar names the view.
  - **Tap** a view key to switch to that view.
  - **Hold** it (300 ms or longer) to see that view only while the key is down. Letting go brings back the view you had; while you hold, its button has a dashed outline. Tools, a lasso being drawn and a waiting selection carry on as they were, so you can hold C in the middle of a lasso to see the flat without ink.
- **Guides:** gap lines can be hidden with **Show gap lines**.
- **Full screen:** press Tab, or click **Full screen** under View, to hide both side panels, the top bar and the status bar. Tab brings them back.
  - The page stays where it was on the screen, or fits the bigger space if it was fitted.
  - Every tool, key and cursor works as before, and the selection panel still appears. Status messages show at the bottom of the page for a moment.
  - The browser's own frame stays. F11 hides that too.

## Fixing by hand

| Tool | Key | Use |
|---|---|---|
| Pick | V | Click to find an area's colour; drag to pan. Shift-click more areas, then press **Merge**, Enter or Ctrl+E to make them one colour. The first area picked keeps its colour, and the merged area is locked and left selected. |
| Merge | M | Drag across areas that should be one colour. The result is locked, and nothing is left selected. With the Lasso tool, Alt+drag does the same (see [Quick merge with Alt](#quick-merge-with-alt)). |
| Gap line | B | Draw over a break in an outline. Areas re-split along the line. Gap lines are guides only and are never exported. |
| Erase | E | Remove gap lines. |
| Fill | G | Click on the paper inside an outline to fill the area it encloses with the fill colour. See below. |
| Lasso | L | Outline any shape to make new areas (see [The lasso](#the-lasso)). |

- **Brush size:** the Brush size slider, or `[` and `]`, sets the width of gap lines and the eraser. The slider shows only with Gap line or Erase chosen.
- **Tool help:** each tool has a ? in its bottom-right corner. Clicking it opens that tool's help in a popup attached to it. A click elsewhere, Esc, or the ? again closes it. The Ink threshold and Flatting sliders have the same ? right after their names.
- **Merges survive changes:** merges are remembered by position, so they survive when you change settings or add gap lines.
- **Cursors:** each tool has its own cursor on the page.
  - Merge: a crosshair with two circles.
  - Fill: a crosshair with a paint bucket; an eyedropper while Alt is held; a no-entry sign over the ink.
  - Lasso: a crosshair with a loop, with +, − or × for the add, subtract and intersect modes. It becomes a paint bucket over a selection, where a click fills a part.
  - Gap line: a solid ring the size of the brush, with a red pencil.
  - Erase: a dashed ring the size of the brush, with an eraser.


## Fill tool

- **What it fills:** click on the paper inside an outline and the whole area it encloses fills, out to the middle of its lines (as the flats do). Gaps in the outline up to **Close gaps up to** count as closed, so it uses the same gap size as flatting. A small area closed all round fills on its own even when flatting let a neighbour swallow it.
- **Preview:** pointing at the page shows what a click would fill, tinted in the fill colour with marching ants. Over the ink the cursor shows a no-entry sign and nothing fills.
- **Fill colour:** the colour box under the tools. Click it to open the colour picker (the one described in [Changing a locked colour](#changing-a-locked-colour)); the fill colour changes as you choose.
  - Click the swatch to choose any colour. **New** picks a colour no area uses yet. **Alt-click** an area on the page to take its colour.
  - If an area already has the colour, the fill **joins that area**; otherwise it makes a **new area**. The note under the box says which.
  - The colour stays after a fill, so the next fill joins the same area: press **New** or pick another colour for a separate area.
  - Pure black and white are nudged by one shade, so they stay ink and paper.
- **Locked:** a filled area is locked, like a lasso fill. It is cut out of any locked area under it, and its shape never changes with the sliders.
- **Leaks:** a fill always happens. If it leaks through a gap wider than the gap size, Ctrl+Z, then draw a gap line over the gap (or raise Close gaps up to).
- **Pan:** drag to pan, as with Pick.
- **Seeds:** the Seed tool is gone; Fill replaces it. Seeds in older projects still work, show with the gap lines, and the eraser still removes them.
## The lasso

### Drawing

- Click to add straight lines, or hold and drag to draw freehand.
- **Curves:** after the first point, Alt+drag draws a curve, as with a pen tool. Press where the curve should end and drag: the drag pulls out that point's handle (a dashed line), and the curve bends to it as you drag. The next curve carries on smoothly from there, and so does a click after it: the straight line to the clicked point bends along the handle (the dashed preview shows the bend), and the clicked point is a sharp corner. Closing the loop after a curve bends the same way. A freehand stroke after a curve joins the same way: the line from the curve point to where you press bends along the handle. After a click or a freehand stroke, a curve starts with a sharp corner. A fading line past the curve point (the projection) shows where the curve goes on if the next point carries it smoothly: a longer handle sweeps further before it turns. It shows while you drag and until the next point is placed. Alt+drag from the start point closes the loop with a curve. Alt+click without dragging adds a straight line, like a click.
- You can let go at any time. The path (marching ants) waits for your next click, with a dashed line showing where it would go.
- The start point lights up when the cursor is close enough. Click it (or press Enter, or double-click) to close the loop.
- Ctrl+Z takes back the last click, stroke or curve.
- Esc or Ctrl+D throws away a lasso you are drawing.
- Switching to another tool (by key or button) drops a lasso being drawn and a waiting lasso selection. This is an undo step: Ctrl+Z brings back the Lasso tool with the lasso and the selection as they were, and Ctrl+Shift+Z switches away again.
- Trace along the middle of the ink so the edge hides under the lines.

### The selection it makes

A closed lasso never fills by itself, even inside one area. It becomes the selection (marching ants all round) and waits for a fill.

Each lasso has a mode that decides what it does when it closes. Pick the mode in one of two ways:

- **Mode bar:** with the Lasso tool, a bar under the tools has New, Add, Subtract and Intersect, each with its key. The mode you click stays until you click another. If you click a mode while drawing a lasso, that lasso takes the new mode when it closes.
- **Keys at the first click:** hold Shift, Ctrl or Ctrl+Shift at the first click of a lasso. You can let go straight after that click. Keys win over the bar for that lasso.

The bar always lights the mode the next lasso will use: it follows the keys while you hold them, and shows the mode of a lasso being drawn.

| Keys at the first click | Mode | When the lasso closes |
|---|---|---|
| none | New | It becomes the selection, replacing anything selected. |
| Shift | Add | It is added to the selection. A piece away from it becomes an island of the same selection. |
| Ctrl | Subtract | It is cut out of the selection. |
| Ctrl+Shift | Intersect | Only where it overlaps the selection stays selected. |

- **What counts as the selection:** a lasso selection, or the areas selected with Pick or Shift-click (whole areas). Once a mode lasso changes selected areas, the result is a lasso selection: Merge, Lock and Name work only on whole selected areas, so finish a lasso selection with a fill.
- **Nothing selected:** Add works like New. Subtract and Intersect do not start, and the status bar says why.
- **Nothing left:** when a subtract or intersect leaves nothing, the selection is dropped and the status bar says so. Ctrl+Z brings it back.
- **Cursor:** the lasso shows +, − or × for Add, Subtract and Intersect, from the bar or the keys held. A lasso being drawn keeps its sign. In New mode the cursor is a paint bucket over a selection, because a click there fills a part. Subtract or Intersect with nothing selected shows a "not allowed" cursor.
- **Inside the selection:** in New mode with no keys held, a click or drag fills parts (see below). In any other mode, or with Shift or Ctrl held, a click there starts a lasso. A right-click fills the whole selection in every mode.

### Inverting

Ctrl+I inverts any selection:

- **A lasso selection** becomes every pixel outside it, and waits for fills as usual. It is an undo step like any change to the selection, so Ctrl+Z brings back the one before. Inverting a selection of the whole page leaves nothing selected.
- **Selected areas** become every other area, still as whole areas.
- **Nothing selected:** with the Lasso tool, the whole page becomes a lasso selection; with the other tools, every area is selected.
- **A lasso being drawn** is not inverted: close it (or press Esc) first.

### Filling

With the Lasso tool, the part under the cursor lights up over the selection:

- **Click a part:** just that part (where the selection overlaps the area under the cursor) becomes a new area with its own colour. If the selection crosses the same area twice, only the piece you click is filled.
- **Alt+click a part:** every colour in the selection takes the colour of the part you click, and the selection is done. The area of that colour grows over the whole selection and keeps its colour and name; outside the selection nothing changes.
- **Drag from an area:** that area grows over every colour you drag across and keeps its colour. A colour you cross is taken everywhere it is inside the selection, not only the piece you cross; outside the selection it stays as it was.
- **Alt+drag across colours:** every colour you cross, the one you start on included, becomes one new area with a new colour. As with a drag, each colour is taken everywhere it is inside the selection. Parts of a selection and of its islands can be joined this way. Nothing outside the selection changes.
- **Right-click inside:** the whole selection becomes one new area with a colour no other area uses, and the selection is done. This works in every mode. A right-drag does nothing.

Clicks and drags on parts work in New mode with no keys held. Pan with Space-drag or middle-drag.

### Quick merge with Alt

With the Lasso tool, **Alt+drag** anywhere else merges areas, as the Merge tool does, without leaving the Lasso tool: every area you drag across takes the first one's colour, and the result is locked. A waiting selection stays as it is. The cursor shows the Merge icon while Alt is held.

- **Inside a waiting selection in New mode,** Alt+drag joins colours inside the selection instead (see above). To merge whole areas there, start the drag outside the selection.
- **While a lasso is being drawn,** Alt+drag draws a curve instead (see [Drawing](#drawing)). Close the lasso first, then merge.

The rules for a waiting selection:

- It keeps waiting after a click, a drag or an Alt+drag on parts, so you can fill several parts.
- Press Enter or Esc when done. A plain click outside it starts a new lasso, which replaces it when it closes.
- Every fill is locked. If a fill cuts a generated area in two, the smaller piece gets its own colour (or joins a neighbour when it is below **Smallest area**).
- If a fill cuts a locked area, only the filled part changes: the rest keeps its colour and name and stays one locked area, even in several pieces.

### Undo with the lasso

- Each click or stroke of a lasso being drawn is one undo step.
- Closing a lasso (new, add, subtract or intersect) is one undo step, and so is switching away from the Lasso tool while a lasso is drawn or a selection waits. Ctrl+Z opens that lasso again with the selection as it was before, and the next Ctrl+Z takes back its last click.
- Each fill is one undo step. Ctrl+Z takes it back and the selection waits again.
- The selection steps last only while the file is open. Saved projects keep only the steps that changed the flat.

## Locking

A locked area keeps its exact shape and colour. Sliders, **Generate flats** and reopening the project never recalculate it, and the generated areas are worked out around it.

- **Lock by hand:** point at a generated colour in the list and click the faint lock that appears next to its code. Or select one area, or Shift-click several, and press K (or **Lock** in the selection panel). Each keeps its own colour.
- **Locked automatically:** merges (Enter, Ctrl+E, **Merge** in the selection panel, or the Merge tool) and lasso fills.
  - After a merge, Ctrl+Z first moves the area back to the generated colours, still merged; a second Ctrl+Z undoes the merge.
  - Ctrl+Z after a lasso fill takes the fill back.
- **Changing a locked area:** merge it with other areas to grow it, or use the lasso to cut a new area out of it or grow it. Only what you change changes: nothing in a locked area is worked out again by itself.
- **Re-flatting:** a gap line or eraser stroke inside a locked area re-flats just that area with the next flat and locks the pieces again. The piece covering most of it keeps its colour. An area made or grown with the lasso or the Fill tool, or merged with one, is not changed by a gap line.
- **Unlock:** click the lock next to its code in the colour list, or select it and press K. It goes back to the generated colours without the merges and lassos that made it, so it is worked out from scratch.
- **Saved with the project:** locks reopen exactly as they were.

### Changing a locked colour

Click the colour square of a locked colour in the list. A panel opens with a colour picker, the same in every browser: drag in the square for strength (left to right) and brightness (up and down), and use the slider under it for the hue. You can also type a colour code, or press **Pick** and click any area on the page (or a colour in the list) to take its flat colour. Esc stops picking.

- **Change** gives the area the new colour. Its shape, name and lock stay. It is one undo step.
- **A colour another area has:** each colour is one area, so the panel offers two ways on:
  - **Nearest free shade** takes the closest colour nobody has. It looks the same, and the two areas stay separate.
  - **Join areas** makes them one locked area with that colour. The name of the area you are changing is kept, or the other one's if it has none. It is one undo step.
- Pure black and white move by one shade, since those are ink and paper.
- Only locked colours can be changed: lock a generated one first.

### Names

- **Naming:** double-click a locked colour's code or name in the list, or select one locked area and press F2. Type the name in place: Enter (or a click elsewhere) keeps it, Esc leaves it as it was, and an empty name removes it.
- **Optional:** there is no default name, and a locked area can stay nameless.
- **Where it shows:** in the colour list, and in the status bar when you point at the area.
- **Merges:** a merge keeps a locked area's name whatever order the areas were picked in. If several have names, the first one picked wins.
- **Lasso fills and gap lines:** a lasso fill leaves the rest of the area with its name. A gap line keeps the name on the piece that keeps the colour, and the new pieces have none.
- **Undo:** naming is an undo step.

## Groups

Groups collect areas by name, inside each other as deep as you like: a **Foreground** group with two characters in it, each with a shirt, trousers and a scarf. They show at the top of the colour list, above the locked and generated colours.

- **Making one:** select areas, groups or both and press Ctrl+G (or **Group** in the selection panel), then type a name. The new group goes inside the innermost group everything selected shares, so grouping two areas of Character 1 makes a sub-group of Character 1.
- **Moving to an existing group:** select areas or groups and press Alt+G. A menu opens at the cursor with the groups, indented as in the list. Click one (or use the arrow keys and Enter) to move the selection there from the group it is in, or add it if it is in none.
  - The group the selection is already in is left out. When it has sub-groups to choose from, it shows greyed out above them.
  - A selected group can't go inside itself, so it and its sub-groups are left out.
  - Esc, Alt+G again or a click elsewhere closes the menu.
- **Grouping locks:** generated areas are made anew by flatting, so they are locked as they go into a group.
- **One place each:** an area is in one group or none. Every colour is still used by one area only.
- **Selecting:** click a group to select everything in it, sub-groups included; Shift-click adds or removes it. Double-click its row to zoom to it. Clicking the page still selects one area, and opens its group in the list.
- **Opening and closing:** the arrow on the row. The project remembers which groups are closed.
- **Renaming:** double-click the name, or select the group and press F2.
- **Dragging:** drag rows onto a group to move them into it. Drag areas onto the **Locked** part to take them out, or a group onto the **Groups** heading to move it to the top level. Dragging a selected row takes the whole selection along.
- **Ungrouping:** Ctrl+Shift+G, **Ungroup** in the selection panel, or the × on the row. Nothing is deleted: the areas and sub-groups move up one level, and the areas stay locked.
- **Undo:** each change is one step, and naming a new group is part of making it.

When a grouped area changes:

- **Cut by a lasso or fill:** the rest stays in its group. A new area cut from one group joins the innermost group that holds all of it (up to 2% may stray outside, for lassos drawn along the ink); one that crosses out of every group is in none.
- **Grown:** it stays in its group.
- **Split by a gap line:** every piece stays in the group.
- **Merged:** the result goes in the group of the first area picked that has one.
- **Unlocked:** it leaves its group.

To save only a group, see [Exporting](#exporting).

## Undo and redo

- Ctrl+Z undoes and Ctrl+Shift+Z (or Ctrl+Y) redoes, up to 200 steps.
- The history is saved with the project, apart from the steps that only changed a lasso selection: those last while the file is open.

## Projects

**Save project** (Ctrl+S) writes `<name>.flater`, so you can come back later and keep editing before the final export.

- **Contents:** the original ink file unchanged, the settings, every hand fix and lock, the undo history, the zoom and view, and a snapshot of the finished flat. A project reopens exactly as saved, without re-flatting.
- **Newer versions of Flater:** if a later version flats differently, an old project still opens from its snapshot. Press **Generate flats** to re-flat it with the current version.
- **Saving again:**
  - In Chrome and Edge the first save asks where to put the file, and later saves overwrite it.
  - Ctrl+Shift+S (or Shift-click) saves a copy under a new name.
  - Firefox downloads a new copy each time (see [Firefox in the README](README.md#firefox)).
- **Unsaved changes:** a dot on **Save project** and in the tab title shows them.
- **Restore:** until you save, the latest state is kept in the browser's storage. If the tab closes or crashes, Flater offers to restore it the next time it opens.

## Loading a flat

**Load flat…** replaces the current flat with a flat PNG, such as one saved from Flater and changed in Photoshop. A window lists what to know before you choose the file; you can also drop the PNG on that window.

- **All locked:** each colour in the PNG becomes one area, and every area comes in locked, so the settings and **Generate flats** don't change it. Unlocking one brings back the flat Flater generates there. A gap line doesn't re-flat a loaded area.
- **Names and groups:** a PNG has none. An area keeps its name and its group if the PNG has exactly the same colour. Groups left with nothing in them go.
- **Same size:** a PNG with other dimensions than the page is refused, and the message shows both sizes. A flat of another page with the same size can't be told apart, so check the file.
- **Hard edges:** a PNG with soft edges (a soft brush, anti-aliasing, resizing, or a JPEG saved as PNG), transparent parts (as in an **Only selected** export) or more than 10,000 colours is refused, and the message says which.
- **Black and white:** an area of pure black or white moves to the nearest free shade.
- **Undo:** one Ctrl+Z brings the previous flat back, with its locks and names.

## Exporting

- **Save flat** writes `<name>_flat.png`, the whole flat.
- **Only selected,** in the menu of the arrow beside **Save flat**, saves just the selected groups and areas in one PNG. Unlocked areas work too.
  - It is the size of the whole page, so it lines up with the ink. Everything else is transparent, with hard edges.
  - It is named after what is selected, such as `<name>_Character 1_flat.png`, or `<name>_selected_flat.png` for a mix.
  - A lasso selection can't be saved this way: fill it first.
- **Save clean ink** writes `<name>_ink.png`: the ink as pure black and white at the current threshold.
- Every PNG carries the DPI in the box at the top, which is read from the source file when it has one. That way *Place* in Photoshop doesn't rescale them.

## Keys

| Key | Does |
|---|---|
| V, M, B, E, G, L | Pick, Merge, Gap line, Erase, Fill, Lasso |
| Space-drag or middle-drag | Pan |
| Scroll / Shift + scroll | Scroll up and down / sideways |
| Ctrl + scroll, or pinch | Zoom |
| 0 / 1 | Fit the page / 100% |
| Tab | Full screen: hide or show the panels and bars |
| `[` / `]` | Smaller / bigger brush |
| A / F / C / O | View: Flat + original ink / Flat / Clean ink / Original. Hold for a temporary view |
| Esc or Ctrl+D | Clear the selection; Ctrl+D also drops a lasso being drawn |
| Ctrl+I | Invert the selection (see [Inverting](#inverting)) |
| Shift / Ctrl / Ctrl+Shift at a lasso's first click | Add to / subtract from / intersect with the selection |
| Enter or Ctrl+E | Merge the selected areas (Enter also closes or finishes a lasso) |
| K | Lock or unlock the selection |
| F2 | Name the selected locked area or group |
| Alt+G | Move the selection to an existing group, from a menu at the cursor |
| Ctrl+G / Ctrl+Shift+G | Group the selection / ungroup the selected group |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| Ctrl+S / Ctrl+Shift+S | Save the project / save a copy |
| Ctrl+O | Open |
