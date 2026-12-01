"""Spec 38 — Anthropic Claude wrapper for the extraction service.

The Anthropic SDK is an optional dependency (`pyproject.toml [llm]`). The
client is lazy-imported and tests can override the protocol via the
`set_llm_client` injection hook below.

Cost is tracked per-call so the admin observability page can report
monthly spend.
"""
from __future__ import annotations

import base64
import re
import json
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Protocol

from sqlalchemy.orm import Session

from numis_geek.models.integration_credential import (
    IntegrationCredential, IntegrationProvider,
)


# Sonnet 5.5 — sucessor do Sonnet 4.5, aposentado em 2026-11-30 (a API
# passou a devolver 404 not_found_error). $2 in / $10 out per MTok (USD).
# Família 5: sem `temperature` (ver accepts_temperature); o thinking é
# desligado com `between_tools` em AnthropicClient.call.
DEFAULT_MODEL = "claude-sonnet-5-5"

# Pricing in USD per 1M tokens. Update when Anthropic changes the price list.
PRICING: dict[str, tuple[Decimal, Decimal]] = {
    "claude-sonnet-5-5": (Decimal("2.00"), Decimal("10.00")),
    "claude-opus-5-5":   (Decimal("4.00"), Decimal("20.00")),
    # Histórico (jobs antigos guardam o id usado na época).
    "claude-sonnet-4-5": (Decimal("3.00"), Decimal("15.00")),
    "claude-sonnet-4-6": (Decimal("3.00"), Decimal("15.00")),
    "claude-opus-4-7":   (Decimal("5.00"), Decimal("25.00")),
    "claude-haiku-4-5":  (Decimal("1.00"),  Decimal("5.00")),
    # Spec 71 System 1 (classificação de categorias), prompts < 100K tokens.
    "claude-haiku-5-5":  (Decimal("0.10"),  Decimal("0.50")),
}


def _pricing_for(model: str | None) -> tuple[Decimal, Decimal]:
    """A API devolve o id com snapshot de data (`claude-sonnet-4-5-20250929`)
    — lookup exato dava miss e todo job gravava cost_usd=0 (achado
    2026-11-02). Tira o sufixo `-YYYYMMDD` antes de procurar."""
    if not model:
        return Decimal("0"), Decimal("0")
    base = re.sub(r"-\d{8}$", "", model)
    return PRICING.get(model) or PRICING.get(base) or (Decimal("0"), Decimal("0"))


@dataclass
class LLMCall:
    """Result of one Claude call."""
    text: str
    input_tokens: int
    output_tokens: int
    model: str

    def cost_usd(self) -> Decimal:
        in_price, out_price = _pricing_for(self.model)
        return (
            (Decimal(self.input_tokens) / Decimal(1_000_000)) * in_price
            + (Decimal(self.output_tokens) / Decimal(1_000_000)) * out_price
        ).quantize(Decimal("0.0001"))


# Família 5 (Haiku/Sonnet/Opus 5.x, Fable) recusa `temperature` com 400
# ("deprecated for this model") — só os modelos antigos recebem temperature=0.
_NO_TEMPERATURE_PREFIXES = ("claude-haiku-5", "claude-sonnet-5", "claude-opus-5", "claude-fable")


def accepts_temperature(model: str) -> bool:
    return not model.startswith(_NO_TEMPERATURE_PREFIXES)


class LLMClient(Protocol):
    """Minimal protocol so tests can inject a fake without the SDK."""

    def call(
        self,
        *,
        system: str,
        user_text: str,
        image_bytes: bytes | None = None,
        image_mime: str | None = None,
        image_parts: list[tuple[bytes, str | None]] | None = None,
        model: str = DEFAULT_MODEL,
        max_tokens: int = 16384,
    ) -> LLMCall: ...


# ── default Anthropic-backed client ──────────────────────────────────────────

class AnthropicClient:
    """Real Claude API wrapper. Lazy-imports the SDK so the rest of the
    codebase works without the optional dependency."""

    def __init__(self, api_key: str):
        try:
            from anthropic import Anthropic  # type: ignore
        except ImportError as exc:
            raise RuntimeError(
                "anthropic SDK not installed — install via `pip install -e .[llm]` "
                "or inject a mock via `set_llm_client(...)`.",
            ) from exc
        self._sdk = Anthropic(api_key=api_key)

    def call(
        self,
        *,
        system: str,
        user_text: str,
        image_bytes: bytes | None = None,
        image_mime: str | None = None,
        image_parts: list[tuple[bytes, str | None]] | None = None,
        model: str = DEFAULT_MODEL,
        max_tokens: int = 16384,
    ) -> LLMCall:
        # `image_parts` is the tile list (Spec 48 — tall screenshots get
        # split into multiple sub-8000px tiles). Falls back to the legacy
        # single-image kwargs for callers that haven't migrated yet.
        parts: list[tuple[bytes, str | None]] = (
            image_parts
            if image_parts is not None
            else ([(image_bytes, image_mime)] if image_bytes else [])
        )
        content: list[dict[str, Any]] = []
        for blob, mime in parts:
            if not blob:
                continue
            # PDFs vão como document block (a API rejeita PDF em image block
            # com "media_type: Input should be image/jpeg|png|gif|webp"). Todo
            # o resto assume imagem — media_type default image/png se o
            # caller não informou.
            m = mime or "image/png"
            if m == "application/pdf":
                content.append({
                    "type": "document",
                    "source": {
                        "type": "base64",
                        "media_type": m,
                        "data": base64.b64encode(blob).decode("ascii"),
                    },
                })
            else:
                content.append({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": m,
                        "data": base64.b64encode(blob).decode("ascii"),
                    },
                })
        content.append({"type": "text", "text": user_text})

        # Extração de dados: determinístico. Sem isso a API usa 1.0 e o
        # mesmo extrato oscilava entre formatos (Bradesco Out/26: 1 ou 4
        # linhas pro mesmo plano de previdência, rodadas idênticas).
        kwargs: dict[str, Any] = {}
        if accepts_temperature(model):
            kwargs["temperature"] = 0
        # Sonnet 5.5 pensa por padrão e o pensamento come o max_tokens da
        # extração; `between_tools` desliga (o `disabled` dá 400 nele).
        if model.startswith("claude-sonnet-5-5"):
            kwargs["thinking"] = {"type": "between_tools"}
        request = dict(model=model, max_tokens=max_tokens, system=system,
                       messages=[{"role": "user", "content": content}])
        try:
            message = self._sdk.messages.create(**request, **kwargs)
        except Exception as exc:
            # Rede de segurança: modelo novo que recusa temperature (400) não
            # pode derrubar a extração — refaz uma vez sem o parâmetro.
            if "temperature" not in kwargs or "temperature" not in str(exc):
                raise
            message = self._sdk.messages.create(**request)
        # `message.content` is a list of TextBlock-like objects.
        text_parts = [b.text for b in message.content if getattr(b, "type", None) == "text"]
        text = "\n".join(text_parts)
        return LLMCall(
            text=text,
            input_tokens=getattr(message.usage, "input_tokens", 0) or 0,
            output_tokens=getattr(message.usage, "output_tokens", 0) or 0,
            model=getattr(message, "model", model) or model,
        )


# ── injection hook ───────────────────────────────────────────────────────────

_injected_client: LLMClient | None = None


def set_llm_client(client: LLMClient | None) -> None:
    """Override the LLM client (used by tests). Pass `None` to reset."""
    global _injected_client
    _injected_client = client


def get_llm_client(db: Session) -> LLMClient:
    """Return the currently-configured LLM client.

    Resolution order:
    1. Injected client (tests).
    2. Real Anthropic client built from the stored credential.
    """
    if _injected_client is not None:
        return _injected_client

    cred = (
        db.query(IntegrationCredential)
        .filter(
            IntegrationCredential.provider == IntegrationProvider.ANTHROPIC,
            IntegrationCredential.is_active == True,  # noqa: E712
        )
        .order_by(IntegrationCredential.updated_at.desc())
        .first()
    )
    if cred is None:
        raise RuntimeError(
            "No active ANTHROPIC IntegrationCredential. Configure one via "
            "/sysadmin/integrations or inject a mock via `set_llm_client(...)`.",
        )
    return AnthropicClient(cred.secret_value)


def parse_json_block(text: str) -> dict:
    """Extract the first JSON object from the LLM reply.

    Claude often wraps JSON in ```json fences and sometimes appends prose
    after the closing fence ("**Observação importante**: ..."). This
    helper finds the first balanced `{...}` block — ignoring text BEFORE
    AND AFTER — and parses that. Brace counting is string-aware so braces
    inside string values don't confuse the depth tracking.

    On parse failure tries a small set of fixups (trailing commas) before
    bubbling a contextual error.
    """
    import re

    text = text.strip()

    # Find the first `{`. Strip everything before it (markdown fences,
    # prefatory prose, etc).
    start = text.find("{")
    if start == -1:
        raise ValueError("LLM reply contained no JSON object")

    # Walk forward tracking brace depth, respecting string literals so
    # `{` and `}` inside JSON strings don't shift the count.
    depth = 0
    in_string = False
    escape = False
    end = -1
    for i in range(start, len(text)):
        ch = text[i]
        if in_string:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                end = i
                break
    if end == -1:
        raise ValueError("LLM reply has unterminated JSON object")
    text = text[start : end + 1]

    try:
        return json.loads(text)
    except json.JSONDecodeError as first_err:
        # Common LLM mistakes: trailing commas before } or ]. Strip and retry.
        repaired = re.sub(r",(\s*[}\]])", r"\1", text)
        if repaired != text:
            try:
                return json.loads(repaired)
            except json.JSONDecodeError:
                pass  # fall through to contextual error
        # Surface a short snippet around the offending position so failures
        # are debuggable without dumping 10k chars to the user.
        pos = first_err.pos
        window = 80
        snippet = text[max(0, pos - window) : pos + window]
        raise ValueError(
            f"{first_err.msg} at char {pos}: …{snippet!r}…",
        ) from first_err
