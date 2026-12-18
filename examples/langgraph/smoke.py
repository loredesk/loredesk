from __future__ import annotations

import asyncio
import json
import sys
from typing import Any

from langchain_mcp_adapters.client import MultiServerMCPClient

from config import load_config


def parse_tool_output(tool_name: str, raw: Any) -> dict[str, Any]:
    text: str | None = None
    if isinstance(raw, str):
        text = raw
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
                text = item["text"]
                break
            if isinstance(item, str):
                text = item
                break
    elif isinstance(raw, dict):
        if raw.get("isError"):
            raise RuntimeError(f"{tool_name} returned isError: {raw}")
        if isinstance(raw.get("text"), str):
            text = raw["text"]
        else:
            parsed_dict = raw
            if isinstance(parsed_dict.get("error"), dict):
                err = parsed_dict["error"]
                raise RuntimeError(f"{tool_name} failed ({err.get('code')}): {err.get('message')}")
            return parsed_dict

    if text is None:
        raise RuntimeError(f"{tool_name} returned no text content: {raw!r}")

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"{tool_name} returned non-JSON text ({exc}): {text}") from exc

    if not isinstance(parsed, dict):
        raise RuntimeError(f"{tool_name} expected JSON object, got: {parsed!r}")

    if isinstance(parsed.get("error"), dict) and "code" in parsed["error"]:
        err = parsed["error"]
        raise RuntimeError(f"{tool_name} failed ({err.get('code')}): {err.get('message')}")

    return parsed


async def main() -> None:
    config = load_config()
    client = MultiServerMCPClient(
        {
            "loredesk": {
                "transport": "http",
                "url": config.mcp_url,
                "headers": config.headers,
            }
        },
        handle_tool_errors=False,
    )

    tools = await client.get_tools()
    by_name = {tool.name: tool for tool in tools}
    for required in ("orient", "search", "read", "write"):
        if required not in by_name:
            raise RuntimeError(f"Missing required MCP tool: {required}")

    oriented = parse_tool_output("orient", await by_name["orient"].ainvoke({}))
    if not isinstance(oriented.get("actor"), str) or not isinstance(oriented.get("sections"), list):
        raise RuntimeError(f"Unexpected orient response: {oriented}")

    concept_id = "notes/langgraph-smoke"
    existing = parse_tool_output("read", await by_name["read"].ainvoke({"ids": [concept_id]}))
    concepts = existing.get("concepts", [])
    prior_version = concepts[0]["version"] if concepts else None

    first_args: dict[str, Any] = {
        "id": concept_id,
        "type": "note",
        "title": "LangGraph smoke note",
        "body": "Initial smoke check written via langchain-mcp-adapters.",
    }
    if prior_version is not None:
        first_args["expected_version"] = prior_version

    first_write = parse_tool_output("write", await by_name["write"].ainvoke(first_args))
    if first_write.get("id") != concept_id or first_write.get("version") != (prior_version or 0) + 1:
        raise RuntimeError(f"Unexpected first write response: {first_write}")

    updated_write = parse_tool_output(
        "write",
        await by_name["write"].ainvoke(
            {
                "id": concept_id,
                "type": "note",
                "title": "LangGraph smoke note",
                "body": "Updated smoke check verified with expected_version via langchain-mcp-adapters.",
                "expected_version": first_write["version"],
            }
        ),
    )
    if updated_write.get("version") != first_write["version"] + 1:
        raise RuntimeError(f"Unexpected updated write response: {updated_write}")

    read_back = parse_tool_output("read", await by_name["read"].ainvoke({"ids": [concept_id]}))
    if len(read_back.get("concepts", [])) != 1:
        raise RuntimeError(f"Expected 1 concept on read back: {read_back}")
    if read_back["concepts"][0].get("version") != updated_write["version"]:
        raise RuntimeError(f"Version mismatch on read back: {read_back}")
    if "expected_version" not in read_back["concepts"][0].get("body", ""):
        raise RuntimeError(f"Body mismatch on read back: {read_back}")

    searched = parse_tool_output("search", await by_name["search"].ainvoke({"query": "langgraph-smoke"}))
    hits = searched.get("hits", [])
    if not any(hit.get("id") == concept_id for hit in hits):
        raise RuntimeError(f"Expected {concept_id} in search hits: {searched}")

    print("smoke ok")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        print(f"smoke failed: {exc}", file=sys.stderr)
        sys.exit(1)
