# SheetVerdict

SheetVerdict is a local coordination workbench for reviewing synthetic architectural, structural and mechanical plan sheets. It registers vector outlines to site coordinates, ties conclusions to edition-specific geometry, and issues a reproducible review package after cross-sheet checks.

## Run

Requires Node.js 22.18 or later. The application and tests use Node built-ins and run without dependency downloads.

```sh
npm start
npm test
```

Open http://127.0.0.1:4177/ after starting the application. The server listens on loopback. Use one process per workspace state file. Writes go to `var/workspace.json` by default. Set `SHEETVERDICT_STATE` to a different file to start a clean workspace, or `PORT` to change the listener.

## Try the North Hall review

1. Choose A101 r2. Toggle **Previous edition** to compare its rotated local drawing against r1 in site coordinates. Click the North partition or select it from **Visible component** to see its r1 approval basis. Hiding Partitions removes those parts from hit testing.
2. Select each half of the divided service core, add a review note, and accept it. The west half carries the original `core` ID and requires a new conclusion. You can also drag a box over the plan to select several visible components at once and record one shared conclusion in a single joint review.
3. Read each unresolved cross-discipline clash and enter a resolution note. The default candidate contains two clashes. Switch to M101 r2 to inspect the reroute. Preview state follows the edition explicitly chosen with **Use for release**.
4. Issue the complete candidate. **Evidence** shows which exact review supplied each conclusion and which addresses were used as references. **Download** delivers the frozen drawing geometry, controls and review evidence. Selecting a different live edition leaves prior packages usable.

### Box-select batch conclusions

Drag a rectangle on the plan (a plain click still inspects one component). The box is evaluated in site coordinates against the edition currently displayed only: the dashed **Previous edition** overlay is a separate catalog drawing and can never enter the selection, and layers unchecked in **Visible layers** are excluded (batch members on a layer you hide afterwards are pruned). A component matches only when its outline and the box share a positive-area intersection — an edge-sharing or corner-only tangency, or a zero-size box, selects nothing.

The batch form posts the selected addresses with each component's captured fingerprint to `/api/review-batch` (also accepted as `/api/batch-review`, `/api/reviewBatch`, `/api/batchReview`, `/api/batch`, or as a `targets` array on `/api/review`; `/api/box` performs the read-only geometry selection from query or JSON body). Before anything is written, the server re-resolves every target against the current candidate: the sheet's active edition must equal the selected edition and the live fingerprint must equal the captured one. If any member's edition or fingerprint was replaced, the whole batch is rejected (HTTP 400; a stale workspace generation is 409) and no review or session is persisted. A successful batch creates one `ReviewSession` (same `serial` and `sessionId` on every new `Review`), while each review keeps that component's own fingerprint. `GET /api/sessions` and `GET /api/sessions/:id` (`/api/batches` aliases) return the shared session with per-component fingerprints, and `GET /api/reviews?sheet=&edition=&component=` queries a component's review history; issued packages embed the sessions and the linked reviews.

## Drawing input

**Load vector edition** imports one JSON object in the shape of each member of `fixtures/north-hall.json` → `drawings`. Control points give local and site coordinates in site plotting units. The baseline accepts convex vector outlines with finite coordinates, named layers and positive-scale similarity registration. Reference addresses carry sheet, edition and component. An existing sheet/edition cannot be overwritten. Import creates a catalog entry. **Use for release** selects it for the candidate.

Layer order and component order determine the top hit. Only positive-area intersections of occupancy outlines across different disciplines count as clashes. Contact along an edge is allowed. Approval inheritance uses a one-to-one overlap with the preceding edition and matching site fingerprints, occupancy and reference addresses. A locally recorded conclusion takes precedence. Release follows exact active references and blocks cycles, missing or inactive references, unresolved clashes and components without acceptance. The workspace generation prevents an old preview or review write from silently replacing newer state.
