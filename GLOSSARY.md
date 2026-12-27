# Flater

Flater turns a page of comic ink into a flat: an image where every enclosed shape is filled with its own solid colour, for magic-wand selection in a paint program. These are the words we use for it.

## The page

**Ink**:
The line art the user opens, any size, black lines on white.
_Avoid_: Line art file, source, input

**Clean ink**:
The ink reduced to pure black and pure white at the current threshold, with no grey.
_Avoid_: Binarised ink, B/W ink

**Paper**:
Every pixel of the ink that is not ink, the white the areas are made of.
_Avoid_: Background, blank

**Solid black**:
A large block of ink, thicker than the "Solid blacks thicker than" setting, that gets an area of its own.
_Avoid_: Fill, spot black

**Gap**:
A break in an outline, where two shapes that should be separate touch through the paper.
_Avoid_: Leak, hole

## The flat

**Flat**:
The finished image: the same pixel size as the ink, one solid colour per area, no anti-aliasing and no unfilled pixel.
_Avoid_: Colour map, fill layer, flats (for the image)

**Area**:
One shape in the flat, every pixel of it in the same colour; its border runs down the middle of the ink lines. An area can be in several separate pieces (islands).
_Avoid_: Region, selection, segment, blob

**Colour**:
The one colour that belongs to an area; no two areas share a colour, so a colour names its area.
_Avoid_: Flat colour, label

**Island**:
One of the separate, unconnected pieces of an area that has more than one, such as two areas merged across a gap.
_Avoid_: Loose area, fragment, piece

**Speck**:
A tiny area left by texture, hatching or debris, smaller than Smallest area, which joins a neighbour.
_Avoid_: Noise, crumb

**Colour list**:
The right-hand panel listing every colour: Groups first, then Locked, then Generated; clicking one highlights its area.
_Avoid_: Palette, swatches, layer list

## Making the flat

**Flatting**:
Working out the areas from the ink and the settings; it happens on Generate flats, and on any setting change while Auto is on.
_Avoid_: Segmentation, recalculation, regenerating

**Generated area**:
An area as flatting made it, not locked; the next flatting can change it.
_Avoid_: Auto area, unlocked colour

**Settings**:
The sliders that steer flatting: Ink threshold, Close gaps up to, Smallest area, Solid blacks thicker than, Ignore lines up to, and Join areas that only meet across open paper.
_Avoid_: Parameters, params

## Fixing by hand

**Selection**:
What is picked to work on, shown with marching ants: either whole areas (one, or several with Shift) or a lasso selection.
_Avoid_: Using "selection" to mean a single area

**Invert**:
Turning a selection into its opposite (Ctrl+I): a lasso selection into every pixel outside it, selected areas into every other area.

**Selection panel**:
The slim movable panel that floats over the page while areas are selected, with their summary and the Merge, Lock, Group and Deselect buttons.
_Avoid_: Selection bar, widget, toolbar

**Merge**:
Turning the selected areas, or the areas a Merge-tool drag (or an Alt+drag with the Lasso tool) crosses, into one area with the first one's colour.
_Avoid_: Combine, join (join is what a speck does)

**Gap line**:
A line the user draws over a gap so flatting treats it as ink; it is a guide and is never exported.
_Avoid_: Barrier, guide stroke, wall

**Fill**:
Filling the area an outline encloses with the fill colour, gaps up to the gap size counting as closed. With a colour an area already has, the fill joins that area; otherwise it makes a new one.
_Avoid_: Bucket, flood (for the tool)

**Fill colour**:
The colour the Fill tool uses, chosen in its colour box or taken from an area with Alt-click.
_Avoid_: Brush colour, paint colour

**Seed**:
A point placed inside a small shape so it gets an area of its own. Only older projects have seeds: the Fill tool replaced the Seed tool.
_Avoid_: Marker, pin

**Eraser**:
The tool that removes gap lines (and seeds in older projects).
_Avoid_: Using "erase" to mean removing an area

## The lasso

**Lasso**:
A shape the user outlines, with clicks for straight lines, drags for freehand strokes and Alt+drags for curves, to make new areas.
_Avoid_: Polygon, freehand selection

**Curve**:
A smooth part of a lasso drawn with Alt+drag: the drag pulls out a handle at the point pressed, and the curve bends to it.
_Avoid_: Spline, bezier

**Projection**:
The fading line past a curve point that shows where the curve goes on, while its handle is dragged and until the next point is placed.
_Avoid_: Guide (gap lines are guides), ghost

**Open lasso**:
A lasso still being drawn: its path waits between clicks and strokes until it is closed at its start point.
_Avoid_: Active lasso, drawing lasso

**Lasso selection**:
A selection made by lassos: any set of pixels, not whole areas, which waits for fills until it is done.
_Avoid_: Region, waiting lasso, mask

**Selection island**:
A piece of a lasso selection that does not touch the rest, such as one added with Shift away from it.
_Avoid_: Island (that is a piece of an area)

**Lasso mode**:
What a lasso does to the selection when it closes: new, add, subtract or intersect. It is chosen in the mode bar, or by the keys held at the lasso's first click (none, Shift, Ctrl, Ctrl+Shift), which win over the bar.
_Avoid_: Boolean, operation

**Part**:
Where a lasso selection overlaps one area, taken as one connected piece; the selection crossing the same area twice makes two parts.
_Avoid_: Intersection, overlap, section

**Fill**:
Something done to a lasso selection: fill a part (click), fill all with a part's colour (Alt+click), extend (drag), join parts (Alt+drag) or fill all with a new colour (right-click).
_Avoid_: Paint, apply

**Extend**:
A fill that grows the area where a drag starts over every colour the drag crosses, keeping its colour. A crossed colour is taken in every part of the selection that has it, not only the part crossed.
_Avoid_: Spread, flood, merge (inside the lasso)

**Join parts**:
A fill that makes every colour an Alt+drag crosses, the first one included, into one new area with a new colour, taking each colour in every part of the selection that has it.
_Avoid_: Merge (that works on whole areas), gather

## Locking

**Locked area**:
An area whose exact shape and colour are kept: flatting, settings and reopening the project never change it.
_Avoid_: Finalised area, frozen area, saved selection

**Lock**:
Making areas locked, by hand (K, or the lock beside a colour in the colour list) or by itself on a merge or a lasso fill.
_Avoid_: Freeze, finalise, pin

**Name**:
An optional label the user gives a locked area, such as "Sky"; generated areas have none.
_Avoid_: Title, tag, label

**Joining**:
Making two areas one by giving a locked area the colour of another, in the panel that changes its colour.
_Avoid_: Recolouring (that keeps the areas separate)

**Free shade**:
A colour no area has, as close as possible to a wanted one, so two areas can look alike and stay separate.
_Avoid_: Duplicate colour, variant

**Auto-lock**:
The lock a merge or a lasso fill makes without being asked.
_Avoid_: Implicit lock

**Unlock**:
Turning a locked area back into generated areas, dropping the merges and lassos that made it.
_Avoid_: Release, unfreeze

**Re-flat**:
Working a locked area out again from flatting after a gap line or eraser stroke inside it, then locking the pieces again.
_Avoid_: Relock (for the whole process), regenerate

**Lasso-made area**:
A locked area made or grown by a lasso fill, or merged with one; a gap line never re-flats it.
_Avoid_: Fixed area, manual area

**Loaded flat**:
A flat taken from a PNG instead of made by flatting; every area of it is locked, and a gap line never re-flats one.
_Avoid_: Imported flat, external flat

## Grouping

**Group**:
A named collection of locked areas and other groups, such as "Foreground". It changes nothing in the flat; an area is in one group or none.
_Avoid_: Folder, layer, set

**Sub-group**:
A group inside another group.
_Avoid_: Child, nested group

**Ungroup**:
Removing a group; what was in it moves up one level and stays locked.
_Avoid_: Delete group

## Saving

**Selected-only flat**:
A PNG with only the selected groups and areas, the size of the page, transparent everywhere else.
_Avoid_: Partial export, cut-out

**Project**:
A `.flater` file holding the ink, the settings, every hand fix and lock, the undo history and a snapshot of the flat, so it reopens exactly as saved.
_Avoid_: Save file, document, session

**Snapshot**:
The flat as it was when the project was saved, so reopening needs no flatting.
_Avoid_: Cache, preview

**Undo step**:
One thing Ctrl+Z takes back: a click or stroke of an open lasso, closing a lasso, a fill, a merge, the lock after a merge, a gap line, and so on. Steps that only change a lasso selection last only while the file is open.
_Avoid_: History entry, action
