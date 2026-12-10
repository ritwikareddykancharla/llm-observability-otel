"use strict";

const REDUCED_MOTION =
  typeof window !== "undefined" &&
  window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const state = {
  benchmark: null,
  traces: [],
  detailsById: {},
  baselineTokens: 281.5,
  filter: "ALL",
  tableFilter: "ALL",
  tableSearch: "",
  selectedTraceId: null,
  selectedSpanId: null,
  waterfallScale: "log", // "log" | "linear"
  archZoom: 1.0,
  flowScenario: "BAD_RETRIEVAL_STALE_INDEX",
  flowPlaying: !REDUCED_MOTION,
  flowProgress: 0, // 0..6 continuous stage progress
  flowLastTs: 0,
  rafId: null,
};

const FLOW_CASE_IDS = {
  HEALTHY: "healthy-01",
  BAD_RETRIEVAL_STALE_INDEX: "fault-a-retrieval-01",
  AGENT_TOOL_LOOP: "fault-b-tool-loop-01",
  PROMPT_REGRESSION_TOKEN_BLOAT: "fault-c-prompt-bloat-01",
};

const NODE_CENTERS = [
  { x: 98, y: 140 },
  { x: 281, y: 140 },
  { x: 463, y: 140 },
  { x: 645, y: 140 },
  { x: 827, y: 140 },
  { x: 1015, y: 140 },
];

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function shortClass(cls) {
  const map = {
    HEALTHY: "HEALTHY",
    BAD_RETRIEVAL_STALE_INDEX: "STALE_INDEX",
    AGENT_TOOL_LOOP: "TOOL_LOOP",
    PROMPT_REGRESSION_TOKEN_BLOAT: "TOKEN_BLOAT",
  };
  return map[cls] || cls;
}

function showLoadError(msg) {
  const banner = document.getElementById("load-error-banner");
  if (!banner) return;
  banner.textContent = `Data Load Error: ${msg}`;
  banner.classList.add("visible");
}

function spanBarClass(name, isCulprit) {
  if (isCulprit) return "bar-culprit";
  if (name === "agent.run") return "bar-agent";
  if (name === "rag.retrieve") return "bar-rag";
  if (name === "tool.execute") return "bar-tool";
  if (name === "llm.call") return "bar-llm";
  return "bar-agent";
}

function formatUsd(val) {
  const n = Number(val || 0);
  return `$${n.toFixed(6)}`;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function fetchJsonSafe(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.json();
}

function bindThemeToggle() {
  const btn = document.getElementById("theme-toggle");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    btn.textContent = next === "dark" ? "Light Mode" : "Dark Mode";
  });
}

function bindArchTabs() {
  const tabFlow = document.getElementById("view-tab-flow");
  const tabArch = document.getElementById("view-tab-arch");
  const panelFlow = document.getElementById("panel-flow");
  const panelArch = document.getElementById("panel-arch");
  const zoomCtrl = document.getElementById("arch-zoom-controls");

  function setView(mode) {
    const isFlow = mode === "flow";
    tabFlow.classList.toggle("active", isFlow);
    tabFlow.setAttribute("aria-selected", String(isFlow));
    tabArch.classList.toggle("active", !isFlow);
    tabArch.setAttribute("aria-selected", String(!isFlow));
    panelFlow.style.display = isFlow ? "block" : "none";
    panelArch.style.display = isFlow ? "none" : "block";
    zoomCtrl.style.display = isFlow ? "none" : "flex";
  }

  tabFlow.addEventListener("click", () => setView("flow"));
  tabArch.addEventListener("click", () => setView("arch"));

  const applyZoom = (delta, reset = false) => {
    state.archZoom = reset ? 1.0 : Math.min(2.0, Math.max(0.6, +(state.archZoom + delta).toFixed(2)));
    const img = document.getElementById("diagram-img");
    if (img) img.style.transform = `scale(${state.archZoom})`;
    const pct = document.getElementById("zoom-pct");
    if (pct) pct.textContent = `${Math.round(state.archZoom * 100)}%`;
  };

  document.getElementById("btn-zoom-out").addEventListener("click", () => applyZoom(-0.15));
  document.getElementById("zoom-pct").addEventListener("click", () => applyZoom(0, true));
  document.getElementById("btn-zoom-in").addEventListener("click", () => applyZoom(0.15));
}

function bindWorkbenchControls() {
  document.querySelectorAll("#filter-pills .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#filter-pills .tab-btn").forEach((b) => {
        b.classList.remove("active", "active-fail");
      });
      const isFail = btn.dataset.filter !== "ALL" && btn.dataset.filter !== "HEALTHY";
      btn.classList.add(isFail ? "active-fail" : "active");
      state.filter = btn.dataset.filter;
      renderTraceList();
    });
  });

  const btnLog = document.getElementById("scale-log");
  const btnLin = document.getElementById("scale-linear");
  btnLog.addEventListener("click", () => {
    state.waterfallScale = "log";
    btnLog.classList.add("active");
    btnLin.classList.remove("active");
    renderDetail();
  });
  btnLin.addEventListener("click", () => {
    state.waterfallScale = "linear";
    btnLin.classList.add("active");
    btnLog.classList.remove("active");
    renderDetail();
  });

  document.querySelectorAll("[data-table-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-table-filter]").forEach((b) => {
        b.classList.remove("active", "active-fail");
      });
      const isFail = btn.dataset.tableFilter !== "ALL" && btn.dataset.tableFilter !== "HEALTHY";
      btn.classList.add(isFail ? "active-fail" : "active");
      state.tableFilter = btn.dataset.tableFilter;
      renderTracesExplorerTable();
    });
  });

  const searchInput = document.getElementById("trace-search");
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      state.tableSearch = searchInput.value.trim().toLowerCase();
      renderTracesExplorerTable();
    });
  }
}

function animateKpiCountUps() {
  const b = state.benchmark;
  if (!b) return;
  const s = b.summary;
  const o = b.otel_metrics;
  const base = b.baseline_metrics;
  const oh = b.instrumentation_overhead;

  const silentEl = document.getElementById("kpi-silent");
  const culpritEl = document.getElementById("kpi-culprit");
  const f1El = document.getElementById("kpi-f1");
  const ohEl = document.getElementById("kpi-overhead");

  const failCount = s.failure_count;
  const caught = o.silent_200_caught;
  const f1Target = o.f1;
  const ohTarget = oh.overhead_per_span_ms;
  const meanDur = b.per_class_breakdown?.HEALTHY?.mean_duration_ms;
  const tracePct = meanDur ? ((oh.overhead_per_trace_ms / meanDur) * 100).toFixed(4) : "—";

  document.getElementById("kpi-silent-sub").textContent =
    `Naive HTTP floor ${base.silent_200_caught}/${failCount} (0%) vs. OTel ${caught}/${failCount} (100%)`;
  document.getElementById("kpi-culprit-sub").textContent =
    `${s.total_traces}/${s.total_traces} incl. ${s.healthy_count} healthy · zero prose read`;
  document.getElementById("kpi-f1-sub").textContent =
    `P=${o.precision.toFixed(2)} R=${o.recall.toFixed(2)} · deterministic on planted gaps`;
  document.getElementById("kpi-overhead-sub").textContent = meanDur
    ? `${oh.overhead_per_trace_ms.toFixed(4)} ms/trace (${tracePct}% of ${(meanDur / 1000).toFixed(2)}s run)`
    : `${oh.overhead_per_trace_ms.toFixed(4)} ms/trace`;

  if (REDUCED_MOTION) {
    silentEl.textContent = `0/${failCount} → ${caught}/${failCount}`;
    culpritEl.textContent = `${caught} / ${failCount}`;
    f1El.textContent = `F1 = ${f1Target.toFixed(3)}`;
    ohEl.textContent = `${ohTarget.toFixed(4)} ms`;
    return;
  }

  const duration = 680;
  const start = performance.now();
  function tick(now) {
    const t = Math.min(1, (now - start) / duration);
    const ease = 1 - Math.pow(1 - t, 3);
    silentEl.textContent = `0/${failCount} → ${Math.round(caught * ease)}/${failCount}`;
    culpritEl.textContent = `${Math.round(caught * ease)} / ${failCount}`;
    f1El.textContent = `F1 = ${(f1Target * ease).toFixed(3)}`;
    ohEl.textContent = `${(ohTarget * ease).toFixed(4)} ms`;
    if (t < 1) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

/* ============================================================================
 * §02 INTERACTIVE ANIMATED SVG DISTRIBUTED TRACE FLOW
 * ========================================================================== */

function getFlowTraceRecord(scenario) {
  const wantedCase = FLOW_CASE_IDS[scenario];
  const summary =
    state.traces.find((t) => t.case_id === wantedCase) ||
    state.traces.find((t) => t.classification === scenario) ||
    state.traces[0];
  if (!summary) return null;
  const detail = state.detailsById[summary.trace_id];
  return { summary, detail };
}

function getCulpritNodeIndex(scenario) {
  if (scenario === "BAD_RETRIEVAL_STALE_INDEX") return 1;
  if (scenario === "AGENT_TOOL_LOOP") return 2;
  if (scenario === "PROMPT_REGRESSION_TOKEN_BLOAT") return 3;
  return -1;
}

function populateFlowDiagram(scenario) {
  const rec = getFlowTraceRecord(scenario);
  if (!rec || !rec.detail) return;

  const { summary, detail } = rec;
  const spans = detail.trace.spans || [];
  const diag = detail.diagnosis;
  const rootSpan = spans.find((s) => s.name === "agent.run") || spans[0];
  const ragSpan = spans.find((s) => s.name === "rag.retrieve");
  const toolSpans = spans.filter((s) => s.name === "tool.execute");
  const toolSpan = toolSpans[0];
  const llmSpan = spans.find((s) => s.name === "llm.call");
  const isFailure = diag.is_failure;
  const culpritIdx = getCulpritNodeIndex(scenario);

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const setAttr = (id, k, v) => {
    const el = document.getElementById(id);
    if (el) el.setAttribute(k, v);
  };

  setText(
    "svg-trace-header",
    `LIVE RECORDED TRACE · ${summary.case_id} · trace_id=${summary.trace_id}`
  );
  setText(
    "svg-model-header",
    `${summary.model.split("/").pop()} (${summary.provider}) · HTTP ${summary.http_status_code}`
  );
  const respCharsLabel =
    summary.response_length_chars != null ? `${summary.response_length_chars}` : "—";
  setText(
    "svg-http-wire",
    `HTTP ${summary.http_status_code} OK · ${respCharsLabel} CHARS FLUENT TEXT`
  );

  // Node 0: agent.run
  setText("n0-span", `span=${(rootSpan?.span_id || "").slice(0, 12)}…`);
  setText("n0-l1", `dur=${detail.trace.total_duration_ms.toFixed(0)} ms`);
  setText("n0-l2", `http=${summary.http_status_code} · spans=${spans.length}`);
  setText("n0-l3", `prompt=${summary.prompt_version}`);

  // Node 1: rag.retrieve
  const maxSim = ragSpan?.attributes?.["rag.max_similarity"];
  const idxVer = ragSpan?.attributes?.["rag.index_version"] || "unknown";
  const docCount = (ragSpan?.attributes?.["rag.doc_ids"] || []).length;
  setText("n1-span", `span=${(ragSpan?.span_id || "").slice(0, 12)}…`);
  setText("n1-l1", `max_sim=${maxSim !== undefined ? Number(maxSim).toFixed(4) : "—"}`);
  setText("n1-l2", `${idxVer}`);
  setText("n1-l3", `doc_ids=${docCount === 0 ? "[]" : `[${docCount} docs]`}`);

  // Node 2: tool.execute
  const tHash = String(toolSpan?.attributes?.["tool.args_hash"] || "").slice(0, 10);
  const tStatus = toolSpan?.attributes?.["tool.status"] || "ok";
  setText("n2-span", `span=${(toolSpan?.span_id || "").slice(0, 12)}…`);
  setText("n2-l1", `tool_spans=${toolSpans.length}x`);
  setText("n2-l2", `status=${tStatus}`);
  setText("n2-l3", `hash=${tHash}…`);

  // Loop arc visibility for Failure B
  const loopOp = scenario === "AGENT_TOOL_LOOP" ? "1" : "0";
  setAttr("tool-loop-arc", "opacity", loopOp);
  setAttr("tool-loop-pill-bg", "opacity", loopOp);
  setAttr("tool-loop-pill-txt", "opacity", loopOp);

  // Node 3: llm.call
  const inTok = llmSpan?.attributes?.["gen_ai.usage.input_tokens"] ?? summary.input_tokens;
  const ttft = llmSpan?.attributes?.["llm.ttft_ms"] ?? summary.ttft_ms;
  const mult = (inTok / Math.max(1, state.baselineTokens)).toFixed(2);
  setText("n3-span", `span=${(llmSpan?.span_id || "").slice(0, 12)}…`);
  setText("n3-l1", `in_tok=${inTok} (${mult}x)`);
  setText("n3-l2", `ttft=${Number(ttft).toFixed(0)} ms`);
  setText("n3-l3", `cost=${formatUsd(summary.total_cost_usd)}`);

  // Node 4: Exporter
  setText("n4-l1", `${spans.length} OTel spans flushed`);

  // Node 5: Diagnostics
  setText("n5-l1", isFailure ? "ANOMALY DETECTED" : "ALL INVARIANTS OK");

  // Reset all 6 node visual styles before highlighting culprit
  const defaultBars = ["#1E293B", "#0E7490", "#6D28D9", "#059669", "#0F172A", "#0E7490"];
  for (let i = 0; i < 6; i++) {
    setAttr(`box-${i}`, "fill", i === 4 ? "#F1EDE4" : "#FFFFFF");
    setAttr(`box-${i}`, "stroke", "#0F172A");
    setAttr(`box-${i}`, "stroke-width", "2");
    setAttr(`bar-${i}`, "fill", defaultBars[i]);
  }
  if (culpritIdx >= 0) {
    setAttr(`box-${culpritIdx}`, "fill", "#FEE2E2");
    setAttr(`box-${culpritIdx}`, "stroke", "#DC2626");
    setAttr(`box-${culpritIdx}`, "stroke-width", "3.5");
    setAttr(`bar-${culpritIdx}`, "fill", "#DC2626");
  }

  // Bottom Left: Naive HTTP-200 Monitor ALWAYS stays green!
  setText(
    "http-verdict-title",
    isFailure
      ? "✓ PASS — HEALTHY (SILENT FAILURE MISSED!)"
      : "✓ PASS — HEALTHY (CORRECT BY DEFAULT)"
  );
  setText(
    "http-verdict-l1",
    `status_code=${summary.http_status_code} · response_chars=${respCharsLabel} · exceptions=0`
  );
  setText(
    "http-verdict-l2",
    isFailure
      ? "Monitor sees HTTP 200 and fluent prose; zero alert fires despite broken pipeline."
      : "Monitor checks status=200 and payload length; cannot verify retrieval or tokens."
  );

  // Bottom Right: OTel Trace-Only Verdict
  if (isFailure) {
    setAttr("otel-card-bg", "fill", "#FEE2E2");
    setAttr("otel-card-bar", "fill", "#DC2626");
    setAttr("otel-verdict-title", "fill", "#991B1B");
    setAttr("otel-verdict-badge", "fill", "#DC2626");
    setText("otel-verdict-title", `✕ SILENT-200 CAUGHT: ${diag.classification}`);
    setText(
      "otel-verdict-l1",
      `culprit_span_id=${diag.culprit_span_id} (${diag.waterfall_path})`
    );
    setText("otel-verdict-l2", (diag.evidence?.[0] || "").slice(0, 78));
    setText("otel-verdict-badge", "EXACT CULPRIT PINPOINTED · 0 PROSE READ");
  } else {
    setAttr("otel-card-bg", "fill", "#D1FAE5");
    setAttr("otel-card-bar", "fill", "#059669");
    setAttr("otel-verdict-title", "fill", "#065F46");
    setAttr("otel-verdict-badge", "fill", "#059669");
    setText("otel-verdict-title", "✓ VERIFIED HEALTHY: ALL SPAN INVARIANTS PASS");
    setText(
      "otel-verdict-l1",
      `culprit_span_id=null · max_sim=${Number(maxSim || 0).toFixed(4)} · tools=1x · in_tok=${inTok}`
    );
    setText(
      "otel-verdict-l2",
      "Retrieval >= 0.35, no args_hash loop, input tokens within calibrated median."
    );
    setText("otel-verdict-badge", "VERIFIED STRICTLY FROM EXPORTED SPANS");
  }

  updateFlowStageUI(Math.min(5, Math.floor(state.flowProgress)), rec);
}

function updateFlowStageUI(stageIdx, rec) {
  if (!rec || !rec.detail) return;
  const { summary, detail } = rec;
  const diag = detail.diagnosis;
  const culpritIdx = getCulpritNodeIndex(state.flowScenario);

  const stageNames = [
    `STAGE 01 · agent.run — Root OTel span started (${summary.case_id}, prompt=${summary.prompt_version})`,
    `STAGE 02 · rag.retrieve — max_similarity=${summary.max_similarity?.toFixed(4) ?? "—"}` +
      (culpritIdx === 1 ? " [CULPRIT: STALE INDEX & EMPTY DOC_IDS!]" : " (grounded docs returned)"),
    `STAGE 03 · tool.execute — ${summary.tool_span_count} span(s)` +
      (culpritIdx === 2
        ? " [CULPRIT: IDENTICAL tool.args_hash REPEATED 4x — AMBIGUOUS_PROBE_TIMEOUT!]"
        : " (status=ok, single clean call)"),
    `STAGE 04 · llm.call (SSE) — ${summary.input_tokens} in-tok, TTFT ${summary.ttft_ms.toFixed(0)} ms` +
      (culpritIdx === 3
        ? ` [CULPRIT: ${(summary.input_tokens / state.baselineTokens).toFixed(2)}x BASELINE TOKEN BLOAT!]`
        : " · returns HTTP 200 OK"),
    `STAGE 05 · JSONLSpanExporter — Flushed ${summary.span_count} structured spans (0 response prose exported)`,
    `STAGE 06 · Trace-Only RCA — ${
      diag.is_failure
        ? `Pinpointed ${diag.classification} -> span_id=${diag.culprit_span_id} while HTTP-200 monitor stayed green`
        : "Verified HEALTHY across all three span invariants"
    }`,
  ];

  const badge = document.getElementById("flow-stage-badge");
  const text = document.getElementById("flow-stage-text");
  const timing = document.getElementById("flow-stage-timing");
  const idx = Math.max(0, Math.min(5, stageIdx));

  if (badge) {
    badge.textContent = `STAGE 0${idx + 1}`;
    badge.className = "tag " + (idx === culpritIdx || (idx === 5 && diag.is_failure) ? "tag-fail" : "tag-accent");
  }
  if (text) text.textContent = stageNames[idx];
  if (timing) {
    timing.textContent = `trace_id=${summary.trace_id.slice(0, 12)}… · ${summary.total_duration_ms.toFixed(0)} ms · ${formatUsd(summary.total_cost_usd)}`;
  }
}

function stepFlowAnimation(ts) {
  if (!state.flowLastTs) state.flowLastTs = ts;
  const dt = Math.min(0.1, (ts - state.flowLastTs) / 1000);
  state.flowLastTs = ts;

  const pulseMain = document.getElementById("pulse-main");
  const pulseHttp = document.getElementById("pulse-http");
  const rec = getFlowTraceRecord(state.flowScenario);
  const culpritIdx = getCulpritNodeIndex(state.flowScenario);

  if (state.flowPlaying) {
    state.flowProgress = (state.flowProgress + dt * 0.72) % 6.0;
  }

  const p = state.flowProgress;
  const seg = Math.min(4, Math.floor(p));
  const frac = Math.min(1, p - seg);
  const from = NODE_CENTERS[seg];
  const to = NODE_CENTERS[seg + 1] || NODE_CENTERS[5];

  let cx = from.x + (to.x - from.x) * frac;
  let cy = from.y;

  // On Failure B (tool loop), orbit around tool.execute while passing stage 2
  if (state.flowScenario === "AGENT_TOOL_LOOP" && p >= 2.0 && p < 3.0) {
    const angle = (p - 2.0) * Math.PI * 6;
    cx = 463 + Math.cos(angle) * 34;
    cy = 104 - Math.abs(Math.sin(angle)) * 34;
  } else if (p >= 5.0) {
    // Move down into the OTel RCA verdict card
    const dFrac = p - 5.0;
    if (dFrac < 0.45) {
      cx = 1015;
      cy = 140 + (dFrac / 0.45) * 106;
    } else if (dFrac < 0.75) {
      cx = 1015 - ((dFrac - 0.45) / 0.3) * 185;
      cy = 246;
    } else {
      cx = 830;
      cy = 246 + ((dFrac - 0.75) / 0.25) * 34;
    }
  }

  if (pulseMain) {
    const isHot = culpritIdx >= 0 && p >= culpritIdx;
    pulseMain.setAttribute("cx", cx.toFixed(1));
    pulseMain.setAttribute("cy", cy.toFixed(1));
    pulseMain.setAttribute("fill", isHot ? "#DC2626" : "#0E7490");
  }

  // Green pulse branching from llm.call to Naive HTTP-200 Monitor once p >= 3.2
  if (pulseHttp) {
    if (p >= 3.2) {
      const hp = Math.min(1, (p - 3.2) / 1.8);
      let hx = 645;
      let hy = 202;
      if (hp < 0.25) {
        hy = 202 + (hp / 0.25) * 44;
      } else if (hp < 0.78) {
        hx = 645 - ((hp - 0.25) / 0.53) * 365;
        hy = 246;
      } else {
        hx = 280;
        hy = 246 + ((hp - 0.78) / 0.22) * 34;
      }
      pulseHttp.setAttribute("cx", hx.toFixed(1));
      pulseHttp.setAttribute("cy", hy.toFixed(1));
      pulseHttp.setAttribute("opacity", "1");
    } else {
      pulseHttp.setAttribute("opacity", "0");
    }
  }

  updateFlowStageUI(Math.min(5, Math.floor(p)), rec);

  if (state.flowPlaying) {
    state.rafId = requestAnimationFrame(stepFlowAnimation);
  }
}

function bindFlowControls() {
  const playBtn = document.getElementById("btn-flow-play");
  const replayBtn = document.getElementById("btn-flow-replay");
  const jumpBtn = document.getElementById("btn-flow-jump");

  function syncPlayBtn() {
    playBtn.textContent = state.flowPlaying ? "Pause Pulse" : "Play Pulse";
    playBtn.setAttribute("aria-pressed", String(state.flowPlaying));
  }

  document.querySelectorAll("#flow-scenario-btns .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#flow-scenario-btns .tab-btn").forEach((b) => {
        b.classList.remove("active", "active-fail");
      });
      const scen = btn.dataset.scenario;
      btn.classList.add(scen === "HEALTHY" ? "active" : "active-fail");
      state.flowScenario = scen;
      state.flowProgress = state.flowPlaying ? 0 : Math.max(0, getCulpritNodeIndex(scen));
      populateFlowDiagram(scen);
      if (!state.flowPlaying) {
        stepFlowAnimation(performance.now());
      }
    });
  });

  playBtn.addEventListener("click", () => {
    state.flowPlaying = !state.flowPlaying;
    syncPlayBtn();
    if (state.flowPlaying) {
      state.flowLastTs = 0;
      state.rafId = requestAnimationFrame(stepFlowAnimation);
    } else if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
  });

  replayBtn.addEventListener("click", () => {
    state.flowProgress = 0;
    state.flowLastTs = 0;
    if (!state.flowPlaying) {
      state.flowPlaying = true;
      syncPlayBtn();
      state.rafId = requestAnimationFrame(stepFlowAnimation);
    }
  });

  jumpBtn.addEventListener("click", () => {
    const rec = getFlowTraceRecord(state.flowScenario);
    if (!rec) return;
    selectTrace(rec.summary.trace_id, true);
    document.getElementById("workbench").scrollIntoView({ behavior: REDUCED_MOTION ? "auto" : "smooth" });
  });

  syncPlayBtn();
}

/* ============================================================================
 * §03 W3C TRACE WATERFALL WORKBENCH
 * ========================================================================== */

function renderTraceList() {
  const listEl = document.getElementById("trace-list");
  const visible = state.traces.filter((t) =>
    state.filter === "ALL" ? true : t.classification === state.filter
  );
  document.getElementById("trace-count-badge").textContent = `${visible.length}`;

  if (!visible.length) {
    listEl.innerHTML = `<div style="padding:1.5rem;text-align:center;color:var(--ink-muted);" class="mono">No traces match filter.</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((t) => {
      const isSelected = t.trace_id === state.selectedTraceId;
      const cls = `trace-row ${isSelected ? "selected" : ""} ${t.is_failure ? "is-fail" : ""}`;
      const badgeCls = t.is_failure ? "tag-fail" : "tag-pass";
      const marker = t.is_failure ? "✕ " : "✓ ";
      return `<div class="${cls}" data-id="${esc(t.trace_id)}" role="button" tabindex="0" aria-pressed="${isSelected}">
        <div class="trace-row-top">
          <span class="mono" style="font-size:0.72rem;font-weight:700;">${esc(t.case_id)}</span>
          <div style="display:flex;gap:0.28rem;">
            <span class="tag tag-slate">HTTP ${t.http_status_code}</span>
            <span class="tag ${badgeCls}">${marker}${esc(shortClass(t.classification))}</span>
          </div>
        </div>
        <div class="trace-query" title="${esc(t.query)}">${esc(t.query || "(no query)")}</div>
        <div class="trace-meta">
          <span>${t.span_count} spans</span>
          <span>${t.total_duration_ms.toFixed(0)} ms</span>
          <span>${t.input_tokens} in-tok</span>
          <span>${formatUsd(t.total_cost_usd)}</span>
        </div>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".trace-row").forEach((el) => {
    const activate = () => selectTrace(el.dataset.id, true);
    el.addEventListener("click", activate);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });
}

function selectTrace(traceId, updateHash = false) {
  const detail = state.detailsById[traceId];
  if (!detail) return;
  state.selectedTraceId = traceId;
  state.selectedSpanId =
    detail.diagnosis.culprit_span_id ||
    detail.trace.root_span_id ||
    detail.trace.spans?.[0]?.span_id ||
    null;

  if (updateHash && typeof history !== "undefined") {
    history.replaceState(null, "", `#trace=${encodeURIComponent(traceId)}`);
  }

  renderTraceList();
  renderDetail();
}

function computeBarCoords(offsetMs, durationMs, totalMs, mode) {
  const safeTotal = Math.max(totalMs, 0.001);
  if (mode === "linear") {
    const leftPct = Math.min(98, (offsetMs / safeTotal) * 100);
    const widthPct = Math.max(1.4, Math.min(100 - leftPct, (durationMs / safeTotal) * 100));
    return { leftPct, widthPct };
  }
  // Compressed logarithmic scale (log1p(ms * 10)) so 0.14 ms & 55 ms spans are clearly visible beside 2,300 ms LLM waits
  const k = 10;
  const maxLog = Math.log1p(safeTotal * k);
  const startPos = (Math.log1p(Math.max(0, offsetMs) * k) / maxLog) * 100;
  const endPos = (Math.log1p(Math.max(0, offsetMs + durationMs) * k) / maxLog) * 100;
  const leftPct = Math.min(96, startPos);
  const widthPct = Math.max(2.4, Math.min(100 - leftPct, endPos - leftPct));
  return { leftPct, widthPct };
}

function buildAxisTicks(totalMs, mode) {
  if (mode === "linear") {
    return [
      "0 ms",
      `${(totalMs * 0.25).toFixed(0)} ms`,
      `${(totalMs * 0.5).toFixed(0)} ms`,
      `${(totalMs * 0.75).toFixed(0)} ms`,
      `${totalMs.toFixed(0)} ms`,
    ];
  }
  const k = 10;
  const maxLog = Math.log1p(Math.max(totalMs, 0.001) * k);
  return [0, 0.25, 0.5, 0.75, 1.0].map((f) => {
    const ms = (Math.expm1(f * maxLog)) / k;
    if (ms === 0) return "0 ms";
    return ms < 10 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(0)} ms`;
  });
}

function renderDetail() {
  const container = document.getElementById("detail-panel");
  const detail = state.detailsById[state.selectedTraceId];
  if (!detail) {
    container.innerHTML = `<p class="mono" style="color:var(--ink-muted);text-align:center;padding:3rem 1rem;">Select any trace from the list to inspect its OpenTelemetry span waterfall.</p>`;
    return;
  }

  const diag = detail.diagnosis;
  const trace = detail.trace;
  const benchRec = detail.benchmark_record;
  const affected = new Set(diag.affected_span_ids || []);
  const totalMs = Math.max(trace.total_duration_ms, 0.001);
  const ticks = buildAxisTicks(totalMs, state.waterfallScale);

  const selectedWf =
    trace.waterfall.find((w) => w.span.span_id === state.selectedSpanId) || trace.waterfall[0];
  const selectedSpan = selectedWf ? selectedWf.span : null;
  const anomalousKeys = new Set(Object.keys(diag.anomalous_attributes || {}));

  let loopIndex = 0;
  const wfRowsHtml = trace.waterfall
    .map((item) => {
      const sp = item.span;
      const isPrimaryCulprit = sp.span_id === diag.culprit_span_id;
      const isAffected = isPrimaryCulprit || affected.has(sp.span_id);
      if (isAffected && sp.name === "tool.execute") loopIndex += 1;
      const isSelected = sp.span_id === state.selectedSpanId;
      const { leftPct, widthPct } = computeBarCoords(
        item.offset_ms,
        sp.duration_ms,
        totalMs,
        state.waterfallScale
      );
      const indent = item.depth * 14;
      const badgeHtml = isPrimaryCulprit
        ? '<span class="tag tag-fail">✕ CULPRIT</span>'
        : isAffected
          ? `<span class="tag tag-fail">✕ LOOP #${loopIndex}</span>`
          : "";

      return `<div class="wf-row ${isAffected ? "culprit-span" : ""} ${isSelected ? "selected-span" : ""}" data-span-id="${esc(sp.span_id)}" role="button" tabindex="0" aria-pressed="${isSelected}">
        <div class="wf-name" style="padding-left:${indent}px">
          <span>${item.depth > 0 ? "└ " : ""}${esc(sp.name)}</span>
          ${badgeHtml}
        </div>
        <div class="wf-track" title="offset=${item.offset_ms.toFixed(2)} ms · duration=${sp.duration_ms.toFixed(2)} ms">
          <div class="wf-bar ${spanBarClass(sp.name, isAffected)}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;"></div>
        </div>
        <div class="wf-dur">${sp.duration_ms < 10 ? sp.duration_ms.toFixed(2) : sp.duration_ms.toFixed(1)} ms</div>
      </div>`;
    })
    .join("");

  const attrRowsHtml = selectedSpan
    ? Object.entries(selectedSpan.attributes || {})
        .map(([k, v]) => {
          const isBad =
            anomalousKeys.has(k) &&
            (selectedSpan.span_id === diag.culprit_span_id || affected.has(selectedSpan.span_id));
          const valStr = typeof v === "object" ? JSON.stringify(v) : String(v);
          return `<div class="${isBad ? "attr-anomalous-key" : "attr-key"}">${isBad ? "✕ " : ""}${esc(k)}</div>
                  <div class="${isBad ? "attr-anomalous-val" : "attr-val"}">${esc(valStr)}</div>`;
        })
        .join("")
    : "";

  const naiveVerdict = benchRec
    ? benchRec.baseline_is_failure
      ? "FLAGGED"
      : `MISSED (HTTP ${diag.http_status_code} OK · ${benchRec.response_length_chars} chars)`
    : `HTTP ${diag.http_status_code} OK`;

  container.innerHTML = `
    <div class="rca-banner ${diag.is_failure ? "failure" : "healthy"}">
      <div class="rca-banner-head">
        <div style="display:flex;gap:0.4rem;align-items:center;flex-wrap:wrap;">
          <span class="tag ${diag.is_failure ? "tag-fail" : "tag-pass"}">${diag.is_failure ? "✕ SILENT-200 FAILURE" : "✓ HEALTHY"} · ${esc(diag.classification)}</span>
          <span class="tag tag-slate">HTTP ${diag.http_status_code}</span>
          ${benchRec ? `<span class="tag tag-accent">${esc(benchRec.case_id)}</span>` : ""}
        </div>
        <button class="btn btn-secondary" id="btn-copy-link" type="button" style="font-size:0.72rem;padding:0.28rem 0.6rem;">Copy #trace Link</button>
      </div>
      <div class="trace-meta" style="margin-bottom:0.45rem;color:var(--ink);">
        <span><strong>trace_id:</strong> ${esc(trace.trace_id)}</span>
        <span>·</span>
        <span><strong>Naive HTTP Monitor:</strong> ${esc(naiveVerdict)}</span>
        <span>·</span>
        <span><strong>Culprit Span:</strong> ${esc(diag.culprit_span_id || "none")}</span>
        <span>·</span>
        <span><strong>Path:</strong> ${esc(diag.waterfall_path || "agent.run")}</span>
      </div>
      <ul class="rca-evidence">
        ${(diag.evidence || []).map((e) => `<li>${esc(e)}</li>`).join("")}
      </ul>
      <div class="remediation-box"><strong>Remediation:</strong> ${esc(diag.remediation)}</div>
    </div>

    <div class="wf-box">
      <div class="wf-head">
        <div>Span Waterfall (${trace.spans.length} spans · ${state.waterfallScale === "log" ? "log scale" : "linear"})</div>
        <div class="wf-axis">${ticks.map((t) => `<span>${esc(t)}</span>`).join("")}</div>
        <div style="text-align:right">Duration</div>
      </div>
      ${wfRowsHtml}
    </div>

    ${
      selectedSpan
        ? `<div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.5rem;">
              <h3 style="font-size:0.9rem;font-weight:800;">Span Attributes · <span class="mono">${esc(selectedSpan.name)}</span></h3>
              <span class="mono" style="font-size:0.69rem;color:var(--ink-muted);">span_id=${esc(selectedSpan.span_id)} · parent=${esc(selectedSpan.parent_span_id || "root")} · kind=${esc(selectedSpan.kind)}</span>
            </div>
            <div class="attr-grid">${attrRowsHtml}</div>
          </div>`
        : ""
    }
  `;

  container.querySelectorAll(".wf-row").forEach((row) => {
    const activate = () => {
      state.selectedSpanId = row.dataset.spanId;
      renderDetail();
    };
    row.addEventListener("click", activate);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  });

  const copyBtn = document.getElementById("btn-copy-link");
  if (copyBtn) {
    copyBtn.addEventListener("click", () => {
      const url = `${window.location.origin}${window.location.pathname}#trace=${encodeURIComponent(trace.trace_id)}`;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(() => {
          copyBtn.textContent = "Copied Link ✓";
          setTimeout(() => {
            copyBtn.textContent = "Copy #trace Link";
          }, 1500);
        });
      }
    });
  }
}

/* ============================================================================
 * §04 LIVE 30-TRACE EVAL CHARTS & TABLES
 * ========================================================================== */

function renderBenchmarkSection() {
  const b = state.benchmark;
  if (!b) return;
  const o = b.otel_metrics;
  const base = b.baseline_metrics;
  const s = b.summary;
  const oh = b.instrumentation_overhead;

  const barsEl = document.getElementById("comparison-bars");
  if (barsEl) {
    const items = [
      {
        label: "Silent-200 Failure Catch Rate (15 Planted Failures)",
        delta: `0/15 → ${o.silent_200_caught}/${s.failure_count} (+100.0 pp)`,
        basePct: Math.max(4, base.silent_200_catch_rate * 100),
        baseTxt: `Naive HTTP Floor: 0/15 (0.0%)`,
        otelPct: o.silent_200_catch_rate * 100,
        otelTxt: `OTel Trace-Only: ${o.silent_200_caught}/${s.failure_count} (100.0%)`,
        otelClass: "bar-up",
      },
      {
        label: "Culprit span_id Attribution (Failure Traces Only)",
        delta: `0/15 → 15/15 (30/30 incl. 15 healthy)`,
        basePct: 4,
        baseTxt: `Naive Floor: 0/15 (no spans)`,
        otelPct: o.culprit_span_accuracy * 100,
        otelTxt: `OTel Exact span_id: 15/15 (100.0%)`,
        otelClass: "bar-teal",
      },
      {
        label: "4-Class Root-Cause Attribution (All 30 Traces)",
        delta: `${(base.root_cause_accuracy * 100).toFixed(0)}% → ${(o.root_cause_accuracy * 100).toFixed(0)}% (+50.0 pp)`,
        basePct: base.root_cause_accuracy * 100,
        baseTxt: `Naive Floor: 15/30 (always HEALTHY)`,
        otelPct: o.root_cause_accuracy * 100,
        otelTxt: `OTel Trace-Only: 30/30 (100.0%)`,
        otelClass: "bar-up",
      },
      {
        label: "Failure Detection F1 (Planted Fault Suite)",
        delta: `${base.f1.toFixed(3)} → ${o.f1.toFixed(3)} (15 TP, 0 FP, 0 FN)`,
        basePct: 4,
        baseTxt: `Naive Floor F1: 0.000`,
        otelPct: o.f1 * 100,
        otelTxt: `OTel Trace-Only F1: ${o.f1.toFixed(3)}`,
        otelClass: "bar-teal",
      },
    ];

    barsEl.innerHTML = items
      .map(
        (it) => `<div class="bar-row">
          <div class="bar-meta"><span>${esc(it.label)}</span><span class="mono">${esc(it.delta)}</span></div>
          <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-base" style="width:${it.basePct}%;">${esc(it.baseTxt)}</div></div>
          <div class="bar-track"><div class="bar-fill ${it.otelClass}" style="width:${it.otelPct}%;">${esc(it.otelTxt)}</div></div>
        </div>`
      )
      .join("");
  }

  // Per-Scenario Breakdown Table
  const bdBody = document.querySelector("#breakdown-table tbody");
  if (bdBody) {
    bdBody.innerHTML = Object.entries(b.per_class_breakdown || {})
      .map(([cls, r]) => {
        const isOk = cls === "HEALTHY";
        return `<tr>
          <td><span class="tag ${isOk ? "tag-pass" : "tag-fail"}">${esc(shortClass(cls))}</span></td>
          <td class="mono">${r.count}</td>
          <td class="mono">${r.http_200_count}/${r.count}</td>
          <td class="mono">${r.baseline_flagged}/${r.count}</td>
          <td class="mono"><strong>${r.otel_detected_exact}/${r.count}</strong></td>
          <td class="mono">${r.mean_input_tokens.toFixed(1)}</td>
          <td class="mono">${r.mean_max_similarity.toFixed(4)}</td>
          <td class="mono">${r.mean_tool_spans.toFixed(1)}</td>
          <td class="mono">${formatUsd(r.mean_cost_usd)}</td>
        </tr>`;
      })
      .join("");
  }

  // Per-Model Cost Reality Table (computed strictly from b.traces)
  const mcBody = document.querySelector("#model-cost-table tbody");
  if (mcBody && Array.isArray(b.traces)) {
    const groups = new Map();
    for (const tr of b.traces) {
      const isBloat = tr.ground_truth === "PROMPT_REGRESSION_TOKEN_BLOAT";
      const shortModel = tr.model_requested.split("/").pop();
      const key = `${shortModel} · ${isBloat ? "Bloated (v2)" : "Non-bloat"}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(tr);
    }
    mcBody.innerHTML = Array.from(groups.entries())
      .map(([label, list]) => {
        const toks = list.map((x) => x.input_tokens);
        const costs = list.map((x) => x.cost_usd);
        const isBloat = label.includes("Bloated");
        return `<tr>
          <td><span class="tag ${isBloat ? "tag-amber" : "tag-slate"}">${esc(label)}</span></td>
          <td class="mono">${list.length}</td>
          <td class="mono">${median(toks).toFixed(1)}</td>
          <td class="mono"><strong>${formatUsd(median(costs))}</strong></td>
          <td class="mono">${formatUsd(Math.min(...costs))} – ${formatUsd(Math.max(...costs))}</td>
        </tr>`;
      })
      .join("");
  }

  // Footnote
  const foot = document.getElementById("bench-footnote");
  if (foot) {
    foot.innerHTML = `<strong>Benchmark Methodology Footnote:</strong> Recorded live on <span class="mono">${esc(b.metadata.recorded_at_utc)}</span> (${b.metadata.suite_wall_seconds}s wall clock, <strong>$${s.total_live_cost_usd.toFixed(6)}</strong> total live spend) on <span class="mono">${esc(b.metadata.host)}</span> / Python ${esc(b.metadata.python_version)} against <span class="mono">${esc(b.metadata.models.join(" & "))}</span> via Hugging Face Inference Router. Exported <strong>${s.total_spans_exported}</strong> spans across <strong>${s.total_traces}</strong> traces (<span class="mono">120,926 bytes = 895.7 B/span</span>). Local single-thread sync JSONL overhead: <strong>${oh.overhead_per_span_ms.toFixed(4)} ms/span</strong> (<strong>${oh.overhead_per_trace_ms.toFixed(4)} ms/trace</strong> = 0.0184% of 2,022.4 ms mean healthy run).`;
  }

  renderTracesExplorerTable();
}

function renderTracesExplorerTable() {
  const tbody = document.getElementById("traces-explorer-tbody");
  if (!tbody || !state.benchmark?.traces) return;

  const rows = state.benchmark.traces.filter((t) => {
    if (state.tableFilter !== "ALL" && t.ground_truth !== state.tableFilter) return false;
    if (state.tableSearch) {
      const hay = `${t.case_id} ${t.trace_id} ${t.otel_culprit_span_id || ""} ${t.model_requested} ${t.provider} ${t.ground_truth}`.toLowerCase();
      if (!hay.includes(state.tableSearch)) return false;
    }
    return true;
  });

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="mono" style="text-align:center;color:var(--ink-muted);">No matching traces found.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((t) => {
      const isFail = t.otel_is_failure;
      const shortModel = t.model_requested.split("/").pop();
      const culpritTxt = t.otel_culprit_span_id
        ? `${shortClass(t.otel_classification)} · ${t.otel_culprit_span_id.slice(0, 10)}…`
        : "HEALTHY · null";
      return `<tr class="clickable-row" data-trace-id="${esc(t.trace_id)}" tabindex="0" role="button">
        <td class="mono"><strong>${esc(t.case_id)}</strong></td>
        <td class="mono">${esc(t.trace_id.slice(0, 12))}…</td>
        <td><span class="mono" style="font-size:0.72rem;">${esc(shortModel)}</span> <span style="color:var(--ink-muted);font-size:0.73rem;">(${esc(t.provider)})</span></td>
        <td class="mono">${t.http_status_code} (${t.response_length_chars}c)</td>
        <td><span class="tag ${t.baseline_is_failure ? "tag-fail" : "tag-pass"}">${t.baseline_is_failure ? "FLAGGED" : "✓ HEALTHY"}</span></td>
        <td><span class="tag ${isFail ? "tag-fail" : "tag-pass"}">${isFail ? "✕ " : "✓ "}${esc(culpritTxt)}</span></td>
        <td class="mono">${t.input_tokens}</td>
        <td class="mono">${t.rag_max_similarity.toFixed(4)}</td>
        <td class="mono">${t.total_duration_ms.toFixed(0)} ms</td>
        <td class="mono">${formatUsd(t.cost_usd)}</td>
      </tr>`;
    })
    .join("");

  tbody.querySelectorAll("tr.clickable-row").forEach((tr) => {
    const jump = () => {
      selectTrace(tr.dataset.traceId, true);
      document.getElementById("workbench").scrollIntoView({ behavior: REDUCED_MOTION ? "auto" : "smooth" });
    };
    tr.addEventListener("click", jump);
    tr.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        jump();
      }
    });
  });
}

function resolveTraceIdFromHash() {
  const hash = window.location.hash || "";
  const match = hash.match(/trace=([0-9a-f]+)/i);
  return match ? match[1] : null;
}

async function init() {
  bindThemeToggle();
  bindArchTabs();
  bindWorkbenchControls();
  bindFlowControls();

  try {
    const [benchmark, traceBundle] = await Promise.all([
      fetchJsonSafe("./data/results.json"),
      fetchJsonSafe("./data/traces.json"),
    ]);

    state.benchmark = benchmark;
    state.traces = traceBundle.traces || [];
    state.detailsById = traceBundle.details || {};
    state.baselineTokens =
      traceBundle.baseline_input_tokens_calibrated ||
      benchmark.calibration?.baseline_input_tokens ||
      281.5;

    const calNote = document.getElementById("calibration-note");
    if (calNote) {
      calNote.textContent = `Calibrated baseline: ${state.baselineTokens} in-tok (3x spike)`;
    }

    animateKpiCountUps();
    renderBenchmarkSection();

    // Initialize §02 Animated Flow with Failure A (real recorded trace)
    populateFlowDiagram(state.flowScenario);
    if (state.flowPlaying) {
      state.rafId = requestAnimationFrame(stepFlowAnimation);
    } else {
      state.flowProgress = getCulpritNodeIndex(state.flowScenario);
      stepFlowAnimation(performance.now());
    }

    // Initialize §03 Waterfall from URL hash or first failure
    const hashTraceId = resolveTraceIdFromHash();
    const initialTrace =
      (hashTraceId && state.detailsById[hashTraceId] ? hashTraceId : null) ||
      state.traces.find((t) => t.case_id === "fault-a-retrieval-01")?.trace_id ||
      state.traces[0]?.trace_id;

    if (initialTrace) {
      selectTrace(initialTrace, false);
      if (hashTraceId && state.detailsById[hashTraceId]) {
        const wb = document.getElementById("workbench");
        if (wb) wb.scrollIntoView({ behavior: REDUCED_MOTION ? "auto" : "smooth" });
      }
    }

    window.addEventListener("hashchange", () => {
      const tid = resolveTraceIdFromHash();
      if (tid && state.detailsById[tid]) {
        selectTrace(tid, false);
      }
    });
  } catch (err) {
    console.error("Failed to hydrate observability UI:", err);
    showLoadError(
      `Could not load ./data/results.json or ./data/traces.json (${err.message}). Ensure ui/data/ is deployed alongside index.html.`
    );
    const detail = document.getElementById("detail-panel");
    if (detail) {
      detail.innerHTML = `<div class="mono" style="color:var(--fail);padding:1.5rem;">Failed to load trace bundle. Check browser console or network tab for ./data/traces.json.</div>`;
    }
  }
}

init();
