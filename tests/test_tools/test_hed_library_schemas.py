"""Library schema support in the HED assistant (LANG, SCORE, SLAM, MOUSE).

The validation tests call the real hedtools.org API, so they carry the network marker.
The others read the shipped HED config and need no network.
"""

import httpx
import pytest

from src.assistants import discover_assistants, registry
from src.assistants.hed.tools import get_hed_schema_versions, validate_hed_string


def _hed_config():
    if "hed" not in registry:
        discover_assistants()
    info = registry.get("hed")
    assert info is not None and info.community_config is not None
    return info.community_config


def _library_docs():
    return [d for d in _hed_config().documentation if d.category == "library"]


def _newest(versions: list[str], library: str) -> str:
    """The newest released version of a library, as hedtools.org lists it (e.g. lang_1.2.0)."""
    matches = [v for v in versions if v.startswith(f"{library}_")]
    assert matches, f"hedtools.org lists no {library} version"
    return max(matches, key=lambda v: tuple(int(p) for p in v.split("_", 1)[1].split(".")))


class TestLibraryConfig:
    def test_every_library_has_a_readme_doc(self) -> None:
        names = {d.source_url.rsplit("/", 2)[-2] for d in _library_docs()}
        assert {"lang", "score", "slam", "mouse"} <= names
        for doc in _library_docs():
            assert doc.source_url.endswith("/README.md")
            assert not doc.preload, "library READMEs are fetched on demand"

    def test_prompt_explains_prefix_and_library_validation(self) -> None:
        prompt = _hed_config().system_prompt
        assert "## Library Schemas" in prompt
        assert "library_schemas=" in prompt
        assert "TAG_NAMESPACE_PREFIX_INVALID" in prompt


class TestMalformedLibrary:
    """Rejected before any request, so no network."""

    @pytest.mark.parametrize(
        "library",
        ["lang_1.2.0", "la:lang", "la:lang_1.2", "la: lang_1.2.0 extra", "8.5.0"],
    )
    def test_malformed_library_is_rejected_with_the_expected_form(self, library: str) -> None:
        result = validate_hed_string.invoke(
            {"hed_string": "la:Word", "schema_version": "8.5.0", "library_schemas": [library]}
        )
        assert result["valid"] is False
        assert "Malformed library schema" in result["errors"]
        assert "la:lang_1.2.0" in result["errors"]


@pytest.mark.network
class TestLibraryValidation:
    @pytest.fixture(scope="class")
    def lang(self) -> str:
        versions = get_hed_schema_versions.invoke({})["versions"]
        return f"la:{_newest(versions, 'lang')}"

    def test_prefixed_lang_tags_validate_with_the_library(self, lang: str) -> None:
        result = validate_hed_string.invoke(
            {
                "hed_string": "Sensory-event, (la:Word, la:Noun)",
                "schema_version": "8.5.0",
                "library_schemas": [lang],
            }
        )
        assert result == {
            "valid": True,
            "errors": "",
            "schema_version": result["schema_version"],
        }
        assert lang in result["schema_version"]

    def test_prefixed_tags_fail_without_the_library(self) -> None:
        result = validate_hed_string.invoke(
            {"hed_string": "Sensory-event, la:Word", "schema_version": "8.5.0"}
        )
        assert result["valid"] is False
        assert "TAG_NAMESPACE_PREFIX_INVALID" in result["errors"]

    def test_unknown_library_tag_is_invalid(self, lang: str) -> None:
        result = validate_hed_string.invoke(
            {
                "hed_string": "Sensory-event, la:Not-a-lang-term",
                "schema_version": "8.5.0",
                "library_schemas": [lang],
            }
        )
        assert result["valid"] is False
        assert "TAG_INVALID" in result["errors"]

    def test_partnered_library_alone_takes_unprefixed_tags(self, lang: str) -> None:
        result = validate_hed_string.invoke(
            {"hed_string": "Sensory-event, (Word, Noun)", "schema_version": lang.split(":", 1)[1]}
        )
        assert result["valid"] is True, result["errors"]

    def test_prerelease_slam_validates_with_its_prefix(self) -> None:
        valid = validate_hed_string.invoke(
            {
                "hed_string": "Sensory-event, sl:Nasion",
                "schema_version": "8.5.0",
                "library_schemas": ["sl:slam_1.0.0"],
            }
        )
        assert valid["valid"] is True, valid["errors"]
        invalid = validate_hed_string.invoke(
            {
                "hed_string": "Sensory-event, sl:Not-a-slam-term",
                "schema_version": "8.5.0",
                "library_schemas": ["sl:slam_1.0.0"],
            }
        )
        assert invalid["valid"] is False
        assert "TAG_INVALID" in invalid["errors"]
        alone = validate_hed_string.invoke(
            {"hed_string": "Sensory-event, Nasion", "schema_version": "slam_1.0.0"}
        )
        assert alone["valid"] is True, alone["errors"]

    def test_unknown_library_version_reports_the_server_reason(self) -> None:
        result = validate_hed_string.invoke(
            {
                "hed_string": "la:Word",
                "schema_version": "8.5.0",
                "library_schemas": ["la:lang_99.0.0"],
            }
        )
        assert result["valid"] is False
        assert "could not validate with schema" in result["errors"]
        assert "99.0.0" in result["errors"]
        assert "not found" in result["errors"]
        assert "Unknown validation error" not in result["errors"]

    def test_library_readmes_are_reachable(self) -> None:
        for doc in _library_docs():
            response = httpx.get(doc.source_url, timeout=20.0, follow_redirects=True)
            assert response.status_code == 200, doc.source_url
            assert "HED" in response.text, doc.source_url
