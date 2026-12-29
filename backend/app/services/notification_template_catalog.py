"""Rendering and catalogue introspection for DB-backed notification templates."""

from __future__ import annotations

import re
from typing import Any

from jinja2 import meta
from jinja2.sandbox import SandboxedEnvironment

_HTML_ENV = SandboxedEnvironment(autoescape=True)
_TEXT_ENV = SandboxedEnvironment(autoescape=False)  # nosec B701 - plain text
_HTML_MARKUP = re.compile(r"<\s*[a-zA-Z!/][^>]*>")


class _DummyValue(str):
    """String-like value that survives common Jinja filters during a probe."""

    def __new__(cls) -> _DummyValue:
        return super().__new__(cls, "1")

    def __round__(self, ndigits: int | None = None) -> float:
        return 1.0

    def __float__(self) -> float:
        return 1.0

    def __int__(self) -> int:
        return 1

    def __index__(self) -> int:
        return 1

    def __add__(self, other: object) -> _DummyValue:
        return _DummyValue()

    __radd__ = __add__

    def __sub__(self, other: object) -> _DummyValue:
        return _DummyValue()

    __rsub__ = __sub__

    def __mul__(self, other: object) -> _DummyValue:
        return _DummyValue()

    __rmul__ = __mul__

    def __truediv__(self, other: object) -> _DummyValue:
        return _DummyValue()

    __rtruediv__ = __truediv__

    def __lt__(self, other: object) -> bool:
        return False

    def __le__(self, other: object) -> bool:
        return True

    def __gt__(self, other: object) -> bool:
        return False

    def __ge__(self, other: object) -> bool:
        return True

    def __getattr__(self, name: str) -> _DummyValue:
        return _DummyValue()

    def __getitem__(self, item: object) -> _DummyValue:
        return _DummyValue()

    def __call__(self, *args: object, **kwargs: object) -> _DummyValue:
        return _DummyValue()


def has_html_markup(source: str) -> bool:
    return bool(_HTML_MARKUP.search(source))


def render_email_source(source: str, data: dict[str, Any]) -> tuple[str | None, str]:
    """Render one DB email body into HTML (when applicable) and plain text."""
    text_content = _TEXT_ENV.from_string(source).render(**data)
    html_content = (
        _HTML_ENV.from_string(source).render(**data)
        if has_html_markup(source)
        else None
    )
    return html_content, text_content


def render_sms_source(source: str, data: dict[str, Any]) -> str:
    return _TEXT_ENV.from_string(source).render(**data)


def inspect_template(source: str, channel: str) -> tuple[list[str], bool]:
    """Return declared variables and whether the template renders at all."""
    if not source or not source.strip():
        return [], False
    try:
        ast = _TEXT_ENV.parse(source)
        variables = sorted(meta.find_undeclared_variables(ast))
    except Exception:
        return [], False

    probe = {name: _DummyValue() for name in variables}
    try:
        if channel == "sms":
            rendered = render_sms_source(source, probe)
        else:
            html_content, text_content = render_email_source(source, probe)
            rendered = (html_content or "") + text_content
    except Exception:
        return variables, False
    return variables, bool(rendered.strip())


def template_catalog_entry(
    *,
    name: str,
    subject: str | None,
    template_type: str,
    channel: str,
    source: str,
) -> dict[str, Any]:
    variables, renderable = inspect_template(source, channel)
    fallback_title = name.replace("_", " ").replace("-", " ").strip().capitalize()
    return {
        "name": name,
        "title": subject or fallback_title or name,
        "description": template_type,
        "type": template_type,
        "channel": channel,
        "variables": variables,
        "renderable": renderable,
    }
