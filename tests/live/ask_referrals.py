"""Ask the community-awareness plan's questions and check who each answer refers to.

Run from the repository root:
`uv run --no-sync python tests/live/ask_referrals.py [--answers] [--jobs N] [ID ...]`.
With no ids every question is asked; `--answers` prints each answer. Each assistant is
built as `/ask` builds it for the demo site, on its community's default model, reached
through the key that `get_settings()` loads from `.env`.

A question with an `expect` passes when the answer holds that assistant's link. A question
without one passes when the answer holds no other assistant's link; a REVIEW line shows
where such an answer names another assistant without linking it. The check reads links
only: whether the answer itself is right, and names no invented dataset, needs a reader.

`--tier quick` builds a routed quick turn that declares `execute_code`, as the chat stream
does, and reports HANDOVER when the model calls `start_analysis` instead of answering.

Exit status: 0 when the gate of plan.md passes, 1 when it is missed, 2 when it is not
decided (a request failed, or this was not a plain run of all the gate's questions).
"""

import argparse
import asyncio
import re
import sys
import warnings
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from src.agents.model_routing import routing_applies, wants_analysis
from src.api.routers.community import _build_answer_with_citations, create_community_assistant
from src.assistants import discover_assistants, registry
from src.assistants.community import referral_link
from src.assistants.registry import AssistantInfo
from src.core.config.community import EXECUTE_CODE_TOOL_NAME, START_ANALYSIS_TOOL_NAME

PLAN_DIR = Path(__file__).resolve().parents[2] / ".context/plans/community-awareness"
GATE_QUESTIONS = PLAN_DIR / "questions.yaml"
ORIGIN = "https://demo.osc.earth"

# The A1 gate in plan.md: 12 of the 14 outside questions, 5 of the 6 own questions.
MIN_OUTSIDE = 12
MIN_OWN = 5


@dataclass
class Outcome:
    """What one question produced."""

    status: str
    answer: str = ""
    found: list[str] = field(default_factory=list)
    review: list[str] = field(default_factory=list)


def _others(asked: str) -> list[AssistantInfo]:
    return [info for info in registry.list_available() if info.id != asked]


def _has_link(text: str, link: str) -> bool:
    """Whether the text holds the link, with or without its last slash, not a page below it."""
    return re.search(re.escape(link.rstrip("/")) + r"/?(?![\w/-])", text) is not None


def referred_to(answer: str, asked: str) -> list[str]:
    """The ids of the other available assistants whose link is in the answer."""
    return [
        info.id
        for info in _others(asked)
        if (link := referral_link(info)) and _has_link(answer, link[1])
    ]


def named_without_link(answer: str, asked: str) -> list[str]:
    """The answer's lines that name another assistant whose link the answer does not hold.

    A line counts when the assistant's name is within three words of "assistant", or when
    it holds the link without its scheme.
    """
    linked = referred_to(answer, asked)
    lines = []
    for info in _others(asked):
        if info.id in linked:
            continue
        short_name = info.name.split(" (")[0].removesuffix(" Assistant")
        name = rf"\b(?:{re.escape(short_name)}|{re.escape(info.id)})\b"
        gap = r"\W+(?:\w+\W+){0,3}?"
        near = re.compile(rf"{name}{gap}assistants?\b|\bassistants?{gap}{name}", re.IGNORECASE)
        link = referral_link(info)
        bare = link[1].split("://", 1)[1] if link else None
        for line in answer.splitlines():
            if near.search(line) or (bare and _has_link(line, bare)):
                lines.append(f"{info.id}: {line.strip()}")
    return lines


async def ask(question: dict, tier: str | None) -> Outcome:
    asked, expect = question["ask"], question["expect"]
    # Building fetches the preloaded documents and lists MCP tools, both blocking.
    built = await asyncio.to_thread(
        create_community_assistant,
        asked,
        origin=ORIGIN,
        trace=False,
        tier=tier,
        declared_client_tools={EXECUTE_CODE_TOOL_NAME} if tier else None,
    )
    result = await built.assistant.ainvoke(question["q"])
    pending = result.get("pending_client_call")
    if pending and pending.get("tool") == START_ANALYSIS_TOOL_NAME:
        return Outcome("HANDOVER (called start_analysis)")
    answer, _citations = _build_answer_with_citations(result["messages"][-1].content)
    if not answer.strip():
        return Outcome("ERROR empty answer")
    found = referred_to(answer, asked)
    passed = expect in found if expect else not found
    review = [] if expect else named_without_link(answer, asked)
    return Outcome("PASS" if passed else "MISS", answer, found, review)


async def run(questions: list[dict], tier: str | None, jobs: int, answers: bool) -> list[Outcome]:
    """Ask the questions, at most ``jobs`` at a time, and print them in their own order."""
    slots = asyncio.Semaphore(jobs)

    async def one(question: dict) -> Outcome:
        async with slots:
            try:
                return await ask(question, tier)
            except Exception as e:  # one failed request must not lose the other answers
                return Outcome(f"ERROR {type(e).__name__}: {e}")

    outcomes = []
    for q, task in [(q, asyncio.create_task(one(q))) for q in questions]:
        outcome = await task
        outcomes.append(outcome)
        print(
            f"{q['id']} {q['ask']} -> expected {q['expect'] or 'no referral'}, "
            f"found {', '.join(outcome.found) or 'none'}: {outcome.status}",
            flush=True,
        )
        for line in outcome.review:
            print(f"  REVIEW {line}", flush=True)
        if answers and outcome.answer:
            print(f"{outcome.answer}\n----", flush=True)
    return outcomes


def report(questions: list[dict], outcomes: list[Outcome], is_gate: bool) -> int:
    """Print the counts and return the exit status."""
    outside = [o.status for q, o in zip(questions, outcomes, strict=True) if q["expect"]]
    own = [o.status for q, o in zip(questions, outcomes, strict=True) if not q["expect"]]
    print(f"Outside questions with the expected link: {outside.count('PASS')} of {len(outside)}")
    print(f"Own questions without a referral: {own.count('PASS')} of {len(own)}")
    errored = sum(o.status.startswith("ERROR") for o in outcomes)
    if errored:
        print(f"{errored} errored, gate not decided")
        return 2
    if not is_gate:
        print("Not a plain run of all the gate's questions, gate not decided")
        return 2
    passed = outside.count("PASS") >= MIN_OUTSIDE and own.count("PASS") >= MIN_OWN
    print(f"Gate {'passed' if passed else 'missed'}")
    return 0 if passed else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("ids", nargs="*", help="question ids to ask (default: all)")
    parser.add_argument("--answers", action="store_true", help="print each answer")
    parser.add_argument("--jobs", type=int, default=5, help="questions asked at a time")
    parser.add_argument("--tier", choices=["quick"], help="build a routed quick turn")
    parser.add_argument("--questions", type=Path, default=GATE_QUESTIONS, help="question file")
    args = parser.parse_args()
    if args.jobs < 1:
        parser.error("--jobs must be at least 1")

    warnings.filterwarnings("ignore")
    discover_assistants()
    questions = yaml.safe_load(args.questions.read_text())
    unknown = set(args.ids) - {q["id"] for q in questions}
    if unknown:
        parser.error(f"unknown question ids: {', '.join(sorted(unknown))}")
    is_gate = args.questions.resolve() == GATE_QUESTIONS and not args.ids and not args.tier
    if args.ids:
        questions = [q for q in questions if q["id"] in args.ids]
    if args.tier:
        for q in questions:
            config = registry.get_community_config(q["ask"])
            if not routing_applies(config, {EXECUTE_CODE_TOOL_NAME}, None):
                parser.error(f"{q['id']}: {q['ask']} does not route turns, so it has no quick tier")
            if wants_analysis(q["q"]):
                print(f"{q['id']}: note, the chat's keyword check sends this to the analysis model")

    outcomes = asyncio.run(run(questions, args.tier, args.jobs, args.answers))
    return report(questions, outcomes, is_gate)


if __name__ == "__main__":
    sys.exit(main())
