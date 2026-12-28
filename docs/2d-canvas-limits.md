# 2D canvas: known limits of labels, connections and themes

What the 2D canvas work of 2026-12-27 does not do. The numbers were measured
that day, on the same placement and lane code but for one comment. Measure again before relying
on one.

The code is in `src/canvas/connectionLabelLayout.ts` (where a label goes),
`src/canvas/connectionLanes.ts` (parallel lines) and `src/canvas/engine/CanvasEngine.ts`.

## Labels

- **On a crowded board, some labels stay partly hidden.** Share of the labels with over a
  fifth of their words under a shape or under the words of another label:

  | Board (shape spacing, connections) | Before this work | Now, all cases | Now, automatic labels |
  |---|---|---|---|
  | roomy (380×260, 16) | 38 % | 0 % | 0 % |
  | usual (280×190, 24) | 50 % | 0.5 % | 1 % |
  | long lines (260×180, 60) | 48 % | 0.3 % | 0.6 % |
  | dense (230×150, 40) | 63 % | 9 % | 14 % |
  | very dense (200×130, 50) | 77 % | 25 % | 34 % |

  Random boards of 160×100 shapes, the same for both versions, 60 for each of three cases:
  automatic labels, all stored at the middle of their line, stored anywhere. Real engine,
  stubbed canvas. Words struck through by a line are not counted.
- **A label dropped beside its line goes onto it once the line tilts enough**, even with
  nothing around it.
- **With no free place near, a dropped label may not stay where it was shown**: 1 of 330
  random drags.
- **A drag cancelled while another client edits the same connection** can leave its label
  shown at an old place.
- **Opening a diagram or changing its theme places every label again.** With 1,700 labels
  put by hand and all hidden, on 900 shapes, it takes 0.35 s instead of 0.1 s (engine
  alone, on one Mac).

## Parallel lines

- **Three lines or more between a C4 person and a low shape still tilt**, where they do not
  all fit: 15 px beside a shape 60 px high, 26 px for a 200×150 person beside one 80 px
  high.

## Exports and 3D

- The numbers of flow steps are not in the exports.
- The 3D view does not use this placement. It reads the stored position of a label, so
  labels can overlap there, and connections laid out before this work keep their old
  offset until the next auto-layout.

## Themes

- The C4 theme keeps its own blues: its text is held to a contrast of 3:1, the other
  themes to 4.5:1 (`src/themes/contrast.test.ts`).
- In Graffiti, on a small shape with two lines of description, the title touches the first.
- A community theme does not receive `textBox`, the area of the title and the description:
  only the built-in themes can keep their decoration out of it.
- A field added to every built-in theme becomes required of community themes, unless it is
  in `OPTIONAL` in `src/plugins/schema.ts`. `solidExternal` was missed at first: themes
  already installed would have been refused, which was caught before the merge.

## Not checked

Safari and Firefox were not opened. The label placement alone was compared between Node and
JavaScriptCore, the engine of Safari: the same for 12,000 labels.
