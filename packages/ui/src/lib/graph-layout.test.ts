import { describe, expect, it } from "vitest";
import {
  AGENT_ACCESS_COLORS,
  applyAgentViewOverlay,
  applyHealthOverlay,
  applyHeatOverlay,
  applyLastNightOverlay,
  buildExploreGraph,
  buildFolderColorMap,
  buildLocalGraph,
  buildProjectColorMap,
  clusterKeyOf,
  colorKeyOf,
  computeEdgeSize,
  computeNodeSize,
  dimEdgeColor,
  dimNodeColor,
  FOLDER_PALETTE,
  FOLDER_PALETTE_DARK,
  folderColor,
  HEALTH_OVERLAY_COLORS,
  HEALTH_OVERLAY_COLORS_DARK,
  healthOverlayColors,
  heatColor,
  LAST_NIGHT_EDGE_COLORS,
  LAST_NIGHT_NODE_COLORS,
  LAST_NIGHT_NODE_COLORS_DARK,
  lastNightNodeColor,
  placeGraphLabels,
  ROOT_FOLDER_COLOR,
  ROOT_FOLDER_COLOR_DARK,
  wrapLabelText,
} from "./graph-layout.js";
import type {
  GraphAgentViewOutput,
  GraphHealthOutput,
  GraphHeatOutput,
  GraphLastNightOutput,
  GraphOutput,
} from "./types.js";

describe("graph-layout", () => {
  it("maps folders deterministically to colors, salience to node size, and weight to edge width", () => {
    expect(folderColor("company")).toBe(folderColor("company"));
    expect(folderColor("")).toBe("#64748b");

    expect(computeNodeSize(0.9, 1)).toBeGreaterThan(computeNodeSize(0.1, 1));
    expect(computeNodeSize(0.5, 10)).toBeGreaterThan(computeNodeSize(0.5, 0));
    expect(computeNodeSize(0.5, 1, { isCenter: true })).toBeGreaterThan(computeNodeSize(0.5, 1));

    expect(computeEdgeSize(1.0)).toBeGreaterThan(computeEdgeSize(0.5));
    expect(computeEdgeSize(0.5)).toBeGreaterThan(computeEdgeSize(0.1));
  });

  it("builds a radial local graph centered at (0, 0) with orphan shapes and edge weights", () => {
    const data: GraphOutput = {
      nodes: [
        {
          id: "company/pricing",
          title: "Pricing",
          type: "Policy",
          folder: "company",
          status: "published",
          salience: 0.8,
          reads: 12,
          degree: 2,
          orphan: false,
        },
        {
          id: "customers/acme",
          title: "ACME",
          type: "Customer",
          folder: "customers",
          status: "published",
          salience: 0.5,
          reads: 2,
          degree: 1,
          orphan: false,
        },
        {
          id: "projects/q1",
          title: "Q1",
          type: "Project",
          folder: "projects",
          status: "published",
          salience: 0.4,
          reads: 0,
          degree: 1,
          orphan: false,
        },
      ],
      edges: [
        { source: "company/pricing", target: "customers/acme", weight: 0.9, kind: "references" },
        { source: "customers/acme", target: "projects/q1", weight: 0.3 },
      ],
      truncated: false,
      total_nodes: 3,
      folders: ["company", "customers", "projects"],
      types: ["Customer", "Policy", "Project"],
      salience_ready: false,
    };

    const g = buildLocalGraph(data, "company/pricing");
    expect(g.order).toBe(3);
    expect(g.size).toBe(2);
    expect(g.getNodeAttribute("company/pricing", "x")).toBe(0);
    expect(g.getNodeAttribute("company/pricing", "y")).toBe(0);
    expect(g.getNodeAttribute("company/pricing", "shape")).toBe("circle");
    expect(g.getNodeAttribute("customers/acme", "x")).not.toBe(0);
    expect(g.getEdgeAttribute("company/pricing", "customers/acme", "size")).toBeGreaterThan(
      g.getEdgeAttribute("customers/acme", "projects/q1", "size"),
    );
  });

  it("builds a 5,000-node Explore graph quickly with dashed-ring orphans and stable replay positions", () => {
    const folders = ["company", "customers", "products", "processes", "decisions"];
    const nodes = Array.from({ length: 5000 }, (_, i) => {
      const folder = folders[i % folders.length] ?? "company";
      const orphan = i >= 4500;
      return {
        id: `${folder}/n-${i}`,
        title: `Node ${i}`,
        type: "Concept",
        folder,
        status: "published" as const,
        salience: (i % 10) / 10,
        reads: i % 20,
        degree: orphan ? 0 : 2,
        orphan,
      };
    });
    const edges = Array.from({ length: 4499 }, (_, idx) => {
      const i = idx + 1;
      const target = Math.floor(i / 2);
      return {
        source: `${folders[i % folders.length]}/n-${i}`,
        target: `${folders[target % folders.length]}/n-${target}`,
        weight: 0.2 + (i % 8) * 0.1,
      };
    });

    const fullData: GraphOutput = {
      nodes,
      edges,
      truncated: false,
      total_nodes: 5000,
      folders,
      types: ["Concept"],
      salience_ready: false,
    };

    const t0 = performance.now();
    const fullGraph = buildExploreGraph(fullData, { stableFolders: folders });
    const elapsed = performance.now() - t0;

    expect(fullGraph.order).toBe(5000);
    expect(fullGraph.size).toBe(4499);
    expect(elapsed).toBeLessThan(1000);
    expect(fullGraph.getNodeAttribute("company/n-0", "shape")).toBe("circle");
    expect(fullGraph.getNodeAttribute("company/n-4500", "shape")).toBe("orphan");

    // Hide orphans removes the 500 orphan nodes
    const noOrphans = buildExploreGraph(fullData, { hideOrphans: true, stableFolders: folders });
    expect(noOrphans.order).toBe(4500);

    // Earlier as_of snapshot with stableFolders keeps identical coordinates for existing nodes
    const earlierData: GraphOutput = {
      nodes: nodes.slice(0, 50),
      edges: edges.slice(0, 49),
      truncated: false,
      total_nodes: 5000,
      folders,
      types: ["Concept"],
      salience_ready: false,
    };
    const earlierGraph = buildExploreGraph(earlierData, { stableFolders: folders });
    expect(earlierGraph.getNodeAttribute("company/n-0", "x")).toBe(
      fullGraph.getNodeAttribute("company/n-0", "x"),
    );
    expect(earlierGraph.getNodeAttribute("company/n-0", "y")).toBe(
      fullGraph.getNodeAttribute("company/n-0", "y"),
    );
  });

  it("produces finite, distinct coordinates and bounded sizes for local graphs at 1 and 2 hops", () => {
    const nodes = [
      { id: "a/one", folder: "a", degree: 5, salience: 0.9 },
      { id: "a/two", folder: "a", degree: 2, salience: 0.5 },
      { id: "a/three", folder: "a", degree: 1, salience: 0.4 },
      { id: "b/one", folder: "b", degree: 2, salience: 0.6 },
      { id: "b/two", folder: "b", degree: 1, salience: 0.3 },
      { id: "b/three", folder: "b", degree: 2, salience: 0.5 },
      { id: "c/hop2-a", folder: "c", degree: 1, salience: 0.2 },
      { id: "c/hop2-b", folder: "c", degree: 1, salience: 0.8 },
      { id: "d/hop2-c", folder: "d", degree: 1, salience: 0.4 },
      { id: "e/disconnected", folder: "e", degree: 0, salience: 0.1 },
    ].map((n) => ({
      ...n,
      title: n.id,
      type: "Concept",
      status: "published" as const,
      reads: 0,
      orphan: n.degree === 0,
    }));

    const edges1Hop = [
      { source: "a/one", target: "a/two", weight: 0.8 },
      { source: "a/one", target: "a/three", weight: 0.6 },
      { source: "a/one", target: "b/one", weight: 0.5 },
      { source: "a/one", target: "b/two", weight: 0.4 },
      { source: "a/one", target: "b/three", weight: 0.9 },
    ];

    const data1Hop: GraphOutput = {
      nodes: nodes.slice(0, 6),
      edges: edges1Hop,
      truncated: false,
      total_nodes: 6,
      folders: ["a", "b"],
      types: ["Concept"],
      salience_ready: false,
    };

    const g1 = buildLocalGraph(data1Hop, "a/one");
    expect(g1.order).toBe(6);
    expect(g1.size).toBe(5);
    const coords1: { id: string; x: number; y: number; size: number }[] = [];
    g1.forEachNode((id, attrs) => {
      expect(Number.isFinite(attrs.x)).toBe(true);
      expect(Number.isFinite(attrs.y)).toBe(true);
      expect(Number.isFinite(attrs.size)).toBe(true);
      expect(attrs.size).toBeGreaterThanOrEqual(2.6);
      expect(attrs.size).toBeLessThanOrEqual(18);
      coords1.push({ id, x: attrs.x, y: attrs.y, size: attrs.size });
    });
    for (let i = 0; i < coords1.length; i++) {
      for (let j = i + 1; j < coords1.length; j++) {
        const a = coords1[i];
        const b = coords1[j];
        if (!a || !b) continue;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(a.size + b.size);
      }
    }

    const data2Hop: GraphOutput = {
      nodes,
      edges: [
        ...edges1Hop,
        { source: "a/two", target: "c/hop2-a", weight: 0.5 },
        { source: "a/two", target: "c/hop2-b", weight: 0.7 },
        { source: "b/three", target: "d/hop2-c", weight: 0.6 },
      ],
      truncated: false,
      total_nodes: nodes.length,
      folders: ["a", "b", "c", "d", "e"],
      types: ["Concept"],
      salience_ready: false,
    };

    const g2 = buildLocalGraph(data2Hop, "a/one");
    expect(g2.order).toBe(nodes.length);
    const coords2: { id: string; x: number; y: number; size: number }[] = [];
    g2.forEachNode((id, attrs) => {
      expect(Number.isFinite(attrs.x)).toBe(true);
      expect(Number.isFinite(attrs.y)).toBe(true);
      expect(Number.isFinite(attrs.size)).toBe(true);
      expect(attrs.size).toBeGreaterThanOrEqual(2.6);
      expect(attrs.size).toBeLessThanOrEqual(18);
      coords2.push({ id, x: attrs.x, y: attrs.y, size: attrs.size });
    });
    for (let i = 0; i < coords2.length; i++) {
      for (let j = i + 1; j < coords2.length; j++) {
        const a = coords2[i];
        const b = coords2[j];
        if (!a || !b) continue;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(a.size + b.size);
      }
    }
  });

  it("assigns distinct hex colors across folders including golden-angle fallback", () => {
    const folders = Array.from({ length: 26 }, (_, i) => `folder-${String(i).padStart(2, "0")}`);
    const map = buildFolderColorMap(["", ...folders]);
    expect(map.get("")).toBe("#64748b");
    const unique = new Set<string>();
    for (const f of folders) {
      const c = map.get(f);
      expect(c).toMatch(/^#[0-9a-f]{6}$/);
      if (c) unique.add(c);
    }
    expect(unique.size).toBe(folders.length);
    expect(folderColor("a", ["a", "b", "c", "company"])).not.toBe(
      folderColor("company", ["a", "b", "c", "company"]),
    );
  });

  it("separates nodes in Explore so nodes like a/one and a/two never overlap", () => {
    const ids = ["a/one", "a/two", "a/three", "a/four", "b/one", "b/two", "b/three"];
    const data: GraphOutput = {
      nodes: ids.map((id) => ({
        id,
        title: id,
        type: "Concept",
        folder: id.split("/")[0] ?? "",
        status: "published" as const,
        salience: 0.7,
        reads: 1,
        degree: 3,
        orphan: false,
      })),
      edges: [
        { source: "a/one", target: "a/two", weight: 0.8 },
        { source: "a/one", target: "b/three", weight: 0.5 },
      ],
      truncated: false,
      total_nodes: ids.length,
      folders: ["a", "b"],
      types: ["Concept"],
      salience_ready: false,
    };

    const g = buildExploreGraph(data);
    const placed: { id: string; x: number; y: number; size: number }[] = [];
    g.forEachNode((id, attrs) => {
      placed.push({ id, x: attrs.x, y: attrs.y, size: attrs.size });
    });
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i];
        const b = placed[j];
        if (!a || !b) continue;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(a.size + b.size);
      }
    }
  });

  it("uses concept id as Explore label and limits default showLabel to top-N by size metric", () => {
    const nodes = Array.from({ length: 20 }, (_, i) => ({
      id: `company/doc-${String(i).padStart(2, "0")}`,
      title: `Document ${i}`,
      type: "Concept",
      folder: "company",
      status: "published" as const,
      salience: i / 20,
      reads: 20 - i,
      degree: i % 5,
      orphan: false,
    }));
    const data: GraphOutput = {
      nodes,
      edges: [],
      truncated: false,
      total_nodes: nodes.length,
      folders: ["company"],
      types: ["Concept"],
      salience_ready: false,
    };

    const bySalience = buildExploreGraph(data, { sizeBy: "salience", maxLabels: 5 });
    expect(bySalience.getNodeAttribute("company/doc-19", "label")).toBe("company/doc-19");
    expect(bySalience.getNodeAttribute("company/doc-19", "title")).toBe("Document 19");
    const salienceLabeled: string[] = [];
    bySalience.forEachNode((id, attrs) => {
      if (attrs.showLabel) salienceLabeled.push(id);
    });
    expect(salienceLabeled.sort()).toEqual([
      "company/doc-15",
      "company/doc-16",
      "company/doc-17",
      "company/doc-18",
      "company/doc-19",
    ]);

    const byReads = buildExploreGraph(data, { sizeBy: "reads", maxLabels: 3 });
    const readsLabeled: string[] = [];
    byReads.forEachNode((id, attrs) => {
      if (attrs.showLabel) readsLabeled.push(id);
    });
    expect(readsLabeled.sort()).toEqual(["company/doc-00", "company/doc-01", "company/doc-02"]);
  });

  it("places labels by priority without overlapping placed boxes or other node circles", () => {
    const placed = placeGraphLabels(
      [
        {
          id: "company/pricing",
          label: "company/pricing",
          x: 260,
          y: 260,
          nodeRadius: 12,
          textWidth: 110,
          textHeight: 14,
          priority: 5_000_000,
          allowOffset: true,
          force: true,
          emphasized: true,
        },
        {
          id: "customers/acme",
          label: "customers/acme",
          x: 268,
          y: 268,
          nodeRadius: 9,
          textWidth: 105,
          textHeight: 14,
          priority: 1_000_000,
          allowOffset: true,
        },
        {
          id: "customers/acme/quote-2026-12",
          label: "customers/acme/quote-2026-12",
          x: 266,
          y: 266,
          nodeRadius: 8,
          textWidth: 190,
          textHeight: 14,
          priority: 100_000,
          allowOffset: false,
        },
      ],
      {
        viewportWidth: 600,
        viewportHeight: 600,
        nodeObstacles: [
          { id: "company/pricing", x: 260, y: 260, radius: 12 },
          { id: "customers/acme", x: 268, y: 268, radius: 9 },
        ],
      },
    );

    // Selected node wins its preferred below slot; neighbor offsets cleanly above; low-priority colliding label is skipped
    expect(placed.map((p) => p.id)).toEqual(["company/pricing", "customers/acme"]);
    const [a, b] = placed;
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    if (a && b) {
      const overlaps = !(
        a.box.right + 4 <= b.box.left ||
        b.box.right + 4 <= a.box.left ||
        a.box.bottom + 4 <= b.box.top ||
        b.box.bottom + 4 <= a.box.top
      );
      expect(overlaps).toBe(false);
    }
  });

  it("avoids all node circles (including ring radius) and hides a label when all 4 directions collide", () => {
    // Node at (300, 300) surrounded on below/above/right/left by close obstacle nodes
    const placedBlocked = placeGraphLabels(
      [
        {
          id: "company/pricing",
          label: "company/pricing",
          x: 300,
          y: 300,
          nodeRadius: 16,
          textWidth: 100,
          textHeight: 14,
          priority: 5_000_000,
          allowOffset: true,
        },
      ],
      {
        viewportWidth: 600,
        viewportHeight: 600,
        nodeObstacles: [
          { id: "company/pricing", x: 300, y: 300, radius: 16 },
          { id: "below", x: 300, y: 332, radius: 10 },
          { id: "above", x: 300, y: 268, radius: 10 },
          { id: "right", x: 365, y: 300, radius: 10 },
          { id: "left", x: 235, y: 300, radius: 10 },
        ],
      },
    );
    expect(placedBlocked).toEqual([]);

    // When only below is blocked by another node circle, label moves cleanly above without touching it
    const placedAbove = placeGraphLabels(
      [
        {
          id: "company/pricing",
          label: "company/pricing",
          x: 300,
          y: 300,
          nodeRadius: 16,
          textWidth: 100,
          textHeight: 14,
          priority: 5_000_000,
          allowOffset: true,
          muted: true,
        },
      ],
      {
        viewportWidth: 600,
        viewportHeight: 600,
        nodeObstacles: [
          { id: "company/pricing", x: 300, y: 300, radius: 16 },
          { id: "company/pricing-policy", x: 300, y: 332, radius: 10 },
        ],
      },
    );
    expect(placedAbove).toHaveLength(1);
    expect(placedAbove[0]?.textY).toBeLessThan(300);
    expect(placedAbove[0]?.muted).toBe(true);
  });

  it("clusters folders deterministically around hubs and styles cross-folder edges thinner", () => {
    const data: GraphOutput = {
      nodes: [
        {
          id: "company/pricing",
          title: "Pricing",
          type: "Policy",
          folder: "company",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 8,
          orphan: false,
        },
        {
          id: "company/policy",
          title: "Policy",
          type: "Policy",
          folder: "company",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 3,
          orphan: false,
        },
        {
          id: "offer/services",
          title: "Services",
          type: "Offer",
          folder: "offer",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 6,
          orphan: false,
        },
        {
          id: "offer/prices",
          title: "Prices",
          type: "Offer",
          folder: "offer",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 2,
          orphan: false,
        },
        {
          id: "clients/acme",
          title: "ACME",
          type: "Client",
          folder: "clients",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 4,
          orphan: false,
        },
        {
          id: "processes/quoting",
          title: "Quoting",
          type: "Process",
          folder: "processes",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 3,
          orphan: false,
        },
        {
          id: "decisions/001",
          title: "Decision 1",
          type: "Decision",
          folder: "decisions",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 2,
          orphan: false,
        },
      ],
      edges: [
        { source: "company/pricing", target: "company/policy", weight: 0.5 },
        { source: "offer/services", target: "offer/prices", weight: 0.5 },
        { source: "company/pricing", target: "offer/prices", weight: 0.5 },
        { source: "company/pricing", target: "clients/acme", weight: 0.5 },
      ],
      truncated: false,
      total_nodes: 7,
      folders: ["clients", "company", "decisions", "offer", "processes"],
      types: ["Client", "Decision", "Offer", "Policy", "Process"],
      salience_ready: false,
    };

    const g1 = buildExploreGraph(data);
    const g2 = buildExploreGraph(data);

    // Deterministic coordinates
    g1.forEachNode((id, a1) => {
      const a2 = g2.getNodeAttributes(id);
      expect(a1.x).toBe(a2.x);
      expect(a1.y).toBe(a2.y);
    });

    // Exactly one hub label per folder by default
    const shown: string[] = [];
    g1.forEachNode((id, attrs) => {
      if (attrs.showLabel) shown.push(id);
    });
    expect(shown.sort()).toEqual([
      "clients/acme",
      "company/pricing",
      "decisions/001",
      "offer/services",
      "processes/quoting",
    ]);

    // Intra-folder siblings stay closer to their folder hub than to other folder hubs
    const dist = (a: string, b: string) =>
      Math.hypot(
        g1.getNodeAttribute(a, "x") - g1.getNodeAttribute(b, "x"),
        g1.getNodeAttribute(a, "y") - g1.getNodeAttribute(b, "y"),
      );
    expect(dist("offer/prices", "offer/services")).toBeLessThan(
      dist("offer/prices", "company/pricing"),
    );
    expect(dist("company/policy", "company/pricing")).toBeLessThan(
      dist("company/policy", "offer/services"),
    );

    // Cross-folder edges are marked crossFolder and rendered thinner than intra-folder edges of equal weight
    expect(g1.getEdgeAttribute("company/pricing", "offer/prices", "crossFolder")).toBe(true);
    expect(g1.getEdgeAttribute("company/pricing", "company/policy", "crossFolder")).toBe(false);
    expect(g1.getEdgeAttribute("company/pricing", "offer/prices", "size")).toBeLessThan(
      g1.getEdgeAttribute("company/pricing", "company/policy", "size"),
    );
  });

  it("wraps long titles into balanced 2-line labels and truncates with ellipsis only when needed", () => {
    const measure = (s: string) => s.length * 6;

    // Short label stays single-line, untruncated
    const short = wrapLabelText("Company Overview", 110, 2, measure);
    expect(short.lines).toEqual(["Company Overview"]);
    expect(short.truncated).toBe(false);

    // Long label wraps into balanced 2 lines without truncation
    const balanced = wrapLabelText("Decision 001: Sales Discount Authority", 120, 2, measure);
    expect(balanced.lines).toEqual(["Decision 001: Sales", "Discount Authority"]);
    expect(balanced.truncated).toBe(false);
    expect(balanced.width).toBeLessThanOrEqual(120);

    // Tight maxWidth truncates cleanly with ellipsis
    const clipped = wrapLabelText("Approve 12% discount for ACME Q1 quote", 72, 1, measure);
    expect(clipped.lines).toHaveLength(1);
    expect(clipped.truncated).toBe(true);
    expect(clipped.lines[0]?.endsWith("…")).toBe(true);
    expect(clipped.width).toBeLessThanOrEqual(72);

    // 3-line balanced wrap fits long titles without truncation
    const threeLine = wrapLabelText("Approve 12% discount for ACME Q1 quote", 84, 3, measure);
    expect(threeLine.lines).toHaveLength(3);
    expect(threeLine.truncated).toBe(false);
    expect(threeLine.width).toBeLessThanOrEqual(84);
    expect(threeLine.lines.join(" ")).toBe("Approve 12% discount for ACME Q1 quote");

    const onboarding3 = wrapLabelText("Onboarding Starter Package", 66, 3, measure);
    expect(onboarding3.lines).toEqual(["Onboarding", "Starter", "Package"]);
    expect(onboarding3.truncated).toBe(false);
    expect(onboarding3.width).toBeLessThanOrEqual(66);
  });

  it("places compact radial labels without clipping or overlaps and falls back to shorter variants", () => {
    const origin = { x: 135, y: 140 };
    const nodes = [
      { id: "center", x: 135, y: 140, r: 9, label: "Pricing and Discount Policy", priority: 5e6 },
      {
        id: "n0",
        x: 135,
        y: 65,
        r: 6.5,
        label: "Decision 001: Sales Discount Authority",
        priority: 1e6,
      },
      { id: "n1", x: 200, y: 102, r: 6.5, label: "Company Overview", priority: 1e6 },
      { id: "n2", x: 200, y: 178, r: 6.5, label: "ACME Q1 Quote Draft", priority: 1e6 },
      {
        id: "n3",
        x: 135,
        y: 215,
        r: 6.5,
        label: "Approve 12% discount for ACME Q1 quote",
        priority: 1e6,
      },
      { id: "n4", x: 70, y: 178, r: 6.5, label: "Ask-a-Human Approval Flow", priority: 1e6 },
      { id: "n5", x: 70, y: 102, r: 6.5, label: "Core Services and Tiers", priority: 1e6 },
    ];
    const measure = (s: string) => s.length * 5.4;

    const candidates = nodes.map((n) => {
      const v0 = wrapLabelText(n.label, 112, 2, measure);
      const v1 = wrapLabelText(n.label, 84, 1, measure);
      return {
        id: n.id,
        label: v0.lines.join(" "),
        lines: v0.lines,
        variants: [
          {
            label: v0.lines.join(" "),
            lines: v0.lines,
            textWidth: v0.width,
            textHeight: v0.lines.length * 13,
            truncated: v0.truncated,
          },
          {
            label: v1.lines.join(" "),
            lines: v1.lines,
            textWidth: v1.width,
            textHeight: v1.lines.length * 13,
            truncated: v1.truncated,
          },
        ],
        x: n.x,
        y: n.y,
        nodeRadius: n.r,
        textWidth: v0.width,
        textHeight: v0.lines.length * 13,
        priority: n.priority,
        radialOrigin: origin,
      };
    });

    const placed = placeGraphLabels(candidates, {
      viewportWidth: 270,
      viewportHeight: 276,
      edgePadding: { left: 6, right: 6, top: 6, bottom: 6 },
      gapX: 5,
      gapY: 4,
      padX: 4,
      padY: 2,
      nodeObstacles: nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, radius: n.r })),
      nodeObstacleMargin: 3,
      ownNodeMargin: 2,
    });

    // All 7 1-hop nodes should be placed inside viewport with zero box overlaps
    expect(placed).toHaveLength(7);
    for (const item of placed) {
      expect(item.box.left).toBeGreaterThanOrEqual(5);
      expect(item.box.right).toBeLessThanOrEqual(265);
      expect(item.box.top).toBeGreaterThanOrEqual(5);
      expect(item.box.bottom).toBeLessThanOrEqual(271);
    }
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i];
        const b = placed[j];
        if (!a || !b) continue;
        const overlaps = !(
          a.box.right + 4.5 <= b.box.left ||
          b.box.right + 4.5 <= a.box.left ||
          a.box.bottom + 3.5 <= b.box.top ||
          b.box.bottom + 3.5 <= a.box.top
        );
        expect(overlaps).toBe(false);
      }
    }
  });

  it("relaxes crowded ring-2 nodes in compact local graphs without node overlaps", () => {
    const nodes = [
      { id: "company/root", folder: "company", degree: 4, salience: 0.8 },
      { id: "a/r1-1", folder: "a", degree: 6, salience: 0.6 },
      { id: "b/r1-2", folder: "b", degree: 6, salience: 0.6 },
      ...Array.from({ length: 14 }, (_, i) => ({
        id: `c/r2-${String(i).padStart(2, "0")}`,
        folder: "c",
        degree: 1,
        salience: 0.4,
      })),
    ].map((n) => ({
      ...n,
      title: n.id,
      type: "Note",
      status: "published" as const,
      reads: 0,
      orphan: false,
    }));

    const edges = [
      { source: "company/root", target: "a/r1-1", weight: 0.8 },
      { source: "company/root", target: "b/r1-2", weight: 0.8 },
      ...Array.from({ length: 14 }, (_, i) => ({
        source: i < 10 ? "a/r1-1" : "b/r1-2",
        target: `c/r2-${String(i).padStart(2, "0")}`,
        weight: 0.5,
      })),
    ];

    const g = buildLocalGraph(
      {
        nodes,
        edges,
        truncated: false,
        total_nodes: nodes.length,
        folders: ["a", "b", "c", "company"],
        types: ["Note"],
        salience_ready: false,
      },
      "company/root",
      { compact: true, isDark: true },
    );

    expect(g.getNodeAttribute("company/root", "hop")).toBe(0);
    expect(g.getNodeAttribute("a/r1-1", "hop")).toBe(1);
    expect(g.getNodeAttribute("c/r2-00", "hop")).toBe(2);
    expect(g.getNodeAttribute("company/root", "size")).toBeGreaterThan(
      g.getNodeAttribute("a/r1-1", "size"),
    );

    const coords: { x: number; y: number; size: number }[] = [];
    g.forEachNode((_id, attrs) => {
      coords.push({ x: attrs.x, y: attrs.y, size: attrs.size });
    });
    for (let i = 0; i < coords.length; i++) {
      for (let j = i + 1; j < coords.length; j++) {
        const a = coords[i];
        const b = coords[j];
        if (!a || !b) continue;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan((a.size + b.size) * 2);
      }
    }
  });

  it("places all 12 2-hop business-template labels in full without overlaps, clipping, or circle collisions", () => {
    const data: GraphOutput = {
      nodes: [
        {
          id: "company/pricing-policy",
          title: "Pricing and Discount Policy",
          folder: "company",
          degree: 9,
        },
        { id: "clients/acme-quote-q1", title: "ACME Q1 Quote Draft", folder: "clients", degree: 7 },
        {
          id: "processes/ask-a-human-approval",
          title: "Ask-a-Human Approval Flow",
          folder: "processes",
          degree: 7,
        },
        { id: "offer/services", title: "Core Services and Tiers", folder: "offer", degree: 6 },
        {
          id: "decisions/001-discount-authority",
          title: "Decision 001: Sales Discount Authority",
          folder: "decisions",
          degree: 4,
        },
        {
          id: "tasks/t-b00003",
          title: "Approve 12% discount for ACME Q1 quote",
          folder: "tasks",
          degree: 3,
        },
        { id: "company/overview", title: "Company Overview", folder: "company", degree: 2 },
        { id: "clients/acme", title: "ACME Corp", folder: "clients", degree: 6 },
        {
          id: "processes/client-onboarding",
          title: "Client Onboarding Checklist",
          folder: "processes",
          degree: 6,
        },
        { id: "projects/acme-q1-deal", title: "ACME Q1 Deal", folder: "projects", degree: 5 },
        {
          id: "offer/onboarding-package",
          title: "Onboarding Starter Package",
          folder: "offer",
          degree: 4,
        },
        {
          id: "tasks/t-b00002",
          title: "Send finalized Q1 quote to ACME",
          folder: "tasks",
          degree: 2,
        },
      ].map((n) => ({
        ...n,
        type: "Concept",
        status: "published" as const,
        salience: 0.5,
        reads: 0,
        orphan: false,
      })),
      edges: [
        { source: "company/pricing-policy", target: "clients/acme-quote-q1", weight: 0.5 },
        { source: "company/pricing-policy", target: "company/overview", weight: 0.5 },
        {
          source: "company/pricing-policy",
          target: "decisions/001-discount-authority",
          weight: 0.5,
        },
        { source: "company/pricing-policy", target: "offer/services", weight: 0.5 },
        { source: "company/pricing-policy", target: "processes/ask-a-human-approval", weight: 0.5 },
        { source: "company/pricing-policy", target: "tasks/t-b00003", weight: 0.5 },
        { source: "offer/services", target: "offer/onboarding-package", weight: 0.5 },
        {
          source: "processes/ask-a-human-approval",
          target: "processes/client-onboarding",
          weight: 0.5,
        },
        { source: "clients/acme-quote-q1", target: "clients/acme", weight: 0.5 },
        { source: "clients/acme-quote-q1", target: "projects/acme-q1-deal", weight: 0.5 },
        { source: "clients/acme-quote-q1", target: "tasks/t-b00002", weight: 0.5 },
      ],
      truncated: false,
      total_nodes: 12,
      folders: ["clients", "company", "decisions", "offer", "processes", "projects", "tasks"],
      types: ["Concept"],
      salience_ready: false,
    };

    const g = buildLocalGraph(data, "company/pricing-policy", { compact: true });

    // Ring-2 children of clients/acme-quote-q1 (right-side parent, x > 0) must stay on the right side
    expect(g.getNodeAttribute("clients/acme-quote-q1", "x")).toBeGreaterThan(0);
    expect(g.getNodeAttribute("clients/acme", "x")).toBeGreaterThan(0);
    expect(g.getNodeAttribute("projects/acme-q1-deal", "x")).toBeGreaterThan(0);
    expect(g.getNodeAttribute("tasks/t-b00002", "x")).toBeGreaterThan(0);

    // Project coordinates into the 262x356 2-hop viewport using the same framing margins as SigmaGraph
    const vpW = 262;
    const vpH = 356;
    const padLeft = 20;
    const padRight = 20;
    const padTop = 50;
    const padBottom = 36;
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    g.forEachNode((_id, attrs) => {
      if (attrs.x - attrs.size < minX) minX = attrs.x - attrs.size;
      if (attrs.x + attrs.size > maxX) maxX = attrs.x + attrs.size;
      if (-attrs.y - attrs.size < minY) minY = -attrs.y - attrs.size;
      if (-attrs.y + attrs.size > maxY) maxY = -attrs.y + attrs.size;
    });
    const scale = Math.min(
      (vpW - padLeft - padRight) / (maxX - minX),
      (vpH - padTop - padBottom) / (maxY - minY),
    );
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    const targetX = (padLeft + (vpW - padRight)) / 2;
    const targetY = (padTop + (vpH - padBottom)) / 2;

    const measure = (s: string) => s.length * 4.9;
    const lh = 11.5;
    const specs = [
      { maxW: 116, maxLines: 2 },
      { maxW: 96, maxLines: 2 },
      { maxW: 80, maxLines: 2 },
      { maxW: 66, maxLines: 2 },
      { maxW: 88, maxLines: 3 },
      { maxW: 74, maxLines: 3 },
      { maxW: 62, maxLines: 3 },
      { maxW: 54, maxLines: 3 },
      { maxW: 74, maxLines: 1 },
      { maxW: 58, maxLines: 1 },
    ];

    const centerPt = {
      x: targetX + (0 - midX) * scale,
      y: targetY + (0 - midY) * scale,
    };

    const obstacles: Array<{ id: string; x: number; y: number; radius: number }> = [];
    const candidates = g.mapNodes((id, attrs) => {
      const px = targetX + (attrs.x - midX) * scale;
      const py = targetY + (-attrs.y - midY) * scale;
      const r = attrs.size + (attrs.isCenter ? 4.5 : 0);
      obstacles.push({ id, x: px, y: py, radius: r });
      const seen = new Set<string>();
      const fullVariants: Array<{
        label: string;
        lines: string[];
        textWidth: number;
        textHeight: number;
        truncated: boolean;
      }> = [];
      const truncVariants: typeof fullVariants = [];
      for (const spec of specs) {
        const w = wrapLabelText(attrs.label, spec.maxW, spec.maxLines, measure);
        const key = w.lines.join("\n");
        if (seen.has(key)) continue;
        seen.add(key);
        const v = {
          label: w.lines.join(" "),
          lines: w.lines,
          textWidth: w.width,
          textHeight: w.lines.length * lh,
          truncated: w.truncated,
        };
        if (w.truncated) truncVariants.push(v);
        else fullVariants.push(v);
      }
      fullVariants.sort((a, b) => a.lines.length - b.lines.length);
      const variants = [...fullVariants, ...truncVariants];
      const primary = variants[0];
      return {
        id,
        label: primary?.label ?? attrs.label,
        lines: primary?.lines ?? [attrs.label],
        variants,
        x: px,
        y: py,
        nodeRadius: r,
        textWidth: primary?.textWidth ?? 40,
        textHeight: primary?.textHeight ?? lh,
        priority: attrs.isCenter
          ? 5_000_000
          : attrs.hop === 1
            ? 1_000_000 + attrs.degree
            : 100_000 + attrs.degree,
        allowOffset: true,
        radialOrigin: centerPt,
      };
    });

    const placed = placeGraphLabels(candidates, {
      viewportWidth: vpW,
      viewportHeight: vpH,
      edgePadding: { left: 6, right: 6, top: 6, bottom: 6 },
      gapX: 3.5,
      gapY: 2.5,
      padX: 3,
      padY: 1.5,
      nodeObstacles: obstacles,
      nodeObstacleMargin: 2.5,
      ownNodeMargin: 2,
    });

    expect(placed).toHaveLength(12);
    for (const item of placed) {
      expect(item.truncated).not.toBe(true);
      expect(item.box.left).toBeGreaterThanOrEqual(5);
      expect(item.box.right).toBeLessThanOrEqual(vpW - 5);
      expect(item.box.top).toBeGreaterThanOrEqual(5);
      expect(item.box.bottom).toBeLessThanOrEqual(vpH - 5);
    }
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i];
        const b = placed[j];
        if (!a || !b) continue;
        const overlaps = !(
          a.box.right + 3 <= b.box.left ||
          b.box.right + 3 <= a.box.left ||
          a.box.bottom + 2 <= b.box.top ||
          b.box.bottom + 2 <= a.box.top
        );
        expect(overlaps).toBe(false);
      }
    }
  });

  it("applies Last night, Health, Agent view, and Heat overlays in O(V+E) without mutating the base graph", () => {
    const baseData: GraphOutput = {
      nodes: [
        {
          id: "company/a",
          title: "Alpha",
          type: "Note",
          folder: "company",
          status: "published",
          salience: 0.5,
          reads: 10,
          degree: 1,
          orphan: false,
        },
        {
          id: "company/b",
          title: "Beta",
          type: "Note",
          folder: "company",
          status: "published",
          salience: 0.5,
          reads: 2,
          degree: 1,
          orphan: false,
        },
        {
          id: "ops/orphan",
          title: "Orphan",
          type: "Note",
          folder: "ops",
          status: "published",
          salience: 0.5,
          reads: 0,
          degree: 0,
          orphan: true,
        },
        {
          id: "secret/vault",
          title: "Vault",
          type: "Note",
          folder: "secret",
          status: "published",
          salience: 0.5,
          reads: 1,
          degree: 0,
          orphan: true,
        },
      ],
      edges: [{ source: "company/a", target: "company/b", weight: 0.5 }],
      truncated: false,
      total_nodes: 4,
      folders: ["company", "ops", "secret"],
      types: ["Note"],
      salience_ready: false,
    };

    const base = buildExploreGraph(baseData);
    const origColorA = base.getNodeAttribute("company/a", "color");

    // 1. Last night overlay
    const lnData: GraphLastNightOutput = {
      sleep: {
        id: 1,
        change_id: "c-5",
        started_at: "2026-12-18T00:00:00Z",
        ended_at: "2026-12-18T00:05:00Z",
      },
      nodes: [
        {
          id: "company/a",
          type: "Note",
          folder: "company",
          status: "published",
          action: "added",
          version: 1,
        },
        {
          id: "company/b",
          type: "Note",
          folder: "company",
          status: "published",
          action: "salience_up",
          before_salience: 0.5,
          after_salience: 0.85,
          salience_delta: 0.35,
        },
      ],
      edges: [
        {
          source: "company/a",
          target: "company/b",
          action: "strengthened",
          before_weight: 0.5,
          after_weight: 0.9,
          before_kind: null,
          after_kind: null,
        },
      ],
      truncated: false,
      total_nodes: 2,
      summary: {
        added: 1,
        updated: 0,
        archived: 0,
        salience_up: 1,
        salience_down: 0,
        links_changed: 1,
      },
    };
    const lnGraph = applyLastNightOverlay(base, lnData);
    expect(lnGraph.getNodeAttribute("company/a", "color")).toBe(LAST_NIGHT_NODE_COLORS.added);
    expect(lnGraph.getNodeAttribute("company/b", "color")).toBe(LAST_NIGHT_NODE_COLORS.salience_up);
    expect(lnGraph.getNodeAttribute("ops/orphan", "zIndex")).toBe(0);
    expect(lnGraph.getEdgeAttribute("company/a", "company/b", "color")).toBe(
      LAST_NIGHT_EDGE_COLORS.strengthened,
    );
    // Base graph untouched
    expect(base.getNodeAttribute("company/a", "color")).toBe(origColorA);

    // 2. Health overlay
    const healthData: GraphHealthOutput = {
      orphans: [{ id: "ops/orphan", type: "Note", folder: "ops", status: "published", reads: 0 }],
      islands: [
        {
          id: "company/a",
          size: 2,
          nodes: [
            { id: "company/a", type: "Note", folder: "company", status: "published" },
            { id: "company/b", type: "Note", folder: "company", status: "published" },
          ],
        },
      ],
      duplicates: [{ a: "company/a", b: "secret/vault", similarity: 1, reason: "same_title" }],
      summary: {
        total_nodes: 4,
        orphan_count: 1,
        island_count: 1,
        island_node_count: 2,
        duplicate_count: 1,
      },
    };
    const healthGraph = applyHealthOverlay(base, healthData);
    expect(healthGraph.getNodeAttribute("company/a", "color")).toBe(
      HEALTH_OVERLAY_COLORS.duplicate,
    );
    expect(healthGraph.getNodeAttribute("company/b", "color")).toBe(HEALTH_OVERLAY_COLORS.island);
    expect(healthGraph.getNodeAttribute("ops/orphan", "color")).toBe(HEALTH_OVERLAY_COLORS.orphan);
    expect(healthGraph.getNodeAttribute("ops/orphan", "shape")).toBe("orphan");
    expect(healthGraph.getEdgeAttribute("company/a", "company/b", "color")).toBe(
      HEALTH_OVERLAY_COLORS.islandEdge,
    );

    // 3. Agent view overlay
    const avData: GraphAgentViewOutput = {
      actor: "agent:sales",
      rules: [
        { actor: "agent:sales", prefix: "company/", access: "write" },
        { actor: "agent:sales", prefix: "ops/", access: "read" },
        { actor: "agent:sales", prefix: "secret/", access: "none" },
      ],
      nodes: [
        {
          id: "company/a",
          type: "Note",
          folder: "company",
          status: "published",
          access: "write",
          matched_prefix: "company/",
        },
        {
          id: "company/b",
          type: "Note",
          folder: "company",
          status: "published",
          access: "write",
          matched_prefix: "company/",
        },
        {
          id: "ops/orphan",
          type: "Note",
          folder: "ops",
          status: "published",
          access: "read",
          matched_prefix: "ops/",
        },
        {
          id: "secret/vault",
          type: "Note",
          folder: "secret",
          status: "published",
          access: "none",
          matched_prefix: "secret/",
        },
      ],
      summary: { total_nodes: 4, write_count: 2, read_count: 1, none_count: 1 },
      truncated: false,
    };
    const avGraph = applyAgentViewOverlay(base, avData, false);
    expect(avGraph.getNodeAttribute("company/a", "color")).toBe(AGENT_ACCESS_COLORS.write.light);
    expect(avGraph.getNodeAttribute("ops/orphan", "color")).toBe(AGENT_ACCESS_COLORS.read.light);
    expect(avGraph.getNodeAttribute("secret/vault", "color")).toBe(AGENT_ACCESS_COLORS.none.light);

    // 4. Heat overlay
    const heatData: GraphHeatOutput = {
      window: "30d",
      since: "2026-11-18T00:00:00Z",
      max_raw: 20,
      nodes: [
        {
          id: "company/a",
          type: "Note",
          folder: "company",
          status: "published",
          heat: 1,
          reads: 20,
          window_events: 0,
          cited_by_tasks: 0,
        },
        {
          id: "ops/orphan",
          type: "Note",
          folder: "ops",
          status: "published",
          heat: 0,
          reads: 0,
          window_events: 0,
          cited_by_tasks: 0,
        },
      ],
      truncated: false,
      total_nodes: 2,
    };
    const heatGraph = applyHeatOverlay(base, heatData, false);
    expect(heatGraph.getNodeAttribute("company/a", "color")).toBe(heatColor(1, false));
    expect(heatGraph.getNodeAttribute("ops/orphan", "color")).toBe(heatColor(0, false));
    expect(heatGraph.getNodeAttribute("company/a", "size")).toBeGreaterThan(
      heatGraph.getNodeAttribute("ops/orphan", "size"),
    );
  });

  it("provides dark-mode folder palette, overlay colors, dim colors, and accessible agent ACL none color", () => {
    expect(FOLDER_PALETTE).toEqual([
      "#5b5bd6",
      "#e5743b",
      "#1f9d5c",
      "#c2398f",
      "#2f7be5",
      "#b08918",
      "#0f8b8d",
      "#8a5cd6",
      "#a0522d",
      "#4d7c0f",
    ]);
    expect(FOLDER_PALETTE_DARK).toEqual([
      "#818cf8",
      "#f59e6b",
      "#34d399",
      "#e879a8",
      "#56b4f9",
      "#eab354",
      "#2dd4bf",
      "#b794f6",
      "#e0a37a",
      "#a3c76a",
    ]);
    expect(ROOT_FOLDER_COLOR_DARK).toBe("#8b90a6");
    expect(AGENT_ACCESS_COLORS.none.dark).toBe("#fb7185");
    expect(dimNodeColor(true)).toBe("#2a2d3d");
    expect(dimNodeColor(false)).toBe("#d4d4dc");
    expect(dimEdgeColor(true)).toBe("#181a24");
    expect(dimEdgeColor(false)).toBe("#ebebf0");

    // Dark folder color map covers root, preset 6, and golden-angle overflow (> 6 folders)
    const folders = [
      "architecture",
      "decisions",
      "projects",
      "runbooks",
      "specs",
      "tasks",
      "z-overflow-1",
      "z-overflow-2",
    ];
    const darkMap = buildFolderColorMap(["", ...folders], true);
    const lightMap = buildFolderColorMap(["", ...folders], false);
    expect(darkMap.get("")).toBe(ROOT_FOLDER_COLOR_DARK);
    expect(lightMap.get("")).toBe("#64748b");
    expect(darkMap.get("architecture")).toBe("#818cf8");
    expect(darkMap.get("decisions")).toBe("#f59e6b");
    expect(darkMap.get("projects")).toBe("#34d399");
    expect(darkMap.get("runbooks")).toBe("#e879a8");
    expect(darkMap.get("specs")).toBe("#56b4f9");
    expect(darkMap.get("tasks")).toBe("#eab354");
    expect(darkMap.get("z-overflow-1")).toMatch(/^#[0-9a-f]{6}$/);
    expect(darkMap.get("z-overflow-1")).not.toBe(lightMap.get("z-overflow-1"));
    expect(darkMap.get("z-overflow-1")).not.toBe(darkMap.get("z-overflow-2"));

    // folderColor respects isDark both with and without allFolders
    expect(folderColor("", undefined, true)).toBe("#8b90a6");
    expect(folderColor("architecture", folders, true)).toBe("#818cf8");
    expect(folderColor("architecture", folders, false)).toBe("#5b5bd6");
    expect(FOLDER_PALETTE_DARK).toContain(folderColor("architecture", undefined, true));

    // buildLocalGraph & buildExploreGraph apply dark colors when isDark is true
    const data: GraphOutput = {
      nodes: [
        {
          id: "architecture/core",
          title: "Core",
          type: "Concept",
          folder: "architecture",
          status: "published",
          salience: 0.8,
          reads: 5,
          degree: 1,
          orphan: false,
        },
        {
          id: "decisions/adr-1",
          title: "ADR 1",
          type: "Decision",
          folder: "decisions",
          status: "published",
          salience: 0.6,
          reads: 2,
          degree: 1,
          orphan: false,
        },
        {
          id: "decisions/adr-2",
          title: "ADR 2",
          type: "Decision",
          folder: "decisions",
          status: "published",
          salience: 0.5,
          reads: 1,
          degree: 1,
          orphan: false,
        },
        {
          id: "ops/orphan",
          title: "Orphan",
          type: "Note",
          folder: "ops",
          status: "published",
          salience: 0.3,
          reads: 0,
          degree: 0,
          orphan: true,
        },
      ],
      edges: [
        { source: "architecture/core", target: "decisions/adr-1", weight: 0.7 },
        { source: "decisions/adr-1", target: "decisions/adr-2", weight: 0.5 },
      ],
      truncated: false,
      total_nodes: 4,
      folders: ["architecture", "decisions", "ops"],
      types: ["Concept", "Decision", "Note"],
      salience_ready: false,
    };

    const localDark = buildLocalGraph(data, "architecture/core", { isDark: true });
    expect(localDark.getNodeAttribute("architecture/core", "color")).toBe("#818cf8");
    expect(localDark.getNodeAttribute("decisions/adr-1", "color")).toBe("#f59e6b");
    const localLight = buildLocalGraph(data, "architecture/core", { isDark: false });
    expect(localLight.getNodeAttribute("architecture/core", "color")).toBe("#16161d");
    expect(localLight.getNodeAttribute("decisions/adr-1", "color")).toBe("#e5743b");

    const exploreDark = buildExploreGraph(data, { isDark: true });
    expect(exploreDark.getNodeAttribute("architecture/core", "color")).toBe("#818cf8");
    expect(exploreDark.getNodeAttribute("decisions/adr-1", "color")).toBe("#f59e6b");
    expect(exploreDark.getEdgeAttribute("architecture/core", "decisions/adr-1", "color")).toBe(
      "#212330",
    );
    expect(exploreDark.getEdgeAttribute("decisions/adr-1", "decisions/adr-2", "color")).toBe(
      "#2e3142",
    );

    // Dark Last Night overlay colors and dimmed untouched items
    expect(lastNightNodeColor("added", true)).toBe(LAST_NIGHT_NODE_COLORS_DARK.added);
    expect(lastNightNodeColor("updated", true)).toBe("#56b4f9");
    expect(lastNightNodeColor("archived", true)).toBe("#8b90a6");
    expect(lastNightNodeColor("salience_up", true)).toBe("#fbbf24");
    expect(lastNightNodeColor("salience_down", true)).toBe("#fb7185");
    expect(lastNightNodeColor("added", false)).toBe(LAST_NIGHT_NODE_COLORS.added);

    const lnDark = applyLastNightOverlay(
      exploreDark,
      {
        sleep: {
          id: 1,
          change_id: "c-2",
          started_at: "2026-12-20T00:00:00Z",
          ended_at: "2026-12-20T00:05:00Z",
        },
        nodes: [
          {
            id: "architecture/core",
            type: "Concept",
            folder: "architecture",
            status: "published",
            action: "updated",
            version: 2,
          },
        ],
        edges: [],
        truncated: false,
        total_nodes: 1,
        summary: {
          added: 0,
          updated: 1,
          archived: 0,
          salience_up: 0,
          salience_down: 0,
          links_changed: 0,
        },
      },
      true,
    );
    expect(lnDark.getNodeAttribute("architecture/core", "color")).toBe("#56b4f9");
    expect(lnDark.getNodeAttribute("decisions/adr-1", "color")).toBe("#2a2d3d");
    expect(lnDark.getEdgeAttribute("architecture/core", "decisions/adr-1", "color")).toBe(
      "#181a24",
    );

    // Dark Health overlay colors
    expect(healthOverlayColors(true)).toEqual(HEALTH_OVERLAY_COLORS_DARK);
    expect(healthOverlayColors(false)).toEqual(HEALTH_OVERLAY_COLORS);
    const healthDark = applyHealthOverlay(
      exploreDark,
      {
        orphans: [{ id: "ops/orphan", type: "Note", folder: "ops", status: "published", reads: 0 }],
        islands: [
          {
            id: "decisions/adr-1",
            size: 2,
            nodes: [
              { id: "decisions/adr-1", type: "Decision", folder: "decisions", status: "published" },
              { id: "decisions/adr-2", type: "Decision", folder: "decisions", status: "published" },
            ],
          },
        ],
        duplicates: [
          { a: "architecture/core", b: "ops/orphan", similarity: 0.95, reason: "same_title" },
        ],
        summary: {
          total_nodes: 4,
          orphan_count: 1,
          island_count: 1,
          island_node_count: 2,
          duplicate_count: 1,
        },
      },
      true,
    );
    expect(healthDark.getNodeAttribute("architecture/core", "color")).toBe("#fb7185");
    expect(healthDark.getNodeAttribute("decisions/adr-1", "color")).toBe("#c084fc");
    expect(healthDark.getEdgeAttribute("decisions/adr-1", "decisions/adr-2", "color")).toBe(
      "#d8b4fe",
    );

    // Dark Agent View overlay uses coral-rose for none and cool slate liveEdge
    const avDark = applyAgentViewOverlay(
      exploreDark,
      {
        actor: "agent:coder",
        rules: [],
        nodes: [
          {
            id: "architecture/core",
            type: "Concept",
            folder: "architecture",
            status: "published",
            access: "write",
            matched_prefix: "architecture/",
          },
          {
            id: "decisions/adr-1",
            type: "Decision",
            folder: "decisions",
            status: "published",
            access: "read",
            matched_prefix: "decisions/",
          },
          {
            id: "decisions/adr-2",
            type: "Decision",
            folder: "decisions",
            status: "published",
            access: "none",
            matched_prefix: null,
          },
        ],
        summary: { total_nodes: 3, write_count: 1, read_count: 1, none_count: 1 },
        truncated: false,
      },
      true,
    );
    expect(avDark.getNodeAttribute("decisions/adr-2", "color")).toBe("#fb7185");
    expect(avDark.getEdgeAttribute("architecture/core", "decisions/adr-1", "color")).toBe(
      "#3a3e54",
    );
    expect(avDark.getEdgeAttribute("decisions/adr-1", "decisions/adr-2", "color")).toBe("#181a24");
  });

  it("expands FOLDER_PALETTE and FOLDER_PALETTE_DARK to 10 colors while preserving the first 6", () => {
    expect(FOLDER_PALETTE).toHaveLength(10);
    expect(FOLDER_PALETTE_DARK).toHaveLength(10);
    expect(FOLDER_PALETTE.slice(0, 6)).toEqual([
      "#5b5bd6",
      "#e5743b",
      "#1f9d5c",
      "#c2398f",
      "#2f7be5",
      "#b08918",
    ]);
    expect(FOLDER_PALETTE_DARK.slice(0, 6)).toEqual([
      "#818cf8",
      "#f59e6b",
      "#34d399",
      "#e879a8",
      "#56b4f9",
      "#eab354",
    ]);
    expect(ROOT_FOLDER_COLOR).toBe("#64748b");
    expect(ROOT_FOLDER_COLOR_DARK).toBe("#8b90a6");
  });

  it("assigns deterministic cyclic colors in buildProjectColorMap over 10 colors without HSL neons", () => {
    const projectIds = Array.from(
      { length: 13 },
      (_, i) => `projects/p-${String(i).padStart(2, "0")}`,
    );
    const light = buildProjectColorMap(projectIds, false);
    const dark = buildProjectColorMap(projectIds, true);

    expect(light.get("")).toBe(ROOT_FOLDER_COLOR);
    expect(dark.get("")).toBe(ROOT_FOLDER_COLOR_DARK);
    expect(light.get("projects/p-00")).toBe(FOLDER_PALETTE[0]);
    expect(light.get("projects/p-09")).toBe(FOLDER_PALETTE[9]);
    // Cyclic wrap after 10 projects
    expect(light.get("projects/p-10")).toBe(FOLDER_PALETTE[0]);
    expect(light.get("projects/p-12")).toBe(FOLDER_PALETTE[2]);
    expect(dark.get("projects/p-10")).toBe(FOLDER_PALETTE_DARK[0]);

    // Order-independent determinism
    const reversed = buildProjectColorMap([...projectIds].reverse(), false);
    for (const id of projectIds) {
      expect(reversed.get(id)).toBe(light.get(id));
    }
  });

  it("clusters tasks with their project concepts, styles tasks smaller/translucent without default labels, and stays deterministic", () => {
    const data: GraphOutput = {
      nodes: [
        {
          id: "projects/alpha",
          title: "Alpha",
          type: "Project",
          folder: "projects",
          status: "published",
          salience: 0.9,
          reads: 20,
          degree: 4,
          orphan: false,
        },
        {
          id: "projects/alpha/spec",
          title: "Alpha Spec",
          type: "Spec",
          folder: "projects",
          status: "published",
          salience: 0.7,
          reads: 10,
          degree: 2,
          orphan: false,
        },
        {
          id: "projects/beta",
          title: "Beta",
          type: "Project",
          folder: "projects",
          status: "published",
          salience: 0.85,
          reads: 18,
          degree: 3,
          orphan: false,
        },
        {
          id: "tasks/t-a1",
          title: "Alpha Task 1",
          type: "Task",
          folder: "tasks",
          status: "published",
          salience: 0.8,
          reads: 15,
          degree: 1,
          orphan: false,
          kind: "task",
          project_id: "projects/alpha",
          project_title: "Alpha",
        },
        {
          id: "tasks/t-b1",
          title: "Beta Task 1",
          type: "Task",
          folder: "tasks",
          status: "published",
          salience: 0.8,
          reads: 15,
          degree: 1,
          orphan: false,
          kind: "task",
          project_id: "projects/beta",
          project_title: "Beta",
        },
        {
          id: "tasks/t-none",
          title: "Unassigned Task",
          type: "Task",
          folder: "tasks",
          status: "published",
          salience: 0.5,
          reads: 2,
          degree: 0,
          orphan: true,
          kind: "task",
          project_id: null,
        },
        {
          id: "sleep/dream-1",
          title: "Dream 1",
          type: "Report",
          folder: "sleep",
          status: "published",
          salience: 0.5,
          reads: 1,
          degree: 0,
          orphan: true,
        },
      ],
      edges: [
        { source: "projects/alpha", target: "projects/alpha/spec", weight: 0.8 },
        { source: "tasks/t-a1", target: "projects/alpha", weight: 0.7 },
        { source: "tasks/t-b1", target: "projects/beta", weight: 0.7 },
      ],
      truncated: false,
      total_nodes: 7,
      folders: ["projects", "sleep", "tasks"],
      types: ["Project", "Report", "Spec", "Task"],
      salience_ready: false,
    };

    // clusterKeyOf & colorKeyOf checks
    const [alphaNode, , , taskAlpha, , taskNone, sleepNode] = data.nodes;
    if (!alphaNode || !taskAlpha || !taskNone || !sleepNode) {
      throw new Error("Expected fixture nodes to be defined");
    }
    expect(clusterKeyOf(alphaNode)).toBe("projects/alpha");
    expect(clusterKeyOf(taskAlpha)).toBe("projects/alpha");
    expect(clusterKeyOf(taskNone)).toBe("tasks#none");
    expect(clusterKeyOf(sleepNode)).toBe("sleep");
    expect(colorKeyOf(taskAlpha, "project")).toBe("projects/alpha");
    expect(colorKeyOf(taskAlpha, "folder")).toBe("tasks");
    expect(colorKeyOf(taskNone, "project")).toBe("");
    expect(colorKeyOf(sleepNode, "project")).toBe("");

    const projectIds = ["projects/alpha", "projects/beta"];
    const g1 = buildExploreGraph(data, { colorBy: "project", projectIds });
    const g2 = buildExploreGraph(data, { colorBy: "project", projectIds });

    // 100% deterministic across renders
    g1.forEachNode((id, a1) => {
      const a2 = g2.getNodeAttributes(id);
      expect(a1.x).toBe(a2.x);
      expect(a1.y).toBe(a2.y);
    });

    // Color by project: tasks inherit their project color with 0.72 alpha; (No project) gets neutral
    expect(g1.getNodeAttribute("projects/alpha", "color")).toBe(FOLDER_PALETTE[0]);
    expect(g1.getNodeAttribute("tasks/t-a1", "color")).toBe("rgba(91, 91, 214, 0.72)");
    expect(g1.getNodeAttribute("projects/beta", "color")).toBe(FOLDER_PALETTE[1]);
    expect(g1.getNodeAttribute("tasks/t-b1", "color")).toBe("rgba(229, 116, 59, 0.72)");
    expect(g1.getNodeAttribute("tasks/t-none", "color")).toBe("rgba(100, 116, 139, 0.72)");
    expect(g1.getNodeAttribute("sleep/dream-1", "color")).toBe(ROOT_FOLDER_COLOR);

    // Color by folder: all tasks share the "tasks" folder color (translucent) while still clustered by project
    const gFolder = buildExploreGraph(data, { colorBy: "folder", projectIds });
    expect(gFolder.getNodeAttribute("tasks/t-a1", "color")).toBe(
      gFolder.getNodeAttribute("tasks/t-b1", "color"),
    );
    expect(gFolder.getNodeAttribute("tasks/t-a1", "color")).toBe(
      gFolder.getNodeAttribute("tasks/t-none", "color"),
    );

    // Task size <= 4 and strictly smaller than concept size; tasks never get default labels
    expect(g1.getNodeAttribute("tasks/t-a1", "size")).toBeLessThanOrEqual(4);
    expect(g1.getNodeAttribute("tasks/t-a1", "size")).toBeLessThan(
      g1.getNodeAttribute("projects/alpha", "size"),
    );
    expect(g1.getNodeAttribute("tasks/t-a1", "showLabel")).toBe(false);
    expect(g1.getNodeAttribute("tasks/t-b1", "showLabel")).toBe(false);
    expect(g1.getNodeAttribute("tasks/t-none", "showLabel")).toBe(false);
    expect(g1.getNodeAttribute("projects/alpha", "showLabel")).toBe(true);
    expect(g1.getNodeAttribute("projects/beta", "showLabel")).toBe(true);

    // Spatial clustering: tasks/t-a1 is closer to projects/alpha than to projects/beta (and vice versa)
    const dist = (a: string, b: string) =>
      Math.hypot(
        g1.getNodeAttribute(a, "x") - g1.getNodeAttribute(b, "x"),
        g1.getNodeAttribute(a, "y") - g1.getNodeAttribute(b, "y"),
      );
    expect(dist("tasks/t-a1", "projects/alpha")).toBeLessThan(dist("tasks/t-a1", "projects/beta"));
    expect(dist("tasks/t-b1", "projects/beta")).toBeLessThan(dist("tasks/t-b1", "projects/alpha"));
    // Task-to-own-project edge is intra-cluster (crossFolder: false)
    expect(g1.getEdgeAttribute("tasks/t-a1", "projects/alpha", "crossFolder")).toBe(false);
  });
});
