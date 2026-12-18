from __future__ import annotations

import asyncio
import json
import sys
from typing import Any

from crewai.mcp.client import HTTPTransport, MCPClient

from config import load_config


async def call_json_tool(
    client: MCPClient,
    tool_name: str,
    arguments: dict[str, Any],
) -> dict[str, Any]:
    # call_tool_result preserves MCP's is_error flag alongside the text content.
    result = await client.call_tool_result(tool_name, arguments)
    text = result.content if isinstance(result.content, str) else str(result.content)

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        if result.is_error:
            raise RuntimeError(f"{tool_name} failed: {text}") from exc
        raise RuntimeError(f"{tool_name} returned non-JSON text ({exc}): {text}") from exc

    if not isinstance(parsed, dict):
        raise RuntimeError(f"{tool_name} expected JSON object, got: {parsed!r}")

    err = parsed.get("error")
    if result.is_error or (isinstance(err, dict) and "code" in err):
        code = err.get("code", "MCP_ERROR") if isinstance(err, dict) else "MCP_ERROR"
        message = err.get("message", text) if isinstance(err, dict) else text
        raise RuntimeError(f"{tool_name} failed ({code}): {message}")

    return parsed


async def main() -> None:
    config = load_config()
    transport = HTTPTransport(
        url=config.mcp_url,
        headers=config.headers,
        streamable=True,
    )
    client = MCPClient(transport=transport)
    await client.connect()

    try:
        tools = await client.list_tools()
        names = {tool["name"] for tool in tools if isinstance(tool, dict) and "name" in tool}
        for required in ("orient", "search", "read", "write"):
            if required not in names:
                raise RuntimeError(f"Missing required MCP tool: {required}")

        oriented = await call_json_tool(client, "orient", {})
        if not isinstance(oriented.get("actor"), str) or not isinstance(oriented.get("sections"), list):
            raise RuntimeError(f"Unexpected orient response: {oriented}")

        concept_id = "notes/crewai-smoke"
        existing = await call_json_tool(client, "read", {"ids": [concept_id]})
        concepts = existing.get("concepts", [])
        prior_version = concepts[0]["version"] if concepts else None

        first_args: dict[str, Any] = {
            "id": concept_id,
            "type": "note",
            "title": "CrewAI smoke note",
            "body": "Initial smoke check written via CrewAI MCPClient.",
        }
        if prior_version is not None:
            first_args["expected_version"] = prior_version

        first_write = await call_json_tool(client, "write", first_args)
        if first_write.get("id") != concept_id or first_write.get("version") != (prior_version or 0) + 1:
            raise RuntimeError(f"Unexpected first write response: {first_write}")

        updated_write = await call_json_tool(
            client,
            "write",
            {
                "id": concept_id,
                "type": "note",
                "title": "CrewAI smoke note",
                "body": "Updated smoke check verified with expected_version via CrewAI MCPClient.",
                "expected_version": first_write["version"],
            },
        )
        if updated_write.get("version") != first_write["version"] + 1:
            raise RuntimeError(f"Unexpected updated write response: {updated_write}")

        read_back = await call_json_tool(client, "read", {"ids": [concept_id]})
        if len(read_back.get("concepts", [])) != 1:
            raise RuntimeError(f"Expected 1 concept on read back: {read_back}")
        if read_back["concepts"][0].get("version") != updated_write["version"]:
            raise RuntimeError(f"Version mismatch on read back: {read_back}")
        if "expected_version" not in read_back["concepts"][0].get("body", ""):
            raise RuntimeError(f"Body mismatch on read back: {read_back}")

        searched = await call_json_tool(client, "search", {"query": "crewai-smoke"})
        hits = searched.get("hits", [])
        if not any(hit.get("id") == concept_id for hit in hits):
            raise RuntimeError(f"Expected {concept_id} in search hits: {searched}")

        print("smoke ok")
    finally:
        await client.disconnect()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        print(f"smoke failed: {exc}", file=sys.stderr)
        sys.exit(1)
