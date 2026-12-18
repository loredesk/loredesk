from __future__ import annotations

import re

from crewai import Agent, Crew, Process, Task
from crewai.mcp import MCPServerHTTP

from config import load_config


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "summary"


def main() -> None:
    config = load_config()
    slug = slugify(config.topic)

    agent_kwargs: dict[str, object] = {}
    if config.model:
        agent_kwargs["llm"] = config.model

    researcher = Agent(
        role="Loredesk Knowledge Analyst",
        goal="Inspect the desk, review tasks, search concepts, and record a concise note.",
        backstory=(
            "You work directly with a Loredesk knowledge desk over MCP. "
            "You always start with orient, inspect inbox and task_list (claiming ready work "
            "via task_claim when appropriate), search and read existing concepts, and write "
            "clean notes with type 'note' (passing expected_version when updating)."
        ),
        mcps=[
            MCPServerHTTP(
                url=config.mcp_url,
                headers=config.headers,
                streamable=True,
            )
        ],
        **agent_kwargs,
    )

    task = Task(
        description=(
            f'1. Call orient to inspect desk sections and recent changes.\n'
            f'2. Call task_list to check open tasks.\n'
            f'3. Call search for "{config.topic}" and call read on the top hit(s) if any exist.\n'
            f'4. Call write to save a summary note at notes/{slug}-summary with type "note" '
            "(include expected_version if updating an existing concept)."
        ),
        expected_output=(
            f"A short summary confirming what was found for '{config.topic}' "
            f"and the concept id/version written at notes/{slug}-summary."
        ),
        agent=researcher,
    )

    crew = Crew(
        agents=[researcher],
        tasks=[task],
        process=Process.sequential,
    )
    result = crew.kickoff()
    print(result)


if __name__ == "__main__":
    main()
