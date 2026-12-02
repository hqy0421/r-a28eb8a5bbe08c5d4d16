import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/http.ts";
import { boxSelect, compile, drawing, key } from "../src/drawings/catalog.ts";
import type { Seed } from "../src/server/store.ts";
import { Store } from "../src/server/store.ts";
import { describeSession } from "../src/review/batch.ts";
import { boxOverlaps } from "../src/geometry/plan.ts";
import type { Box } from "../src/geometry/plan.ts";

const seed: Seed = JSON.parse(await readFile(new URL("../fixtures/north-hall.json", import.meta.url), "utf8"));

const WALLS_BOX: Box = { minX: 29, minY: 49, maxX: 91, maxY: 68 };

test("box selection uses positive-area overlap: tangency and degenerate boxes never select", () => {
  const rect = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.equal(boxOverlaps(rect, { minX: 10, minY: 0, maxX: 20, maxY: 10 }), false, "shared edge is tangency");
  assert.equal(boxOverlaps(rect, { minX: 10, minY: 10, maxX: 20, maxY: 20 }), false, "corner touch is tangency");
  assert.equal(boxOverlaps(rect, { minX: 5, minY: 5, maxX: 15, maxY: 15 }), true, "crossing overlap selects");
  assert.equal(boxOverlaps(rect, { minX: 2, minY: 2, maxX: 8, maxY: 8 }), true, "box inside outline selects");
  assert.equal(boxOverlaps(rect, { minX: 0, minY: 0, maxX: 0, maxY: 10 }), false, "zero-width box selects nothing");
  assert.equal(boxOverlaps(rect, { minX: 0, minY: 0, maxX: 10, maxY: 0 }), false, "zero-height box selects nothing");
});

test("boxSelect only matches the requested edition and visible layers, excluding tangent contacts", () => {
  const catalog = seed.drawings.map(compile);
  const r2 = drawing(catalog, "A101", "r2")!;
  const r1 = drawing(catalog, "A101", "r1")!;

  assert.deepEqual(boxSelect(r2, WALLS_BOX, new Set(["walls"])).map(part => part.id).sort(),
    ["core", "core-e"]);
  // Box sharing core's bottom edge exactly -> boundary tangency does not select.
  assert.deepEqual(boxSelect(r2, { minX: 30, minY: 40, maxX: 57, maxY: 50 }, new Set(["walls"])).map(p => p.id), []);
  // Corner/edge contact with both split halves at (57..63 gap region) selects nothing.
  assert.deepEqual(boxSelect(r2, { minX: 57, minY: 67, maxX: 70, maxY: 80 }, new Set(["walls"])).map(p => p.id), []);
  // A sliver of positive overlap across core's right edge selects core only.
  assert.deepEqual(boxSelect(r2, { minX: 56, minY: 66, maxX: 58, maxY: 68 }, new Set(["walls"])).map(p => p.id),
    ["core"]);
  // Hidden grid layer is excluded even though the box covers the shaft.
  const shaftBox: Box = { minX: 157, minY: 79, maxX: 179, maxY: 101 };
  assert.deepEqual(boxSelect(r2, shaftBox, new Set(["walls"])).map(p => p.id), []);
  assert.deepEqual(boxSelect(r2, shaftBox, new Set(["grid"])).map(p => p.id), ["shaft"]);
  // The gap between the r2 split halves is inside r1's old core outline: querying
  // r2 must not return the previous-edition overlay geometry.
  const gapBox: Box = { minX: 58, minY: 50, maxX: 62, maxY: 67 };
  assert.deepEqual(boxSelect(r2, gapBox, new Set(["walls"])).map(p => p.id), []);
  assert.deepEqual(boxSelect(r1, gapBox, new Set(["walls"])).map(p => p.id), ["core"]);
});

test("batch commit writes one shared session with per-component fingerprints and is atomic on stale replacement", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-batch-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, "workspace.json");
  const store = new Store(file, seed);
  const state = store.snapshot();
  const current = drawing(state.catalog, "A101", "r2")!;
  const core = current.parts.find(part => part.id === "core")!;
  const coreE = current.parts.find(part => part.id === "core-e")!;
  const gen0 = state.generation;
  const beforeReviews = state.reviews.length;

  const picked = boxSelect(current, WALLS_BOX, new Set(["walls"]));
  const result = store.apply("review-batch", {
    generation: gen0,
    targets: picked.map(part => ({
      sheet: current.sheet, edition: current.edition, component: part.id, fingerprint: part.fingerprint
    })),
    decision: "accepted",
    note: "Batch accepted after the joint coordination round."
  });

  assert.equal(result.count, 2);
  assert.equal(result.generation, gen0 + 1);
  assert.equal(result.sessionId, result.session);
  const after = store.snapshot();
  assert.equal(after.generation, gen0 + 1);
  assert.equal(after.reviews.length, beforeReviews + 2);
  assert.equal(after.sessions.length, 1);

  const session = after.sessions[0]!;
  assert.equal(session.id, result.sessionId);
  assert.equal(session.serial, result.generation);
  assert.equal(session.decision, "accepted");
  assert.deepEqual(session.targets.map(key).sort(), ["A101/r2/core", "A101/r2/core-e"]);

  const batchReviews = after.reviews.filter(review => review.sessionId === session.id);
  assert.equal(batchReviews.length, 2);
  assert.equal(new Set(batchReviews.map(review => review.serial)).size, 1, "one shared serial = one joint review");
  assert.equal(new Set(batchReviews.map(review => review.sessionId)).size, 1);
  const byComponent = new Map(batchReviews.map(review => [review.target.component, review]));
  assert.equal(byComponent.get("core")!.fingerprint, core.fingerprint);
  assert.equal(byComponent.get("core-e")!.fingerprint, coreE.fingerprint);

  const view = describeSession(after, session);
  const fingerprints = new Map(view.components.map(component => [key(component.target), component.fingerprint]));
  assert.equal(fingerprints.get("A101/r2/core"), core.fingerprint);
  assert.equal(fingerprints.get("A101/r2/core-e"), coreE.fingerprint);
  assert.ok(view.components.every(component => component.review?.sessionId === session.id));

  // Durable: a freshly opened store sees the same session and fingerprints.
  const reopened = new Store(file, seed).snapshot();
  assert.equal(reopened.sessions.length, 1);
  assert.equal(reopened.reviews.filter(review => review.sessionId === session.id).length, 2);
  const reopenedView = describeSession(reopened, reopened.sessions[0]!);
  const reopenedR2 = reopened.catalog.find(d => d.sheet === "A101" && d.edition === "r2")!;
  for (const component of reopenedView.components) {
    const part = reopenedR2.parts.find(candidate => candidate.id === component.target.component)!;
    assert.equal(component.fingerprint, part.fingerprint);
  }

  // One stale fingerprint in the batch -> the ENTIRE batch is rejected, nothing written.
  const gen1 = store.snapshot().generation;
  assert.throws(() => store.apply("review-batch", {
    generation: gen1,
    targets: [
      { sheet: "A101", edition: "r2", component: "core", fingerprint: core.fingerprint },
      { sheet: "A101", edition: "r2", component: "core-e", fingerprint: "0".repeat(64) }
    ],
    decision: "accepted", note: "stale fingerprint must abort"
  }), /fingerprint/i);
  const rejected = store.snapshot();
  assert.equal(rejected.generation, gen1, "generation must not advance on rejected batch");
  assert.equal(rejected.reviews.length, beforeReviews + 2);
  assert.equal(rejected.sessions.length, 1);

  // The candidate edition was replaced (A101 now active at r1): a batch still
  // naming r2 is rejected wholesale even with the correct generation.
  store.apply("select", { generation: rejected.generation, sheet: "A101", edition: "r1" });
  const gen2 = store.snapshot().generation;
  assert.throws(() => store.apply("review-batch", {
    generation: gen2,
    targets: [{ sheet: "A101", edition: "r2", component: "core", fingerprint: core.fingerprint }],
    decision: "accepted", note: "edition replaced must abort"
  }), /replaced by the current candidate/i);
  const afterEditionSwap = store.snapshot();
  assert.equal(afterEditionSwap.generation, gen2);
  assert.equal(afterEditionSwap.sessions.length, 1);
  assert.equal(afterEditionSwap.reviews.length, beforeReviews + 2);
});

test("batch aliases and server-resolved box payloads work, including the review-array shape", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-batch-alias-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const store = new Store(join(folder, "workspace.json"), seed);
  const generation = store.snapshot().generation;

  const boxed = store.apply("batch-review", {
    generation,
    sheet: "A101", edition: "r2",
    box: { x1: 157, y1: 79, x2: 179, y2: 101 },
    layers: ["grid"],
    decision: "revise",
    note: "Grid shaft sent back for revision as a box batch."
  });
  assert.equal(boxed.count, 1);
  const state = store.snapshot();
  const review = state.reviews.find(item => item.sessionId === boxed.sessionId)!;
  assert.equal(review.target.component, "shaft");
  assert.equal(review.decision, "revise");
  assert.equal(state.sessions.length, 1);

  // The legacy /api/review command also accepts an array batch payload.
  const gen2 = state.generation;
  const wallN = state.catalog.find(d => d.sheet === "A101" && d.edition === "r2")!.parts
    .find(part => part.id === "wall-n")!;
  const viaReview = store.apply("review", {
    generation: gen2,
    targets: [{ sheet: "A101", edition: "r2", component: "wall-n", fingerprint: wallN.fingerprint }],
    decision: "accepted",
    note: "Batch delivered through the review command."
  });
  assert.equal(viaReview.count, 1);
  assert.equal(store.snapshot().sessions.length, 2);

  // Empty batch is a validation error and writes nothing.
  const gen3 = store.snapshot().generation;
  assert.throws(() => store.apply("review-batch", {
    generation: gen3, targets: [], decision: "accepted", note: "empty"
  }), /at least one/i);
  assert.equal(store.snapshot().generation, gen3);
});

test("HTTP box + batch session endpoints drive the full issue flow with shared evidence", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-batch-http-"));
  const file = join(folder, "workspace.json");
  const app = createApp(file);
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
    await rm(folder, { recursive: true, force: true });
  });
  const bound = app.address();
  assert.ok(bound && typeof bound === "object");
  const origin = `http://127.0.0.1:${bound.port}`;
  const get = (path: string) => fetch(origin + path).then(response => response.json());
  const post = (path: string, body: object) => fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });

  const tangent = await get("/api/box?sheet=A101&edition=r2&x1=30&y1=40&x2=57&y2=50&layer=walls");
  assert.deepEqual(tangent.parts.map((part: { id: string }) => part.id), []);

  const boxed = await get("/api/box?sheet=A101&edition=r2&x1=29&y1=49&x2=91&y2=68&layer=walls");
  assert.deepEqual(boxed.parts.map((part: { id: string }) => part.id).sort(), ["core", "core-e"]);

  const gap = await get("/api/box?sheet=A101&edition=r2&x1=58&y1=50&x2=62&y2=67&layer=walls");
  assert.deepEqual(gap.parts, []);

  let generation = (await get("/api/workspace")).generation as number;
  const targets = boxed.parts.map((part: { sheet: string; edition: string; id: string; fingerprint: string }) => ({
    sheet: "A101", edition: "r2", component: part.id, fingerprint: part.fingerprint
  }));

  const response = await post("/api/review-batch", {
    generation, targets, decision: "accepted", note: "Joint batch acceptance of the divided core."
  });
  assert.equal(response.status, 200);
  const batch = await response.json() as { generation: number; sessionId: string; count: number };
  assert.equal(batch.count, 2);
  generation = batch.generation;

  const session = await get(`/api/sessions/${batch.sessionId}`);
  assert.equal(session.components.length, 2);
  assert.equal(new Set(session.components.map((component: { serial: number }) => component.serial)).size, 1);
  const drawing = (await get("/api/drawing?sheet=A101&edition=r2")).drawing;
  for (const component of session.components as Array<{ target: { component: string }; fingerprint: string }>) {
    const part = drawing.parts.find((candidate: { id: string }) => candidate.id === component.target.component);
    assert.equal(component.fingerprint, part.fingerprint, "each component keeps its own fingerprint");
  }

  const coreReviews = await get("/api/reviews?sheet=A101&edition=r2&component=core");
  const linked = coreReviews.reviews.filter((review: { sessionId?: string }) => review.sessionId === batch.sessionId);
  assert.equal(linked.length, 1);
  assert.equal(linked[0].fingerprint, targets.find(target => target.component === "core")!.fingerprint);

  // A stale fingerprint aborts the batch over HTTP with 400 and leaves state alone.
  const staleResponse = await post("/api/review-batch", {
    generation,
    targets: [targets[0], { ...targets[1], fingerprint: "f".repeat(64) }],
    decision: "accepted", note: "stale"
  });
  assert.equal(staleResponse.status, 400);
  assert.equal((await get("/api/workspace")).generation, generation);
  assert.equal((await get("/api/sessions")).sessions.length, 1);

  // A stale generation is rejected with 409.
  assert.equal((await post("/api/review-batch", {
    generation: 1, targets, decision: "accepted", note: "old generation"
  })).status, 409);

  // Clear the two remaining clashes, then issue the package.
  const preview = await get("/api/preview");
  assert.equal(preview.canIssue, false);
  for (const clash of preview.clashes as Array<{ id: string }>) {
    const resolved = await post("/api/resolve", { generation, clash: clash.id, note: "Coordinated in the joint round." });
    const body = await resolved.json();
    assert.equal(resolved.status, 200, JSON.stringify(body));
    generation = body.generation;
  }
  const ready = await get("/api/preview");
  assert.equal(ready.canIssue, true);

  const issuedResponse = await post("/api/issue", { generation });
  const issuedBody = await issuedResponse.json();
  assert.equal(issuedResponse.status, 200, JSON.stringify(issuedBody));
  generation = issuedBody.generation;
  const pkg = await get(`/api/releases/${issuedBody.issued}`);
  assert.ok(pkg.sessions.some((sessionItem: { id: string }) => sessionItem.id === batch.sessionId));
  for (const component of pkg.components as Array<{ target: { sheet: string; edition: string; component: string }; fingerprint: string; review: { sessionId?: string; fingerprint: string; serial: number } }>) {
    if (component.target.sheet === "A101" && component.target.edition === "r2" &&
        (component.target.component === "core" || component.target.component === "core-e")) {
      assert.equal(component.review.sessionId, batch.sessionId);
      assert.equal(component.review.fingerprint, component.fingerprint);
      assert.equal(component.review.serial, batch.generation);
    }
  }
  // The session endpoint still answers for every component after issuance.
  const again = await get(`/api/sessions/${batch.sessionId}`);
  assert.deepEqual(again.components.map((c: { target: { component: string } }) => c.target.component).sort(),
    ["core", "core-e"]);
});

test("alternative route and command aliases reach the same batch implementation", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-batch-alias-http-"));
  const file = join(folder, "workspace.json");
  const app = createApp(file);
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
    await rm(folder, { recursive: true, force: true });
  });
  const bound = app.address();
  assert.ok(bound && typeof bound === "object");
  const origin = `http://127.0.0.1:${bound.port}`;
  const get = (path: string) => fetch(origin + path).then(response => response.json());
  const post = (path: string, body: object) => fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });

  const boxResponse = await post("/api/box", {
    sheet: "A101", edition: "r2", x1: 29, y1: 49, x2: 91, y2: 68, layers: ["walls"]
  });
  assert.equal(boxResponse.status, 200);
  const boxBody = await boxResponse.json() as { parts: Array<{ id: string; fingerprint: string }> };
  assert.deepEqual(boxBody.parts.map(part => part.id).sort(), ["core", "core-e"]);

  const generation = (await get("/api/workspace")).generation as number;
  const targets = boxBody.parts.map(part => ({
    sheet: "A101", edition: "r2", component: part.id, fingerprint: part.fingerprint
  }));
  const aliasResponse = await post("/api/batchReview", {
    generation, targets, decision: "accepted", note: "Submitted through the camel-case alias."
  });
  assert.equal(aliasResponse.status, 200);
  const aliasBatch = await aliasResponse.json() as { sessionId: string; count: number };
  assert.equal(aliasBatch.count, 2);

  const batches = await get("/api/batches");
  assert.equal(batches.batches.length, 1);
  const detail = await get(`/api/batches/${aliasBatch.sessionId}`);
  assert.equal(detail.components.length, 2);
  const selectionGet = await get("/api/selection?sheet=A101&edition=r2&x1=30&y1=40&x2=57&y2=50&layer=walls");
  assert.deepEqual(selectionGet.parts, []);
});
