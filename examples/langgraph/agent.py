from __future__ import annotations

import asyncio
import re

from langchain.agents import create_agent
from langchain_mcp_adapters.client import MultiServerMCPClient

from config import load_config

SYSTEM_PROMPT = "\n".join(
    [
        "You are a research agent connected to a Loredesk desk over Streamable HTTP MCP.",
        "Follow this workflow:",
        "1. Call orient first to inspect desk sections, recent changes, and open tasks.",
        "2. Check inbox or task_list (and call task_claim if a ready task is assigned to you).",
        "3. Call search to find relevant knowledge concepts, then call read on the top hit(s).",
        '4. Call write to save a summary concept under notes/<slug> with type "note".',
        "   Always include expected_version when updating an existing concept.",
    ]
)


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "summary"


async def main() -> None:
    config = load_config()
    client = MultiServerMCPClient(
        {
            "loredesk": {
                "transport": "http",
                "url": config.mcp_url,
                "headers": config.headers,
            }
        }
    )
    tools = await client.get_tools()
    agent = create_agent(config.model, tools, system_prompt=SYSTEM_PROMPT)

    slug = slugify(config.topic)
    prompt = (
        f'Call orient, check open tasks via task_list, search for "{config.topic}", '
        "read any matching concepts, and write a concise summary note at "
        f'notes/{slug}-summary with type "note".'
    )

    result = await agent.ainvoke({"messages": [{"role": "user", "content": prompt}]})
    messages = result.get("messages", [])
    if messages:
        last = messages[-1]
        content = getattr(last, "content", last)
        print(content)


if __name__ == "__main__":
    asyncio.run(main())
