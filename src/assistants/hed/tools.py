"""HED-specific specialized tools.

These are tools that cannot be auto-generated from YAML config because
they require specialized logic (API calls, CLI tools, etc.):

- validate_hed_string: Validate HED annotations via hedtools.org API
- suggest_hed_tags: Suggest candidate tags from the hed-lsp daemon's keyword and schema lookup
- get_hed_schema_versions: Get available HED schema versions

Generic tools (doc retrieval, knowledge search) are auto-generated
by CommunityAssistant based on the YAML config.
"""

import json
import logging
import re
import time
from typing import Any

import httpx
from langchain_core.tools import tool

from src.api.config import get_settings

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


_SUGGEST_TIMEOUT_S = 10.0
# A 429 or 503 is retried once when the daemon asks for a wait this short or shorter;
# a longer wait would stall the conversation, so the tool answers with an error instead.
_MAX_RETRY_AFTER_S = 5
# The daemon's limits on one request (hed-lsp docs/daemon.md, "POST /v1/suggest").
_MAX_QUERIES = 50
_MAX_TOP = 50
_VALIDATE_INSTRUCTION = "You MUST use validate_hed_string to verify any tags you want to use."


def _suggest_error(message: str, search_terms: list[str]) -> dict[str, Any]:
    """The error result: a message, the validation instruction, and an empty list per term."""
    return {"error": f"{message} {_VALIDATE_INSTRUCTION}", **{term: [] for term in search_terms}}


def _retry_after_seconds(response: httpx.Response) -> int | None:
    """The whole seconds of a Retry-After header, or None when it is absent or not a number."""
    value = response.headers.get("Retry-After", "").strip()
    if not value.isdecimal():
        return None
    try:
        return int(value)
    except ValueError:
        return None


def _post_suggest(url: str, payload: dict[str, Any]) -> httpx.Response:
    """POST to the daemon, retrying once on 429 or 503 when Retry-After is short."""
    response = httpx.post(url, json=payload, timeout=_SUGGEST_TIMEOUT_S)
    if response.status_code in (429, 503):
        wait = _retry_after_seconds(response)
        if wait is not None and wait <= _MAX_RETRY_AFTER_S:
            logger.info("hed-lsp daemon answered %d; retrying in %d s", response.status_code, wait)
            time.sleep(wait)
            response = httpx.post(url, json=payload, timeout=_SUGGEST_TIMEOUT_S)
    return response


def _daemon_error(response: httpx.Response) -> dict[str, Any]:
    """The daemon's error object ({code, message, details}), or {} when the body has none."""
    try:
        body = response.json()
    except ValueError:
        return {}
    error = body.get("error") if isinstance(body, dict) else None
    return error if isinstance(error, dict) else {}


@tool
def suggest_hed_tags(
    search_terms: list[str],
    top_n: int = 10,
    schema_version: str = "8.5.0",
    library_schemas: list[str] | None = None,
) -> dict[str, Any]:
    """Suggest candidate HED tags for short search terms.

    Use this tool to find HED tags that may match a concept in an event description.
    It asks the hed-lsp daemon, which runs a keyword lookup, not an embedding search:
    every word of a term is looked up in a map of common neuroscience words, then the
    whole term is matched against the tag names in the schema. Short, concrete terms of
    one or two words work best ("press", "button press", "flash"); a sentence matches
    almost nothing.

    The suggestions are candidates, not valid tags. The keyword map is not checked
    against the schema, so some suggestions are not tags in HED 8.5.0 (for example
    "Button" and "Flash"). Always check the final annotation with validate_hed_string,
    with the same schema_version and library_schemas.

    **Workflow**:
    1. User describes events in natural language (e.g., "button press", "visual flash")
    2. Call this tool with a short term for each concept
    3. Use the suggested tags to construct HED annotation strings
    4. Validate the final string with validate_hed_string before showing to user

    Args:
        search_terms: List of short search terms, one per concept
                     (e.g., ["button press", "visual stimulus", "response"]).
                     At most 50 terms per call.
        top_n: Maximum number of suggestions per term (default: 10; held to 1 to 50)
        schema_version: Standard HED schema version to search (default: "8.5.0").
        library_schemas: Library schemas to search with the standard schema, each as
            "<prefix>:<library>_<version>", for example ["la:lang_1.2.0"] or
            ["sc:score_2.2.0"]. Library suggestions carry the prefix ("la:Noun").
            Only some combinations are served; an unserved one returns an error that
            lists the served schemas.

    Returns:
        dict mapping each search term to a list of suggested HED tags.
        If the daemon is unavailable or refuses the request, includes an "error" key
        with a message and empty lists for each term. If only some terms fail, those
        terms get empty lists and the "error" key names them.

    Example:
        >>> result = suggest_hed_tags(["button press"])
        >>> print(result)
        {"button press": ["Button", "Response-button", "Mouse-button", "Press"]}
        >>> suggest_hed_tags(["noun"], library_schemas=["la:lang_1.2.0"])
        {"noun": ["la:Noun-class", "la:Noun", "la:Noun-phrase", ...]}
    """
    libraries = [lib.strip() for lib in library_schemas or []]
    malformed = [lib for lib in libraries if not _LIBRARY_SCHEMA_RE.match(lib)]
    if malformed:
        return _suggest_error(
            f"Malformed library schema {malformed}: write each as "
            '"<prefix>:<library>_<version>", for example "la:lang_1.2.0".',
            search_terms,
        )
    if len(search_terms) > _MAX_QUERIES:
        return _suggest_error(
            f"At most {_MAX_QUERIES} search terms per call; split them into several calls.",
            search_terms,
        )
    spec = ",".join([schema_version.strip(), *libraries])
    top = max(1, min(_MAX_TOP, top_n))

    url = f"{get_settings().hed_lsp_url.rstrip('/')}/v1/suggest"
    payload = {"queries": list(search_terms), "schema": spec, "top": top}

    try:
        response = _post_suggest(url, payload)
    except httpx.TimeoutException:
        logger.warning("hed-lsp daemon at %s timed out after %s s", url, _SUGGEST_TIMEOUT_S)
        return _suggest_error("Tag suggestion tool timed out.", search_terms)
    except httpx.HTTPError as e:
        logger.warning("hed-lsp daemon at %s could not be reached: %s", url, e)
        return _suggest_error("Tag suggestion tool is not available.", search_terms)
    except Exception:
        logger.exception("Unexpected error calling the hed-lsp daemon at %s", url)
        return _suggest_error("Tag suggestion tool encountered an error.", search_terms)

    if response.status_code != 200:
        error = _daemon_error(response)
        code = error.get("code", f"HTTP {response.status_code}")
        logger.warning(
            "hed-lsp daemon answered %d %s for schema %s", response.status_code, code, spec
        )
        if code == "UNKNOWN_SCHEMA":
            allowed = (error.get("details") or {}).get("allowed") or []
            return _suggest_error(
                f"Schema {spec!r} is not served for tag suggestions. Served schemas: "
                f"{json.dumps(allowed)}. Call again with one of them, as schema_version "
                "and library_schemas, or without library_schemas.",
                search_terms,
            )
        if response.status_code in (429, 503):
            return _suggest_error("Tag suggestion tool is busy right now.", search_terms)
        # A proxy's 403, a 5xx, or an answer that is not the daemon's JSON error means
        # the daemon is not reachable as configured, not that it refused this request.
        if response.status_code == 403 or response.status_code >= 500 or not error:
            return _suggest_error("Tag suggestion tool is not available.", search_terms)
        return _suggest_error(
            f"Tag suggestion tool refused the request ({code}: {error.get('message', '')}).",
            search_terms,
        )

    try:
        results = response.json()["results"]
        suggestions: dict[str, Any] = {term: [] for term in search_terms}
        failed: list[str] = []
        for item in results:
            term = search_terms[item["index"]]
            if "error" in item:
                code = item["error"].get("code", "unknown")
                logger.warning(
                    "hed-lsp daemon could not suggest for item %d: %s", item["index"], code
                )
                failed.append(f"{term!r} ({code})")
                continue
            suggestions[term] = [s["tag"] for s in item.get("suggestions", [])]
    except (ValueError, KeyError, TypeError, IndexError, AttributeError) as e:
        logger.error("hed-lsp daemon returned an unexpected body: %s", e)
        return _suggest_error("Tag suggestion tool returned invalid data.", search_terms)
    if failed:
        suggestions["error"] = _suggest_error(
            f"Tag suggestion failed for {', '.join(failed)}; those terms have no suggestions.",
            [],
        )["error"]
    return suggestions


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
