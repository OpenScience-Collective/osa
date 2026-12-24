"""Ask the 20 questions of the community-awareness plan and check who each answer refers to.

Run from the repository root:
`uv run --no-sync python tests/live/ask_referrals.py [--answers] [ID ...]`.
With no ids every question is asked, one after the other; `--answers` prints each answer.
Each assistant is built as `/ask` builds it for the demo site, on its community's default
model, reached through the key that `get_settings()` loads from `.env`.

A question with an `expect` passes when the answer holds that assistant's link. A question
without one passes when the answer holds no other assistant's link. The check reads links
only: whether the answer itself is right, and names no invented dataset, needs a reader.
"""

import argparse
import asyncio
import re
import warnings
from pathlib import Path

import yaml

from src.api.routers.community import _build_answer_with_citations, create_community_assistant
from src.assistants import discover_assistants, registry
from src.assistants.community import referral_link

QUESTIONS = (
    Path(__file__).resolve().parents[2] / ".context/plans/community-awareness/questions.yaml"
)
ORIGIN = "https://demo.osc.earth"


def referred_to(answer: str, asked: str) -> list[str]:
    """The ids of the other available assistants whose link is in the answer."""
    found = []
    for info in registry.list_available():
        link = referral_link(info)
        if info.id == asked or link is None:
            continue
        # The link itself, with or without its last slash, not a page below it.
        if re.search(re.escape(link[1].rstrip("/")) + r"/?(?![\w/-])", answer):
            found.append(info.id)
    return found


async def ask(community_id: str, question: str) -> str:
    built = create_community_assistant(community_id, origin=ORIGIN, trace=False)
    result = await built.assistant.ainvoke(question)
    answer, _citations = _build_answer_with_citations(result["messages"][-1].content)
    return answer


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("ids", nargs="*", help="question ids to ask (default: all)")
    parser.add_argument("--answers", action="store_true", help="print each answer")
    args = parser.parse_args()

    warnings.filterwarnings("ignore")
    discover_assistants()
    questions = yaml.safe_load(QUESTIONS.read_text())
    unknown = set(args.ids) - {q["id"] for q in questions}
    if unknown:
        parser.error(f"unknown question ids: {', '.join(sorted(unknown))}")

    outside: list[bool] = []
    own: list[bool] = []
    for q in questions:
        if args.ids and q["id"] not in args.ids:
            continue
        expect = q["expect"]
        try:
            answer = asyncio.run(ask(q["ask"], q["q"]))
        except Exception as e:  # one failed request must not lose the other answers
            answer, found, passed = "", [], False
            status = f"ERROR {type(e).__name__}: {e}"
        else:
            found = referred_to(answer, q["ask"])
            passed = bool(answer.strip()) and (expect in found if expect else not found)
            status = "PASS" if passed else "MISS"
        (outside if expect else own).append(passed)
        print(
            f"{q['id']} {q['ask']} -> expected {expect or 'no referral'}, "
            f"found {', '.join(found) or 'none'}: {status}",
            flush=True,
        )
        if args.answers:
            print(f"{answer}\n----", flush=True)

    print(f"Outside questions with the expected link: {sum(outside)} of {len(outside)}")
    print(f"Own questions without a referral: {sum(own)} of {len(own)}")


if __name__ == "__main__":
    main()
