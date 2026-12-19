import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { ACTOR_HEADER } from "../actor.js";
import { startNodeServer } from "../node-server.js";
import { MCP_SERVER_INSTRUCTIONS } from "./instructions.js";
import { startStdioMcp } from "./stdio.js";

describe("MCP initialize instructions", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("names the agent loop and only v0.1 tools", () => {
    for (const tool of ["orient", "task_claim", "task_update", "task_create", "blocks", "inbox"]) {
      expect(MCP_SERVER_INSTRUCTIONS).toContain(`\`${tool}`);
    }
    expect(MCP_SERVER_INSTRUCTIONS.indexOf("`orient`")).toBeLessThan(
      MCP_SERVER_INSTRUCTIONS.indexOf("`task_claim`"),
    );
  });

  it("sends the instructions over Streamable HTTP", async () => {
    const running = await startNodeServer({ dbPath: ":memory:", port: 0, writeDiscovery: false });
    cleanups.push(() => running.close());

    const transport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { [ACTOR_HEADER]: "agent:http-bot" } },
    });
    const client = new Client({ name: "instructions-http", version: "0.1.0" });
    await client.connect(transport);
    cleanups.push(() => client.close());

    expect(client.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);
  });

  it("sends the same instructions over stdio, embedded and as a proxy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-instructions-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "lore.db");

    const [c1Transport, s1Transport] = InMemoryTransport.createLinkedPair();
    const embedded = await startStdioMcp({ actor: "agent:first", dbPath, transport: s1Transport });
    cleanups.push(() => embedded.close());
    expect(embedded.mode).toBe("embedded");
    const c1 = new Client({ name: "instructions-stdio-embedded", version: "0.1.0" });
    await c1.connect(c1Transport);
    cleanups.push(() => c1.close());
    expect(c1.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);

    const [c2Transport, s2Transport] = InMemoryTransport.createLinkedPair();
    const proxy = await startStdioMcp({ actor: "agent:second", dbPath, transport: s2Transport });
    cleanups.push(() => proxy.close());
    expect(proxy.mode).toBe("proxy");
    const c2 = new Client({ name: "instructions-stdio-proxy", version: "0.1.0" });
    await c2.connect(c2Transport);
    cleanups.push(() => c2.close());
    expect(c2.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);
  });
});
