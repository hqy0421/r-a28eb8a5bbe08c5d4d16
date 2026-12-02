const el = id => document.getElementById(id);
const address = ({ sheet, edition, component }) => `${sheet}/${edition}/${component}`;
const svgNS = "http://www.w3.org/2000/svg";

let workspace;
let candidate;
let current;
let previous;
let selected;
let batchParts = [];
let batchIds = new Set();
let drag = null;
let busy = false;
let loadToken = 0;
let hitToken = 0;
let boxToken = 0;
let hidden = new Set();
const blockerLabel = {
  review: "Review required",
  clash: "Unresolved clash",
  "missing-reference": "Missing reference",
  "inactive-reference": "Reference edition outside candidate",
  "reference-cycle": "Reference cycle"
};

function node(tag, text) {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

function say(message, error = false) {
  const status = el("status");
  status.textContent = message;
  status.classList.toggle("error", error);
}

async function request(path, body) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Request failed");
  return result;
}

function updateButtons() {
  el("sheet").disabled = busy || !workspace;
  el("edition").disabled = busy || !workspace;
  const displayed = current && current.sheet === el("sheet").value && current.edition === el("edition").value;
  const active = displayed && workspace?.active[current.sheet] === current.edition;
  el("reload").disabled = busy;
  el("import-file").disabled = busy || !workspace;
  el("activate").disabled = busy || !displayed || active;
  el("save-review").disabled = busy || !active || !selected;
  el("save-batch").disabled = busy || !active || batchIds.size === 0;
  el("clear-batch").disabled = busy || batchIds.size === 0;
  el("issue").disabled = busy || !candidate?.canIssue;
  for (const button of el("clashes").querySelectorAll("button")) button.disabled = busy;
}

async function write(command, body, message, onSaved) {
  if (busy || !workspace) return;
  busy = true;
  updateButtons();
  try {
    const result = await request(`/api/${command}`, { ...body, generation: workspace.generation });
    onSaved?.(result);
    await refresh();
    say(message);
  } catch (error) {
    say(error.message, true);
  } finally {
    busy = false;
    updateButtons();
  }
}

function drawShape(target, part, color, isSelected, ghost, isBatch) {
  const polygon = document.createElementNS(svgNS, "polygon");
  polygon.setAttribute("points", part.siteOutline.map(point => point.join(",")).join(" "));
  polygon.setAttribute("stroke", color);
  polygon.setAttribute("fill", ghost ? "none" : `${color}42`);
  if (isSelected) polygon.setAttribute("data-selected", "");
  if (isBatch) polygon.setAttribute("data-batch", "");
  const title = document.createElementNS(svgNS, "title");
  title.textContent = part.label;
  polygon.append(title);
  target.append(polygon);
}

function renderPlan() {
  const currentGroup = el("parts");
  const priorGroup = el("prior");
  currentGroup.replaceChildren();
  priorGroup.replaceChildren();
  const componentMenu = el("visible-component");
  componentMenu.replaceChildren(new Option("Choose a component", ""));
  if (!current) return;

  const compare = el("overlay").checked && previous;
  const points = [current, ...(compare ? [previous] : [])].flatMap(drawing => drawing.parts.flatMap(part => part.siteOutline));
  const [left, top, width, height] = points.length ? bounds(points) : [0, 0, 200, 130];
  el("plan").setAttribute("viewBox", [left, top, width, height].join(" "));
  for (const [name, value] of Object.entries({ x: left, y: top, width, height })) {
    el("grid-plane").setAttribute(name, value);
  }
  for (const layer of current.layers) {
    if (hidden.has(layer.id)) continue;
    if (compare) for (const part of previous.parts.filter(item => item.layer === layer.id)) {
      drawShape(priorGroup, part, "#c2d3d8", false, true);
    }
    for (const part of current.parts.filter(item => item.layer === layer.id)) {
      drawShape(currentGroup, part, layer.color, selected?.id === part.id, false, batchIds.has(part.id));
      componentMenu.add(new Option(part.label, part.id));
    }
  }
  componentMenu.value = selected?.id ?? "";
  updateRubberVisibility();
}

function bounds(points) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  const margin = Math.max(1, Math.max(right - left, bottom - top) * .08);
  return [left - margin, top - margin, right - left + 2 * margin, bottom - top + 2 * margin];
}

function renderComponent() {
  const detail = el("component");
  detail.replaceChildren();
  if (!current || !selected) {
    detail.textContent = "Select a component on the plan.";
  } else {
    const { sheet, edition } = current;
    const ref = { sheet, edition, component: selected.id };
    const row = candidate?.rows.find(item => address(item.target) === address(ref));
    detail.append(node("strong", selected.label), node("p", `${address(ref)} · ${selected.layer}`));
    const basis = row?.review;
    detail.append(node("p", basis
      ? `${basis.decision} · source ${address(basis.target)} #${basis.serial} · ${basis.note}`
      : workspace.active[sheet] === edition ? "Awaiting review" : "Edition outside the release candidate"));
    const sessionId = basis?.sessionId ?? basis?.session;
    const session = sessionId ? workspace?.sessions?.find(item => item.id === sessionId) : undefined;
    if (session) {
      detail.append(node("p", `Same joint review #${session.serial} (${session.id.slice(0, 8)}) covers ${session.targets.length} components; this component fingerprint ${selected.fingerprint.slice(0, 12)}…`));
    }
    for (const link of selected.refs) detail.append(node("p", `Reference ${address(link)}`));
    const fingerprint = node("small", `Geometry ${selected.fingerprint}`);
    fingerprint.className = "muted";
    detail.append(fingerprint);
  }
  updateButtons();
}

function renderLayers() {
  const layers = el("layers");
  layers.replaceChildren();
  for (const layer of current.layers) {
    const label = node("label", layer.label);
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = !hidden.has(layer.id);
    label.prepend(box, " ");
    box.addEventListener("change", () => {
      hitToken++;
      boxToken++;
      if (box.checked) hidden.delete(layer.id);
      else {
        hidden.add(layer.id);
        if (selected?.layer === layer.id) selected = undefined;
        batchParts = batchParts.filter(part => part.layer !== layer.id);
        batchIds = new Set(batchParts.map(part => part.id));
      }
      renderPlan();
      renderComponent();
      renderBatch();
    });
    layers.append(label);
  }
}

async function loadDrawing(restoreComponent, token = ++loadToken) {
  hitToken++;
  boxToken++;
  const query = new URLSearchParams({ sheet: el("sheet").value, edition: el("edition").value });
  const result = await request(`/api/drawing?${query}`);
  if (token !== loadToken) return;
  hitToken++;
  boxToken++;
  const changed = !current || current.sheet !== result.drawing.sheet || current.edition !== result.drawing.edition;
  if (changed) {
    hidden = new Set();
    el("review").elements.note.value = "";
    el("batch-review").elements.note.value = "";
    batchParts = [];
    batchIds = new Set();
    drag = null;
    const rubber = el("rubber");
    if (rubber) rubber.style.display = "none";
  }
  ({ drawing: current, previous } = result);
  selected = current.parts.find(part => part.id === restoreComponent && !hidden.has(part.layer));
  renderLayers();
  renderPlan();
  renderComponent();
  renderBatch();
}

function renderBatch() {
  const count = el("batch-count");
  const list = el("batch-list");
  if (count) {
    count.textContent = batchParts.length
      ? `${batchParts.length} component${batchParts.length === 1 ? "" : "s"} box-selected on visible layers. One conclusion will be recorded for all of them in a single joint review.`
      : "No batch selected. Drag a box across the current drawing: previous-edition overlay outlines and hidden layers are excluded, and edge-only contact does not select.";
  }
  if (list) {
    list.replaceChildren(...batchParts.map(part => {
      const item = node("li", `${part.label} · ${current ? address({ sheet: current.sheet, edition: current.edition, component: part.id }) : part.id}`);
      return item;
    }));
  }
  updateButtons();
}

function updateRubber(x, y, width, height) {
  const rubber = el("rubber");
  if (!rubber) return;
  rubber.setAttribute("x", String(x));
  rubber.setAttribute("y", String(y));
  rubber.setAttribute("width", String(Math.max(0, width)));
  rubber.setAttribute("height", String(Math.max(0, height)));
  rubber.style.display = width > 0 && height > 0 ? "" : "none";
}

function updateRubberVisibility() {
  if (!drag) el("rubber").style.display = "none";
}

function planPoint(event) {
  const ctm = el("plan").getScreenCTM();
  if (!ctm) return null;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
  return [point.x, point.y];
}

async function selectAtPoint(point) {
  if (!current) return;
  const token = ++hitToken;
  const [x, y] = point;
  const { sheet, edition, layers } = current;
  const query = new URLSearchParams({ sheet, edition, x: String(x), y: String(y) });
  for (const layer of layers) if (!hidden.has(layer.id)) query.append("layer", layer.id);
  try {
    const result = await request(`/api/hit?${query}`);
    if (token !== hitToken) return;
    selected = result.parts[0];
    batchParts = [];
    batchIds = new Set();
    renderPlan();
    renderComponent();
    renderBatch();
  } catch (error) {
    if (token === hitToken) say(error.message, true);
  }
}

async function boxSelectAt(start, end) {
  if (!current) return;
  const token = ++boxToken;
  const x1 = Math.min(start[0], end[0]);
  const y1 = Math.min(start[1], end[1]);
  const x2 = Math.max(start[0], end[0]);
  const y2 = Math.max(start[1], end[1]);
  if (x2 - x1 <= 1e-6 || y2 - y1 <= 1e-6) return;
  const query = new URLSearchParams({
    sheet: current.sheet, edition: current.edition,
    x1: String(x1), y1: String(y1), x2: String(x2), y2: String(y2)
  });
  for (const layer of current.layers) if (!hidden.has(layer.id)) query.append("layer", layer.id);
  try {
    const result = await request(`/api/box?${query}`);
    if (token !== boxToken) return;
    batchParts = result.parts;
    batchIds = new Set(batchParts.map(part => part.id));
    selected = undefined;
    renderPlan();
    renderComponent();
    renderBatch();
    say(batchParts.length
      ? `Box selected ${batchParts.length} component${batchParts.length === 1 ? "" : "s"}. Add one shared conclusion below.`
      : "Box matched no component: only positive-area overlap with visible current-edition outlines selects; boundary tangency does not.");
  } catch (error) {
    if (token === boxToken) say(error.message, true);
  }
}

function renderEditions(preferred) {
  const entries = workspace.catalog.filter(drawing => drawing.sheet === el("sheet").value);
  el("edition").replaceChildren(...entries.map(drawing => new Option(drawing.edition, drawing.edition)));
  el("edition").value = preferred && entries.some(entry => entry.edition === preferred)
    ? preferred : workspace.active[el("sheet").value] ?? entries.at(-1)?.edition ?? "";
}

function renderCandidate() {
  el("candidate").textContent = candidate.selected.map(item => `${item.sheet}/${item.edition}`).join(" · ");
  el("blockers").replaceChildren(...candidate.blockers.map(item =>
    node("li", `${blockerLabel[item.kind]} · ${item.path.join(" → ")}`)));
  const list = el("clashes");
  list.replaceChildren();
  for (const clash of candidate.clashes) {
    const row = node("div", clash.ends.map(address).join(" ↔ "));
    row.className = "clash";
    if (clash.resolution) {
      row.append(node("p", clash.resolution.note));
    } else {
      const form = document.createElement("form");
      const input = document.createElement("input");
      input.required = true;
      input.maxLength = 1000;
      input.setAttribute("aria-label", "Clash resolution note");
      const button = node("button", "Record resolution");
      form.append(input, button);
      form.addEventListener("submit", event => {
        event.preventDefault();
        void write("resolve", { clash: clash.id, note: input.value }, "Clash resolution recorded.");
      });
      row.append(form);
    }
    list.append(row);
  }
  updateButtons();
}

function renderArchive() {
  el("archive").replaceChildren(...workspace.packages.map(record => {
    const item = node("li", record.sheets.join(" · "));
    const detail = node("small", `${record.issuedAt} · ${record.id.slice(0, 12)}`);
    const path = `/api/releases/${record.id}`;
    const download = node("a", "Download");
    download.href = path;
    const inspect = node("button", "Evidence");
    inspect.addEventListener("click", async () => {
      try {
        const rows = await request(`${path}/evidence`);
        const list = document.createElement("ul");
        for (const row of rows) {
          const refs = row.references.length ? ` · references ${row.references.join(", ")}` : "";
          list.append(node("li", `${row.at} · source ${row.basis ?? "unavailable"}${refs}`));
        }
        el("evidence").replaceChildren(node("h3", `Evidence · ${record.id.slice(0, 12)}`), list);
      } catch (error) {
        say(error.message, true);
      }
    });
    item.append(document.createElement("br"), detail, document.createElement("br"), download, inspect);
    return item;
  }));
}

async function refresh() {
  const token = ++loadToken;
  const [next, preview] = await Promise.all([request("/api/workspace"), request("/api/preview")]);
  if (token !== loadToken) return;
  if (next.generation !== preview.generation) throw new Error("Workspace changed during reload. Reload again.");
  const sheet = el("sheet").value;
  const edition = el("edition").value;
  const part = selected?.id;
  workspace = next;
  candidate = preview;
  const sheets = new Map(next.catalog.map(item => [item.sheet, `${item.sheet} · ${item.discipline}`]));
  el("sheet").replaceChildren(...[...sheets].map(([id, label]) => new Option(label, id)));
  if (sheets.has(sheet)) el("sheet").value = sheet;
  renderEditions(edition);
  renderCandidate();
  renderArchive();
  await loadDrawing(part, token);
}

el("plan").addEventListener("pointerdown", event => {
  if (!current || event.button !== 0) return;
  const point = planPoint(event);
  if (!point) return;
  drag = { pointerId: event.pointerId, start: point, current: point, clientX: event.clientX, clientY: event.clientY, moved: false };
  try { el("plan").setPointerCapture(event.pointerId); } catch { /* capture is best-effort */ }
  updateRubber(point[0], point[1], 0, 0);
});

el("plan").addEventListener("pointermove", event => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const point = planPoint(event);
  if (!point) return;
  if (Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) > 4) drag.moved = true;
  drag.current = point;
  updateRubber(
    Math.min(drag.start[0], point[0]), Math.min(drag.start[1], point[1]),
    Math.abs(point[0] - drag.start[0]), Math.abs(point[1] - drag.start[1])
  );
});

async function finishPointer(event) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const gesture = drag;
  drag = null;
  updateRubber(0, 0, 0, 0);
  const point = planPoint(event) ?? gesture.current;
  if (!gesture.moved) {
    await selectAtPoint(point);
  } else {
    await boxSelectAt(gesture.start, point);
  }
}
el("plan").addEventListener("pointerup", finishPointer);
el("plan").addEventListener("pointercancel", () => {
  drag = null;
  updateRubber(0, 0, 0, 0);
});

const report = error => say(error.message, true);
el("sheet").addEventListener("change", () => { renderEditions(); updateButtons(); void loadDrawing().catch(report); });
el("edition").addEventListener("change", () => { updateButtons(); void loadDrawing().catch(report); });
el("overlay").addEventListener("change", renderPlan);
el("visible-component").addEventListener("change", event => {
  hitToken++;
  selected = current?.parts.find(part => part.id === event.target.value);
  renderPlan();
  renderComponent();
});
el("reload").addEventListener("click", () => { void refresh().then(() => say("Workspace reloaded.")).catch(report); });
el("activate").addEventListener("click", () => {
  if (current) void write("select", { sheet: current.sheet, edition: current.edition }, "Release candidate updated.");
});
el("review").addEventListener("submit", event => {
  event.preventDefault();
  if (!selected || !current) return;
  const { sheet, edition } = current;
  const form = new FormData(event.currentTarget);
  void write("review", {
    target: { sheet, edition, component: selected.id }, fingerprint: selected.fingerprint,
    decision: form.get("decision"), note: form.get("note")
  }, "Conclusion recorded.", () => { el("review").elements.note.value = ""; });
});
el("batch-review").addEventListener("submit", event => {
  event.preventDefault();
  if (!current || batchParts.length === 0) return;
  const form = event.currentTarget;
  const noteValue = form.elements.note.value;
  const targets = batchParts.map(part => ({
    sheet: current.sheet, edition: current.edition, component: part.id, fingerprint: part.fingerprint
  }));
  const count = targets.length;
  void write("review-batch", {
    targets,
    decision: form.elements.decision.value,
    note: noteValue
  }, `Recorded the same conclusion for ${count} components in one joint review.`, () => {
    form.elements.note.value = "";
    batchParts = [];
    batchIds = new Set();
    renderPlan();
    renderBatch();
  });
});
el("clear-batch").addEventListener("click", () => {
  batchParts = [];
  batchIds = new Set();
  renderPlan();
  renderBatch();
});
el("issue").addEventListener("click", () => { void write("issue", {}, "Review package issued."); });
el("import-file").addEventListener("change", async event => {
  const [file] = event.target.files;
  if (!file) return;
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error("Plan payload exceeds 2 MiB");
    const drawing = JSON.parse(await file.text());
    await write("import", { drawing }, "Edition loaded. Select its sheet and edition to inspect it.");
  } catch (error) {
    report(error);
  } finally {
    el("import-file").value = "";
  }
});
updateButtons();
void refresh().catch(report);
