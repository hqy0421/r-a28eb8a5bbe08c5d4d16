import { randomUUID } from "node:crypto";
import { address, boxSelect, key, resolve, target } from "../drawings/catalog.ts";
import type { Target } from "../drawings/catalog.ts";
import type { Box, Point } from "../geometry/plan.ts";
import { boxFromCorners } from "../geometry/plan.ts";
import type { Review, ReviewSession, ReviewState } from "./assessment.ts";

export type BatchDecision = Review["decision"];

export interface BatchEntryInput {
  ref: Target;
  /** Fingerprint captured with the selection; rechecked against the live candidate. */
  fingerprint?: string;
}

export interface BatchRequest {
  decision: unknown;
  note: unknown;
  entries: BatchEntryInput[];
}

export interface PreparedBatch {
  session: ReviewSession;
  reviews: Review[];
  resolved: Array<{ ref: Target; fingerprint: string }>;
}

const NOTE_MAX = 1000;

export function normalizeNote(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > NOTE_MAX) {
    throw new Error("Provide a review note up to 1000 characters");
  }
  return value.trim();
}

export function normalizeDecision(value: unknown): BatchDecision {
  if (value !== "accepted" && value !== "revise") throw new Error("Invalid review decision");
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Accepts every common batch payload shape:
 *   { targets: [{ sheet, edition, component, fingerprint }] }
 *   { items:  [{ target: { ... }, fingerprint }] }
 *   { components: [...] , entries: [...] }
 * Element arrays may also be plain Targets without fingerprints.
 */
export function entriesFromBody(body: Record<string, unknown>): BatchEntryInput[] | undefined {
  const rawList = body.targets ?? body.items ?? body.components ?? body.entries;
  if (rawList === undefined) return undefined;
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw new Error("Batch requires at least one selected component");
  }
  return rawList.map((item, index) => {
    const record = asRecord(item);
    if (!record) throw new Error(`Invalid batch target at position ${index + 1}`);
    const refSource = asRecord(record.target) ?? record;
    const ref = target(refSource);
    const fingerprint = typeof record.fingerprint === "string"
      ? record.fingerprint
      : typeof record.fp === "string" ? record.fp : undefined;
    return { ref, fingerprint };
  });
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

/** Parses a drag rectangle from `{x1,y1,x2,y2}`, `{minX,...}`, `{x,y,width,height}` or a 4-tuple. */
export function parseBox(value: unknown): Box | undefined {
  if (Array.isArray(value) && value.length === 4) {
    const nums = value.map(finiteNumber);
    if (nums.some(n => n === undefined)) throw new Error("Selection box coordinates required");
    return boxFromCorners([nums[0]!, nums[1]!] as Point, [nums[2]!, nums[3]!] as Point);
  }
  const record = asRecord(value);
  if (!record) return undefined;
  const x1 = finiteNumber(record.x1 ?? record.minX ?? record.x);
  const y1 = finiteNumber(record.y1 ?? record.minY ?? record.y);
  const x2 = finiteNumber(record.x2 ?? record.maxX);
  const y2 = finiteNumber(record.y2 ?? record.maxY);
  if (x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined) {
    return boxFromCorners([x1, y1] as Point, [x2, y2] as Point);
  }
  const width = finiteNumber(record.width);
  const height = finiteNumber(record.height);
  if (x1 !== undefined && y1 !== undefined && width !== undefined && height !== undefined) {
    return boxFromCorners([x1, y1] as Point, [x1 + width, y1 + height] as Point);
  }
  return undefined;
}

interface BoxRequest {
  sheet?: string;
  edition?: string;
  box: Box;
  layers?: string[];
}

export function boxRequestFromBody(body: Record<string, unknown>): BoxRequest | undefined {
  const selection = asRecord(body.selection);
  const scope = selection ?? body;
  const rawBox = scope.box ?? scope.rect ?? scope.selectionBox ?? scope.frame ?? body.box ?? body.rect;
  const box = parseBox(rawBox) ?? parseBox(scope) ?? parseBox(body);
  if (!box) return undefined;
  const sheet = typeof scope.sheet === "string" ? scope.sheet
    : typeof body.sheet === "string" ? body.sheet : undefined;
  const edition = typeof scope.edition === "string" ? scope.edition
    : typeof body.edition === "string" ? body.edition : undefined;
  const rawLayers = scope.layers ?? body.layers ?? selection?.layers;
  let layers: string[] | undefined;
  if (Array.isArray(rawLayers)) {
    layers = rawLayers.filter((layer): layer is string => typeof layer === "string" && layer.length > 0);
  } else if (typeof rawLayers === "string" && rawLayers.trim()) {
    layers = rawLayers.split(",").map(layer => layer.trim()).filter(Boolean);
  }
  return { sheet, edition, box, layers };
}

/**
 * Turns a request body into validated batch entries. A box payload is resolved
 * server-side against the named edition with exactly the supplied visible
 * layers; previous-edition geometry is never involved.
 */
export function batchRequestFromBody(state: ReviewState, body: Record<string, unknown>): BatchRequest {
  let entries = entriesFromBody(body);
  if (!entries) {
    const boxRequest = boxRequestFromBody(body);
    if (!boxRequest) throw new Error("Batch requires targets or a selection box");
    if (!boxRequest.sheet || !boxRequest.edition) throw new Error("Selection box requires sheet and edition");
    const drawing = state.catalog.find(item => item.sheet === boxRequest.sheet && item.edition === boxRequest.edition);
    if (!drawing) throw new Error("Unknown drawing edition");
    const visible = new Set(boxRequest.layers?.length ? boxRequest.layers : drawing.layers.map(layer => layer.id));
    entries = boxSelect(drawing, boxRequest.box, visible).map(part => ({
      ref: address(drawing, part),
      fingerprint: part.fingerprint
    }));
  }
  return {
    decision: normalizeDecision(body.decision),
    note: normalizeNote(body.note),
    entries
  };
}

/**
 * Atomic batch preparation. Every target is re-resolved against the CURRENT
 * candidate: its edition must be the active edition for the sheet and its
 * fingerprint must match the live component. Any mismatch throws before any
 * review or session is created, so the caller can persist nothing.
 */
export function prepareBatch(
  state: ReviewState,
  request: BatchRequest & { serial: number; sessionId?: string; recordedAt?: string }
): PreparedBatch {
  const decision = normalizeDecision(request.decision);
  const note = normalizeNote(request.note);

  const unique = new Map<string, BatchEntryInput>();
  for (const entry of request.entries) {
    const ref = target(entry.ref);
    const at = key(ref);
    const existing = unique.get(at);
    if (existing && entry.fingerprint !== undefined && existing.fingerprint !== undefined &&
        existing.fingerprint !== entry.fingerprint) {
      throw new Error(`Conflicting fingerprints for ${at}`);
    }
    if (!existing) unique.set(at, { ref, fingerprint: entry.fingerprint });
  }
  if (unique.size === 0) throw new Error("Select at least one component to record a conclusion");

  const resolved = [...unique.values()].map(entry => {
    const found = resolve(state.catalog, entry.ref);
    const at = key(entry.ref);
    if (!found) throw new Error(`Review target does not exist: ${at}`);
    if (state.active[entry.ref.sheet] !== entry.ref.edition) {
      throw new Error(`Edition ${entry.ref.edition} of ${entry.ref.sheet} has been replaced by the current candidate; the whole batch was not written`);
    }
    if (entry.fingerprint !== undefined && entry.fingerprint !== found.part.fingerprint) {
      throw new Error(`Fingerprint of ${at} has been replaced by the current candidate; the whole batch was not written`);
    }
    return { ref: address(found.sheet, found.part), fingerprint: found.part.fingerprint };
  });

  const sessionId = request.sessionId ?? randomUUID();
  const session: ReviewSession = {
    id: sessionId,
    serial: request.serial,
    decision,
    note,
    targets: resolved.map(item => item.ref),
    ...(request.recordedAt ? { recordedAt: request.recordedAt } : {})
  };
  const reviews: Review[] = resolved.map(item => ({
    serial: request.serial,
    target: item.ref,
    fingerprint: item.fingerprint,
    decision,
    note,
    sessionId,
    session: sessionId
  }));
  return { session, reviews, resolved };
}

export interface SessionComponentView {
  target: Target;
  fingerprint: string;
  decision?: Review["decision"];
  note?: string;
  serial: number;
  review: Review | null;
}

/** One joint-review session plus, per component, the shared session link and that component's own fingerprint. */
export function describeSession(state: ReviewState, session: ReviewSession) {
  const components: SessionComponentView[] = session.targets.map(targetRef => {
    const at = key(targetRef);
    const review = state.reviews.findLast(item =>
      (item.sessionId === session.id || item.session === session.id) && key(item.target) === at) ?? null;
    const found = resolve(state.catalog, targetRef);
    return {
      target: targetRef,
      fingerprint: review?.fingerprint ?? found?.part.fingerprint ?? "",
      decision: review?.decision,
      note: review?.note,
      serial: review?.serial ?? session.serial,
      review
    };
  });
  return { ...session, components };
}

export function findSessionForTarget(state: ReviewState, ref: Target): ReviewSession | undefined {
  const at = key(ref);
  const review = state.reviews.findLast(item => key(item.target) === at && (item.sessionId || item.session));
  if (!review) return undefined;
  const id = review.sessionId ?? review.session;
  return state.sessions.find(session => session.id === id);
}
