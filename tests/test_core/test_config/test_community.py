"""Tests for community configuration models.

Tests cover:
- Pydantic model validation
- YAML loading and parsing
- Config serialization
"""

import re
import typing
import warnings
from pathlib import Path
from tempfile import NamedTemporaryFile

import pytest
from pydantic import ValidationError

from src.api.tool_results import (
    MAX_IMAGE_EDGE_PX,
    MAX_IMAGES,
    MAX_STDERR_CHARS,
    MAX_STDOUT_CHARS,
)
from src.core.config.community import (
    DEFAULT_LAUNCHER_OPEN_SIZE,
    DEFAULT_LAUNCHER_SIZE,
    LAUNCHER_GEOMETRY_FIELDS,
    LAUNCHER_OFFSET_MAX,
    LAUNCHER_SIZE_MAX,
    LAUNCHER_SIZE_MIN,
    MAX_CONFIGURED_CLIENT_TOOLS,
    MAX_IMPORT_BEFORE_SEAL,
    MAX_PRELUDE_CHARS,
    MAX_REFERRAL,
    MODEL_INSTRUCTIONS_MAX_LENGTH,
    SEALED_IMPORT_ROOTS,
    BudgetConfig,
    CitationConfig,
    ClientToolConfig,
    CommunitiesConfig,
    CommunityConfig,
    DatasetSuggestedQuestion,
    DocSource,
    ExtensionsConfig,
    GitHubConfig,
    McpServer,
    NotebookConfig,
    PythonPlugin,
    PythonRuntimeConfig,
    RuntimeConfig,
    RuntimeLimits,
    WidgetConfig,
)
from src.core.config.notebook_lock import NOTEBOOK_SITE_PYODIDE_VERSION
from src.core.services.anthropic_models import (
    HAIKU,
    OPENROUTER_MODEL_IDS,
    OPENROUTER_ROUTING_VARIANTS,
    normalize_model,
)


class TestDocSource:
    """Tests for DocSource model."""

    def test_valid_doc_source(self) -> None:
        """Should create DocSource with valid inputs."""
        doc = DocSource(
            title="Example Docs",
            url="https://docs.example.com/",
            type="sphinx",
            source_repo="org/repo",
        )
        assert doc.title == "Example Docs"
        assert str(doc.url) == "https://docs.example.com/"
        assert doc.type == "sphinx"
        assert doc.source_repo == "org/repo"

    def test_doc_source_defaults(self) -> None:
        """Should use default values for optional fields."""
        doc = DocSource(title="Docs", url="https://docs.example.com/")
        assert doc.type == "html"
        assert doc.source_repo is None
        assert doc.description is None
        assert doc.preload is False
        assert doc.category == "general"

    def test_doc_source_preload_requires_source_url(self) -> None:
        """Should require source_url when preload is True."""
        with pytest.raises(ValidationError, match="preload=True but no source_url"):
            DocSource(
                title="Preloaded Docs",
                url="https://docs.example.com/",
                preload=True,
            )

        # Should pass with source_url
        doc = DocSource(
            title="Preloaded Docs",
            url="https://docs.example.com/",
            source_url="https://raw.example.com/content.md",
            preload=True,
        )
        assert doc.preload is True
        assert doc.source_url == "https://raw.example.com/content.md"

    def test_invalid_url_raises_error(self) -> None:
        """Should reject invalid URLs."""
        with pytest.raises(ValidationError):
            DocSource(title="Docs", url="not-a-url")

    def test_invalid_type_raises_error(self) -> None:
        """Should reject invalid documentation types."""
        with pytest.raises(ValidationError):
            DocSource(title="Docs", url="https://docs.example.com/", type="invalid")


class TestGitHubConfig:
    """Tests for GitHubConfig model."""

    def test_valid_github_config(self) -> None:
        """Should create GitHubConfig with valid inputs."""
        config = GitHubConfig(repos=["org/repo1", "org/repo2"])
        assert len(config.repos) == 2
        assert "org/repo1" in config.repos

    def test_empty_repos_default(self) -> None:
        """Should default to empty list."""
        config = GitHubConfig()
        assert config.repos == []

    def test_validates_repo_format(self) -> None:
        """Should validate repo format."""
        with pytest.raises(ValidationError, match="'org/repo' format"):
            GitHubConfig(repos=["invalid-repo-format"])

        with pytest.raises(ValidationError, match="'org/repo' format"):
            GitHubConfig(repos=["org/repo", "bad format"])

    def test_rejects_empty_repo_names(self) -> None:
        """Should reject empty repo names."""
        with pytest.raises(ValidationError, match="cannot be empty"):
            GitHubConfig(repos=[""])

        with pytest.raises(ValidationError, match="cannot be empty"):
            GitHubConfig(repos=["org/repo", "  "])

    def test_deduplicates_repos(self) -> None:
        """Should deduplicate repo names."""
        config = GitHubConfig(repos=["org/repo", "org/repo", "org/other"])
        assert len(config.repos) == 2
        assert "org/repo" in config.repos
        assert "org/other" in config.repos

    def test_accepts_valid_repo_patterns(self) -> None:
        """Should accept various valid repo patterns."""
        config = GitHubConfig(
            repos=[
                "org/repo",
                "my-org/my-repo",
                "org123/repo456",
                "org.name/repo.name",
                "org_name/repo_name",
            ]
        )
        assert len(config.repos) == 5


class TestCitationConfig:
    """Tests for CitationConfig model."""

    def test_valid_citation_config(self) -> None:
        """Should create CitationConfig with valid inputs."""
        config = CitationConfig(
            queries=["query 1", "query 2"],
            dois=["10.1234/example"],
        )
        assert len(config.queries) == 2
        assert len(config.dois) == 1

    def test_empty_defaults(self) -> None:
        """Should default to empty lists."""
        config = CitationConfig()
        assert config.queries == []
        assert config.dois == []

    def test_live_search_off_by_default(self) -> None:
        """Live search is opt-in: a community must enable it explicitly."""
        assert CitationConfig().live_search is False
        assert CitationConfig(live_search=True).live_search is True

    def test_validates_doi_format(self) -> None:
        """Should validate DOI format."""
        with pytest.raises(ValidationError, match="Invalid DOI format"):
            CitationConfig(dois=["invalid-doi"])

        with pytest.raises(ValidationError, match="Invalid DOI format"):
            CitationConfig(dois=["10.1234/valid", "bad-doi"])

    def test_normalizes_doi_prefixes(self) -> None:
        """Should strip common DOI URL prefixes."""
        config = CitationConfig(
            dois=[
                "10.1234/example",
                "https://doi.org/10.5678/test",
                "http://dx.doi.org/10.9012/paper",
                "doi.org/10.3456/article",
            ]
        )
        assert "10.1234/example" in config.dois
        assert "10.5678/test" in config.dois
        assert "10.9012/paper" in config.dois
        assert "10.3456/article" in config.dois
        # Should not contain prefixes
        for doi in config.dois:
            assert not doi.startswith("http")
            assert not doi.startswith("doi.org")

    def test_deduplicates_dois(self) -> None:
        """Should deduplicate DOIs."""
        config = CitationConfig(dois=["10.1234/example", "10.1234/example", "10.5678/other"])
        assert len(config.dois) == 2
        assert "10.1234/example" in config.dois
        assert "10.5678/other" in config.dois

    def test_paper_labels_default_empty(self) -> None:
        """paper_labels defaults to an empty dict."""
        assert CitationConfig().paper_labels == {}

    def test_paper_labels_keys_normalized(self) -> None:
        """DOI keys in paper_labels are normalized like dois so they match."""
        config = CitationConfig(
            dois=["10.1234/example"],
            paper_labels={
                "https://doi.org/10.1234/example": "Example (Author 2020)",
                "doi.org/10.9012/paper": "Paper (Author 2019)",
                "10.5678/other": "Other (Author 2021)",
            },
        )
        assert config.paper_labels["10.1234/example"] == "Example (Author 2020)"
        assert config.paper_labels["10.9012/paper"] == "Paper (Author 2019)"
        assert config.paper_labels["10.5678/other"] == "Other (Author 2021)"
        for key in config.paper_labels:
            assert not key.startswith("http")
            assert not key.startswith("doi.org")

    def test_paper_labels_rejects_invalid_doi_key(self) -> None:
        """A malformed DOI key fails loudly rather than silently dropping the label."""
        with pytest.raises(ValidationError, match="Invalid DOI key in paper_labels"):
            CitationConfig(paper_labels={"not-a-doi": "Label"})

    def test_paper_labels_dedup_last_wins(self) -> None:
        """Two keys that normalize to the same DOI collapse to one (last wins)."""
        config = CitationConfig(
            paper_labels={
                "https://doi.org/10.1234/x": "Label B",
                "10.1234/x": "Label B",
            }
        )
        assert config.paper_labels == {"10.1234/x": "Label B"}

    def test_aliases_default_empty(self) -> None:
        assert CitationConfig().aliases == {}

    def test_aliases_normalizes_primary_and_versions(self) -> None:
        config = CitationConfig(
            dois=["10.1234/primary"],
            aliases={
                "https://doi.org/10.1234/primary": [
                    "https://doi.org/10.1101/preprint",
                    "10.1101/preprint",  # duplicate after normalization
                ]
            },
        )
        assert config.aliases == {"10.1234/primary": ["10.1101/preprint"]}

    def test_aliases_rejects_invalid_doi(self) -> None:
        with pytest.raises(ValidationError, match="Invalid DOI in aliases"):
            CitationConfig(dois=["10.1234/primary"], aliases={"10.1234/primary": ["not-a-doi"]})

    def test_aliases_rejects_empty_version(self) -> None:
        with pytest.raises(ValidationError, match="Empty alias version DOI"):
            CitationConfig(dois=["10.1234/primary"], aliases={"10.1234/primary": [""]})

    def test_aliases_primary_must_be_in_dois(self) -> None:
        with pytest.raises(ValidationError, match="not present in dois"):
            CitationConfig(dois=["10.1234/a"], aliases={"10.1234/b": ["10.1101/x"]})

    def test_deduplicates_queries(self) -> None:
        """Should deduplicate queries."""
        config = CitationConfig(queries=["query 1", "query 1", "query 2"])
        assert len(config.queries) == 2
        assert "query 1" in config.queries
        assert "query 2" in config.queries

    def test_removes_empty_queries(self) -> None:
        """Should remove empty queries."""
        config = CitationConfig(queries=["query 1", "", "  ", "query 2"])
        assert len(config.queries) == 2
        assert "query 1" in config.queries
        assert "query 2" in config.queries

    def test_skips_empty_dois(self) -> None:
        """Should skip empty DOI strings."""
        config = CitationConfig(dois=["10.1234/example", "", "  "])
        assert len(config.dois) == 1
        assert config.dois[0] == "10.1234/example"


class TestPythonPlugin:
    """Tests for PythonPlugin model."""

    def test_valid_plugin(self) -> None:
        """Should create PythonPlugin with valid inputs."""
        plugin = PythonPlugin(
            module="src.tools.custom",
            tools=["tool1", "tool2"],
        )
        assert plugin.module == "src.tools.custom"
        assert plugin.tools == ["tool1", "tool2"]

    def test_plugin_without_tools(self) -> None:
        """Should allow None for tools (import all)."""
        plugin = PythonPlugin(module="src.tools.custom")
        assert plugin.tools is None


class TestMcpServer:
    """Tests for McpServer model."""

    def test_valid_local_server(self) -> None:
        """Should create McpServer with command (local)."""
        server = McpServer(name="test-server", command=["uvx", "test-mcp"])
        assert server.name == "test-server"
        assert server.command == ["uvx", "test-mcp"]
        assert server.url is None

    def test_valid_remote_server(self) -> None:
        """Should create McpServer with URL (remote)."""
        server = McpServer(name="test-server", url="https://example.com/mcp")
        assert server.name == "test-server"
        assert server.url is not None
        assert server.command is None

    def test_requires_command_or_url(self) -> None:
        """Should require either command or url."""
        with pytest.raises(ValidationError, match="either 'command'.*or 'url'"):
            McpServer(name="test-server")

    def test_rejects_both_command_and_url(self) -> None:
        """Should reject both command and url."""
        with pytest.raises(ValidationError, match="cannot have both"):
            McpServer(
                name="test-server",
                command=["uvx", "test"],
                url="https://example.com/mcp",
            )

    def test_rejects_empty_command(self) -> None:
        """Should reject empty command list."""
        with pytest.raises(ValidationError, match="cannot be empty"):
            McpServer(name="test-server", command=[])

    def test_rejects_empty_command_parts(self) -> None:
        """Should reject empty strings in command."""
        with pytest.raises(ValidationError, match="cannot be empty strings"):
            McpServer(name="test-server", command=["uvx", ""])

        with pytest.raises(ValidationError, match="cannot be empty strings"):
            McpServer(name="test-server", command=["", "test"])


class TestExtensionsConfig:
    """Tests for ExtensionsConfig model."""

    def test_valid_extensions(self) -> None:
        """Should create ExtensionsConfig with valid inputs."""
        config = ExtensionsConfig(
            python_plugins=[
                PythonPlugin(module="src.tools.custom"),
            ]
        )
        assert len(config.python_plugins) == 1

    def test_empty_defaults(self) -> None:
        """Should default to empty lists."""
        config = ExtensionsConfig()
        assert config.python_plugins == []
        assert config.mcp_servers == []

    def test_rejects_duplicate_plugin_modules(self) -> None:
        """Should reject duplicate plugin modules."""
        with pytest.raises(ValidationError, match="Duplicate plugin modules"):
            ExtensionsConfig(
                python_plugins=[
                    PythonPlugin(module="src.tools.custom"),
                    PythonPlugin(module="src.tools.custom"),
                ]
            )

    def test_rejects_duplicate_server_names(self) -> None:
        """Should reject duplicate MCP server names."""
        with pytest.raises(ValidationError, match="Duplicate MCP server names"):
            ExtensionsConfig(
                mcp_servers=[
                    McpServer(name="server1", command=["uvx", "test"]),
                    McpServer(name="server1", url="https://example.com/mcp"),
                ]
            )

    def test_allows_unique_extensions(self) -> None:
        """Should allow unique plugins and servers."""
        config = ExtensionsConfig(
            python_plugins=[
                PythonPlugin(module="src.tools.one"),
                PythonPlugin(module="src.tools.two"),
            ],
            mcp_servers=[
                McpServer(name="server1", command=["uvx", "test1"]),
                McpServer(name="server2", command=["uvx", "test2"]),
            ],
        )
        assert len(config.python_plugins) == 2
        assert len(config.mcp_servers) == 2


class TestBudgetConfig:
    """Tests for BudgetConfig model."""

    def test_valid_budget_config(self) -> None:
        """Should create BudgetConfig with valid inputs."""
        config = BudgetConfig(
            daily_limit_usd=5.0,
            monthly_limit_usd=50.0,
            alert_threshold_pct=80.0,
        )
        assert config.daily_limit_usd == 5.0
        assert config.monthly_limit_usd == 50.0
        assert config.alert_threshold_pct == 80.0

    def test_default_alert_threshold(self) -> None:
        """Should default alert_threshold_pct to 80.0."""
        config = BudgetConfig(daily_limit_usd=5.0, monthly_limit_usd=50.0)
        assert config.alert_threshold_pct == 80.0

    def test_rejects_zero_daily_limit(self) -> None:
        """Should reject zero daily limit."""
        with pytest.raises(ValidationError):
            BudgetConfig(daily_limit_usd=0.0, monthly_limit_usd=50.0)

    def test_rejects_negative_daily_limit(self) -> None:
        """Should reject negative daily limit."""
        with pytest.raises(ValidationError):
            BudgetConfig(daily_limit_usd=-1.0, monthly_limit_usd=50.0)

    def test_rejects_zero_monthly_limit(self) -> None:
        """Should reject zero monthly limit."""
        with pytest.raises(ValidationError):
            BudgetConfig(daily_limit_usd=5.0, monthly_limit_usd=0.0)

    def test_rejects_negative_threshold(self) -> None:
        """Should reject negative alert threshold."""
        with pytest.raises(ValidationError):
            BudgetConfig(
                daily_limit_usd=5.0,
                monthly_limit_usd=50.0,
                alert_threshold_pct=-1.0,
            )

    def test_rejects_threshold_over_100(self) -> None:
        """Should reject alert threshold over 100."""
        with pytest.raises(ValidationError):
            BudgetConfig(
                daily_limit_usd=5.0,
                monthly_limit_usd=50.0,
                alert_threshold_pct=101.0,
            )

    def test_rejects_extra_fields(self) -> None:
        """Should reject extra fields (strict schema)."""
        with pytest.raises(ValidationError):
            BudgetConfig(
                daily_limit_usd=5.0,
                monthly_limit_usd=50.0,
                unknown_field="value",  # type: ignore
            )

    def test_rejects_daily_exceeding_monthly(self) -> None:
        """Should reject daily limit greater than monthly limit."""
        with pytest.raises(ValidationError, match="cannot exceed"):
            BudgetConfig(daily_limit_usd=100.0, monthly_limit_usd=50.0)

    def test_accepts_equal_daily_and_monthly(self) -> None:
        """Should accept daily limit equal to monthly limit."""
        config = BudgetConfig(daily_limit_usd=50.0, monthly_limit_usd=50.0)
        assert config.daily_limit_usd == config.monthly_limit_usd


class TestWidgetConfig:
    """Tests for WidgetConfig model."""

    def test_defaults(self) -> None:
        """Should have all-None/empty defaults."""
        widget = WidgetConfig()
        assert widget.title is None
        assert widget.initial_message is None
        assert widget.placeholder is None
        assert widget.suggested_questions == []

    def test_full_config(self) -> None:
        """Should accept all fields."""
        widget = WidgetConfig(
            title="HED Assistant",
            initial_message="Hi! I'm the HED Assistant.",
            placeholder="Ask about HED...",
            suggested_questions=[
                "What is HED?",
                "How do I annotate events?",
            ],
        )
        assert widget.title == "HED Assistant"
        assert widget.initial_message == "Hi! I'm the HED Assistant."
        assert widget.placeholder == "Ask about HED..."
        assert len(widget.suggested_questions) == 2

    def test_rejects_extra_fields(self) -> None:
        """Should reject unknown fields (extra='forbid')."""
        with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
            WidgetConfig(title="Test", unknown_field="bad")

    def test_empty_questions_list(self) -> None:
        """Should accept an empty suggested_questions list."""
        widget = WidgetConfig(suggested_questions=[])
        assert widget.suggested_questions == []

    def test_empty_string_normalized_to_none(self) -> None:
        """Empty strings should be normalized to None."""
        widget = WidgetConfig(title="", placeholder="  ", initial_message="  \n  ")
        assert widget.title is None
        assert widget.placeholder is None
        assert widget.initial_message is None

    def test_strings_are_stripped(self) -> None:
        """Whitespace should be stripped from string fields."""
        widget = WidgetConfig(title="  HED Assistant  ", placeholder="  Ask... ")
        assert widget.title == "HED Assistant"
        assert widget.placeholder == "Ask..."

    def test_title_max_length(self) -> None:
        """Should enforce title max length."""
        with pytest.raises(ValidationError):
            WidgetConfig(title="x" * 101)

    def test_initial_message_max_length(self) -> None:
        """Should enforce initial_message max length."""
        with pytest.raises(ValidationError):
            WidgetConfig(initial_message="x" * 1001)

    def test_theme_color_valid(self) -> None:
        """Should accept valid hex color codes."""
        widget = WidgetConfig(theme_color="#008a79")
        assert widget.theme_color == "#008a79"

    def test_theme_color_rejects_invalid_format(self) -> None:
        """Should reject non-hex color values."""
        with pytest.raises(ValidationError):
            WidgetConfig(theme_color="red")
        with pytest.raises(ValidationError):
            WidgetConfig(theme_color="008a79")
        with pytest.raises(ValidationError):
            WidgetConfig(theme_color="#abc")

    def test_theme_color_defaults_to_none(self) -> None:
        """Should default to None when not specified."""
        widget = WidgetConfig()
        assert widget.theme_color is None

    def test_resolve_includes_theme_color_when_set(self) -> None:
        """resolve() should include theme_color when specified."""
        widget = WidgetConfig(theme_color="#008a79")
        result = widget.resolve("Test")
        assert result["theme_color"] == "#008a79"

    def test_resolve_excludes_theme_color_when_none(self) -> None:
        """resolve() should not include theme_color when None."""
        widget = WidgetConfig()
        result = widget.resolve("Test")
        assert "theme_color" not in result

    def test_user_bubble_color_valid(self) -> None:
        """Should accept a valid hex color for the reader's bubbles."""
        widget = WidgetConfig(user_bubble_color="#257a92")
        assert widget.user_bubble_color == "#257a92"

    def test_user_bubble_color_rejects_invalid_format(self) -> None:
        """Should reject the same non-hex values theme_color does."""
        for bad in ("teal", "257a92", "#abc", "#257a92;background:red"):
            with pytest.raises(ValidationError):
                WidgetConfig(user_bubble_color=bad)

    def test_theme_color_alone_sets_no_bubble_color(self) -> None:
        """A community that sets only theme_color keeps the platform bubbles: resolve()
        adds no user_bubble_color, so the widget never derives one from the theme."""
        result = WidgetConfig(theme_color="#008a79").resolve("Test")
        assert result["theme_color"] == "#008a79"
        assert "user_bubble_color" not in result

    def test_resolve_includes_user_bubble_color_when_set(self) -> None:
        """resolve() should include user_bubble_color when specified."""
        result = WidgetConfig(user_bubble_color="#257a92").resolve("Test")
        assert result["user_bubble_color"] == "#257a92"

    def test_theme_text_color_valid(self) -> None:
        """Should accept a valid hex color for text drawn on theme_color surfaces."""
        widget = WidgetConfig(theme_text_color="#04121f")
        assert widget.theme_text_color == "#04121f"

    def test_theme_text_color_rejects_invalid_format(self) -> None:
        """Should reject the same non-hex values theme_color does."""
        for bad in ("navy", "04121f", "#abc", "#04121f;background:red"):
            with pytest.raises(ValidationError):
                WidgetConfig(theme_text_color=bad)

    def test_theme_text_color_defaults_to_none(self) -> None:
        """Should default to None when not specified."""
        widget = WidgetConfig()
        assert widget.theme_text_color is None

    def test_theme_color_alone_sets_no_theme_text_color(self) -> None:
        """A community that sets only theme_color keeps the widget's white on-primary
        text: resolve() adds no theme_text_color, so the widget never derives one."""
        result = WidgetConfig(theme_color="#008a79").resolve("Test")
        assert result["theme_color"] == "#008a79"
        assert "theme_text_color" not in result

    def test_resolve_includes_theme_text_color_when_set(self) -> None:
        """resolve() should include theme_text_color when specified."""
        result = WidgetConfig(theme_text_color="#04121f").resolve("Test")
        assert result["theme_text_color"] == "#04121f"

    def test_accent_color_valid(self) -> None:
        """Should accept a valid hex color for theme_color used as a foreground."""
        widget = WidgetConfig(accent_color="#257a92")
        assert widget.accent_color == "#257a92"

    def test_accent_color_rejects_invalid_format(self) -> None:
        """Should reject the same non-hex values theme_color does."""
        for bad in ("teal", "257a92", "#abc", "#257a92;background:red"):
            with pytest.raises(ValidationError):
                WidgetConfig(accent_color=bad)

    def test_accent_color_defaults_to_none(self) -> None:
        """Should default to None when not specified."""
        widget = WidgetConfig()
        assert widget.accent_color is None

    def test_theme_color_alone_sets_no_accent_color(self) -> None:
        """A community that sets only theme_color keeps the widget's own default, which
        tracks theme_color directly in the stylesheet: resolve() adds no accent_color."""
        result = WidgetConfig(theme_color="#008a79").resolve("Test")
        assert result["theme_color"] == "#008a79"
        assert "accent_color" not in result

    def test_resolve_includes_accent_color_when_set(self) -> None:
        """resolve() should include accent_color when specified."""
        result = WidgetConfig(accent_color="#257a92").resolve("Test")
        assert result["accent_color"] == "#257a92"

    def test_user_bubble_text_color_valid(self) -> None:
        """Should accept a valid hex color for text in the reader's own bubbles."""
        widget = WidgetConfig(user_bubble_text_color="#04121f")
        assert widget.user_bubble_text_color == "#04121f"

    def test_user_bubble_text_color_rejects_invalid_format(self) -> None:
        """Should reject the same non-hex values user_bubble_color does."""
        for bad in ("navy", "04121f", "#abc", "#04121f;background:red"):
            with pytest.raises(ValidationError):
                WidgetConfig(user_bubble_text_color=bad)

    def test_user_bubble_text_color_defaults_to_none(self) -> None:
        """Should default to None when not specified."""
        widget = WidgetConfig()
        assert widget.user_bubble_text_color is None

    def test_user_bubble_color_alone_sets_no_text_color(self) -> None:
        """A community that sets only user_bubble_color keeps the widget's white
        bubble text: resolve() adds no user_bubble_text_color."""
        result = WidgetConfig(user_bubble_color="#5bbad5").resolve("Test")
        assert result["user_bubble_color"] == "#5bbad5"
        assert "user_bubble_text_color" not in result

    def test_resolve_includes_user_bubble_text_color_when_set(self) -> None:
        """resolve() should include user_bubble_text_color when specified."""
        result = WidgetConfig(user_bubble_text_color="#04121f").resolve("Test")
        assert result["user_bubble_text_color"] == "#04121f"

    def test_launcher_defaults_to_bubble(self) -> None:
        """Should default to 'bubble', today's single-icon launcher."""
        widget = WidgetConfig()
        assert widget.launcher == "bubble"

    def test_launcher_accepts_capsule(self) -> None:
        """Should accept the three-icon capsule launcher (#436)."""
        widget = WidgetConfig(launcher="capsule")
        assert widget.launcher == "capsule"

    def test_launcher_rejects_invalid_value(self) -> None:
        """Should reject any value other than 'bubble' or 'capsule'."""
        with pytest.raises(ValidationError):
            WidgetConfig(launcher="pill")

    def test_resolve_omits_launcher_when_bubble(self) -> None:
        """resolve() should omit launcher for the 'bubble' default, so a community that
        never sets it renders exactly as it did before this field existed."""
        result = WidgetConfig().resolve("Test")
        assert "launcher" not in result

    def test_resolve_includes_launcher_when_capsule(self) -> None:
        """resolve() should include launcher when it is 'capsule'."""
        result = WidgetConfig(launcher="capsule").resolve("Test")
        assert result["launcher"] == "capsule"

    def test_color_scheme_defaults_to_light_and_is_omitted(self) -> None:
        """A community that never sets color_scheme resolves exactly as before it existed."""
        widget = WidgetConfig()
        assert widget.color_scheme == "light"
        assert "color_scheme" not in widget.resolve("Test")

    def test_color_scheme_auto_is_included(self) -> None:
        result = WidgetConfig(color_scheme="auto").resolve("Test")
        assert result["color_scheme"] == "auto"

    def test_expand_defaults_to_popout_and_is_omitted(self) -> None:
        """A community that never sets expand keeps the pop-out button (#756)."""
        widget = WidgetConfig()
        assert widget.expand == "popout"
        assert "expand" not in widget.resolve("Test")

    @pytest.mark.parametrize("value", ["center", "none"])
    def test_expand_other_than_popout_is_included(self, value: str) -> None:
        assert WidgetConfig(expand=value).resolve("Test")["expand"] == value

    @pytest.mark.parametrize("value", ["window", "Center", "dialog", ""])
    def test_expand_outside_its_values_is_refused(self, value: str) -> None:
        with pytest.raises(ValidationError):
            WidgetConfig(expand=value)

    def test_the_widget_response_carries_expand_only_when_not_the_default(self) -> None:
        """The response model is its own guard: 'popout' is omitted rather than sent."""
        from src.api.routers.community import WidgetConfigResponse

        center = WidgetConfigResponse(**WidgetConfig(expand="center").resolve("T"))
        assert center.expand == "center"
        assert WidgetConfigResponse(**WidgetConfig().resolve("T")).expand is None
        with pytest.raises(ValidationError):
            WidgetConfigResponse(**{**WidgetConfig().resolve("T"), "expand": "popout"})

    @pytest.mark.parametrize("value", ["dark", "Auto", "system", ""])
    def test_color_scheme_rejects_anything_but_light_or_auto(self, value: str) -> None:
        """'dark' is refused on purpose: a forced-dark widget on a light page is a host
        page's choice (setColorScheme), not a community default."""
        with pytest.raises(ValidationError):
            WidgetConfig(color_scheme=value)

    @pytest.mark.parametrize("value", ["dark", "light", "system"])
    def test_the_widget_response_can_only_carry_auto(self, value: str) -> None:
        """The response model is its own guard, whichever code path builds it: 'light'
        is omitted rather than sent, and 'dark' is never a community's to send."""
        from src.api.routers.community import WidgetConfigResponse

        # Built from resolve(), the way the config route builds it.
        auto = WidgetConfigResponse(**WidgetConfig(color_scheme="auto").resolve("T"))
        assert auto.color_scheme == "auto"
        light = WidgetConfig().resolve("T")
        assert WidgetConfigResponse(**light).color_scheme is None
        with pytest.raises(ValidationError):
            WidgetConfigResponse(**{**light, "color_scheme": value})

    def test_launcher_label_valid(self) -> None:
        """Should accept a short plain-text tooltip label."""
        widget = WidgetConfig(launcher_label="Explore NEMAR")
        assert widget.launcher_label == "Explore NEMAR"

    def test_launcher_label_strips_whitespace(self) -> None:
        """Should strip surrounding whitespace."""
        widget = WidgetConfig(launcher_label="  Explore NEMAR  ")
        assert widget.launcher_label == "Explore NEMAR"

    def test_launcher_label_empty_normalizes_to_none(self) -> None:
        """A whitespace-only label should normalize to None, like other text fields."""
        widget = WidgetConfig(launcher_label="   ")
        assert widget.launcher_label is None

    def test_launcher_label_rejects_markup(self) -> None:
        """Should reject values containing '<' or '>' as not plain text."""
        with pytest.raises(ValidationError):
            WidgetConfig(launcher_label="<b>Explore</b>")

    def test_launcher_label_max_length(self) -> None:
        """Should enforce the 40-character maximum."""
        with pytest.raises(ValidationError):
            WidgetConfig(launcher_label="x" * 41)
        widget = WidgetConfig(launcher_label="x" * 40)
        assert widget.launcher_label == "x" * 40

    def test_launcher_label_defaults_to_none(self) -> None:
        """Should default to None, keeping the widget's hardcoded tooltip text."""
        widget = WidgetConfig()
        assert widget.launcher_label is None

    def test_resolve_omits_launcher_label_when_unset(self) -> None:
        """resolve() should omit launcher_label when not specified."""
        result = WidgetConfig().resolve("Test")
        assert "launcher_label" not in result

    def test_resolve_includes_launcher_label_when_set(self) -> None:
        """resolve() should include launcher_label when specified."""
        result = WidgetConfig(launcher_label="Explore NEMAR").resolve("Test")
        assert result["launcher_label"] == "Explore NEMAR"

    def test_launcher_geometry_defaults_send_nothing(self) -> None:
        """A community that sets no launcher geometry sends none of it (#553), so its
        widget renders exactly as it did before the fields existed."""
        result = WidgetConfig().resolve("Test")
        assert not [key for key in result if key.startswith("launcher_")]

    def test_launcher_position_accepts_both_corners(self) -> None:
        """bottom-right is the default and is never sent; bottom-left is sent."""
        assert WidgetConfig().launcher_position == "bottom-right"
        assert "launcher_position" not in WidgetConfig(launcher_position="bottom-right").resolve(
            "Test"
        )
        left = WidgetConfig(launcher_position="bottom-left").resolve("Test")
        assert left["launcher_position"] == "bottom-left"

    @pytest.mark.parametrize("value", ["top-right", "left", "bottom", ""])
    def test_launcher_position_rejects_other_values(self, value: str) -> None:
        """Only the two bottom corners exist: the panel opens upward from the launcher."""
        with pytest.raises(ValidationError):
            WidgetConfig(launcher_position=value)

    def test_launcher_geometry_is_sent_when_set(self) -> None:
        """Every numeric launcher field reaches the widget, under its own name."""
        values = {
            "launcher_size": 72,
            "launcher_open_size": 58,
            "launcher_offset_x": 16,
            "launcher_offset_y": 96,
            "launcher_mobile_offset_x": 8,
            "launcher_mobile_offset_y": 80,
        }
        result = WidgetConfig(**values).resolve("Test")
        assert {key: result[key] for key in values} == values

    def test_launcher_offset_zero_is_sent(self) -> None:
        """An offset of 0 is a choice (flush against the edge), not an unset field."""
        result = WidgetConfig(launcher_offset_x=0, launcher_mobile_offset_y=0).resolve("Test")
        assert result["launcher_offset_x"] == 0
        assert result["launcher_mobile_offset_y"] == 0

    @pytest.mark.parametrize("field", ["launcher_size", "launcher_open_size"])
    @pytest.mark.parametrize("size", [LAUNCHER_SIZE_MIN - 1, LAUNCHER_SIZE_MAX + 1, 0, -50])
    def test_launcher_size_out_of_range_is_refused(self, field: str, size: int) -> None:
        """A launcher smaller than the 44px touch-target floor, or absurdly large, fails
        at load rather than drawing a broken button."""
        with pytest.raises(ValidationError, match=field):
            WidgetConfig(**{field: size})

    @pytest.mark.parametrize("field", ["launcher_size", "launcher_open_size"])
    def test_launcher_size_range_edges_are_accepted(self, field: str) -> None:
        """Both ends of the range are valid."""
        for size in (LAUNCHER_SIZE_MIN, LAUNCHER_SIZE_MAX):
            kwargs = {field: size}
            if field == "launcher_open_size":
                kwargs["launcher_size"] = LAUNCHER_SIZE_MAX
            assert getattr(WidgetConfig(**kwargs), field) == size

    @pytest.mark.parametrize(
        "field",
        [
            "launcher_offset_x",
            "launcher_offset_y",
            "launcher_mobile_offset_x",
            "launcher_mobile_offset_y",
        ],
    )
    @pytest.mark.parametrize("offset", [-1, LAUNCHER_OFFSET_MAX + 1])
    def test_launcher_offset_out_of_range_is_refused(self, field: str, offset: int) -> None:
        """An offset is a distance from the edge: not negative, and not most of a screen."""
        with pytest.raises(ValidationError, match=field):
            WidgetConfig(**{field: offset})

    @pytest.mark.parametrize(
        "field",
        [
            "launcher_size",
            "launcher_open_size",
            "launcher_offset_x",
            "launcher_offset_y",
            "launcher_mobile_offset_x",
            "launcher_mobile_offset_y",
        ],
    )
    @pytest.mark.parametrize("value", [60.5, 60.0, "60", "large", True, False, [60]])
    def test_launcher_numbers_must_be_whole_numbers(self, field: str, value: object) -> None:
        """Only an integer is a pixel count: a float, a numeric string, and above all a
        boolean (a YAML `yes` or `off` loads as one, and would otherwise become a 1px or
        0px offset) are refused rather than quietly turned into a number."""
        with pytest.raises(ValidationError, match=field):
            WidgetConfig(**{field: value})

    @pytest.mark.parametrize("offset", [0, 1, LAUNCHER_OFFSET_MAX])
    def test_launcher_offset_range_edges_are_accepted(self, offset: int) -> None:
        """0 (flush against the edge) and the maximum are valid offsets."""
        widget = WidgetConfig(launcher_offset_x=offset, launcher_mobile_offset_y=offset)
        assert widget.launcher_offset_x == offset
        assert widget.launcher_mobile_offset_y == offset

    def test_launcher_defaults_cover_every_launcher_shape(self) -> None:
        """A launcher shape with no default size would raise a KeyError from inside the
        validator, so every shape the field accepts has one, and they cannot be edited."""
        shapes = set(typing.get_args(WidgetConfig.model_fields["launcher"].annotation))
        assert set(DEFAULT_LAUNCHER_SIZE) == shapes
        assert set(DEFAULT_LAUNCHER_OPEN_SIZE) == shapes
        for shape in shapes:
            assert (
                LAUNCHER_SIZE_MIN
                <= DEFAULT_LAUNCHER_OPEN_SIZE[shape]
                <= DEFAULT_LAUNCHER_SIZE[shape]
            )
        with pytest.raises(TypeError):
            DEFAULT_LAUNCHER_SIZE["bubble"] = 99  # type: ignore[index]

    def test_launcher_geometry_fields_are_the_models(self) -> None:
        """LAUNCHER_GEOMETRY_FIELDS is what resolve() sends and the response declares; it
        is a list kept by hand, so it is checked against the model's own fields (every
        launcher_* field but the shape and the label, which resolve() sends by their own
        rules)."""
        model_fields = {
            name
            for name in WidgetConfig.model_fields
            if name.startswith("launcher_") and name != "launcher_label"
        }
        assert model_fields == {"launcher_position", *LAUNCHER_GEOMETRY_FIELDS}

    def test_the_widget_response_carries_every_launcher_field(self) -> None:
        """WidgetConfigResponse ignores a field it does not declare, so a launcher field
        it lacked would vanish without an error. Every field resolve() can send round-trips
        through it, bottom-left and the phone offsets included, which no community sets
        today."""
        from src.api.routers.community import WidgetConfigResponse

        every = {
            "launcher_position": "bottom-left",
            "launcher_size": 72,
            "launcher_open_size": 58,
            "launcher_offset_x": 16,
            "launcher_offset_y": 96,
            "launcher_mobile_offset_x": 8,
            "launcher_mobile_offset_y": 80,
        }
        assert set(every) == {"launcher_position", *LAUNCHER_GEOMETRY_FIELDS}
        sent = WidgetConfig(**every).resolve("T")
        received = WidgetConfigResponse(**sent).model_dump()
        assert {key: received[key] for key in every} == every
        assert set(sent) <= set(WidgetConfigResponse.model_fields)

    def test_the_widget_response_refuses_the_default_position(self) -> None:
        """resolve() omits bottom-right, and the response is its own guard for a code path
        that ever sent it."""
        from src.api.routers.community import WidgetConfigResponse

        light = WidgetConfig().resolve("T")
        assert WidgetConfigResponse(**light).launcher_position is None
        with pytest.raises(ValidationError):
            WidgetConfigResponse(**{**light, "launcher_position": "bottom-right"})

    def test_launcher_open_size_cannot_exceed_the_closed_size(self) -> None:
        """The launcher shrinks when the panel opens; a larger open size is refused, and
        the message names both numbers."""
        with pytest.raises(
            ValidationError, match=r"launcher_open_size \(70\).*\(64, from launcher_size\)"
        ):
            WidgetConfig(launcher_size=64, launcher_open_size=70)
        assert WidgetConfig(launcher_size=64, launcher_open_size=64).launcher_open_size == 64

    @pytest.mark.parametrize(("launcher", "default_size"), [("bubble", 56), ("capsule", 58)])
    def test_launcher_open_size_alone_is_checked_against_the_default(
        self, launcher: str, default_size: int
    ) -> None:
        """With no launcher_size, the closed size is today's for that launcher shape."""
        assert DEFAULT_LAUNCHER_SIZE[launcher] == default_size
        ok = WidgetConfig(launcher=launcher, launcher_open_size=default_size)
        assert ok.launcher_open_size == default_size
        with pytest.raises(ValidationError, match=f"the {launcher} default"):
            WidgetConfig(launcher=launcher, launcher_open_size=default_size + 1)

    def test_launcher_geometry_rejects_unknown_neighbors(self) -> None:
        """A misspelled field fails at load (extra='forbid') instead of being ignored."""
        with pytest.raises(ValidationError):
            WidgetConfig(launcher_offset="20")

    def test_placeholder_max_length(self) -> None:
        """Should enforce placeholder max length."""
        with pytest.raises(ValidationError):
            WidgetConfig(placeholder="x" * 201)

    def test_suggested_questions_filters_empty(self) -> None:
        """Should filter out empty and whitespace-only questions."""
        widget = WidgetConfig(suggested_questions=["What is HED?", "", "  ", "How?"])
        assert widget.suggested_questions == ["What is HED?", "How?"]

    def test_suggested_questions_strips_whitespace(self) -> None:
        """Should strip whitespace from question entries."""
        widget = WidgetConfig(suggested_questions=["  What is HED?  "])
        assert widget.suggested_questions == ["What is HED?"]

    def test_suggested_questions_max_count(self) -> None:
        """Should reject more than 10 suggested questions."""
        with pytest.raises(ValidationError, match="Maximum is 10"):
            WidgetConfig(suggested_questions=[f"Question {i}" for i in range(11)])

    def test_is_frozen(self) -> None:
        """Should be immutable after construction."""
        widget = WidgetConfig(title="Test")
        with pytest.raises(ValidationError):
            widget.title = "Changed"

    def test_resolve_with_defaults(self) -> None:
        """resolve() should apply defaults from community name."""
        widget = WidgetConfig()
        result = widget.resolve("HED")
        assert result["title"] == "HED"
        assert result["placeholder"] == "Ask a question..."
        assert result["initial_message"] is None
        assert result["suggested_questions"] == []

    def test_resolve_with_values(self) -> None:
        """resolve() should use provided values over defaults."""
        widget = WidgetConfig(
            title="Custom Title",
            placeholder="Custom placeholder",
        )
        result = widget.resolve("HED")
        assert result["title"] == "Custom Title"
        assert result["placeholder"] == "Custom placeholder"


class TestDatasetSuggestedQuestions:
    """widget.dataset_suggested_questions (#477): templates for a dataset page."""

    def test_default_is_empty_and_resolve_omits_it(self) -> None:
        """A community that sets none sends nothing, so the widget keeps its general list."""
        widget = WidgetConfig()
        assert widget.dataset_suggested_questions == []
        assert "dataset_suggested_questions" not in widget.resolve("HED")

    def test_resolve_sends_each_template_with_needs_zarr(self) -> None:
        widget = WidgetConfig(
            dataset_suggested_questions=[
                {"text": "What is {dataset_id} about?"},
                {
                    "text": "Plot sub-{subject}'s {task} recording from {dataset_id}",
                    "needs_zarr": True,
                },
            ]
        )
        assert widget.resolve("NEMAR")["dataset_suggested_questions"] == [
            {"text": "What is {dataset_id} about?", "needs_zarr": False},
            {"text": "Plot sub-{subject}'s {task} recording from {dataset_id}", "needs_zarr": True},
        ]

    def test_text_is_stripped(self) -> None:
        question = DatasetSuggestedQuestion(text="  What is {dataset_id}?  ")
        assert question.text == "What is {dataset_id}?"

    @pytest.mark.parametrize(
        ("text", "match"),
        [
            ("", "must not be empty"),
            ("   ", "must not be empty"),
            ("What is in this dataset?", "must name its dataset"),
            ("Plot {subject} from {dataset_id}", None),
            ("Plot {session} from {dataset_id}", r"unknown blank\(s\) \{session\}"),
            ("Plot {Dataset_Id}", r"unknown blank\(s\) \{Dataset_Id\}"),
            ("Plot {} from {dataset_id}", r"unknown blank\(s\) \{\}"),
            ("Plot {dataset_id", "unmatched"),
            ("Plot dataset_id} from {dataset_id}", "unmatched"),
            ("Plot {{dataset_id}}", "unmatched"),
            ("<b>What</b> is {dataset_id}?", "plain text"),
            ("x" * 190 + " {dataset_id}", "at most 200 characters"),
        ],
    )
    def test_text_validation(self, text: str, match: str | None) -> None:
        """Only the three known blanks, {dataset_id} required, balanced braces, no markup."""
        if match is None:
            assert DatasetSuggestedQuestion(text=text).text == text
            return
        with pytest.raises(ValidationError, match=match):
            DatasetSuggestedQuestion(text=text)

    @pytest.mark.parametrize("bad", [42, None, True, ["a"], {"x": 1}])
    def test_non_string_text_is_a_validation_error(self, bad: object) -> None:
        """An unquoted YAML number, a null or a list where the text belongs fails as a
        config error naming the field, not as an AttributeError from the stripping."""
        with pytest.raises(ValidationError, match="text"):
            DatasetSuggestedQuestion(text=bad)

    def test_unknown_field_is_refused(self) -> None:
        """A misspelled needs_zarr must fail loudly, not silently show the question everywhere."""
        with pytest.raises(ValidationError, match="needs_zar"):
            DatasetSuggestedQuestion(text="What is {dataset_id}?", needs_zar=True)

    def test_at_most_ten(self) -> None:
        templates = [{"text": f"Question {i} about {{dataset_id}}"} for i in range(11)]
        with pytest.raises(ValidationError, match="Maximum is 10"):
            WidgetConfig(dataset_suggested_questions=templates)
        assert (
            len(
                WidgetConfig(dataset_suggested_questions=templates[:10]).dataset_suggested_questions
            )
            == 10
        )


class TestWidgetSearchPaths:
    """widget.search_paths (#656): where the reader is searching, not viewing a dataset."""

    def test_default_is_empty_and_not_resolved(self) -> None:
        widget = WidgetConfig()
        assert widget.search_paths == []
        assert "search_paths" not in widget.resolve("HED")

    def test_resolved_when_set(self) -> None:
        widget = WidgetConfig(search_paths=["/discover", "/find/datasets"])
        assert widget.resolve("NEMAR")["search_paths"] == ["/discover", "/find/datasets"]

    @pytest.mark.parametrize("bad", ["discover", "", "https://nemar.org/discover"])
    def test_needs_a_leading_slash(self, bad: str) -> None:
        with pytest.raises(ValidationError, match="must start with"):
            WidgetConfig(search_paths=[bad])

    @pytest.mark.parametrize("bad", ["/discover?q=1", "/discover#top", "/dis cover"])
    def test_no_query_fragment_or_whitespace(self, bad: str) -> None:
        with pytest.raises(ValidationError, match="query, a fragment or whitespace"):
            WidgetConfig(search_paths=[bad])

    def test_the_home_page_is_a_path(self) -> None:
        assert WidgetConfig(search_paths=["/"]).search_paths == ["/"]

    def test_at_most_200_characters(self) -> None:
        longest = "/" + "a" * 199
        assert WidgetConfig(search_paths=[longest]).search_paths == [longest]
        with pytest.raises(ValidationError, match="longer than 200"):
            WidgetConfig(search_paths=[longest + "a"])

    def test_at_most_five(self) -> None:
        paths = [f"/p{i}" for i in range(6)]
        with pytest.raises(ValidationError, match="Maximum is 5"):
            WidgetConfig(search_paths=paths)
        assert len(WidgetConfig(search_paths=paths[:5]).search_paths) == 5

    def test_a_bare_string_is_refused(self) -> None:
        with pytest.raises(ValidationError):
            WidgetConfig(search_paths="/discover")


class TestWidgetCenterStart:
    """widget.center_start (E6.1, #701): the center-stage start screen's copy."""

    CARD = {"title": "Describe", "text": "Summaries, methods and citations."}

    def test_default_is_unset_and_not_resolved(self) -> None:
        widget = WidgetConfig()
        assert widget.center_start is None
        assert "center_start" not in widget.resolve("HED")

    def test_resolved_when_set(self) -> None:
        widget = WidgetConfig(center_start={"capabilities": [self.CARD], "note": "A note."})
        assert widget.resolve("NEMAR")["center_start"] == {
            "capabilities": [self.CARD],
            "note": "A note.",
        }

    def test_a_note_alone_or_cards_alone_is_enough(self) -> None:
        note_only = WidgetConfig(center_start={"note": "Only a note."}).resolve("X")
        assert note_only["center_start"] == {"capabilities": [], "note": "Only a note."}
        cards_only = WidgetConfig(center_start={"capabilities": [self.CARD]}).resolve("X")
        assert "note" not in cards_only["center_start"]

    def test_at_most_three_cards(self) -> None:
        cards = [{"title": f"T{i}", "text": f"Text {i}."} for i in range(4)]
        three = WidgetConfig(center_start={"capabilities": cards[:3]})
        assert len(three.center_start.capabilities) == 3
        with pytest.raises(ValidationError, match="Maximum is 3"):
            WidgetConfig(center_start={"capabilities": cards})

    def test_lengths_are_bounded(self) -> None:
        title, text, note = 40, 160, 300
        card = {"title": "t" * title, "text": "x" * text}
        assert WidgetConfig(center_start={"capabilities": [card], "note": "n" * note})
        for bad in (
            {"capabilities": [{**card, "title": "t" * (title + 1)}]},
            {"capabilities": [{**card, "text": "x" * (text + 1)}]},
            {"note": "n" * (note + 1)},
        ):
            with pytest.raises(ValidationError, match="at most"):
                WidgetConfig(center_start=bad)

    @pytest.mark.parametrize("bad", ["", "   ", "<b>bold</b>"])
    def test_a_card_is_plain_text_and_not_empty(self, bad: str) -> None:
        for field in ("title", "text"):
            with pytest.raises(ValidationError):
                WidgetConfig(center_start={"capabilities": [{**self.CARD, field: bad}]})

    def test_a_note_refuses_markup_and_an_empty_note_is_none(self) -> None:
        with pytest.raises(ValidationError, match="plain text"):
            WidgetConfig(center_start={"note": "see <a href='x'>this</a>"})
        assert WidgetConfig(center_start={"note": "  "}).center_start.note is None

    def test_unknown_keys_are_refused(self) -> None:
        with pytest.raises(ValidationError):
            WidgetConfig(center_start={"cards": []})
        with pytest.raises(ValidationError):
            WidgetConfig(center_start={"capabilities": [{**self.CARD, "icon": "x"}]})


class TestWidgetAnalysisDocs:
    """widget.analysis_docs (E6.1, #701): the docs page the widget links to."""

    DOCS = {"title": "Analyze data in your browser", "url": "https://docs.nemar.org/web/x/"}

    def test_default_is_unset_and_not_resolved(self) -> None:
        widget = WidgetConfig()
        assert widget.analysis_docs is None
        assert "analysis_docs" not in widget.resolve("HED")

    def test_resolved_when_set(self) -> None:
        assert WidgetConfig(analysis_docs=self.DOCS).resolve("NEMAR")["analysis_docs"] == self.DOCS

    @pytest.mark.parametrize(
        "url",
        [
            "http://docs.nemar.org/x",
            "javascript:alert(1)",
            "data:text/html,hi",
            "//docs.nemar.org/x",
            "/web/analyze",
            "docs.nemar.org/x",
            "https://",
            "https://user:pass@docs.nemar.org/x",
            "https://docs.nemar.org/a b",
            "ftp://docs.nemar.org/x",
        ],
    )
    def test_only_an_https_url_with_a_host(self, url: str) -> None:
        with pytest.raises(ValidationError, match="analysis_docs url"):
            WidgetConfig(analysis_docs={**self.DOCS, "url": url})

    def test_lengths_are_bounded(self) -> None:
        long_url = "https://docs.nemar.org/" + "a" * (500 - len("https://docs.nemar.org/"))
        assert WidgetConfig(analysis_docs={**self.DOCS, "url": long_url})
        with pytest.raises(ValidationError, match="at most 500"):
            WidgetConfig(analysis_docs={**self.DOCS, "url": long_url + "a"})
        with pytest.raises(ValidationError, match="at most 80"):
            WidgetConfig(analysis_docs={**self.DOCS, "title": "t" * 81})

    @pytest.mark.parametrize("bad", ["", "  ", "<i>x</i>"])
    def test_the_title_is_plain_text(self, bad: str) -> None:
        with pytest.raises(ValidationError):
            WidgetConfig(analysis_docs={**self.DOCS, "title": bad})

    def test_both_keys_are_required(self) -> None:
        with pytest.raises(ValidationError):
            WidgetConfig(analysis_docs={"url": self.DOCS["url"]})
        with pytest.raises(ValidationError):
            WidgetConfig(analysis_docs={"title": self.DOCS["title"]})


class TestWidgetPrivacyUrl:
    """widget.privacy_url (#706): the privacy page the Privacy choices dialog links to."""

    URL = "https://example.org/privacy/"

    def test_default_is_unset_and_not_resolved(self) -> None:
        widget = WidgetConfig()
        assert widget.privacy_url is None
        assert "privacy_url" not in widget.resolve("HED")

    def test_resolved_when_set(self) -> None:
        assert WidgetConfig(privacy_url=self.URL).resolve("NEMAR")["privacy_url"] == self.URL

    def test_surrounding_whitespace_is_stripped(self) -> None:
        assert WidgetConfig(privacy_url=f"  {self.URL}\n").privacy_url == self.URL

    @pytest.mark.parametrize(
        "url",
        [
            "http://example.org/privacy",
            "javascript:alert(1)",
            "data:text/html,hi",
            "//example.org/privacy",
            "/privacy",
            "example.org/privacy",
            "https://",
            "https://user:pass@example.org/privacy",
            "https://example.org/a b",
            "ftp://example.org/privacy",
        ],
    )
    def test_only_an_https_url_with_a_host(self, url: str) -> None:
        with pytest.raises(ValidationError, match="privacy_url"):
            WidgetConfig(privacy_url=url)

    def test_length_is_bounded(self) -> None:
        long_url = "https://example.org/" + "a" * (500 - len("https://example.org/"))
        assert WidgetConfig(privacy_url=long_url).privacy_url == long_url
        with pytest.raises(ValidationError, match="at most 500"):
            WidgetConfig(privacy_url=long_url + "a")


class TestWidgetConfigLogoUrl:
    """Tests for WidgetConfig.logo_url field and validation."""

    def test_logo_url_accepts_https(self) -> None:
        """Should accept HTTPS URLs."""
        widget = WidgetConfig(logo_url="https://example.com/logo.png")
        assert widget.logo_url == "https://example.com/logo.png"

    def test_logo_url_accepts_http(self) -> None:
        """Should accept HTTP URLs."""
        widget = WidgetConfig(logo_url="http://example.com/logo.png")
        assert widget.logo_url == "http://example.com/logo.png"

    def test_logo_url_accepts_relative_path(self) -> None:
        """Should accept paths starting with /."""
        widget = WidgetConfig(logo_url="/hed/logo")
        assert widget.logo_url == "/hed/logo"

    def test_logo_url_rejects_javascript(self) -> None:
        """Should reject javascript: URLs."""
        with pytest.raises(ValidationError, match="logo_url must use"):
            WidgetConfig(logo_url="javascript:alert(1)")

    def test_logo_url_rejects_data_uri(self) -> None:
        """Should reject data: URIs."""
        with pytest.raises(ValidationError, match="logo_url must use"):
            WidgetConfig(logo_url="data:text/html,<script>alert(1)</script>")

    def test_logo_url_rejects_ftp(self) -> None:
        """Should reject ftp: URLs."""
        with pytest.raises(ValidationError, match="logo_url must use"):
            WidgetConfig(logo_url="ftp://example.com/logo.png")

    def test_logo_url_none_by_default(self) -> None:
        """Should default to None."""
        widget = WidgetConfig()
        assert widget.logo_url is None

    def test_logo_url_empty_string_normalized(self) -> None:
        """Empty or whitespace-only string should become None."""
        widget = WidgetConfig(logo_url="   ")
        assert widget.logo_url is None

    def test_logo_url_strips_whitespace(self) -> None:
        """Should strip whitespace from logo_url."""
        widget = WidgetConfig(logo_url="  https://example.com/logo.png  ")
        assert widget.logo_url == "https://example.com/logo.png"

    def test_resolve_with_logo_url_fallback(self) -> None:
        """resolve() should use fallback logo_url when self.logo_url is None."""
        widget = WidgetConfig()
        result = widget.resolve("Test", logo_url="/test/logo")
        assert result["logo_url"] == "/test/logo"

    def test_resolve_explicit_logo_url_takes_precedence(self) -> None:
        """resolve() should prefer explicit logo_url over fallback."""
        widget = WidgetConfig(logo_url="https://example.com/explicit.png")
        result = widget.resolve("Test", logo_url="/test/logo")
        assert result["logo_url"] == "https://example.com/explicit.png"

    def test_resolve_no_logo_url_returns_none(self) -> None:
        """resolve() should return None when no logo_url is set anywhere."""
        widget = WidgetConfig()
        result = widget.resolve("Test")
        assert result["logo_url"] is None


class TestCommunityConfigWidget:
    """Tests for CommunityConfig.widget field."""

    def test_widget_optional(self) -> None:
        """Widget field should be optional and default to None."""
        config = CommunityConfig(
            id="test",
            name="Test Community",
            description="A test",
        )
        assert config.widget is None

    def test_widget_in_config(self) -> None:
        """Should accept widget config in CommunityConfig."""
        config = CommunityConfig(
            id="test",
            name="Test Community",
            description="A test",
            widget=WidgetConfig(
                title="Test Assistant",
                placeholder="Ask...",
                suggested_questions=["What is this?"],
            ),
        )
        assert config.widget is not None
        assert config.widget.title == "Test Assistant"
        assert len(config.widget.suggested_questions) == 1


class TestCommunityConfigBudget:
    """Tests for CommunityConfig.budget field."""

    def test_budget_none_by_default(self) -> None:
        """Should default budget to None."""
        config = CommunityConfig(id="test", name="Test", description="Test")
        assert config.budget is None

    def test_budget_config_set(self) -> None:
        """Should accept valid budget config."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            budget=BudgetConfig(
                daily_limit_usd=5.0,
                monthly_limit_usd=50.0,
            ),
        )
        assert config.budget is not None
        assert config.budget.daily_limit_usd == 5.0

    def test_budget_from_yaml_dict(self) -> None:
        """Should parse budget from YAML-like dict."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            budget={
                "daily_limit_usd": 10.0,
                "monthly_limit_usd": 100.0,
                "alert_threshold_pct": 90.0,
            },
        )
        assert config.budget.daily_limit_usd == 10.0
        assert config.budget.alert_threshold_pct == 90.0


class TestCommunityConfig:
    """Tests for CommunityConfig model."""

    def test_valid_community(self) -> None:
        """Should create CommunityConfig with valid inputs."""
        config = CommunityConfig(
            id="test",
            name="Test Community",
            description="A test community",
        )
        assert config.id == "test"
        assert config.name == "Test Community"
        assert config.status == "available"

    def test_full_community_config(self) -> None:
        """Should create CommunityConfig with all fields."""
        config = CommunityConfig(
            id="hed",
            name="HED",
            description="HED annotation",
            status="available",
            documentation=[
                DocSource(
                    title="HED Resources",
                    url="https://hedtags.org/hed-resources/",
                    type="sphinx",
                ),
            ],
            github=GitHubConfig(repos=["hed-standard/hed-python"]),
            citations=CitationConfig(
                queries=["HED annotation"],
                dois=["10.1234/hed"],
            ),
            extensions=ExtensionsConfig(
                python_plugins=[
                    PythonPlugin(module="src.assistants.hed.tools"),
                ]
            ),
        )
        assert len(config.documentation) == 1
        assert config.github is not None
        assert len(config.github.repos) == 1
        assert config.citations is not None
        assert len(config.citations.queries) == 1
        assert config.enable_page_context is True  # Default value

    def test_get_sync_config(self) -> None:
        """Should generate sync_config dict from community config."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            github=GitHubConfig(repos=["org/repo"]),
            citations=CitationConfig(
                queries=["query"],
                dois=["10.1234/doi"],
            ),
        )
        sync = config.get_sync_config()
        assert sync["github_repos"] == ["org/repo"]
        assert sync["paper_queries"] == ["query"]
        assert sync["paper_dois"] == ["10.1234/doi"]

    def test_get_sync_config_empty(self) -> None:
        """Should return empty dict when no sync-related config."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
        )
        sync = config.get_sync_config()
        assert sync == {}

    def test_invalid_status_raises_error(self) -> None:
        """Should reject invalid status values."""
        with pytest.raises(ValidationError):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                status="invalid",  # type: ignore
            )

    def test_validates_kebab_case_id(self) -> None:
        """Should validate ID is kebab-case."""
        # Valid kebab-case IDs
        valid_ids = ["hed", "bids-validator", "eeglab-2024", "my-tool"]
        for id_val in valid_ids:
            config = CommunityConfig(id=id_val, name="Test", description="Test")
            assert config.id == id_val

    def test_rejects_invalid_id_format(self) -> None:
        """Should reject non-kebab-case IDs."""
        with pytest.raises(ValidationError, match="kebab-case"):
            CommunityConfig(id="InvalidCase", name="Test", description="Test")

        with pytest.raises(ValidationError, match="kebab-case"):
            CommunityConfig(id="with spaces", name="Test", description="Test")

        with pytest.raises(ValidationError, match="kebab-case"):
            CommunityConfig(id="with_underscores", name="Test", description="Test")

        with pytest.raises(ValidationError, match="kebab-case"):
            CommunityConfig(id="with.dots", name="Test", description="Test")

    def test_referral_is_optional_and_stripped(self) -> None:
        """Should default to None and strip surrounding whitespace."""
        base = {"id": "test", "name": "Test", "description": "Test"}

        assert CommunityConfig(**base).referral is None
        assert CommunityConfig(**base, referral="  What it covers.\n").referral == "What it covers."

    def test_referral_length_limit(self) -> None:
        """Should accept a referral at the limit and reject one character more."""
        base = {"id": "test", "name": "Test", "description": "Test"}

        assert CommunityConfig(**base, referral="x" * MAX_REFERRAL).referral == "x" * MAX_REFERRAL
        with pytest.raises(ValidationError, match="at most"):
            CommunityConfig(**base, referral="x" * (MAX_REFERRAL + 1))

    @pytest.mark.parametrize(
        "referral",
        ["", "   ", "\u200b", "two\nlines", "two\r\nlines", "See [this](https://example.org)."],
    )
    def test_rejects_unusable_referral(self, referral: str) -> None:
        """Should reject a referral that shows nothing, spans lines or holds a link."""
        with pytest.raises(ValidationError, match="referral must"):
            CommunityConfig(id="test", name="Test", description="Test", referral=referral)

    def test_rejects_empty_id(self) -> None:
        """Should reject empty ID."""
        with pytest.raises(ValidationError, match="cannot be empty"):
            CommunityConfig(id="", name="Test", description="Test")

        with pytest.raises(ValidationError, match="cannot be empty"):
            CommunityConfig(id="  ", name="Test", description="Test")


class TestCommunityConfigCorsOrigins:
    """Tests for CommunityConfig.cors_origins validation."""

    def test_valid_exact_origins(self) -> None:
        """Should accept valid exact origin URLs."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            cors_origins=[
                "https://example.org",
                "https://www.hedtags.org",
                "http://localhost:3000",
                "https://my-site.example.com:8080",
            ],
        )
        assert len(config.cors_origins) == 4

    def test_valid_wildcard_origins(self) -> None:
        """Should accept valid wildcard subdomain patterns."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            cors_origins=[
                "https://*.example.org",
                "https://*.osa-demo.pages.dev",
                "http://*.localhost:3000",
            ],
        )
        assert len(config.cors_origins) == 3

    def test_defaults_to_empty(self) -> None:
        """Should default to empty list."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
        )
        assert config.cors_origins == []

    def test_rejects_origin_without_scheme(self) -> None:
        """Should reject origins missing http/https scheme."""
        with pytest.raises(ValidationError, match="Invalid CORS origin"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                cors_origins=["example.org"],
            )

    def test_rejects_origin_with_path(self) -> None:
        """Should reject origins with paths."""
        with pytest.raises(ValidationError, match="Invalid CORS origin"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                cors_origins=["https://example.org/path"],
            )

    def test_rejects_invalid_wildcard_position(self) -> None:
        """Should reject wildcards not at subdomain position."""
        with pytest.raises(ValidationError, match="Invalid CORS origin"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                cors_origins=["https://example.*.com"],
            )

    def test_deduplicates_origins(self) -> None:
        """Should deduplicate origin entries."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            cors_origins=[
                "https://example.org",
                "https://example.org",
                "https://other.org",
            ],
        )
        assert len(config.cors_origins) == 2

    def test_strips_whitespace(self) -> None:
        """Should strip whitespace from origins."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            cors_origins=["  https://example.org  "],
        )
        assert config.cors_origins == ["https://example.org"]

    def test_skips_empty_strings(self) -> None:
        """Should skip empty strings."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            cors_origins=["", "  ", "https://example.org"],
        )
        assert config.cors_origins == ["https://example.org"]

    def test_rejects_too_long_origin(self) -> None:
        """Should reject origins longer than 255 characters."""
        long_origin = "https://" + "a" * 248
        with pytest.raises(ValidationError, match="too long"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                cors_origins=[long_origin],
            )

    def test_accepts_single_char_subdomain_labels(self) -> None:
        """Should accept origins with single-character subdomain labels."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            cors_origins=[
                "https://a.example.org",
                "https://1.example.org",
            ],
        )
        assert len(config.cors_origins) == 2

    def test_rejects_leading_hyphen_in_domain(self) -> None:
        """Should reject origins with leading hyphens in domain labels."""
        with pytest.raises(ValidationError, match="Invalid CORS origin"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                cors_origins=["https://-example.org"],
            )

    def test_accepts_numeric_only_domain(self) -> None:
        """Should accept origins with numeric-only domain labels."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            cors_origins=["https://123.456.789:8080"],
        )
        assert len(config.cors_origins) == 1


class TestCommunityConfigMaintainers:
    """Tests for CommunityConfig.maintainers validation."""

    def test_valid_maintainers(self) -> None:
        """Should accept valid GitHub usernames."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            maintainers=["octocat", "jane-doe", "user123"],
        )
        assert config.maintainers == ["octocat", "jane-doe", "user123"]

    def test_defaults_to_empty(self) -> None:
        """Should default to empty list."""
        config = CommunityConfig(id="test", name="Test", description="Test")
        assert config.maintainers == []

    def test_rejects_invalid_username_with_special_chars(self) -> None:
        """Should reject usernames with special characters."""
        with pytest.raises(ValidationError, match="Invalid GitHub username"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                maintainers=["bad@user"],
            )

    def test_rejects_username_starting_with_hyphen(self) -> None:
        """Should reject usernames starting with hyphen."""
        with pytest.raises(ValidationError, match="Invalid GitHub username"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                maintainers=["-badstart"],
            )

    def test_rejects_username_ending_with_hyphen(self) -> None:
        """Should reject usernames ending with hyphen."""
        with pytest.raises(ValidationError, match="Invalid GitHub username"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                maintainers=["badend-"],
            )

    def test_deduplicates_maintainers(self) -> None:
        """Should remove duplicate usernames."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            maintainers=["octocat", "octocat", "jane"],
        )
        assert config.maintainers == ["octocat", "jane"]

    def test_strips_whitespace(self) -> None:
        """Should strip whitespace from usernames."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            maintainers=["  octocat  ", " jane "],
        )
        assert config.maintainers == ["octocat", "jane"]

    def test_single_char_username(self) -> None:
        """Should accept single-character usernames."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            maintainers=["a"],
        )
        assert config.maintainers == ["a"]


class TestCommunitiesConfig:
    """Tests for CommunitiesConfig model."""

    def test_empty_communities(self) -> None:
        """Should allow empty communities list."""
        config = CommunitiesConfig()
        assert config.communities == []

    def test_get_community(self) -> None:
        """Should find community by ID."""
        config = CommunitiesConfig(
            communities=[
                CommunityConfig(id="one", name="One", description="First"),
                CommunityConfig(id="two", name="Two", description="Second"),
            ]
        )
        assert config.get_community("one") is not None
        assert config.get_community("one").name == "One"
        assert config.get_community("nonexistent") is None

    def test_rejects_duplicate_community_ids(self) -> None:
        """Should reject duplicate community IDs."""
        with pytest.raises(ValidationError, match="Duplicate community IDs"):
            CommunitiesConfig(
                communities=[
                    CommunityConfig(id="test", name="Test 1", description="First"),
                    CommunityConfig(id="test", name="Test 2", description="Second"),
                ]
            )

    def test_allows_unique_community_ids(self) -> None:
        """Should allow unique community IDs."""
        config = CommunitiesConfig(
            communities=[
                CommunityConfig(id="one", name="One", description="First"),
                CommunityConfig(id="two", name="Two", description="Second"),
                CommunityConfig(id="three", name="Three", description="Third"),
            ]
        )
        assert len(config.communities) == 3

    def test_from_yaml(self) -> None:
        """Should load configuration from YAML file."""
        yaml_content = """
communities:
  - id: test
    name: Test Community
    description: A test
    status: available
    github:
      repos:
        - org/repo
"""
        with NamedTemporaryFile(mode="w", suffix=".yaml", delete=False) as f:
            f.write(yaml_content)
            yaml_path = Path(f.name)

        try:
            config = CommunitiesConfig.from_yaml(yaml_path)
            assert len(config.communities) == 1
            assert config.communities[0].id == "test"
            assert config.communities[0].github is not None
            assert config.communities[0].github.repos == ["org/repo"]
        finally:
            yaml_path.unlink()

    def test_from_yaml_empty_file(self) -> None:
        """Should handle empty YAML file."""
        with NamedTemporaryFile(mode="w", suffix=".yaml", delete=False) as f:
            f.write("")
            yaml_path = Path(f.name)

        try:
            config = CommunitiesConfig.from_yaml(yaml_path)
            assert config.communities == []
        finally:
            yaml_path.unlink()

    def test_from_yaml_missing_file(self) -> None:
        """Should raise error for missing file."""
        with pytest.raises(FileNotFoundError):
            CommunitiesConfig.from_yaml(Path("/nonexistent/path.yaml"))

    def test_from_yaml_invalid_structure(self) -> None:
        """Should raise validation error for invalid YAML structure."""
        yaml_content = """
communities:
  - id: 123  # Should be string
    name: Test
    description: Test
"""
        with NamedTemporaryFile(mode="w", suffix=".yaml", delete=False) as f:
            f.write(yaml_content)
            yaml_path = Path(f.name)

        try:
            # Pydantic does NOT coerce integers to strings in strict mode
            with pytest.raises(ValidationError):
                CommunitiesConfig.from_yaml(yaml_path)
        finally:
            yaml_path.unlink()

    def test_extra_fields_rejected(self) -> None:
        """Should reject extra fields (strict schema)."""
        yaml_content = """
communities:
  - id: test
    name: Test
    description: Test
    unknown_field: value
"""
        with NamedTemporaryFile(mode="w", suffix=".yaml", delete=False) as f:
            f.write(yaml_content)
            yaml_path = Path(f.name)

        try:
            with pytest.raises(ValidationError):
                CommunitiesConfig.from_yaml(yaml_path)
        finally:
            yaml_path.unlink()

    def test_from_yaml_malformed_syntax(self) -> None:
        """Should raise YAMLError for malformed YAML syntax."""
        import yaml

        yaml_content = "bad: yaml: syntax: error:"
        with NamedTemporaryFile(mode="w", suffix=".yaml", delete=False) as f:
            f.write(yaml_content)
            yaml_path = Path(f.name)

        try:
            with pytest.raises(yaml.YAMLError, match="Failed to parse YAML"):
                CommunitiesConfig.from_yaml(yaml_path)
        finally:
            yaml_path.unlink()

    def test_from_yaml_null_communities(self) -> None:
        """Should reject YAML with null communities field."""
        yaml_content = "communities: null"
        with NamedTemporaryFile(mode="w", suffix=".yaml", delete=False) as f:
            f.write(yaml_content)
            yaml_path = Path(f.name)

        try:
            with pytest.raises(ValidationError, match="should be a valid list"):
                CommunitiesConfig.from_yaml(yaml_path)
        finally:
            yaml_path.unlink()

    def test_load_actual_communities_yaml(self) -> None:
        """Should successfully load the real communities.yaml from the repo."""
        project_root = Path(__file__).parent.parent.parent.parent
        yaml_path = project_root / "registries" / "communities.yaml"

        # Skip if YAML doesn't exist (e.g., in isolated test environments)
        if not yaml_path.exists():
            pytest.skip(f"communities.yaml not found at {yaml_path}")

        config = CommunitiesConfig.from_yaml(yaml_path)

        # Basic validation
        assert len(config.communities) > 0, "Should have at least one community"

        for community in config.communities:
            # Validate structure
            assert community.id, "Community missing id"
            assert community.name, f"Community {community.id} missing name"
            assert community.description, f"Community {community.id} missing description"

            # If documentation URLs are provided, they should be valid
            for doc in community.documentation:
                assert doc.url, f"Doc in {community.id} missing URL"


class TestEnvVarNameValidation:
    """Tests for openrouter_api_key_env_var validation (Issue #64)."""

    def test_valid_env_var_names(self) -> None:
        """Should accept valid OPENROUTER_API_KEY_* patterns."""
        valid_names = [
            "OPENROUTER_API_KEY_HED",
            "OPENROUTER_API_KEY_BIDS",
            "OPENROUTER_API_KEY_TEST",
            "OPENROUTER_API_KEY_MY_COMMUNITY",
            "OPENROUTER_API_KEY_123",
        ]
        for name in valid_names:
            config = CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                openrouter_api_key_env_var=name,
            )
            assert config.openrouter_api_key_env_var == name

    def test_allows_none(self) -> None:
        """Should allow None (use platform key)."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            openrouter_api_key_env_var=None,
        )
        assert config.openrouter_api_key_env_var is None

    def test_rejects_arbitrary_env_vars(self) -> None:
        """Should reject non-OPENROUTER_API_KEY_* patterns (prevents secret access)."""
        invalid_names = [
            "AWS_SECRET_KEY",
            "DATABASE_PASSWORD",
            "SOME_OTHER_SECRET",
            "OPENROUTER_KEY",  # Missing API_KEY part
            "API_KEY_HED",  # Missing OPENROUTER part
            "openrouter_api_key_hed",  # Lowercase not allowed
        ]
        for name in invalid_names:
            with pytest.raises(ValidationError, match="Invalid environment variable name"):
                CommunityConfig(
                    id="test",
                    name="Test",
                    description="Test",
                    openrouter_api_key_env_var=name,
                )

    def test_rejects_env_var_with_special_chars(self) -> None:
        """Should reject env var names with special characters."""
        with pytest.raises(ValidationError, match="Invalid environment variable name"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                openrouter_api_key_env_var="OPENROUTER_API_KEY-HED",  # Hyphen not allowed
            )

    def test_strips_whitespace_from_env_var(self) -> None:
        """Should strip whitespace from env var names."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            openrouter_api_key_env_var="  OPENROUTER_API_KEY_HED  ",
        )
        assert config.openrouter_api_key_env_var == "OPENROUTER_API_KEY_HED"


class TestAnthropicEnvVarNameValidation:
    """Tests for anthropic_api_key_env_var validation (Phase 2, issue #362)."""

    def test_valid_env_var_names(self) -> None:
        """Should accept valid ANTHROPIC_API_KEY_* patterns."""
        valid_names = [
            "ANTHROPIC_API_KEY_HED",
            "ANTHROPIC_API_KEY_BIDS",
            "ANTHROPIC_API_KEY_TEST",
            "ANTHROPIC_API_KEY_MY_COMMUNITY",
            "ANTHROPIC_API_KEY_123",
        ]
        for name in valid_names:
            config = CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                anthropic_api_key_env_var=name,
            )
            assert config.anthropic_api_key_env_var == name

    def test_allows_none(self) -> None:
        """Should allow None (use platform key)."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            anthropic_api_key_env_var=None,
        )
        assert config.anthropic_api_key_env_var is None

    def test_rejects_arbitrary_env_vars(self) -> None:
        """Should reject non-ANTHROPIC_API_KEY_* patterns (prevents secret access)."""
        invalid_names = [
            "AWS_SECRET_KEY",
            "DATABASE_PASSWORD",
            "ANTHROPIC_KEY",  # Missing API_KEY part
            "API_KEY_HED",  # Missing ANTHROPIC part
            "anthropic_api_key_hed",  # Lowercase not allowed
            "OPENROUTER_API_KEY_HED",  # Wrong provider prefix
        ]
        for name in invalid_names:
            with pytest.raises(ValidationError, match="Invalid environment variable name"):
                CommunityConfig(
                    id="test",
                    name="Test",
                    description="Test",
                    anthropic_api_key_env_var=name,
                )

    def test_strips_whitespace_from_env_var(self) -> None:
        """Should strip whitespace from env var names."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            anthropic_api_key_env_var="  ANTHROPIC_API_KEY_HED  ",
        )
        assert config.anthropic_api_key_env_var == "ANTHROPIC_API_KEY_HED"

    def test_both_env_vars_can_coexist(self) -> None:
        """A community may configure both provider env vars simultaneously."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            anthropic_api_key_env_var="ANTHROPIC_API_KEY_TEST",
            openrouter_api_key_env_var="OPENROUTER_API_KEY_TEST",
        )
        assert config.anthropic_api_key_env_var == "ANTHROPIC_API_KEY_TEST"
        assert config.openrouter_api_key_env_var == "OPENROUTER_API_KEY_TEST"


class TestNoShippedOpenRouterKeyEnvVar:
    """No shipped community claims a per-community OpenRouter key (Phase 3).

    The named env vars were never set on the server, so every request for
    those communities logged an ERROR in ``_resolve_provider`` and silently
    fell back to the platform key. The schema field itself stays supported
    for a community that genuinely funds itself through OpenRouter; this
    just asserts nothing in the tree claims one any more. Iterates the real
    config.yaml files rather than hardcoding the four affected community
    ids, per .rules/testing_guidelines.md.
    """

    def test_no_shipped_config_sets_openrouter_api_key_env_var(self) -> None:
        from src.assistants import discover_assistants, registry

        registry._assistants.clear()
        discover_assistants()
        communities = list(registry.list_all())
        assert communities, "Expected at least one discovered community"

        offenders = [
            assistant.id
            for assistant in communities
            if assistant.community_config
            and assistant.community_config.openrouter_api_key_env_var is not None
        ]
        assert offenders == [], (
            f"These communities still set openrouter_api_key_env_var: {offenders}"
        )

    def test_synthetic_config_with_openrouter_api_key_env_var_still_validates(self) -> None:
        """The schema field itself is still supported, just unused today."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            openrouter_api_key_env_var="OPENROUTER_API_KEY_TEST",
        )
        assert config.openrouter_api_key_env_var == "OPENROUTER_API_KEY_TEST"


class TestSSRFProtection:
    """Tests for source_url SSRF protection (Issue #66)."""

    def test_valid_public_urls(self) -> None:
        """Should accept valid public HTTP/HTTPS URLs."""
        valid_urls = [
            "https://raw.githubusercontent.com/org/repo/main/docs/file.md",
            "https://docs.example.com/content.md",
            "http://public-site.org/documentation.html",
        ]
        for url in valid_urls:
            doc = DocSource(
                title="Test Doc",
                url="https://example.com",
                source_url=url,
            )
            assert doc.source_url == url

    def test_rejects_localhost(self) -> None:
        """Should reject localhost URLs (prevents local probing)."""
        localhost_urls = [
            "http://localhost/file.md",
            "http://127.0.0.1/file.md",
            "http://[::1]/file.md",
        ]
        for url in localhost_urls:
            with pytest.raises(ValidationError, match="Cannot fetch from localhost"):
                DocSource(
                    title="Test Doc",
                    url="https://example.com",
                    source_url=url,
                )

    def test_rejects_private_ips(self) -> None:
        """Should reject private IP addresses (prevents internal network probing)."""
        private_ips = [
            "http://10.0.0.1/file.md",  # 10.0.0.0/8
            "http://172.16.0.1/file.md",  # 172.16.0.0/12
            "http://192.168.1.1/file.md",  # 192.168.0.0/16
        ]
        for url in private_ips:
            with pytest.raises(ValidationError, match="Cannot fetch from private IP"):
                DocSource(
                    title="Test Doc",
                    url="https://example.com",
                    source_url=url,
                )

    def test_rejects_aws_metadata_service(self) -> None:
        """Should reject AWS metadata service (link-local 169.254.0.0/16)."""
        with pytest.raises(ValidationError, match="link-local address"):
            DocSource(
                title="Test Doc",
                url="https://example.com",
                source_url="http://169.254.169.254/latest/meta-data/",
            )

    def test_rejects_non_http_schemes(self) -> None:
        """Should reject non-HTTP/HTTPS schemes."""
        invalid_schemes = [
            "file:///etc/passwd",
            "ftp://example.com/file.md",
            "gopher://example.com/",
            "data:text/plain,content",
        ]
        for url in invalid_schemes:
            with pytest.raises(ValidationError, match="Invalid URL scheme"):
                DocSource(
                    title="Test Doc",
                    url="https://example.com",
                    source_url=url,
                )

    def test_allows_none_source_url(self) -> None:
        """Should allow None for source_url."""
        doc = DocSource(
            title="Test Doc",
            url="https://example.com",
            source_url=None,
        )
        assert doc.source_url is None

    def test_accepts_public_hostnames(self) -> None:
        """Should accept public hostnames (not IPs)."""
        doc = DocSource(
            title="Test Doc",
            url="https://example.com",
            source_url="https://public-docs.example.org/file.md",
        )
        assert doc.source_url == "https://public-docs.example.org/file.md"


class TestModelNameValidation:
    """Tests for default_model validation (Issue #68).

    The pattern accepts both the OpenRouter creator/model-name form and a
    bare first-party id (Phase 2, issue #362): the Claude Platform on AWS
    path has no separate "creator" segment (e.g. "claude-haiku-4-5").
    """

    def test_valid_model_names(self) -> None:
        """Should accept valid provider/model-name format."""
        valid_models = [
            "anthropic/claude-3.5-sonnet",
            "openai/gpt-4",
            "google/gemini-pro",
            "provider/model-name-v2.0",
            "provider_name/model_name",
        ]
        for model in valid_models:
            config = CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                default_model=model,
            )
            assert config.default_model == model

    def test_valid_bare_first_party_ids(self) -> None:
        """Should accept a bare first-party id with no provider prefix, and
        not warn: these are real, resolvable Anthropic ids/aliases."""
        valid_bare_ids = [HAIKU, "claude-sonnet-5-5"]
        for model in valid_bare_ids:
            with warnings.catch_warnings():
                warnings.simplefilter("error")
                config = CommunityConfig(
                    id="test",
                    name="Test",
                    description="Test",
                    default_model=model,
                )
            assert config.default_model == model

    def test_bare_id_format_valid_but_unresolvable_warns(self) -> None:
        """A bare id passes format validation (no '/') but isn't an offered
        Anthropic model or alias, so it silently falls back on the
        OpenRouter path (see validate_default_model_resolvable). The config
        still parses -- this is a warning, not an error."""
        with pytest.warns(UserWarning, match="not an offered model"):
            config = CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                default_model="just-a-model-name",
            )
        assert config.default_model == "just-a-model-name"

    def test_allows_none(self) -> None:
        """Should allow None (use platform default)."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            default_model=None,
        )
        assert config.default_model is None

    def test_rejects_invalid_format(self) -> None:
        """Should reject model names that are not a bare id or provider/model-name."""
        invalid_models = [
            "provider/",  # No model name
            "/model-name",  # No provider
            "provider model",  # Space instead of slash
            "provider\\model",  # Backslash
            "provider/model/extra",  # Too many slashes
        ]
        for model in invalid_models:
            with pytest.raises(ValidationError, match="Invalid model name"):
                CommunityConfig(
                    id="test",
                    name="Test",
                    description="Test",
                    default_model=model,
                )

    def test_rejects_too_long_model_name(self) -> None:
        """Should reject model names longer than 100 characters."""
        long_model = "provider/" + "x" * 100
        with pytest.raises(ValidationError, match="too long"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                default_model=long_model,
            )

    def test_strips_whitespace(self) -> None:
        """Should strip whitespace from model names."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            default_model="  anthropic/claude-3.5-sonnet  ",
        )
        assert config.default_model == "anthropic/claude-3.5-sonnet"


class TestCostManipulationProtection:
    """Tests for cost manipulation guards (Issue #67)."""

    def test_allows_expensive_model_with_byok(self) -> None:
        """Should allow ultra-expensive models when BYOK is configured."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            default_model="anthropic/claude-opus-4",
            openrouter_api_key_env_var="OPENROUTER_API_KEY_TEST",
        )
        assert config.default_model == "anthropic/claude-opus-4"
        assert config.openrouter_api_key_env_var is not None

    def test_allows_expensive_model_with_anthropic_env_var(self) -> None:
        """Should also allow ultra-expensive models when anthropic_api_key_env_var is set."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            default_model="anthropic/claude-opus-4",
            anthropic_api_key_env_var="ANTHROPIC_API_KEY_TEST",
        )
        assert config.default_model == "anthropic/claude-opus-4"
        assert config.anthropic_api_key_env_var is not None

    def test_rejects_ultra_expensive_model_without_byok(self) -> None:
        """Should reject ultra-expensive models without BYOK (prevents surprise billing)."""
        ultra_expensive_models = [
            "openai/o1",
            "openai/o1-preview",
            "anthropic/claude-opus-4",
            "anthropic/claude-3-opus",
        ]
        for model in ultra_expensive_models:
            with pytest.raises(ValidationError, match="requires BYOK"):
                CommunityConfig(
                    id="test",
                    name="Test",
                    description="Test",
                    default_model=model,
                    # No openrouter_api_key_env_var set
                )

    def test_allows_moderate_models_without_byok(self) -> None:
        """Should allow moderate-cost models without BYOK."""
        moderate_models = [
            "anthropic/claude-sonnet-4.5",
            "anthropic/claude-haiku-4.5",
            "openai/gpt-4",
            "google/gemini-pro",
        ]
        for model in moderate_models:
            config = CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                default_model=model,
                # No BYOK - should still work for moderate models
            )
            assert config.default_model == model

    def test_allows_no_model_without_byok(self) -> None:
        """Should allow no model specified without BYOK."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            # No default_model, no BYOK
        )
        assert config.default_model is None

    def test_allows_cheaper_variants_with_expensive_prefix(self) -> None:
        """Should allow cheaper model variants that share prefix with expensive models."""
        cheaper_variants = [
            "openai/o1-mini",  # Cheaper than o1, but starts with "openai/o1"
            "openai/o1-mini-2024-09-12",  # Dated version of o1-mini
        ]
        for model in cheaper_variants:
            # Should NOT require BYOK for cheaper variants
            config = CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                default_model=model,
                # No BYOK - should work for cheaper models
            )
            assert config.default_model == model


class TestFAQAgentRoleWarning:
    """The two-agent split only saves money if scoring runs on the cheap model.

    With two offered Claude models, the wasteful shape is specifically
    "evaluate everything with the expensive one". The old check warned whenever
    both agents named the same model, which now fires on the recommended
    setup: claude-haiku-4-5 for both is the cheapest valid configuration.
    """

    @staticmethod
    def _faq_config(evaluation_model: str, summary_model: str) -> dict:
        """Two agents, with no temperature set.

        Temperature is left out because it carries its own warning on models
        that ignore it (see TestFAQTemperatureWarning); including it here would
        make the cost-split tests below pass or fail for the wrong reason.
        """
        return {
            "evaluation_agent": {"model": evaluation_model},
            "summary_agent": {"model": summary_model},
        }

    def test_haiku_for_both_agents_is_not_warned_about(self) -> None:
        from src.core.config.community import FAQGenerationConfig

        with warnings.catch_warnings():
            warnings.simplefilter("error", UserWarning)
            config = FAQGenerationConfig(**self._faq_config(HAIKU, HAIKU))

        assert config.evaluation_agent.model == HAIKU

    def test_expensive_evaluation_agent_is_warned_about(self) -> None:
        from src.core.config.community import FAQGenerationConfig

        with pytest.warns(UserWarning, match="evaluation_agent uses claude-sonnet-5-5"):
            FAQGenerationConfig(**self._faq_config("claude-sonnet-5-5", "claude-sonnet-5-5"))

    def test_expensive_summary_agent_alone_is_fine(self) -> None:
        """Paying more for the few hundred surviving threads is the intended shape."""
        from src.core.config.community import FAQGenerationConfig

        with warnings.catch_warnings():
            warnings.simplefilter("error", UserWarning)
            FAQGenerationConfig(**self._faq_config(HAIKU, "claude-sonnet-5-5"))

    @pytest.mark.parametrize("role", ["evaluation_agent", "summary_agent"])
    def test_a_bedrock_model_is_warned_about_because_faq_runs_on_claude_only(
        self, role: str
    ) -> None:
        from src.core.config.community import FAQGenerationConfig

        config = self._faq_config(HAIKU, HAIKU)
        config[role] = {"model": "openai.gpt-oss-120b"}

        with pytest.warns(UserWarning, match=rf"{role}\.model is openai\.gpt-oss-120b"):
            FAQGenerationConfig(**config)

    def test_provider_field_still_loads_for_backward_compatibility(self) -> None:
        """An existing config.yaml carrying a stale provider hint must not fail
        to load; faq_summarizer logs that it is ignored instead."""
        from src.core.config.community import FAQGenerationConfig

        config = FAQGenerationConfig(
            evaluation_agent={"model": HAIKU, "provider": "DeepInfra/FP8"},
            summary_agent={"model": HAIKU, "provider": "Anthropic"},
        )
        assert config.evaluation_agent.provider == "DeepInfra/FP8"

    def test_legacy_id_for_the_expensive_model_is_still_warned_about(self) -> None:
        """The check is about what gets billed, not about how it is spelled.

        A config that predates the migration and still says
        "anthropic/claude-sonnet-4.5" resolves to claude-sonnet-5-5 and scores
        every thread at the higher rate, which is exactly the shape this
        warning exists for.
        """
        from src.core.config.community import FAQGenerationConfig

        with pytest.warns(UserWarning, match="evaluation_agent uses") as caught:
            FAQGenerationConfig(
                **self._faq_config("anthropic/claude-sonnet-4.5", "claude-sonnet-5-5")
            )

        # Both ids, so a maintainer can find the config line and knows what it bills.
        message = str(caught[0].message)
        assert "anthropic/claude-sonnet-4.5" in message
        assert "claude-sonnet-5-5" in message

    def test_legacy_id_for_the_cheap_model_is_not_warned_about(self) -> None:
        """The mirror case: a legacy Haiku id is the recommended setup."""
        from src.core.config.community import FAQGenerationConfig

        with warnings.catch_warnings():
            warnings.simplefilter("error", UserWarning)
            FAQGenerationConfig(
                **self._faq_config("anthropic/claude-haiku-4.5", "claude-sonnet-5-5")
            )

    def test_unresolvable_model_is_warned_about(self) -> None:
        """A model the platform will not serve should surface at config load.

        Left as a warning rather than an error on purpose: this schema backs
        the entire community, so raising here would take the community's
        assistant down over a field only FAQ generation reads.
        """
        from src.core.config.community import FAQGenerationConfig

        with pytest.warns(UserWarning, match="evaluation_agent.model is not usable"):
            config = FAQGenerationConfig(**self._faq_config("qwen/qwen3-235b-a22b-2507", HAIKU))

        assert config.evaluation_agent.model == "qwen/qwen3-235b-a22b-2507"


class TestFAQTemperatureWarning:
    """A temperature the API never sees should not pass in silence.

    The Claude 5 models (Haiku 5.5, Sonnet 5.5) accept only their default temperature, so
    ``create_anthropic_llm`` drops the field instead of sending a value that would 400.
    A community that set 0.0 for deterministic scoring is entitled to hear that it
    stopped applying.
    """

    def test_temperature_on_the_expensive_model_is_warned_about(self) -> None:
        from src.core.config.community import FAQGenerationConfig

        with pytest.warns(UserWarning, match="summary_agent.temperature=0.4 is ignored"):
            FAQGenerationConfig(
                evaluation_agent={"model": HAIKU},
                summary_agent={"model": "claude-sonnet-5-5", "temperature": 0.4},
            )

    def test_temperature_behind_a_legacy_id_is_warned_about(self) -> None:
        from src.core.config.community import FAQGenerationConfig

        with pytest.warns(UserWarning, match="temperature=0.2 is ignored"):
            FAQGenerationConfig(
                evaluation_agent={"model": HAIKU},
                summary_agent={"model": "anthropic/claude-sonnet-4.6", "temperature": 0.2},
            )

    @pytest.mark.parametrize(
        "written", [HAIKU, "haiku", "claude-haiku-4-5", "anthropic/claude-haiku-4.5"]
    )
    def test_temperature_on_haiku_is_warned_about_however_the_model_is_written(
        self, written: str
    ) -> None:
        """Haiku 4.5 honored a temperature and Haiku 5.5 does not, so the case that used
        to be the silent one is now warned about, for the class name and the old ids too."""
        from src.core.config.community import FAQGenerationConfig

        with pytest.warns(UserWarning, match="evaluation_agent.temperature=0.0 is ignored"):
            FAQGenerationConfig(
                evaluation_agent={"model": written, "temperature": 0.0},
                summary_agent={"model": HAIKU},
            )

    def test_the_fields_own_default_is_not_warned_about(self) -> None:
        """Only a temperature the community actually wrote is worth a warning.

        AgentConfig.temperature defaults to 0.1, which the Claude 5 models
        ignore. Warning about it would fire on every config that names the
        model and sets nothing, which is the recommended summary_agent.
        """
        from src.core.config.community import FAQGenerationConfig

        with warnings.catch_warnings():
            warnings.simplefilter("error", UserWarning)
            config = FAQGenerationConfig(
                evaluation_agent={"model": HAIKU},
                summary_agent={"model": "claude-sonnet-5-5"},
            )

        assert config.summary_agent.temperature == 0.1


class TestClientToolConfig:
    """Tests for ClientToolConfig model."""

    def test_valid_client_tool(self) -> None:
        """Should create a valid client tool entry."""
        tool = ClientToolConfig(
            name="execute_code",
            runtime="python",
            description="Run Python in the browser and return its output.",
        )
        assert tool.name == "execute_code"
        assert tool.runtime == "python"
        assert tool.requires_permission is True

    def test_requires_permission_defaults_true(self) -> None:
        """requires_permission should default to True (safe default)."""
        tool = ClientToolConfig(name="execute_code", runtime="python", description="Run code.")
        assert tool.requires_permission is True

    def test_requires_permission_can_be_disabled(self) -> None:
        """requires_permission should be settable to False."""
        tool = ClientToolConfig(
            name="execute_code",
            runtime="python",
            description="Run code.",
            requires_permission=False,
        )
        assert tool.requires_permission is False

    def test_rejects_unknown_runtime(self) -> None:
        """Should reject a runtime other than the known literal values."""
        with pytest.raises(ValidationError):
            ClientToolConfig(name="execute_code", runtime="javascript", description="Run code.")

    def test_rejects_extra_fields(self) -> None:
        """Should reject unknown fields, matching every sibling model."""
        with pytest.raises(ValidationError):
            ClientToolConfig(
                name="execute_code",
                runtime="python",
                description="Run code.",
                unexpected="nope",
            )

    def test_requires_name_runtime_and_description(self) -> None:
        """name, runtime, and description should all be required."""
        with pytest.raises(ValidationError):
            ClientToolConfig(runtime="python", description="Run code.")  # type: ignore[call-arg]
        with pytest.raises(ValidationError):
            ClientToolConfig(name="execute_code", description="Run code.")  # type: ignore[call-arg]
        with pytest.raises(ValidationError):
            ClientToolConfig(name="execute_code", runtime="python")  # type: ignore[call-arg]


class TestRuntimeLimits:
    """Tests for RuntimeLimits model."""

    def test_defaults(self) -> None:
        """Should default to the documented resource caps."""
        limits = RuntimeLimits()
        assert limits.memory_mb == 1536
        assert limits.stdout_chars == 16384
        assert limits.stderr_chars == 8192
        assert limits.images == 3
        assert limits.image_px == 1024
        assert limits.exec_seconds == 120

    def test_accepts_overrides(self) -> None:
        """Should accept explicit values for every field, within the server's caps."""
        limits = RuntimeLimits(
            memory_mb=2048,
            stdout_chars=8192,
            stderr_chars=4096,
            images=2,
            image_px=2048,
            exec_seconds=60,
        )
        assert limits.memory_mb == 2048
        assert limits.images == 2

    @pytest.mark.parametrize(
        ("field", "over_cap"),
        [
            ("stdout_chars", MAX_STDOUT_CHARS + 1),
            ("stderr_chars", MAX_STDERR_CHARS + 1),
            ("images", MAX_IMAGES + 1),
            ("image_px", MAX_IMAGE_EDGE_PX + 1),
        ],
    )
    def test_a_limit_the_server_would_reject_is_refused_at_config_load(
        self, field: str, over_cap: int
    ) -> None:
        """A community must not be able to promise the browser more than the server
        accepts.

        Otherwise the browser honors its own config, sends a result the server rejects
        whole with a 422, and the failure looks like the browser misbehaving when it is
        the config lying. Bounding the config against the same constants makes that
        state unrepresentable rather than merely unlikely.
        """
        with pytest.raises(ValidationError):
            RuntimeLimits(**{field: over_cap})

    def test_the_defaults_are_the_servers_caps(self) -> None:
        """So the common case needs no thought and cannot drift."""
        limits = RuntimeLimits()

        assert limits.stdout_chars == MAX_STDOUT_CHARS
        assert limits.stderr_chars == MAX_STDERR_CHARS
        assert limits.images == MAX_IMAGES

    def test_memory_and_time_are_deliberately_unbounded_here(self) -> None:
        """Neither is a server-side cap: the server never sees memory usage, and
        `exec_seconds` is the browser's own clock. Bounding them against a server
        constant would invent a limit that nothing enforces."""
        limits = RuntimeLimits(memory_mb=99_999, exec_seconds=99_999)

        assert limits.memory_mb == 99_999
        assert limits.exec_seconds == 99_999

    def test_images_can_be_zero(self) -> None:
        """images=0 (no images allowed) should be a valid, explicit choice."""
        limits = RuntimeLimits(images=0)
        assert limits.images == 0

    @pytest.mark.parametrize(
        "field,bad_value",
        [
            ("memory_mb", 0),
            ("stdout_chars", 0),
            ("stderr_chars", 0),
            ("images", -1),
            ("image_px", 0),
            ("exec_seconds", 0),
        ],
    )
    def test_rejects_below_lower_bound(self, field: str, bad_value: int) -> None:
        """Every field should reject a value below its documented lower bound."""
        with pytest.raises(ValidationError):
            RuntimeLimits(**{field: bad_value})

    def test_rejects_extra_fields(self) -> None:
        """Should reject unknown fields, matching every sibling model."""
        with pytest.raises(ValidationError):
            RuntimeLimits(unexpected="nope")


class TestPythonRuntimeConfig:
    """Tests for PythonRuntimeConfig model."""

    def test_valid_config_with_explicit_limits(self) -> None:
        """An explicit limits section should be honored."""
        config = PythonRuntimeConfig(
            pyodide_version="0.29.5",
            lockfile="pyodide-lock-2026-01.json",
            limits=RuntimeLimits(),
        )
        assert config.pyodide_version == "0.29.5"
        assert config.limits.memory_mb == 1536

    def test_omitted_limits_defaults_to_runtime_limits_defaults(self) -> None:
        """Omitting limits entirely should validate and take every RuntimeLimits default.

        Every field inside RuntimeLimits already has a default, so a
        community with no reason to deviate from them should not have to
        spell out an empty `limits: {}`.
        """
        config = PythonRuntimeConfig(
            pyodide_version="0.29.5",
            lockfile="pyodide-lock-2026-01.json",
        )
        assert config.limits == RuntimeLimits()
        assert config.limits.memory_mb == 1536
        assert config.limits.exec_seconds == 120

    def test_optional_fields_default_empty(self) -> None:
        """preload/allow_install/fetch_allow/index_urls should default to empty lists."""
        config = PythonRuntimeConfig(
            pyodide_version="0.29.5",
            lockfile="pyodide-lock-2026-01.json",
            limits=RuntimeLimits(),
        )
        assert config.preload == []
        assert config.allow_install == []
        assert config.fetch_allow == []
        assert config.index_urls == []
        assert config.preload_on == "first_run"

    def test_preload_on_accepts_widget_open(self) -> None:
        """preload_on should accept 'widget_open' as well as the default."""
        config = PythonRuntimeConfig(
            pyodide_version="0.29.5",
            lockfile="pyodide-lock-2026-01.json",
            preload_on="widget_open",
            limits=RuntimeLimits(),
        )
        assert config.preload_on == "widget_open"

    def test_preload_on_accepts_first_message(self) -> None:
        """preload_on should accept 'first_message': boot as soon as the reader
        sends their first message, overlapping the download with the model's turn."""
        config = PythonRuntimeConfig(
            pyodide_version="0.29.5",
            lockfile="pyodide-lock-2026-01.json",
            preload_on="first_message",
            limits=RuntimeLimits(),
        )
        assert config.preload_on == "first_message"

    def test_rejects_unknown_preload_on(self) -> None:
        """Should reject a preload_on value outside the known literal set."""
        with pytest.raises(ValidationError):
            PythonRuntimeConfig(
                pyodide_version="0.29.5",
                lockfile="pyodide-lock-2026-01.json",
                preload_on="on_click",
                limits=RuntimeLimits(),
            )

    def test_rejects_extra_fields(self) -> None:
        """Should reject unknown fields, matching every sibling model."""
        with pytest.raises(ValidationError):
            PythonRuntimeConfig(
                pyodide_version="0.29.5",
                lockfile="pyodide-lock-2026-01.json",
                limits=RuntimeLimits(),
                unexpected="nope",
            )

    def test_lockfile_and_prelude_are_optional(self) -> None:
        """A runtime the Pyodide distribution alone satisfies needs neither."""
        config = PythonRuntimeConfig(pyodide_version="0.29.5")
        assert config.lockfile is None
        assert config.prelude is None

    def test_lockfile_and_prelude_may_be_given_as_null(self) -> None:
        """A YAML key left empty arrives as None, which means the same as omitting it."""
        config = PythonRuntimeConfig(pyodide_version="0.29.5", lockfile=None, prelude=None)
        assert config.lockfile is None
        assert config.prelude is None

    @pytest.mark.parametrize(
        "lockfile",
        [
            "/etc/lock.json",
            "../other/lock.json",
            "runtime/../../lock.json",
            "./lock.json",
            "runtime\\lock.json",
            "runtime/lock.yaml",
        ],
    )
    def test_a_lockfile_must_stay_in_the_community_folder(self, lockfile: str) -> None:
        """It is joined onto a folder on the server, so it must not be able to leave it."""
        with pytest.raises(ValidationError, match="lockfile"):
            PythonRuntimeConfig(pyodide_version="0.29.5", lockfile=lockfile)

    def test_a_prelude_that_awaits_at_top_level_is_accepted(self) -> None:
        """It runs where executed code runs, and top-level await works there."""
        prelude = "import osa\nstatus, body = await osa.fetch('https://zarr.nemar.org/x')\n"
        assert PythonRuntimeConfig(pyodide_version="0.29.5", prelude=prelude).prelude == prelude

    def test_a_prelude_that_does_not_compile_is_refused_here(self) -> None:
        """Here, at config load, rather than as a failed boot in every reader's browser."""
        with pytest.raises(ValidationError, match="prelude does not compile"):
            PythonRuntimeConfig(pyodide_version="0.29.5", prelude="import osa\nif True\n")

    def test_a_prelude_is_bounded(self) -> None:
        at_the_cap = "x = 1\n" + "#" * (MAX_PRELUDE_CHARS - 7) + "\n"
        assert len(at_the_cap) == MAX_PRELUDE_CHARS
        assert PythonRuntimeConfig(pyodide_version="0.29.5", prelude=at_the_cap).prelude

        with pytest.raises(ValidationError, match="at most"):
            PythonRuntimeConfig(pyodide_version="0.29.5", prelude=at_the_cap + "\n")


class TestImportBeforeSeal:
    """runtime.python.import_before_seal: modules the worker imports before its seal (#495)."""

    @staticmethod
    def _runtime(names: list[str], preload: list[str] | None = None) -> PythonRuntimeConfig:
        return PythonRuntimeConfig(
            pyodide_version="0.29.5",
            preload=["numpy", "scipy", "eegprep-lean"] if preload is None else preload,
            import_before_seal=names,
        )

    def test_it_defaults_to_nothing(self) -> None:
        """Every community that does not set it boots exactly as before."""
        assert PythonRuntimeConfig(pyodide_version="0.29.5").import_before_seal == []

    def test_modules_of_preloaded_packages_are_accepted_in_order(self) -> None:
        names = ["scipy", "scipy.stats", "scipy.io", "eegprep_lean.index"]
        assert self._runtime(names).import_before_seal == names

    @pytest.mark.parametrize(
        "name",
        [
            "scipy/signal",
            "scipy..signal",
            "scipy.",
            ".scipy",
            "1scipy",
            "scipy signal",
            "import scipy",
            "scipy.signal;import os",
            "scipy-signal",
            "",
        ],
    )
    def test_only_dotted_module_names(self, name: str) -> None:
        with pytest.raises(ValidationError, match="import_before_seal"):
            self._runtime([name])

    def test_a_name_is_bounded(self) -> None:
        with pytest.raises(ValidationError, match="at most 200 characters"):
            self._runtime(["scipy." + "a" * 200])

    def test_a_name_given_twice_is_refused(self) -> None:
        with pytest.raises(ValidationError, match="names 'scipy.stats' twice"):
            self._runtime(["scipy.stats", "scipy.stats"])

    def test_the_list_is_bounded(self) -> None:
        names = [f"scipy.m{i}" for i in range(MAX_IMPORT_BEFORE_SEAL)]
        assert self._runtime(names).import_before_seal == names
        with pytest.raises(ValidationError, match=f"at most {MAX_IMPORT_BEFORE_SEAL} items"):
            self._runtime(names + ["scipy.one_more"])

    @pytest.mark.parametrize("name", ["pandas", "pandas.core", "os", "json.decoder"])
    def test_a_module_from_a_package_preload_does_not_name_is_refused(self, name: str) -> None:
        """Not installed when the imports run, or not what this list is for."""
        with pytest.raises(ValidationError, match="is not one preload names"):
            self._runtime([name])

    def test_a_package_from_allow_install_is_not_enough(self) -> None:
        """allow_install names requirements and wheel URLs, not imports, so only preload
        can vouch for a module's package, although the imports run after both."""
        with pytest.raises(ValidationError, match="only a package preload names"):
            PythonRuntimeConfig(
                pyodide_version="0.29.5",
                preload=["numpy"],
                allow_install=["pandas"],
                import_before_seal=["pandas"],
            )

    def test_a_preload_name_is_read_as_its_import_name(self) -> None:
        """eegprep-lean is imported as eegprep_lean, and a lock name as PEP 503 spells it."""
        assert self._runtime(["eegprep_lean"]).import_before_seal == ["eegprep_lean"]
        with pytest.raises(ValidationError, match="is not a module name"):
            self._runtime(["eegprep-lean"])  # the lock name, which no import spells
        with pytest.raises(ValidationError, match="is not one preload names"):
            self._runtime(["scipy"], preload=[])

    @pytest.mark.parametrize("root", sorted(SEALED_IMPORT_ROOTS))
    def test_a_module_the_seal_removes_is_refused(self, root: str) -> None:
        """Even when preloaded: the seal evicts it and refuses it by name afterward."""
        preload = [root.replace("_", "-")]
        with pytest.raises(ValidationError, match="is a module the seal removes"):
            self._runtime([root], preload=preload)
        with pytest.raises(ValidationError, match="is a module the seal removes"):
            self._runtime([f"{root}.util"], preload=preload)

    def test_the_sealed_roots_are_the_ones_the_seal_blocks(self) -> None:
        """SEALED_IMPORT_ROOTS mirrors _BLOCKED_ROOTS in the namespace seal's source,
        which the server cannot import; a root added there must be refused here too.

        The regex reads buildNamespaceSealSource's convention of Python written as one
        single-quoted JavaScript string per line; if that source changes shape, this
        fails loudly on the missing literal rather than passing."""
        source = (Path(__file__).resolve().parents[3] / "frontend" / "osa-egress.js").read_text()
        block = re.search(
            r"'_BLOCKED_ROOTS = frozenset\(\{',\n((?:\s*'[^']*',\n)+?)\s*'\}\)',", source
        )
        assert block is not None, "the seal's _BLOCKED_ROOTS literal was not found"
        assert set(re.findall(r'"([A-Za-z_]+)"', block.group(1))) == SEALED_IMPORT_ROOTS


class TestRuntimeConfig:
    """Tests for RuntimeConfig model."""

    def test_python_defaults_to_none(self) -> None:
        """A RuntimeConfig with nothing configured should have python=None."""
        config = RuntimeConfig()
        assert config.python is None

    def test_accepts_python_runtime(self) -> None:
        """Should accept a configured python runtime."""
        config = RuntimeConfig(
            python=PythonRuntimeConfig(
                pyodide_version="0.29.5",
                lockfile="pyodide-lock-2026-01.json",
                limits=RuntimeLimits(),
            )
        )
        assert config.python is not None
        assert config.python.pyodide_version == "0.29.5"

    def test_rejects_extra_fields(self) -> None:
        """Should reject unknown fields, matching every sibling model."""
        with pytest.raises(ValidationError):
            RuntimeConfig(unexpected="nope")


class TestExtensionsConfigClientTools:
    """Tests for ExtensionsConfig.client_tools field."""

    def test_defaults_to_empty(self) -> None:
        """client_tools should default to an empty list."""
        config = ExtensionsConfig()
        assert config.client_tools == []

    def test_accepts_client_tools(self) -> None:
        """Should accept a list of client tool entries."""
        config = ExtensionsConfig(
            client_tools=[
                ClientToolConfig(name="execute_code", runtime="python", description="Run code."),
            ]
        )
        assert len(config.client_tools) == 1
        assert config.client_tools[0].name == "execute_code"

    def test_does_not_enforce_uniqueness_itself(self) -> None:
        """Duplicate names are allowed to construct at the ExtensionsConfig
        level: uniqueness is enforced on CommunityConfig, which can see the
        client_tools list as a whole alongside the runtime sibling field
        (see TestCommunityConfigClientTools)."""
        config = ExtensionsConfig(
            client_tools=[
                ClientToolConfig(name="dup", runtime="python", description="One."),
                ClientToolConfig(name="dup", runtime="python", description="Two."),
            ]
        )
        assert len(config.client_tools) == 2

    def test_refuses_more_tools_than_a_request_can_declare(self) -> None:
        """One tool past the cap is refused at load, where an operator sees it,
        rather than as a 422 on every message the widget then sends."""
        tools = [
            ClientToolConfig(name=f"tool_{i}", runtime="python", description="Run.")
            for i in range(MAX_CONFIGURED_CLIENT_TOOLS + 1)
        ]
        with pytest.raises(ValidationError, match="at most"):
            ExtensionsConfig(client_tools=tools)


def _python_runtime_config() -> RuntimeConfig:
    """A minimal valid RuntimeConfig with a python runtime, for reuse below."""
    return RuntimeConfig(
        python=PythonRuntimeConfig(
            pyodide_version="0.29.5",
            lockfile="pyodide-lock-2026-01.json",
            limits=RuntimeLimits(),
        )
    )


def _notebook_kwargs(**overrides: object) -> dict[str, object]:
    """Minimal valid zarr_base/dataset_page_base, for reuse below: only their
    shape matters to these tests, never a real host."""
    kwargs: dict[str, object] = {
        "zarr_base": {"production": "https://zarr.example.org"},
        "dataset_page_base": {"production": "https://example.org"},
    }
    kwargs.update(overrides)
    return kwargs


class TestCommunityConfigClientTools:
    """Tests for CommunityConfig's client_tools/runtime cross-field validator."""

    def test_no_client_tools_no_runtime_required(self) -> None:
        """A community with no client_tools should not need a runtime section."""
        config = CommunityConfig(id="test", name="Test", description="Test")
        assert config.runtime is None

    def test_runtime_optional_when_unused(self) -> None:
        """A community may configure a runtime with no client_tools using it yet."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            runtime=_python_runtime_config(),
        )
        assert config.runtime is not None
        assert config.extensions is None

    def test_client_tools_without_runtime_rejected(self) -> None:
        """client_tools set but no top-level runtime section should fail."""
        with pytest.raises(ValidationError, match="runtime"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                extensions=ExtensionsConfig(
                    client_tools=[
                        ClientToolConfig(
                            name="execute_code", runtime="python", description="Run code."
                        ),
                    ]
                ),
            )

    def test_client_tools_python_without_runtime_python_rejected(self) -> None:
        """A runtime: python client tool needs runtime.python configured."""
        with pytest.raises(ValidationError, match="runtime.python"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                extensions=ExtensionsConfig(
                    client_tools=[
                        ClientToolConfig(
                            name="execute_code", runtime="python", description="Run code."
                        ),
                    ]
                ),
                runtime=RuntimeConfig(),
            )

    def test_client_tools_with_matching_runtime_accepted(self) -> None:
        """client_tools plus a matching runtime.python should validate cleanly."""
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            extensions=ExtensionsConfig(
                client_tools=[
                    ClientToolConfig(
                        name="execute_code", runtime="python", description="Run code."
                    ),
                ]
            ),
            runtime=_python_runtime_config(),
        )
        assert config.extensions.client_tools[0].name == "execute_code"
        assert config.runtime.python is not None

    def test_rejects_duplicate_client_tool_names(self) -> None:
        """Duplicate client_tools names should be rejected on CommunityConfig."""
        with pytest.raises(ValidationError, match="Duplicate client_tools names"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                extensions=ExtensionsConfig(
                    client_tools=[
                        ClientToolConfig(name="execute_code", runtime="python", description="One."),
                        ClientToolConfig(name="execute_code", runtime="python", description="Two."),
                    ]
                ),
                runtime=_python_runtime_config(),
            )


class TestNotebookConfig:
    """Tests for the notebook.osc.earth starter config block (issue #453)."""

    def test_a_minimal_notebook_config_validates(self) -> None:
        config = NotebookConfig(
            starter="notebook/starter.ipynb", dataset_pattern="^nm[0-9]{6}$", **_notebook_kwargs()
        )
        assert config.dataset_pattern == "^nm[0-9]{6}$"

    def test_an_unanchored_pattern_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="anchored"):
            NotebookConfig(
                starter="notebook/starter.ipynb", dataset_pattern="nm[0-9]{6}", **_notebook_kwargs()
            )

    def test_a_pattern_missing_only_the_trailing_dollar_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="anchored"):
            NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9]{6}",
                **_notebook_kwargs(),
            )

    def test_a_pattern_that_does_not_compile_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="does not compile"):
            NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9{6}$",
                **_notebook_kwargs(),
            )

    def test_starter_must_be_a_relative_ipynb_path(self) -> None:
        with pytest.raises(ValidationError):
            NotebookConfig(
                starter="/etc/passwd", dataset_pattern="^nm[0-9]{6}$", **_notebook_kwargs()
            )
        with pytest.raises(ValidationError):
            NotebookConfig(
                starter="notebook/starter.json",
                dataset_pattern="^nm[0-9]{6}$",
                **_notebook_kwargs(),
            )

    def test_extra_fields_are_forbidden(self) -> None:
        with pytest.raises(ValidationError):
            NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9]{6}$",
                extra_field="nope",
                **_notebook_kwargs(),
            )

    @pytest.mark.parametrize(
        "hostile_pattern",
        [
            "^.*$",  # matches everything, including every probe below
            r'^[a-z0-9"]{1,20}$',  # a quote reachable directly in the character class
            r"^[a-z0-9\\]{1,20}$",  # a backslash reachable directly
            r"^[\s\S]{1,20}$",  # a newline and a space both reachable
        ],
    )
    def test_a_pattern_that_would_accept_a_hostile_probe_is_rejected(
        self, hostile_pattern: str
    ) -> None:
        """Defense in depth (docs/adr/0011-the-notebook-site.md): a dataset id is
        substituted unescaped into the starter's Python source, so a pattern
        this loose must never ship, independent of notebook/open.js's own
        client-side generic shape guard."""
        with pytest.raises(ValidationError, match="hostile probe"):
            NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern=hostile_pattern,
                **_notebook_kwargs(),
            )

    def test_nemars_own_pattern_accepts_no_hostile_probe(self) -> None:
        """The one pattern actually shipped today; a regression here would be
        NEMAR's own config failing to load, not merely a test fixture."""
        config = NotebookConfig(
            starter="notebook/starter.ipynb",
            dataset_pattern="^(nm|ds|on|xx)[0-9]{6}$",
            **_notebook_kwargs(),
        )
        assert config.dataset_pattern == "^(nm|ds|on|xx)[0-9]{6}$"

    def test_an_unrecognized_environment_key_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="unrecognized environment 'staging'"):
            NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9]{6}$",
                zarr_base={"staging": "https://zarr-staging.example.org"},
                dataset_page_base={"production": "https://example.org"},
            )

    @pytest.mark.parametrize(
        "malformed",
        [
            "http://zarr.example.org",  # not https
            "https://zarr.example.org/zarr",  # has a path
            "https://zarr.example.org?x=1",  # has a query
            "not-a-url",
        ],
    )
    def test_a_malformed_zarr_base_is_rejected(self, malformed: str) -> None:
        with pytest.raises(ValidationError, match="zarr_base"):
            NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9]{6}$",
                zarr_base={"production": malformed},
                dataset_page_base={"production": "https://example.org"},
            )

    def test_a_malformed_dataset_page_base_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="dataset_page_base"):
            NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9]{6}$",
                zarr_base={"production": "https://zarr.example.org"},
                dataset_page_base={"production": "https://example.org/dataset"},
            )


class TestCommunityConfigNotebook:
    """Tests for CommunityConfig's notebook/runtime.python.pyodide_version cross-check."""

    def test_no_notebook_no_pyodide_pin_required(self) -> None:
        config = CommunityConfig(id="test", name="Test", description="Test")
        assert config.notebook is None

    def test_notebook_with_matching_pyodide_pin_accepted(self) -> None:
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            notebook=NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9]{6}$",
                **_notebook_kwargs(),
            ),
            runtime=_python_runtime_config(),
        )
        assert config.notebook is not None
        assert config.runtime.python.pyodide_version == NOTEBOOK_SITE_PYODIDE_VERSION

    def test_notebook_with_no_runtime_at_all_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="One notebook site loads one Pyodide"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                notebook=NotebookConfig(
                    starter="notebook/starter.ipynb",
                    dataset_pattern="^nm[0-9]{6}$",
                    **_notebook_kwargs(),
                ),
            )

    def test_notebook_with_a_different_pyodide_pin_is_rejected(self) -> None:
        mismatched = RuntimeConfig(
            python=PythonRuntimeConfig(pyodide_version="0.28.3", limits=RuntimeLimits())
        )
        with pytest.raises(ValidationError, match="One notebook site loads one Pyodide"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                notebook=NotebookConfig(
                    starter="notebook/starter.ipynb",
                    dataset_pattern="^nm[0-9]{6}$",
                    **_notebook_kwargs(),
                ),
                runtime=mismatched,
            )


class TestCommunityConfigCapsule:
    """The capsule launcher opens the community's notebook as a tab (#470), so it
    needs a notebook section; the bubble does not."""

    def test_capsule_without_notebook_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="no notebook section is configured"):
            CommunityConfig(
                id="test",
                name="Test",
                description="Test",
                widget=WidgetConfig(launcher="capsule"),
            )

    def test_capsule_with_notebook_accepted(self) -> None:
        config = CommunityConfig(
            id="test",
            name="Test",
            description="Test",
            widget=WidgetConfig(launcher="capsule"),
            notebook=NotebookConfig(
                starter="notebook/starter.ipynb",
                dataset_pattern="^nm[0-9]{6}$",
                **_notebook_kwargs(),
            ),
            runtime=_python_runtime_config(),
        )
        assert config.widget.launcher == "capsule"

    def test_bubble_needs_no_notebook(self) -> None:
        config = CommunityConfig(
            id="test", name="Test", description="Test", widget=WidgetConfig(launcher="bubble")
        )
        assert config.notebook is None


def _slug_only_models() -> list[str]:
    """Offered models' OpenRouter slugs that `normalize_model` does not resolve as aliases."""
    slugs = []
    for slug in OPENROUTER_MODEL_IDS.values():
        try:
            normalize_model(slug)
        except ValueError:
            slugs.append(slug)
    return slugs


class TestDefaultModelThatIsAnOpenRouterSlug:
    """An offered model's slug loads, but only the OpenRouter path can run it."""

    def test_there_are_slugs_to_check(self) -> None:
        assert _slug_only_models(), "every offered model's slug is an alias: nothing to warn about"

    @pytest.mark.parametrize("slug", _slug_only_models())
    def test_an_offered_models_slug_warns_and_names_the_id_to_use(self, slug: str) -> None:
        offered = next(m for m, s in OPENROUTER_MODEL_IDS.items() if s == slug)
        with pytest.warns(UserWarning, match="OpenRouter slug of the offered model") as caught:
            config = CommunityConfig(id="d", name="D", description="x", default_model=slug)
        assert config.default_model == slug  # still loads: a warning, not an error
        assert f"default_model: {offered}" in str(caught[0].message)

    @pytest.mark.parametrize("variant", OPENROUTER_ROUTING_VARIANTS)
    def test_a_routing_variant_of_such_a_slug_warns_too(self, variant: str) -> None:
        slug = _slug_only_models()[0]
        with pytest.warns(UserWarning, match="OpenRouter slug of the offered model"):
            CommunityConfig(id="d", name="D", description="x", default_model=f"{slug}:{variant}")

    def test_a_catalog_variant_is_a_different_model_and_does_not_warn(self) -> None:
        slug = _slug_only_models()[0]
        with warnings.catch_warnings():
            warnings.simplefilter("error", UserWarning)
            CommunityConfig(id="d", name="D", description="x", default_model=f"{slug}:free")

    def test_a_slug_that_is_also_an_alias_does_not_warn(self) -> None:
        """`anthropic/claude-haiku-4.5` resolves on every path."""
        aliased = [s for s in OPENROUTER_MODEL_IDS.values() if s not in _slug_only_models()]
        assert aliased
        for slug in aliased:
            with warnings.catch_warnings():
                warnings.simplefilter("error", UserWarning)
                CommunityConfig(id="d", name="D", description="x", default_model=slug)

    def test_any_other_slug_is_left_alone(self) -> None:
        with warnings.catch_warnings():
            warnings.simplefilter("error", UserWarning)
            CommunityConfig(
                id="d", name="D", description="x", default_model="some-lab/their-own-model"
            )


class TestModelInstructions:
    """``model_instructions``: extra system-prompt text for particular models."""

    def _config(self, **instructions: str) -> CommunityConfig:
        return CommunityConfig(
            id="instr-test", name="Instructions", description="x", model_instructions=instructions
        )

    def test_defaults_to_none(self) -> None:
        assert self._config().model_instructions == {}

    def test_keys_are_stored_under_the_id_they_resolve_to(self) -> None:
        config = self._config(**{"us.openai.gpt-6-luna": "  Be brief.  "})
        assert config.model_instructions == {"openai.gpt-6-luna": "Be brief."}

    def test_a_claude_model_can_be_tuned_too(self) -> None:
        config = self._config(**{"claude-sonnet-5": "Be thorough."})
        assert config.model_instructions == {"claude-sonnet-5-5": "Be thorough."}

    def test_an_unknown_model_is_an_error_not_a_silent_no_op(self) -> None:
        with pytest.raises(ValidationError, match="not an offered model"):
            self._config(**{"openai.gpt-oss-120": "A typo in the id."})

    def test_two_names_for_one_model_are_an_error(self) -> None:
        with pytest.raises(ValidationError, match="twice"):
            self._config(**{"openai.gpt-6-luna": "One.", "us.openai.gpt-6-luna": "Two."})

    def test_empty_text_is_an_error(self) -> None:
        with pytest.raises(ValidationError, match="empty"):
            self._config(**{"openai.gpt-6-luna": "   "})

    @pytest.mark.parametrize("key", ["", "   ", "\t"])
    def test_a_blank_key_is_an_error_not_the_default_model(self, key: str) -> None:
        """normalize_model reads "" as the default (Haiku): it would be filed there silently."""
        with pytest.raises(ValidationError, match="empty; name an offered model"):
            self._config(**{key: "Be brief."})

    def test_text_beyond_the_limit_is_an_error(self) -> None:
        with pytest.raises(ValidationError, match="too long"):
            self._config(**{"openai.gpt-6-luna": "x" * (MODEL_INSTRUCTIONS_MAX_LENGTH + 1)})

    def test_text_at_the_limit_is_accepted(self) -> None:
        config = self._config(**{"openai.gpt-6-luna": "x" * MODEL_INSTRUCTIONS_MAX_LENGTH})
        assert len(config.model_instructions["openai.gpt-6-luna"]) == MODEL_INSTRUCTIONS_MAX_LENGTH

    def test_a_bedrock_model_is_a_valid_default_model_that_warns_of_its_fallback(self) -> None:
        with pytest.warns(UserWarning, match="served from Amazon Bedrock") as caught:
            config = CommunityConfig(
                id="d", name="D", description="x", default_model="openai.gpt-6-luna"
            )
        assert config.default_model == "openai.gpt-6-luna"
        assert "Claude default" in str(caught[0].message)

    def test_the_bedrock_warning_names_the_keys_and_each_outcome(self) -> None:
        """What it says happens is what routing does: see test_bedrock_routing.py."""
        with pytest.warns(UserWarning, match="served from Amazon Bedrock") as caught:
            CommunityConfig(id="d", name="D", description="x", default_model="openai.gpt-6-luna")
        text = str(caught[0].message)
        for needle in (
            "AWS_BEARER_TOKEN_BEDROCK",
            "ANTHROPIC_API_KEY",
            "OPENROUTER_API_KEY",
            "Claude default",
            "HTTP 500",
            "OpenRouter slug",
        ):
            assert needle in text, needle

    def test_a_claude_default_does_not_warn(self) -> None:
        with warnings.catch_warnings():
            warnings.simplefilter("error", UserWarning)
            CommunityConfig(id="d", name="D", description="x", default_model=HAIKU)

    @pytest.mark.parametrize(
        "model",
        [
            "openai.gpt-oss-120b-1:0",
            "openai/gpt-oss-120b:free",
            "qwen/qwen3-next-80b-a3b:nitro",
            "openai/gpt-5.2:nitro:exacto",
            "poolside/laguna-s-2.1:free:nitro",
        ],
    )
    def test_a_model_id_may_end_in_a_variant(self, model: str) -> None:
        """Bedrock's invoke id for gpt-oss-120b is an alias of an offered model."""
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            config = CommunityConfig(id="d", name="D", description="x", default_model=model)
        assert config.default_model == model

    @pytest.mark.parametrize("model", ["model:", ":free", "a::b", "bad model", "a/b/c:d"])
    def test_other_shapes_are_still_rejected(self, model: str) -> None:
        with pytest.raises(ValidationError, match="Invalid model name"):
            CommunityConfig(id="d", name="D", description="x", default_model=model)


def _routing_kwargs(**overrides: object) -> dict[str, object]:
    """A community that can run code, which is what model routing needs, plus overrides."""
    kwargs: dict[str, object] = {
        "id": "routed",
        "name": "Routed",
        "description": "Routes turns between two models",
        "extensions": ExtensionsConfig(
            client_tools=[
                ClientToolConfig(name="execute_code", runtime="python", description="Run code.")
            ]
        ),
        "runtime": _python_runtime_config(),
    }
    kwargs.update(overrides)
    return kwargs


class TestModelRoutingConfig:
    """`quick_model` and `analysis_model` (issue #670, plan E8.1)."""

    def test_neither_set_is_an_ordinary_community(self) -> None:
        config = CommunityConfig(id="plain", name="Plain", description="No routing")
        assert config.quick_model is None
        assert config.analysis_model is None

    def test_both_set_with_execute_code_loads(self) -> None:
        config = CommunityConfig(**_routing_kwargs(quick_model="haiku", analysis_model="sonnet"))
        assert config.quick_model == "haiku"
        assert config.analysis_model == "sonnet"

    @pytest.mark.parametrize("only", ["quick_model", "analysis_model"])
    def test_one_without_the_other_is_rejected(self, only: str) -> None:
        with pytest.raises(ValidationError, match="both be set or both unset"):
            CommunityConfig(**_routing_kwargs(**{only: "haiku"}))

    @pytest.mark.parametrize("field", ["quick_model", "analysis_model"])
    def test_a_model_that_does_not_resolve_is_rejected(self, field: str) -> None:
        kwargs = {"quick_model": "haiku", "analysis_model": "sonnet", field: "not-a-model"}
        with pytest.raises(ValidationError, match="not an offered model"):
            CommunityConfig(**_routing_kwargs(**kwargs))

    def test_a_model_is_resolved_through_normalize_model(self) -> None:
        """A class name and the id it stands for are both accepted, as for default_model."""
        config = CommunityConfig(**_routing_kwargs(quick_model=HAIKU, analysis_model="sonnet"))
        assert normalize_model(config.quick_model) == HAIKU
        assert normalize_model(config.analysis_model) == normalize_model("sonnet")

    def test_without_an_execute_code_client_tool_is_rejected(self) -> None:
        with pytest.raises(ValidationError, match="execute_code"):
            CommunityConfig(
                id="nocode", name="N", description="x", quick_model="haiku", analysis_model="sonnet"
            )

    def test_a_client_tool_that_is_not_execute_code_is_not_enough(self) -> None:
        other = ExtensionsConfig(
            client_tools=[ClientToolConfig(name="other", runtime="python", description="Run.")]
        )
        with pytest.raises(ValidationError, match="execute_code"):
            CommunityConfig(
                **_routing_kwargs(extensions=other, quick_model="haiku", analysis_model="sonnet")
            )

    def test_start_analysis_cannot_be_configured(self) -> None:
        with pytest.raises(ValidationError, match="reserved"):
            ClientToolConfig(name="start_analysis", runtime="python", description="Run.")

    def test_plan_first_instructions_load_beside_the_pair(self) -> None:
        config = CommunityConfig(
            **_routing_kwargs(
                quick_model="haiku", analysis_model="sonnet", plan_first_instructions="Plan."
            )
        )
        assert config.plan_first_instructions == "Plan."
        assert (
            CommunityConfig(
                **_routing_kwargs(quick_model="haiku", analysis_model="sonnet")
            ).plan_first_instructions
            is None
        )

    def test_plan_first_instructions_without_the_pair_are_rejected(self) -> None:
        with pytest.raises(ValidationError, match="plan_first_instructions"):
            CommunityConfig(**_routing_kwargs(plan_first_instructions="Plan."))

    @pytest.mark.parametrize("blank", ["", "   \n"])
    def test_blank_plan_first_instructions_are_rejected(self, blank: str) -> None:
        with pytest.raises(ValidationError, match="must not be blank"):
            CommunityConfig(
                **_routing_kwargs(
                    quick_model="haiku", analysis_model="sonnet", plan_first_instructions=blank
                )
            )

    def test_propose_plan_cannot_be_configured(self) -> None:
        with pytest.raises(ValidationError, match="reserved"):
            ClientToolConfig(name="propose_plan", runtime="python", description="Run.")

    def test_nemar_routes_haiku_to_sonnet(self) -> None:
        config = CommunityConfig.from_yaml(
            Path(__file__).parents[3] / "src" / "assistants" / "nemar" / "config.yaml"
        )
        assert config.quick_model == "haiku"
        assert config.analysis_model == "sonnet"
        assert normalize_model(config.quick_model) == HAIKU
