from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class LoredeskConfig:
    base_url: str
    mcp_url: str
    headers: dict[str, str]
    actor: str
    model: str
    topic: str


def load_config() -> LoredeskConfig:
    base_url = (os.environ.get("LOREDESK_URL", "").strip() or "http://127.0.0.1:4747").rstrip("/")
    token = os.environ.get("LOREDESK_TOKEN", "").strip()
    actor = os.environ.get("LOREDESK_ACTOR", "").strip() or "agent:langgraph"
    headers = (
        {"Authorization": f"Bearer {token}"}
        if token
        else {"X-Loredesk-Actor": actor}
    )
    model = os.environ.get("LOREDESK_MODEL", "").strip() or "openai:gpt-5"
    topic = os.environ.get("LOREDESK_TOPIC", "").strip() or "pricing"

    return LoredeskConfig(
        base_url=base_url,
        mcp_url=f"{base_url}/mcp",
        headers=headers,
        actor=actor,
        model=model,
        topic=topic,
    )
