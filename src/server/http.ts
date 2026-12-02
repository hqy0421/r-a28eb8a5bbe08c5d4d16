import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve as filesystemPath } from "node:path";
import { pathToFileURL } from "node:url";
import { drawing, hit, previous, boxSelect } from "../drawings/catalog.ts";
import { prepare, manifest, evidenceIndex } from "../release/package.ts";
import { describeSession, parseBox, boxRequestFromBody } from "../review/batch.ts";
import { Store, StaleGeneration } from "./store.ts";
import type { Command, Seed } from "./store.ts";

const seed = JSON.parse(readFileSync(new URL("../../fixtures/north-hall.json", import.meta.url), "utf8")) as Seed;

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]]
]);

function json(res: ServerResponse, status: number, body: unknown, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error("Plan payload exceeds 2 MiB");
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object");
  return body as Record<string, unknown>;
}

const commands = new Set([
  "/api/import",
  "/api/select",
  "/api/review",
  "/api/review-batch",
  "/api/batch-review",
  "/api/reviewBatch",
  "/api/batchReview",
  "/api/batch",
  "/api/resolve",
  "/api/issue"
]);

/** Read-only box selection routes (GET query form and POST body form). */
const boxRoutes = new Set(["/api/box", "/api/select-box", "/api/selection"]);

export function createApp(file: string) {
  const store = new Store(file, seed);
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const { pathname, searchParams } = url;
    try {
      if (req.method === "GET") {
        const asset = assets.get(pathname);
        if (asset) {
          const data = readFileSync(new URL(`../workbench/${asset[0]}`, import.meta.url));
          res.writeHead(200, { "Content-Type": asset[1] });
          res.end(data);
          return;
        }

        const state = store.snapshot();
        if (pathname === "/api/workspace") {
          const { catalog, active, generation, sessions } = state;
          return json(res, 200, {
            catalog: catalog.map(({ sheet, edition, title, discipline }) => ({ sheet, edition, title, discipline })),
            active, generation, sessions, packages: manifest(state.packages)
          });
        }
        if (pathname === "/api/preview") return json(res, 200, prepare(state, state.generation));
        if (pathname === "/api/drawing" || pathname === "/api/hit") {
          const found = drawing(state.catalog, searchParams.get("sheet") ?? "", searchParams.get("edition") ?? "");
          if (!found) return json(res, 404, { error: "Drawing edition not found" });
          if (pathname === "/api/drawing") {
            return json(res, 200, { drawing: found, previous: previous(state.catalog, found) });
          }
          const coords = [searchParams.get("x"), searchParams.get("y")];
          if (coords.some(value => value === null || value.trim() === "" || !Number.isFinite(Number(value)))) {
            return json(res, 400, { error: "Site point required" });
          }
          return json(res, 200, { parts: hit(found, [Number(coords[0]), Number(coords[1])],
            new Set(searchParams.getAll("layer"))) });
        }
        if (pathname === "/api/box" || pathname === "/api/select-box" || pathname === "/api/selection") {
          const found = drawing(state.catalog, searchParams.get("sheet") ?? "", searchParams.get("edition") ?? "");
          if (!found) return json(res, 404, { error: "Drawing edition not found" });
          const corners = ["x1", "y1", "x2", "y2"].map(name => searchParams.get(name));
          let box;
          if (corners.every(value => value !== null && value.trim() !== "" && Number.isFinite(Number(value)))) {
            box = parseBox(corners.map(Number));
          } else {
            const x = searchParams.get("x");
            const y = searchParams.get("y");
            const width = searchParams.get("width");
            const height = searchParams.get("height");
            if ([x, y, width, height].some(value => value === null || !Number.isFinite(Number(value)))) {
              return json(res, 400, { error: "Selection box coordinates required" });
            }
            box = parseBox({ x: Number(x), y: Number(y), width: Number(width), height: Number(height) });
          }
          if (!box) return json(res, 400, { error: "Invalid selection box" });
          const layerParams = searchParams.getAll("layer");
          const layersParam = searchParams.get("layers");
          const layers = layerParams.length
            ? layerParams
            : layersParam ? layersParam.split(",").map(item => item.trim()).filter(Boolean) : [];
          // No explicit layer filter means every layer of the requested edition is eligible.
          const visible = new Set(layers.length ? layers : found.layers.map(layer => layer.id));
          return json(res, 200, { parts: boxSelect(found, box, visible) });
        }
        if (pathname === "/api/sessions" || pathname === "/api/batches") {
          return json(res, 200, { sessions: state.sessions.map(session => describeSession(state, session)),
            batches: state.sessions.map(session => describeSession(state, session)) });
        }
        const sessionPath = /^\/api\/(?:sessions|batches)\/([A-Za-z0-9_-]+)$/.exec(pathname);
        if (sessionPath) {
          const session = state.sessions.find(item => item.id === sessionPath[1]);
          if (!session) return json(res, 404, { error: "Review session not found" });
          return json(res, 200, describeSession(state, session));
        }
        if (pathname === "/api/reviews") {
          const sheet = searchParams.get("sheet");
          const edition = searchParams.get("edition");
          const component = searchParams.get("component");
          const reviews = state.reviews.filter(review =>
            (!sheet || review.target.sheet === sheet) &&
            (!edition || review.target.edition === edition) &&
            (!component || review.target.component === component));
          return json(res, 200, { reviews });
        }
        const packagePath = /^\/api\/releases\/([a-f\d]{64})(\/evidence)?$/.exec(pathname);
        if (packagePath) {
          const record = state.packages.find(pkg => pkg.id === packagePath[1]);
          if (!record) return json(res, 404, { error: "Release not found" });
          if (packagePath[2]) return json(res, 200, evidenceIndex(record));
          return json(res, 200, record, { "Content-Disposition": `attachment; filename="sheetverdict-${record.id.slice(0, 12)}.json"` });
        }
      } else if (req.method === "POST" && boxRoutes.has(pathname)) {
        const body = await readBody(req);
        const state = store.snapshot();
        const request = boxRequestFromBody(body);
        if (!request || !request.sheet || !request.edition) {
          return json(res, 400, { error: "Selection box with sheet and edition required" });
        }
        const found = drawing(state.catalog, request.sheet, request.edition);
        if (!found) return json(res, 404, { error: "Drawing edition not found" });
        const visible = new Set(request.layers?.length ? request.layers : found.layers.map(layer => layer.id));
        return json(res, 200, { parts: boxSelect(found, request.box, visible) });
      } else if (req.method === "POST" && commands.has(pathname)) {
        const body = await readBody(req);
        return json(res, 200, store.apply(pathname.slice(5) as Command, body));
      }
      return json(res, 404, { error: "Unknown workbench route" });
    } catch (error) {
      const failure = error instanceof Error ? error.message : "Request failed";
      if (error instanceof StaleGeneration) return json(res, 409, { error: failure });
      const ioFailure = error instanceof Error && "code" in error && typeof error.code === "string";
      return json(res, ioFailure ? 500 : 400, { error: ioFailure ? "Workspace storage is unavailable" : failure });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(filesystemPath(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 4177);
  const stateFile = filesystemPath(process.env.SHEETVERDICT_STATE ?? "var/workspace.json");
  createApp(stateFile).listen(port, "127.0.0.1", () => {
    console.log(`SheetVerdict listening at http://127.0.0.1:${port}`);
  });
}
