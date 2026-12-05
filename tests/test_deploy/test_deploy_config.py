"""Tests for deployment configuration files (Phase 3, issue #363).

These parse the files directly rather than eyeballing them, since nobody
runs deploy/docker-compose.yml or .env.example until a deploy breaks.
"""

import re
import subprocess
from pathlib import Path

import pytest
import yaml

from src.api.config import Settings

REPO_ROOT = Path(__file__).resolve().parents[2]

# Matches the `${VAR:-default}` / `${VAR:-}` compose interpolation form.
_VAR_DEFAULT_INTERPOLATION = re.compile(r"\$\{[A-Za-z_][A-Za-z0-9_]*:-")


class TestDockerComposeModelConfig:
    """deploy/docker-compose.yml must not shadow DEFAULT_MODEL from ../.env.

    The environment: block previously hard-coded DEFAULT_MODEL and
    DEFAULT_MODEL_PROVIDER with stale OpenRouter defaults. Because compose
    interpolates ${DEFAULT_MODEL} from deploy/.env (which does not exist),
    that stale default always won over whatever the real .env said.
    Letting env_file supply them instead is both correct and less to keep
    in sync.
    """

    def test_environment_block_sets_no_default_model(self) -> None:
        compose_path = REPO_ROOT / "deploy" / "docker-compose.yml"
        compose = yaml.safe_load(compose_path.read_text())

        environment = compose["services"]["osa"].get("environment") or []
        env_keys = {entry.split("=", 1)[0] for entry in environment}

        assert "DEFAULT_MODEL" not in env_keys
        assert "DEFAULT_MODEL_PROVIDER" not in env_keys

    def test_uses_env_file_for_the_real_env(self) -> None:
        compose_path = REPO_ROOT / "deploy" / "docker-compose.yml"
        compose = yaml.safe_load(compose_path.read_text())

        assert compose["services"]["osa"]["env_file"] == ["../.env"]

    def test_environment_block_never_uses_var_default_interpolation(self) -> None:
        """No environment: entry may use the ``${VAR:-...}`` interpolation form.

        That form resolves at compose time from the shell (or
        deploy/.env, which does not exist), NOT from env_file, and
        overrides whatever env_file provides. Verified directly with
        `docker compose config`: given env_file providing
        REAL_SECRET=value-from-env-file, an environment: entry of
        ``- REAL_SECRET=${REAL_SECRET:-}`` renders as REAL_SECRET: ""
        regardless. This is exactly how DEFAULT_MODEL used to pin a
        stale openai/gpt-oss-120b default over whatever ../.env said,
        and the same defect applied to every other entry that used to
        be declared this way (API keys included).

        Asserted over whatever the environment: block currently
        contains, not a hardcoded list of names, so a future addition
        of the same shape fails this test too.
        """
        compose_path = REPO_ROOT / "deploy" / "docker-compose.yml"
        compose = yaml.safe_load(compose_path.read_text())

        environment = compose["services"]["osa"].get("environment") or []
        offending = [entry for entry in environment if _VAR_DEFAULT_INTERPOLATION.search(entry)]
        assert offending == [], (
            f"These environment: entries use ${{VAR:-...}} interpolation, "
            f"which silently overrides env_file at compose time: {offending}"
        )


class TestEnvExampleCoversAnthropicSettings:
    """Every ANTHROPIC_* field on Settings must appear in .env.example.

    A drift test: if a new anthropic_* field is added to Settings without
    documenting it, the first deploy after that change is missed silently.
    Iterates the real Settings model fields rather than hardcoding the
    variable names, per .rules/testing_guidelines.md.
    """

    def test_every_anthropic_settings_field_is_documented(self) -> None:
        env_example_path = REPO_ROOT / ".env.example"
        env_example = env_example_path.read_text()

        anthropic_fields = [name for name in Settings.model_fields if name.startswith("anthropic_")]
        assert anthropic_fields, "Expected at least one anthropic_* Settings field"

        documented_vars = {
            line.split("=", 1)[0].strip()
            for line in env_example.splitlines()
            if "=" in line and not line.strip().startswith("#")
        }

        missing = [name.upper() for name in anthropic_fields if name.upper() not in documented_vars]
        assert missing == [], f"Undocumented ANTHROPIC_* env vars in .env.example: {missing}"

    def test_default_model_is_an_offered_claude_model(self) -> None:
        """DEFAULT_MODEL and TEST_MODEL in .env.example must name an offered Claude model:
        by id, or by class (``haiku``), which resolves to the id the platform runs today."""
        from src.core.services.anthropic_models import BEDROCK_MODELS, normalize_model

        env_example_path = REPO_ROOT / ".env.example"
        values = {}
        for line in env_example_path.read_text().splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            key, _, value = stripped.partition("=")
            values[key.strip()] = value.strip()

        for name in ("DEFAULT_MODEL", "TEST_MODEL"):
            assert name in values, name
            assert normalize_model(values[name]) not in BEDROCK_MODELS, name


class TestEveryLaunchPathNamesItsDeployment:
    """Production is named, never inferred (docs/adr/0013-the-chat-follows-its-deployment.md).

    Both containers read one shared .env, so a production container that left its
    deployment to ROOT_PATH would resolve develop's staging hosts the day that file
    held ``ROOT_PATH=/osa-dev``.
    """

    @staticmethod
    def _selected(script: str, environment: str) -> str:
        """Run the script's own environment-selection block, and nothing else of it."""
        text = (REPO_ROOT / "deploy" / script).read_text()
        start = text.index('if [ "$ENVIRONMENT" = "dev" ]; then')
        block = text[start : text.index("\nfi\n", start) + len("\nfi\n")]
        result = subprocess.run(
            ["bash", "-c", f'{block}\nprintf %s "$OSA_DEPLOYMENT_NAME"'],
            env={"ENVIRONMENT": environment, "PATH": "/usr/bin:/bin"},
            capture_output=True,
            text=True,
            check=True,
        )
        return result.stdout

    @pytest.mark.parametrize("script", ["auto-update.sh", "deploy.sh"])
    def test_each_branch_names_its_deployment(self, script: str) -> None:
        assert self._selected(script, "dev") == "develop"
        assert self._selected(script, "prod") == "production"

    @pytest.mark.parametrize("script", ["auto-update.sh", "deploy.sh"])
    def test_the_container_is_started_with_it(self, script: str) -> None:
        text = (REPO_ROOT / "deploy" / script).read_text()
        assert 'ENV_OVERRIDE="-e OSA_DEPLOYMENT=${OSA_DEPLOYMENT_NAME}"' in text
        assert "${ENV_OVERRIDE}" in text[text.index("docker run -d") :]

    def test_the_dev_script_names_develop(self) -> None:
        text = (REPO_ROOT / "deploy" / "auto-update-dev.sh").read_text()
        assert "-e OSA_DEPLOYMENT=develop" in text[text.index("docker run -d") :]

    def test_compose_names_production(self) -> None:
        compose = yaml.safe_load((REPO_ROOT / "deploy" / "docker-compose.yml").read_text())
        assert "OSA_DEPLOYMENT=production" in compose["services"]["osa"]["environment"]


_DEPLOY_SCRIPTS = sorted(
    path.name for path in (REPO_ROOT / "deploy").glob("*.sh") if "docker run -d" in path.read_text()
)


class TestHedLspNetworkAttach:
    """Every container a deploy script starts joins the hed-lsp network and probes the daemon.

    suggest_hed_tags reaches the daemon at http://hed-lsp:38530 on hedtools; a script that
    starts a container without the attach leaves the tool answering "not available".
    """

    def test_the_scripts_that_start_containers_are_found(self) -> None:
        assert {"auto-update-dev.sh", "auto-update.sh", "deploy.sh"} <= set(_DEPLOY_SCRIPTS)

    @pytest.mark.parametrize("script", _DEPLOY_SCRIPTS)
    def test_every_docker_run_is_followed_by_the_attach(self, script: str) -> None:
        text = (REPO_ROOT / "deploy" / script).read_text()
        assert "docker network connect hed-lsp" in text
        assert 'docker exec "${CONTAINER_NAME}" python -c "${HED_LSP_PROBE}"' in text
        assert "/v1/health" in text
        starts = [m.start() for m in re.finditer(r"docker run -d", text)]
        for start, end in zip(starts, [*starts[1:], len(text)], strict=True):
            following = text[start:end]
            assert re.search(r"^\s*connect_hed_lsp_network\s*$", following, re.MULTILINE), (
                f"{script}: the docker run -d at offset {start} is not followed by "
                "connect_hed_lsp_network"
            )
