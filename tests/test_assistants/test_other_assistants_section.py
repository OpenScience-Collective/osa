"""The "Other OSA assistants" section: every prompt lists the other communities.

Everything is read from the registry, so adding a community needs no change here.
"""

from unittest.mock import MagicMock

import pytest

from src.assistants import discover_assistants, registry
from src.core.config.community import MAX_REFERRAL, CommunityConfig, LinksConfig

HEADING = "## Other OSA assistants"

# Read once, at collection, since the parametrized tests need the ids by then.
registry._assistants.clear()
discover_assistants()
SHIPPED = dict(registry._assistants)
COMMUNITY_IDS = [info.id for info in registry.list_available()]


@pytest.fixture(autouse=True)
def shipped_registry():
    """Start each test from the shipped communities, and put them back after it."""
    registry._assistants.clear()
    registry._assistants.update(SHIPPED)
    yield
    registry._assistants.clear()
    registry._assistants.update(SHIPPED)


def _prompt(community_id: str) -> str:
    assistant = registry.create_assistant(community_id, model=MagicMock(), preload_docs=False)
    return assistant.get_system_prompt()


def _listed(prompt: str) -> list[str]:
    """The section's list lines, in order."""
    assert prompt.count(HEADING) == 1
    section = prompt.split(HEADING, 1)[1]
    lines = section.split("\n\n")[2].splitlines()
    assert all(line.startswith("- **") for line in lines)
    return lines


def _register(community_id: str, **extra) -> CommunityConfig:
    config = CommunityConfig(
        id=community_id,
        name=f"Name of {community_id}",
        **{"description": f"Description of {community_id}", **extra},
    )
    registry.register_from_config(config)
    return config


@pytest.mark.parametrize("community_id", COMMUNITY_IDS)
def test_prompt_lists_every_other_community_and_not_itself(community_id):
    """One line per other available community, in registry order, with its text and link."""
    others = [info for info in registry.list_available() if info.id != community_id]
    lines = _listed(_prompt(community_id))

    assert len(lines) == len(others)
    for line, info in zip(lines, others, strict=True):
        config = info.community_config
        assert line.startswith(f"- **{info.name}**: ")
        assert (config.referral or info.description) in line
        link = config.links and (config.links.demo or config.links.homepage)
        if link:
            assert line.endswith(f"({link})")
        else:
            assert "](" not in line


@pytest.mark.parametrize("community_id", COMMUNITY_IDS)
def test_community_has_a_non_empty_line_in_every_other_prompt(community_id):
    prefix = f"- **{registry.get(community_id).name}**: "

    for other in COMMUNITY_IDS:
        if other == community_id:
            continue
        (line,) = [x for x in _listed(_prompt(other)) if x.startswith(prefix)]
        text = line.removeprefix(prefix).split("[", 1)[0]
        assert text.strip(), f"{other} lists {community_id} with no text"


@pytest.mark.parametrize("community_id", COMMUNITY_IDS)
def test_the_rule_says_no_calling_and_no_inventing(community_id):
    section = _prompt(community_id).split(HEADING, 1)[1]

    for phrase in (
        "cannot call",
        "do not answer from memory",
        "Never name a dataset",
        "never invent",
    ):
        assert phrase in section


def test_nwb_declines_unless_another_assistant_covers_the_question():
    before_section = " ".join(_prompt("nwb").split(HEADING, 1)[0].split())

    assert "politely decline" in before_section
    assert "unless another OSA assistant" in before_section
    # The section says whether to ask that assistant or to refer the reader to it.
    assert "then follow the rules of the section that lists it" in before_section


def test_a_new_community_appears_in_every_other_prompt():
    _register("brand-new", referral="Everything about brand new things.")

    for community_id in COMMUNITY_IDS:
        assert any(
            "Everything about brand new things." in x for x in _listed(_prompt(community_id))
        )
    assert "Everything about brand new things." not in _prompt("brand-new")


def test_without_a_referral_the_description_is_used_on_one_line():
    _register("no-referral", description="First line\nsecond line")

    assert "- **Name of no-referral**: First line second line" in _listed(_prompt(COMMUNITY_IDS[0]))


def test_a_long_description_is_cut_between_words_to_the_referral_limit():
    description = "word " * MAX_REFERRAL
    _register("long-description", description=description)
    _register("one-long-word", description="x" * (MAX_REFERRAL + 1))
    lines = _listed(_prompt(COMMUNITY_IDS[0]))

    (cut,) = [x.split(": ", 1)[1] for x in lines if "Name of long-description" in x]
    assert MAX_REFERRAL - len("word ") <= len(cut) <= MAX_REFERRAL
    assert set(cut.split(" ")) == {"word"}
    assert f"- **Name of one-long-word**: {'x' * MAX_REFERRAL}" in lines


@pytest.mark.parametrize("status", ["beta", "coming_soon"])
def test_a_community_that_is_not_available_is_left_out(status):
    _register("not-yet", status=status)

    assert "Name of not-yet" not in _prompt(COMMUNITY_IDS[0])


def test_the_assistant_page_wins_over_the_homepage_and_a_homepage_is_not_called_one():
    demo, homepage = "https://assistant.example.org/x", "https://project.example.org/y"
    _register("with-both", links=LinksConfig(demo=demo, homepage=homepage))
    _register("with-homepage", links=LinksConfig(homepage=homepage))
    _register("with-docs-only", links=LinksConfig(documentation="https://docs.example.org/z"))
    lines = {
        line.split("**")[1].removeprefix("Name of "): line
        for line in _listed(_prompt(COMMUNITY_IDS[0]))
    }

    assert lines["with-both"].endswith(f"[Assistant page]({demo})")
    assert lines["with-homepage"].endswith(f"[Project website]({homepage})")
    assert lines["with-docs-only"] == "- **Name of with-docs-only**: Description of with-docs-only"


def test_no_section_when_no_other_community_is_registered():
    registry._assistants.clear()
    _register("alone")

    assert HEADING not in _prompt("alone")
