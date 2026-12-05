"""HED-specific specialized tools.

These are tools that cannot be auto-generated from YAML config because
they require specialized logic (API calls, CLI tools, etc.):

- validate_hed_string: Validate HED annotations via hedtools.org API
- suggest_hed_tags: Suggest candidate tags with hed-lsp's keyword and schema lookup
- get_hed_schema_versions: Get available HED schema versions

Generic tools (doc retrieval, knowledge search) are auto-generated
by CommunityAssistant based on the YAML config.
"""

import json
import logging
import os
import re
import shutil
import subprocess
from typing import Any

import httpx
from langchain_core.tools import tool

logger = logging.getLogger(__name__)


def _get_session_info(base_url: str = "https://hedtools.org/hed") -> tuple[str, str]:
    """Get session cookie and CSRF token from hedtools.org.

    Args:
        base_url: Base URL for HED tools

    Returns:
        Tuple of (cookie_value, csrf_token)

    Raises:
        httpx.HTTPError: If session setup fails
    """
    csrf_url = f"{base_url}/services"

    response = httpx.get(csrf_url, timeout=10.0, follow_redirects=True)
    response.raise_for_status()

    # Extract cookie from Set-Cookie header
    cookie = response.cookies.get("session")
    if not cookie:
        # Try getting from Set-Cookie header directly
        set_cookie = response.headers.get("set-cookie", "")
        cookie_match = re.search(r"session=([^;]+)", set_cookie)
        cookie = cookie_match.group(1) if cookie_match else ""

    if not cookie:
        raise ValueError("Failed to obtain session cookie from hedtools.org")

    # Extract CSRF token from HTML response
    # Format: <input type="hidden" name="csrf_token" value="TOKEN_HERE"/>
    html = response.text
    csrf_match = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    if not csrf_match:
        raise ValueError("Failed to extract CSRF token from hedtools.org response")

    csrf_token = csrf_match.group(1)

    return cookie, csrf_token


# A library schema as hedtools.org expects it next to the standard version: a namespace
# prefix, the library name and its version, as in "la:lang_1.2.0" or "sc:score_2.2.0".
_LIBRARY_SCHEMA_RE = re.compile(r"^[a-z][a-z0-9]*:[a-z][a-z0-9]*_\d+\.\d+\.\d+$")


@tool
def validate_hed_string(
    hed_string: str,
    schema_version: str = "8.5.0",
    library_schemas: list[str] | None = None,
) -> dict[str, Any]:
    """Validate a HED annotation string using the hedtools.org API.

    **Primary Use**: Self-check tool for the agent to validate examples BEFORE showing to users.

    **Workflow**:
    1. Generate an example HED string based on documentation
    2. Call this tool to validate the example
    3. If valid: Present to user
    4. If invalid: Fix based on error messages, then validate again
    5. If tool fails (API error): Tell the user you cannot validate right now. Do NOT present unvalidated tags.

    Args:
        hed_string: The HED annotation string to validate (e.g., "Onset, Sensory-event")
        schema_version: Standard HED schema version to validate against (default: "8.5.0").
            A partnered library named alone, such as "lang_1.2.0", is also accepted;
            its tags and the standard tags are then written without a prefix.
        library_schemas: Library schemas to load with the standard schema, each as
            "<prefix>:<library>_<version>", for example ["la:lang_1.2.0"] or
            ["sc:score_2.2.0"]. Tags from a library carry its prefix in the string
            ("la:Word"). Without this, every prefixed tag fails with
            TAG_NAMESPACE_PREFIX_INVALID.

    Returns:
        dict with:
            - valid (bool): Whether the string is valid
            - errors (str): Error messages if invalid, empty if valid
            - schema_version (str): Schema version used for validation

    Example:
        >>> result = validate_hed_string("Onset, Sensory-event")
        >>> if result["valid"]:
        ...     print("Safe to show this example to user!")
        ... else:
        ...     print(f"Fix needed: {result['errors']}")
    """
    base_url = "https://hedtools.org/hed"
    url = f"{base_url}/services_submit"

    libraries = [lib.strip() for lib in library_schemas or []]
    malformed = [lib for lib in libraries if not _LIBRARY_SCHEMA_RE.match(lib)]
    if malformed:
        return {
            "valid": False,
            "errors": f"Malformed library schema {malformed}: write each as "
            '"<prefix>:<library>_<version>", for example "la:lang_1.2.0". '
            "Call get_hed_schema_versions for the library versions hedtools.org has.",
            "schema_version": schema_version,
        }
    # hedtools.org loads a library only when schema_version is a list that also names
    # the standard version; a single string loads that one schema.
    requested: str | list[str] = [schema_version, *libraries] if libraries else schema_version
    requested_label = json.dumps(requested) if libraries else schema_version

    try:
        # Get session cookie and CSRF token
        cookie, csrf_token = _get_session_info(base_url)

        # Prepare payload (service name changed from docs - API uses strings_validate)
        payload = {
            "service": "strings_validate",
            "schema_version": requested,
            "string_list": [hed_string],
            "check_for_warnings": False,
        }

        # Make request with CSRF protection headers
        headers = {
            "X-CSRFToken": csrf_token,
            "Cookie": f"session={cookie}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

        response = httpx.post(url, json=payload, headers=headers, timeout=30.0)
        response.raise_for_status()
        result = response.json()

        # A schema that cannot be loaded (an unknown version, a library without its
        # prefix) comes back as error_type and error_msg with no results.
        if result.get("error_type"):
            return {
                "valid": False,
                "errors": f"hedtools.org could not validate with schema {requested_label}: "
                f"{result.get('error_msg') or result['error_type']}",
                "schema_version": requested_label,
            }

        results = result.get("results", {})
        msg_category = results.get("msg_category", "error")

        if msg_category == "success":
            return {
                "valid": True,
                "errors": "",
                "schema_version": results.get("schema_version", requested_label),
            }
        else:
            return {
                "valid": False,
                "errors": results.get("data", "Unknown validation error"),
                "schema_version": results.get("schema_version", requested_label),
            }

    except httpx.HTTPError as e:
        logger.warning("HED validation API error: %s", e)
        return {
            "valid": False,
            "errors": "Validation service is temporarily unavailable. "
            "Do NOT present unvalidated HED tags to users. "
            "Tell the user you cannot validate right now.",
            "schema_version": requested_label,
        }
    except Exception:
        logger.exception("Unexpected error during HED validation")
        return {
            "valid": False,
            "errors": "Validation failed due to an internal error. "
            "Do NOT present unvalidated HED tags to users. "
            "Tell the user you cannot validate right now.",
            "schema_version": requested_label,
        }


def _hed_suggest_env() -> dict[str, str]:
    """Environment for the hed-suggest process: PATH, so `node` is found, and nothing else.

    The server process holds the model provider keys and other secrets, and the lookup
    needs none of them.
    """
    return {"PATH": os.environ.get("PATH", os.defpath)}


@tool
def suggest_hed_tags(search_terms: list[str], top_n: int = 10) -> dict[str, Any]:
    """Suggest candidate HED tags for short search terms.

    Use this tool to find HED tags that may match a concept in an event description.
    It runs hed-lsp's hed-suggest program, which is a keyword lookup, not an embedding
    search: every word of a term is looked up in a map of common neuroscience words,
    then the whole term is matched as a substring of the tag names in the HED schema.
    Short, concrete terms of one or two words work best ("press", "button press",
    "flash"); a sentence matches almost nothing.

    The suggestions are candidates, not valid tags. The keyword map is not checked
    against the schema, so some suggestions are not tags in HED 8.4.0 (for example
    "Button" and "Flash"). Always check the final annotation with validate_hed_string.

    **Workflow**:
    1. User describes events in natural language (e.g., "button press", "visual flash")
    2. Call this tool with a short term for each concept
    3. Use the suggested tags to construct HED annotation strings
    4. Validate the final string with validate_hed_string before showing to user

    Args:
        search_terms: List of short search terms, one per concept
                     (e.g., ["button press", "visual stimulus", "response"]).
                     A term that starts with "-" is not looked up and gets an
                     empty list.
        top_n: Maximum number of suggestions per term (default: 10)

    Returns:
        dict mapping each search term to a list of suggested HED tags.
        If hed-suggest is unavailable or fails, includes an "error" key
        with a message and empty lists for each term.

    Example:
        >>> result = suggest_hed_tags(["button press", "visual flash"])
        >>> print(result)
        {
            "button press": ["Button", "Response-button", "Mouse-button", "Press"],
            "visual flash": ["Flash", "Flickering", "Visual-presentation"]
        }
    """
    # Try to find hed-suggest CLI
    # 1. Check if it's in PATH (global install)
    # 2. Check configured path via HED_LSP_PATH env var
    # 3. Check common local dev path
    cli_path = shutil.which("hed-suggest")

    if not cli_path:
        # Check env var for local dev path
        hed_lsp_path = os.environ.get("HED_LSP_PATH")
        if hed_lsp_path:
            candidate = os.path.join(hed_lsp_path, "server", "out", "cli.js")
            if os.path.exists(candidate):
                cli_path = candidate

    if not cli_path:
        # Check common local dev path
        dev_path = os.path.expanduser("~/Documents/git/HED/hed-lsp/server/out/cli.js")
        if os.path.exists(dev_path):
            cli_path = dev_path

    if not cli_path:
        logger.warning("hed-suggest CLI not found; tag suggestions unavailable")
        return {
            "error": "Tag suggestion tool is not available. "
            "You MUST use validate_hed_string to verify any tags you want to use.",
            **{term: [] for term in search_terms},
        }

    # hed-suggest reads every argument that starts with "-" as an option, so a term such
    # as "--semantic" would switch its mode. Those terms are not looked up and map to [].
    skipped = {term: [] for term in search_terms if term.startswith("-")}
    queries = [term for term in search_terms if term not in skipped]
    if skipped and not queries:
        return skipped

    try:
        # Build command
        cmd = ["node", cli_path] if cli_path.endswith(".js") else [cli_path]
        cmd.extend(["--json", "--top", str(top_n)])
        cmd.extend(queries)

        # Run CLI
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=30,
            env=_hed_suggest_env(),
        )

        if result.returncode != 0:
            logger.warning(
                "hed-suggest CLI failed with exit code %d: %s",
                result.returncode,
                result.stderr[:200] if result.stderr else "(no stderr)",
            )
            return {
                "error": "Tag suggestion tool failed. "
                "You MUST use validate_hed_string to verify any tags you want to use.",
                **{term: [] for term in search_terms},
            }

        # Parse JSON from stdout
        output = json.loads(result.stdout)
        return {**output, **skipped}

    except subprocess.TimeoutExpired:
        logger.error("hed-suggest CLI timed out after 30 seconds")
        return {
            "error": "Tag suggestion tool timed out. "
            "You MUST use validate_hed_string to verify any tags you want to use.",
            **{term: [] for term in search_terms},
        }
    except json.JSONDecodeError as e:
        logger.error("hed-suggest CLI returned invalid JSON: %s", e)
        return {
            "error": "Tag suggestion tool returned invalid data. "
            "You MUST use validate_hed_string to verify any tags you want to use.",
            **{term: [] for term in search_terms},
        }
    except Exception:
        logger.exception("Unexpected error in suggest_hed_tags")
        return {
            "error": "Tag suggestion tool encountered an error. "
            "You MUST use validate_hed_string to verify any tags you want to use.",
            **{term: [] for term in search_terms},
        }


@tool
def get_hed_schema_versions() -> dict[str, Any]:
    """Get list of available HED schema versions from hedtools.org.

    Use this to check which schema versions are available for validation.
    Most users should use the latest stable version (currently 8.5.0).

    Returns:
        dict with:
            - versions (list[str]): List of available schema versions
            - error (str): Error message if request failed

    Example:
        >>> result = get_hed_schema_versions()
        >>> print(result["versions"][:5])
        ['8.5.0', '8.4.0', '8.3.0', '8.2.0', '8.1.0']
    """
    url = "https://hedtools.org/hed/schema_versions"

    try:
        response = httpx.get(url, timeout=10.0, follow_redirects=True)
        response.raise_for_status()
        result = response.json()

        versions = result.get("schema_version_list", [])
        return {"versions": versions, "error": ""}

    except httpx.HTTPError as e:
        logger.warning("Failed to get HED schema versions from hedtools.org: %s", e)
        return {"versions": [], "error": f"API error: {e}"}
    except Exception as e:
        logger.exception("Unexpected error getting HED schema versions")
        return {"versions": [], "error": f"Failed to get versions: {e}"}


# Export for plugin discovery
__all__ = ["validate_hed_string", "suggest_hed_tags", "get_hed_schema_versions"]
