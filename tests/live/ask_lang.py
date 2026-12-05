"""Ask the HED assistant for a LANG library schema example and print its tool calls.

Run from the repository root: `uv run --no-sync python tests/live/ask_lang.py [HAIKU|SONNET]`.
The model is reached through the Bedrock key that `get_settings()` loads from `.env`,
and suggest_hed_tags asks the hed-lsp daemon at HED_LSP_URL.
"""

import asyncio
import sys
import warnings

from langchain_core.messages import ToolMessage

from src.assistants import discover_assistants, registry
from src.core.services import anthropic_models
from src.core.services.anthropic_llm import create_anthropic_llm

QUESTION = (
    "Can you give me an example annotation using the HED LANG library schema? "
    "For example, a word presented on screen in a reading experiment."
)


def main() -> None:
    warnings.filterwarnings("ignore")
    discover_assistants()
    model = getattr(anthropic_models, sys.argv[1] if len(sys.argv) > 1 else "SONNET")
    llm = create_anthropic_llm(model=model, max_tokens=4000)
    assistant = registry.create_assistant("hed", model=llm, preload_docs=True)
    result = asyncio.run(assistant.ainvoke(QUESTION))
    for call in result.get("tool_calls", []):
        print("TOOL", call.get("name"), str(call.get("args"))[:300])
    for message in result["messages"]:
        if isinstance(message, ToolMessage):
            print("RESULT", message.name, str(message.content)[:300])
    print("----")
    print(result["messages"][-1].content)


if __name__ == "__main__":
    main()
