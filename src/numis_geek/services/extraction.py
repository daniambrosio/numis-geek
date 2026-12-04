"""Spec 38 — orchestrates LLM extraction jobs.

Three public entrypoints:

- `create_and_run` — builds a job and runs the LLM call inline (sync mode).
- `confirm_extraction` — applies the extracted (or user-edited) payload to
  the domain model and marks the source pendency resolved.
- `reject_extraction` — records a manual rejection.

V1 ships **sync** extraction (no background worker). Files are small
enough that a 10-30s POST is fine. Move to async + APScheduler when
batch uploads become a thing.
"""
from __future__ import annotations

import json
import re
import uuid
from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from pydantic import ValidationError
from sqlalchemy import func
from sqlalchemy.orm import Session

from numis_geek.models.account import Account, Currency
from numis_geek.models.asset import Asset, AssetClass
from numis_geek.models.asset_movement import AssetMovement, AssetMovementType
from numis_geek.models.attachment import Attachment, AttachmentKind
from numis_geek.models.audit_log import AuditLog  # noqa: F401  (used implicitly via AuditService)
from numis_geek.models.distribution import Distribution, DistributionType
from numis_geek.models.external import ExternalSource
from numis_geek.models.extraction_job import (
    ExtractionJob, ExtractionSourceHint, ExtractionStatus,
)
from numis_geek.models.financial_institution import FinancialInstitution
from numis_geek.models.portfolio_snapshot import (
    PortfolioSnapshot, PortfolioSnapshotItem, SnapshotPendency, SnapshotStatus,
)
from numis_geek.models.user import User
from numis_geek.services import attachment_storage
from numis_geek.services.audit import AuditService
from numis_geek.services.extraction_templates import Template, template_for
from numis_geek.services.fx import resolve_fx_rate
from numis_geek.services.positions import _COTADO_CLASSES
from numis_geek.services.snapshot import (
    apply_recompute_to_snapshot,
    find_affected_snapshots,
)
from numis_geek.integrations.llm import (
    DEFAULT_MODEL, LLMCall, LLMClient, get_llm_client, parse_json_block,
)


# ── data classes ─────────────────────────────────────────────────────────────

@dataclass
class BulkApplyDetail:
    """Spec 48 — categorized result of bulk extract apply.

    Each entry is a plain dict so the route layer can serialize via Pydantic
    without re-mapping field names.

    For PREVIEW (read-only): `applied` becomes the prospective list — same
    shape, but `new_price`/`previous_price` reflect what WOULD happen.
    """
    applied: list[dict]              # matched + pendency (resolved for apply, prospective for preview)
    matched_no_pendency: list[dict]  # asset exists but no open pendency in snapshot
    orphan: list[dict]               # extract line had no matching asset
    pendency_not_in_extract: list[dict]  # snapshot pendency the extract didn't cover
    # Spec 57 follow-up — asset matched but price_source is automated
    # (BRAPI/FINNHUB/...); extract is ignored. UI shows this so the user
    # knows the line was recognized but no action is needed.
    auto_skipped: list[dict] = None  # populated only by preview/apply paths that classify
    # Bug Avenue 2026-11-02 — soma das linhas por seção ≠ total que o extrato
    # mostra no cabeçalho da seção (linha inventada ou faltando). UI exige
    # confirmação explícita; confirm recusa sem `acknowledge_integrity`.
    integrity_issues: list[str] = None

    def __post_init__(self):
        if self.auto_skipped is None:
            self.auto_skipped = []
        if self.integrity_issues is None:
            self.integrity_issues = []


@dataclass
class ExtractionApplyResult:
    applied_count: int
    skipped_count: int
    errors: list[str]
    bulk_detail: BulkApplyDetail | None = None
    # Spec 71 — classificação/resultado do import de extrato/fatura.
    bank_import: dict | None = None


class ExtractionError(Exception):
    pass


class ExtractionConflict(ExtractionError):
    """State conflict (already confirmed / concurrent confirm) — route → 409."""


# ── disambiguator ────────────────────────────────────────────────────────────

# Datas no notes vêm em três formatos vistos em extratos: DD/MM/YYYY,
# YYYY-MM-DD, MM/YYYY. Captura o mais específico que encontrar.
_DATE_PATTERNS = (
    re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b"),       # 2034-08-16
    re.compile(r"\b(\d{2})/(\d{2})/(\d{4})\b"),       # 16/08/2034
    re.compile(r"\b(\d{2})/(\d{4})\b"),               # 08/2034
)


def _maturity_from_notes(notes: str | None) -> str | None:
    """Return an ISO-ish maturity tag (`2034-08-16` or `2034-08`) extracted
    from the free-text notes, or None if no date pattern matches."""
    if not notes:
        return None
    text = notes
    if m := _DATE_PATTERNS[0].search(text):
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    if m := _DATE_PATTERNS[1].search(text):
        return f"{m.group(3)}-{m.group(2)}-{m.group(1)}"
    if m := _DATE_PATTERNS[2].search(text):
        return f"{m.group(2)}-{m.group(1)}"
    return None


def _disambiguate_duplicate_tickers(validated: Any) -> None:
    """Spec 57 defensive layer: when two positions returned by the LLM share
    a ticker_raw (e.g. 10x 'United States of America' for distinct
    Treasury maturities), append the maturity extracted from `notes` to
    make each ticker_raw unique. Mutates `validated.positions` in place.

    Safe no-op when:
    - the output model has no `positions` attribute (other source_hints)
    - all ticker_raws are already unique
    - duplicate has no `notes` to mine a date from (left as-is; downstream
      still flags it as orphan, but at least the user sees ONE per row)
    """
    positions = getattr(validated, "positions", None)
    if not positions:
        return
    counts = Counter(p.ticker_raw for p in positions if p.ticker_raw)
    dups = {t for t, n in counts.items() if n > 1}
    if not dups:
        return
    seen: set[str] = set(t for t in counts if t not in dups)
    for pos in positions:
        if pos.ticker_raw not in dups:
            continue
        maturity = _maturity_from_notes(getattr(pos, "notes", None))
        if not maturity:
            continue
        new_raw = f"{pos.ticker_raw} {maturity}"
        # Bump suffix if a date collision still occurs (rare).
        suffix = 2
        candidate = new_raw
        while candidate in seen:
            candidate = f"{new_raw} #{suffix}"
            suffix += 1
        pos.ticker_raw = candidate
        seen.add(candidate)


# ── create + run (sync) ──────────────────────────────────────────────────────

def create_and_run(
    db: Session,
    *,
    workspace_id: str,
    attachment_id: str,
    source_hint: ExtractionSourceHint,
    pendency_id: str | None = None,
    snapshot_id: str | None = None,
    asset_id: str | None = None,
    institution_id: str | None = None,
    checking_account_id: str | None = None,
    credit_card_account_id: str | None = None,
    user_id: str | None = None,
    user_email: str | None = None,
) -> ExtractionJob:
    """Create an ExtractionJob and run the LLM inline (Spec 38 V1 sync mode).

    `institution_id` (Spec 58) scopes the bulk-extract apply pool to a
    single FI when set — both display name AND candidate Asset filter.
    """
    attachment = db.get(Attachment, attachment_id)
    if attachment is None or not attachment.is_active:
        raise ExtractionError(f"Attachment {attachment_id} not found")
    if attachment.workspace_id != workspace_id:
        raise ExtractionError("Attachment workspace mismatch")

    job = ExtractionJob(
        id=str(uuid.uuid4()),
        workspace_id=workspace_id,
        snapshot_id=snapshot_id,
        pendency_id=pendency_id,
        asset_id=asset_id,
        institution_id=institution_id,
        checking_account_id=checking_account_id,
        credit_card_account_id=credit_card_account_id,
        attachment_id=attachment_id,
        source_hint=source_hint,
        status=ExtractionStatus.PENDING,
        created_at=datetime.now(timezone.utc),
    )
    db.add(job)
    db.flush()

    if user_id or user_email:
        AuditService(db).log(
            user_email=user_email or "system",
            action="extraction.created",
            workspace_id=workspace_id,
            user_id=user_id,
            resource_type="extraction_job",
            resource_id=job.id,
            details={
                "attachment_id": attachment_id,
                "source_hint": source_hint.value,
                "pendency_id": pendency_id,
                "checking_account_id": checking_account_id,
                "credit_card_account_id": credit_card_account_id,
            },
        )

    run_extraction(db, job_id=job.id)
    return db.get(ExtractionJob, job.id)


def run_extraction(db: Session, *, job_id: str) -> ExtractionJob:
    """Read the attachment, call the LLM, validate the JSON, persist."""
    job = db.get(ExtractionJob, job_id)
    if job is None:
        raise ExtractionError(f"ExtractionJob {job_id} not found")
    if job.status not in (ExtractionStatus.PENDING, ExtractionStatus.FAILED):
        raise ExtractionError(
            f"Cannot run job in status {job.status.value}",
        )

    attachment = db.get(Attachment, job.attachment_id)
    if attachment is None:
        job.status = ExtractionStatus.FAILED
        job.error_message = "Attachment row vanished"
        db.flush()
        return job

    # Spec 58 Stage 3 — pick per-FI template when the job is scoped to a
    # specific institution. Avenue → BROKER_POSITION_AVENUE etc.
    fi_short_name: str | None = None
    if job.institution_id:
        fi = db.get(FinancialInstitution, job.institution_id)
        fi_short_name = fi.short_name if fi else None
    elif job.checking_account_id or job.credit_card_account_id:
        # Spec 84 — import de extrato/fatura: a instituição vem da conta/cartão
        # (template e parser determinístico por banco, ex.: Wise).
        from numis_geek.models.credit_card import CreditCardAccount
        src = (db.get(Account, job.checking_account_id) if job.checking_account_id
               else db.get(CreditCardAccount, job.credit_card_account_id))
        fi = db.get(FinancialInstitution, src.financial_institution_id) if src else None
        fi_short_name = fi.short_name if fi else None

    # Spec 58 Stage 4 — if a deterministic Python parser exists for this
    # (fi, hint, mime) combination, skip the LLM entirely. 100% accurate,
    # zero token cost. Falls back to LLM when no parser matches.
    from numis_geek.services.extraction_parsers import parser_for as _parser_for
    det_parser = _parser_for(
        institution_short_name=fi_short_name,
        source_hint=job.source_hint,
        mime_type=attachment.mime_type,
    )

    job.status = ExtractionStatus.RUNNING
    job.started_at = datetime.now(timezone.utc)
    db.flush()

    from numis_geek.services.extraction_parsers import NotApplicable as _NotApplicable
    if det_parser is not None:
        try:
            blob = Path(attachment_storage.absolute_path_for(attachment)).read_bytes()
            payload_dict = det_parser(blob)
        except _NotApplicable:
            det_parser = None      # ex.: PDF da Wise sem camada de texto → LLM
            payload_dict = None
        except Exception as exc:
            payload_dict = exc
    if det_parser is not None:
        try:
            if isinstance(payload_dict, Exception):
                raise payload_dict
            job.extracted_json = payload_dict
            job.prompt_version = f"deterministic:{det_parser.__name__}"
            job.model = None
            job.input_tokens = 0
            job.output_tokens = 0
            job.cost_usd = Decimal("0")
            job.confidence = Decimal("1.00")
            job.status = ExtractionStatus.EXTRACTED
            job.completed_at = datetime.now(timezone.utc)
            job.error_message = None
            if job.source_hint in _CHUNKED_HINTS:
                from numis_geek.services.bank_import import statement_period
                job.statement_period_start, job.statement_period_end = statement_period(
                    job.extracted_json, card_invoice=job.source_hint == ExtractionSourceHint.CARD_INVOICE,
                )
        except Exception as exc:
            job.status = ExtractionStatus.FAILED
            job.error_message = f"Deterministic parser failed: {exc}"
            job.completed_at = datetime.now(timezone.utc)
        if job.status == ExtractionStatus.EXTRACTED and job.source_hint in _CHUNKED_HINTS:
            from numis_geek.services.bank_classifier import classify_job_safely
            classify_job_safely(db, job)
        db.flush()
        return job

    template: Template = template_for(
        job.source_hint, institution_short_name=fi_short_name,
    )
    job.prompt_version = template.version
    # Commit ANTES da chamada ao LLM (até ~3 min): com só flush, a transação
    # segurava o write lock do SQLite o tempo todo e qualquer outra escrita
    # (outra aba, audit, scheduler) estourava `database is locked`
    # (audit 2026-11-02). O job fica RUNNING visível; o resultado é gravado
    # na mesma sessão depois.
    db.commit()

    # Para BROKER_INCOME scoped a snapshot, passa o período pra o prompt
    # (o filtro autoritativo é server-side em _classify_bulk_income).
    period_label: str | None = None
    if (
        job.source_hint == ExtractionSourceHint.BROKER_INCOME
        and job.snapshot_id
    ):
        snap = db.get(PortfolioSnapshot, job.snapshot_id)
        if snap:
            period_start, period_end = _income_period_bounds(snap)
            period_label = (
                f"{period_start.isoformat()} a {period_end.isoformat()}"
            )

    try:
        client: LLMClient = get_llm_client(db)
        payload = _read_attachment_payload(attachment)
        chunks = (
            _statement_text_chunks(payload.text)
            if payload.text and job.source_hint in _CHUNKED_HINTS else None
        )
        if chunks and len(chunks) > 1:
            # Spec 71 — extrato longo (o .xls do Itaú de 3 meses tem ~230
            # linhas): uma resposta só estoura o max_tokens e o JSON vem
            # cortado. Um pedido por trecho, resultados concatenados.
            call, parsed_obj = _call_chunked(client, template, chunks)
        else:
            call = client.call(
                system=template.system,
                user_text=_user_message(template, payload, period_label=period_label),
                image_bytes=payload.image_bytes,
                image_mime=payload.image_mime,
                image_parts=payload.image_parts,
                model=DEFAULT_MODEL,
            )
            parsed_obj = parse_json_block(call.text)
        validated = template.output_model.model_validate(parsed_obj)
        _disambiguate_duplicate_tickers(validated)

        job.extracted_json = validated.model_dump()
        if job.source_hint in (
            ExtractionSourceHint.BANK_STATEMENT, ExtractionSourceHint.CARD_INVOICE,
        ):
            # Spec 71 — período do documento (base do aviso de overlap).
            from numis_geek.services.bank_import import statement_period
            job.statement_period_start, job.statement_period_end = statement_period(
                job.extracted_json, card_invoice=job.source_hint == ExtractionSourceHint.CARD_INVOICE,
            )
        job.model = call.model
        job.input_tokens = call.input_tokens
        job.output_tokens = call.output_tokens
        job.cost_usd = call.cost_usd()
        job.confidence = _overall_confidence(parsed_obj)
        job.status = ExtractionStatus.EXTRACTED
        job.completed_at = datetime.now(timezone.utc)
        job.error_message = None
    except (ValidationError, ValueError, json.JSONDecodeError) as exc:
        job.status = ExtractionStatus.FAILED
        job.error_message = f"Parse/validate: {exc}"
        job.completed_at = datetime.now(timezone.utc)
    except Exception as exc:  # pragma: no cover - generic backstop
        job.status = ExtractionStatus.FAILED
        job.error_message = str(exc)
        job.completed_at = datetime.now(timezone.utc)

    # Spec 71 — "System 1" (categoria sugerida por LLM rápido) logo após a
    # extração de extrato/fatura; falha nunca derruba a extração.
    if job.status == ExtractionStatus.EXTRACTED and job.source_hint in _CHUNKED_HINTS:
        from numis_geek.services.bank_classifier import classify_job_safely
        classify_job_safely(db, job)

    db.flush()
    return job


_CHUNKED_HINTS = (ExtractionSourceHint.BANK_STATEMENT, ExtractionSourceHint.CARD_INVOICE)
STATEMENT_CHUNK_LINES = 70
_DATE_LINE = re.compile(r"^\s*\"?\d{1,2}/\d{1,2}(/\d{2,4})?\b|^\s*\"?\d{4}-\d{2}-\d{2}\b")


def _statement_text_chunks(text: str, size: int = STATEMENT_CHUNK_LINES) -> list[str]:
    """Texto tabular (CSV/XLS/OFX) → trechos de até `size` linhas, cada um
    com o cabeçalho do documento (o que vem antes da 1ª linha datada:
    banco, conta, colunas) repetido. Documento curto → 1 trecho."""
    lines = text.splitlines()
    first = next((i for i, l in enumerate(lines) if _DATE_LINE.match(l)), None)
    if first is None or len(lines) - first <= size:
        return [text]
    header = lines[:min(first, 30)]
    body = lines[first:]
    return ["\n".join(header + body[i:i + size]) for i in range(0, len(body), size)]


_FUTURE_SECTION = re.compile(r"lan[çc]amentos futuros|sa[íi]das futuras|entradas futuras|agendamentos", re.I)


def _expected_movements(chunk: str) -> int:
    """Linhas datadas que parecem movimentação (sem SALDO, antes de uma
    seção de lançamentos futuros). Piso, não verdade: serve só pra detectar
    resposta que pulou linhas."""
    n = 0
    for l in chunk.splitlines():
        if _FUTURE_SECTION.search(l):
            break
        if _DATE_LINE.match(l) and "SALDO" not in l.upper():
            n += 1
    return n


def _call_chunked(client: LLMClient, template: Template, chunks: list[str]) -> tuple[LLMCall, dict]:
    from concurrent.futures import ThreadPoolExecutor

    n = len(chunks)

    def ask(k: int) -> tuple[LLMCall, dict]:
        user = (
            f"{template.user_prefix}\n\nNOTA: este é o TRECHO {k + 1} de {n} do documento "
            "(o cabeçalho se repete em cada trecho). Extraia só as movimentações deste "
            "trecho; o sistema junta os trechos.\n\n" + chunks[k]
        )
        c = client.call(system=template.system, user_text=user, model=DEFAULT_MODEL)
        return c, parse_json_block(c.text)

    def one(k: int) -> tuple[LLMCall, dict]:
        # O modelo às vezes pula linhas (visto no .xls do Itaú: 3 de 201).
        # Conta as linhas datadas do trecho; veio menos → pede de novo e fica
        # com a resposta mais completa.
        expected = _expected_movements(chunks[k])
        c, obj = ask(k)
        if len(obj.get("transactions") or []) < expected:
            c2, obj2 = ask(k)
            c = LLMCall(text="", input_tokens=c.input_tokens + c2.input_tokens,
                        output_tokens=c.output_tokens + c2.output_tokens, model=c.model)
            if len(obj2.get("transactions") or []) > len(obj.get("transactions") or []):
                obj = obj2
        return c, obj

    with ThreadPoolExecutor(max_workers=min(4, n)) as pool:
        results = list(pool.map(one, range(n)))

    merged: dict = {"transactions": []}
    starts, ends, confs = [], [], []
    for _, obj in results:
        merged["transactions"].extend(obj.get("transactions") or [])
        per = obj.get("period") or {}
        if per.get("start"):
            starts.append(per["start"])
        if per.get("end"):
            ends.append(per["end"])
        if obj.get("confidence") is not None:
            confs.append(obj["confidence"])
        for key, val in obj.items():
            if key not in ("transactions", "period", "confidence") and val is not None:
                merged.setdefault(key, val)
    if starts or ends:
        merged["period"] = {"start": min(starts) if starts else None, "end": max(ends) if ends else None}
    if confs:
        merged["confidence"] = min(confs)
    first = results[0][0]
    total = LLMCall(
        text="",
        input_tokens=sum(c.input_tokens for c, _ in results),
        output_tokens=sum(c.output_tokens for c, _ in results),
        model=first.model,
    )
    return total, merged


@dataclass
class _Payload:
    text: str | None
    image_bytes: bytes | None
    image_mime: str | None
    image_parts: list[tuple[bytes, str | None]] | None = None


def _split_image_for_anthropic(
    blob: bytes, mime_type: str | None,
) -> list[tuple[bytes, str | None]]:
    """Compat: delega pro `vision_tiles.split_image` (bug Avenue 2026-11-02)."""
    from numis_geek.services.vision_tiles import split_image
    return split_image(blob, mime_type)


_XLSX_MIMES = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
)


def _xlsx_to_csv_text(blob: bytes) -> str | None:
    """Convert an Excel workbook to a CSV-like textual representation that
    Claude can read. Returns None when openpyxl isn't installed or the
    workbook can't be parsed — caller falls back to raw bytes."""
    try:
        from io import BytesIO
        import csv as _csv
        from openpyxl import load_workbook
    except ImportError:
        return None
    # NÃO usar read_only=True: nesse modo o openpyxl confia na dimensão
    # declarada no arquivo, e o export da XP de out/26 declarava 35 linhas
    # tendo 256 — só outubro chegava ao LLM e setembro sumiu do fechamento.
    try:
        wb = load_workbook(BytesIO(blob), data_only=True)
    except Exception:
        return None
    parts: list[str] = []
    for ws in wb.worksheets:
        parts.append(f"# Sheet: {ws.title}")
        from io import StringIO
        out = StringIO()
        writer = _csv.writer(out)
        for row in ws.iter_rows(values_only=True):
            if all(v is None for v in row):
                continue
            writer.writerow([("" if v is None else str(v)) for v in row])
        parts.append(out.getvalue().rstrip())
    return "\n\n".join(parts)


_OLE2_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"  # .xls legado (BIFF/CDF)


def _fix_mojibake(v: str) -> str:
    """O export do Itaú grava UTF-8 dentro de célula latin-1 ("DISPONÃ\x8dVEL")."""
    if "Ã" not in v and "Â" not in v:
        return v
    try:
        return v.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return v


def _xls_to_csv_text(blob: bytes) -> str | None:
    """Excel 97-2003 (.xls — o export do Itaú) → texto CSV-like. openpyxl só
    lê .xlsx; sem isto o arquivo ia cru pro LLM como "imagem" e a API
    recusava (400 media_type)."""
    try:
        import csv as _csv
        from io import StringIO
        import xlrd
    except ImportError:
        return None
    try:
        book = xlrd.open_workbook(file_contents=blob)
    except Exception:
        return None
    parts: list[str] = []
    for sh in book.sheets():
        parts.append(f"# Sheet: {sh.name}")
        out = StringIO()
        writer = _csv.writer(out)
        for r in range(sh.nrows):
            row = []
            for c, v in enumerate(sh.row_values(r)):
                if sh.cell_type(r, c) == xlrd.XL_CELL_DATE:
                    try:
                        v = xlrd.xldate.xldate_as_datetime(v, book.datemode).date().isoformat()
                    except Exception:
                        pass
                elif isinstance(v, float) and v.is_integer():
                    v = int(v)
                elif isinstance(v, str):
                    v = _fix_mojibake(v)
                row.append("" if v in ("", None) else str(v))
            if any(row):
                writer.writerow(row)
        parts.append(out.getvalue().rstrip())
    return "\n\n".join(parts)


def _read_attachment_payload(attachment: Attachment) -> _Payload:
    """Convert the on-disk attachment into LLM input (image tiles OR text)."""
    path = attachment_storage.absolute_path_for(attachment)
    blob = Path(path).read_bytes()
    if attachment.kind == AttachmentKind.IMAGE:
        parts = _split_image_for_anthropic(blob, attachment.mime_type)
        return _Payload(
            text=None,
            image_bytes=parts[0][0] if parts else None,
            image_mime=parts[0][1] if parts else None,
            image_parts=parts,
        )
    if attachment.mime_type in _XLSX_MIMES:
        # A extensão/MIME mente com frequência (.xls que é .xlsx e vice-versa):
        # decide pelo conteúdo e tenta os dois leitores.
        readers = (_xls_to_csv_text, _xlsx_to_csv_text) if blob.startswith(_OLE2_MAGIC) else (
            _xlsx_to_csv_text, _xls_to_csv_text)
        for read in readers:
            text = read(blob)
            if text is not None:
                return _Payload(text=text, image_bytes=None, image_mime=None)
        # Planilha nunca vai como imagem — a API recusa com um 400 ilegível.
        raise ExtractionError(
            "Não consegui ler a planilha. Exporte de novo em .xlsx ou CSV e tente outra vez."
        )
    if attachment.kind == AttachmentKind.CSV:
        return _Payload(text=blob.decode("utf-8", errors="replace"), image_bytes=None, image_mime=None)
    if attachment.mime_type in attachment_storage.OFX_MIMES:
        # Spec 71 — OFX é texto (SGML/XML); bancos BR costumam mandar latin-1.
        try:
            text = blob.decode("utf-8")
        except UnicodeDecodeError:
            text = blob.decode("latin-1")
        return _Payload(text=text, image_bytes=None, image_mime=None)
    if attachment.mime_type == "application/pdf":
        # PDF exportado de app (página-screenshot de 14400 px): a API reduz a
        # página até ficar ilegível e o modelo inventa linhas. Rasteriza e
        # fatia; PDF normal (A4) segue como document block.
        from numis_geek.services.vision_tiles import pdf_screenshot_tiles
        tiles = pdf_screenshot_tiles(blob)
        if tiles:
            return _Payload(
                text=None,
                image_bytes=tiles[0][0],
                image_mime=tiles[0][1],
                image_parts=list(tiles),
            )
    # PDF and others — try utf-8 first, else send as base64 image-fallback.
    # V1 simplification: pass the raw bytes as the prompt for non-image
    # attachments. Real PDF-to-image conversion (pypdfium / pdf2image) is a
    # future improvement.
    try:
        return _Payload(text=blob.decode("utf-8"), image_bytes=None, image_mime=None)
    except UnicodeDecodeError:
        return _Payload(text=None, image_bytes=blob, image_mime=attachment.mime_type)


def _user_message(
    template: Template,
    payload: _Payload,
    *,
    period_label: str | None = None,
) -> str:
    parts = [template.user_prefix]
    if period_label:
        parts.append(
            f"\n\nPERÍODO DO FECHAMENTO: {period_label}. Eventos fora deste "
            "intervalo serão filtrados pelo sistema — não tente forçar."
        )
    if payload.image_parts and len(payload.image_parts) > 1:
        parts.append(
            f"\n\nNOTA: o documento é uma captura longa, dividida em "
            f"{len(payload.image_parts)} fatias sequenciais (de cima pra "
            f"baixo). Os cortes caem em espaços entre linhas; só onde não há "
            f"espaço as fatias repetem alguns pixels — uma linha que aparece "
            f"no fim de uma fatia e no começo da seguinte é UMA linha, nunca "
            f"duplique. Leia todas "
            f"como um único documento contínuo antes de extrair — títulos de "
            f"seção e cabeçalhos de coluna de uma fatia valem pras linhas "
            f"das fatias seguintes.",
        )
    if payload.text:
        parts.append("\n\n----\n")
        parts.append(_cap_text(payload.text))
    return "".join(parts)


# ~70k tokens. Antes era 50k caracteres cortando o FIM: o XLSX da
# previdência Bradesco (Out/26, 69k chars de histórico desde 2008) perdia o
# "Saldo do Período Final" — justo a posição — e o LLM inventava valores.
_TEXT_CAP = 200_000
_TEXT_HEAD = 40_000


def _cap_text(text: str) -> str:
    """Corta no MEIO (preserva começo e fim) quando passa do teto: extratos
    longos têm cabeçalho no início e saldos/totais no final."""
    if len(text) <= _TEXT_CAP:
        return text
    tail = _TEXT_CAP - _TEXT_HEAD
    omitted = len(text) - _TEXT_CAP
    return (
        text[:_TEXT_HEAD]
        + f"\n\n[... {omitted} caracteres do meio omitidos por tamanho — "
        "o fim do documento segue abaixo ...]\n\n"
        + text[-tail:]
    )


def _overall_confidence(parsed: Any) -> Decimal | None:
    if isinstance(parsed, dict):
        if "confidence" in parsed and isinstance(parsed["confidence"], (int, float)):
            return Decimal(str(parsed["confidence"])).quantize(Decimal("0.01"))
        # For list-based hints, average the per-row confidence.
        for list_key in ("positions", "events", "trades", "transactions"):
            items = parsed.get(list_key)
            if isinstance(items, list) and items:
                values = [
                    float(it.get("confidence"))
                    for it in items
                    if isinstance(it, dict) and isinstance(it.get("confidence"), (int, float))
                ]
                if values:
                    avg = sum(values) / len(values)
                    return Decimal(str(round(avg, 2)))
    return None


# ── confirm / reject ─────────────────────────────────────────────────────────

def confirm_extraction(
    db: Session,
    *,
    job_id: str,
    user_id: str | None,
    user_email: str | None = None,
    edited_payload: dict | None = None,
    institution_short_name: str | None = None,
    manual_mappings: dict[str, str] | None = None,
    manual_prices: dict[str, float] | None = None,
    manual_modes: dict[str, str] | None = None,
    bank_decisions: dict | None = None,
    acknowledge_integrity: bool = False,
) -> ExtractionApplyResult:
    """Apply the (possibly edited) extracted JSON to the domain model.

    Always resolves the linked SnapshotPendency (if any). When the job is
    bulk-scoped (snapshot_id set, pendency_id None), dispatches to the bulk
    applier which resolves N pendencies. `institution_short_name`, when set,
    restricts the bulk matching to assets of that FI (Spec 48 §1.3).
    `manual_mappings` overrides auto-matching for orphan lines: keys are
    `ticker_raw` strings from the extract, values are pendency IDs the user
    chose to apply the line against (Spec 49 hotfix — review screen lets
    user manually map orphans to open pendencies).
    """
    job = db.get(ExtractionJob, job_id)
    if job is None:
        raise ExtractionError(f"ExtractionJob {job_id} not found")
    if job.status != ExtractionStatus.EXTRACTED:
        raise ExtractionError(
            f"Job must be in EXTRACTED state (currently {job.status.value})",
        )

    payload = edited_payload if edited_payload is not None else job.extracted_json
    if payload is None:
        raise ExtractionError("No extracted JSON to apply")

    if job.source_hint in (ExtractionSourceHint.BANK_STATEMENT, ExtractionSourceHint.CARD_INVOICE):
        if edited_payload is not None:
            raise ExtractionError("Import de extrato/fatura não aceita edited_payload — use as decisões por linha.")
        return _confirm_bank_import(db, job, bank_decisions, user_id=user_id, user_email=user_email)

    if (
        job.source_hint == ExtractionSourceHint.BROKER_POSITION
        and job.snapshot_id
        and not job.pendency_id
        and not acknowledge_integrity
    ):
        issues = _integrity_issues(payload)
        if issues:
            raise ExtractionError(
                "Extração inconsistente com os totais do extrato — confira e "
                "confirme explicitamente: " + " · ".join(issues)
            )

    result = _apply_payload(
        db, job, payload,
        user_id=user_id, user_email=user_email,
        institution_short_name=institution_short_name,
        manual_mappings=manual_mappings,
        manual_prices=manual_prices,
        manual_modes=manual_modes,
    )

    job.user_edits = edited_payload if edited_payload is not None else None
    # Spec 49 hotfix #6 — only flip to CONFIRMED when at least 1 pendency
    # was actually resolved. Otherwise leave as EXTRACTED so the user can
    # fix manual_prices / mappings and retry without re-running the LLM.
    if result.applied_count > 0:
        job.status = ExtractionStatus.CONFIRMED
        job.confirmed_at = datetime.now(timezone.utc)
        job.confirmed_by = user_id
    db.flush()

    # Resolve the linked pendency (lazy import to avoid circular module).
    if job.pendency_id:
        from numis_geek.services import snapshot as snapshot_service
        try:
            snapshot_service.resolve_pendency(
                db,
                pendency_id=job.pendency_id,
                user_id=user_id,
                user_email=user_email,
                note=f"Extraído via LLM (job {job.id})",
            )
        except ValueError:
            # Pendency might have been deleted between extraction and confirm.
            result.errors.append(f"pendency {job.pendency_id} not found")

    AuditService(db).log(
        user_email=user_email or "system",
        action="extraction.confirmed",
        workspace_id=job.workspace_id,
        user_id=user_id,
        resource_type="extraction_job",
        resource_id=job.id,
        details={
            "applied": result.applied_count,
            "skipped": result.skipped_count,
            "errors": result.errors,
            "pendency_id": job.pendency_id,
            "institution_short_name": institution_short_name,
            "manual_mappings_count": len(manual_mappings) if manual_mappings else 0,
            # Spec 49 hotfix — surface LLM usage in audit so cost can be
            # tracked by aggregating audit rows in addition to inspecting
            # individual extraction_job rows.
            "model": job.model,
            "input_tokens": job.input_tokens,
            "output_tokens": job.output_tokens,
            "cost_usd": str(job.cost_usd) if job.cost_usd is not None else None,
        },
    )
    return result


def reject_extraction(
    db: Session,
    *,
    job_id: str,
    user_id: str | None,
    user_email: str | None = None,
    reason: str | None = None,
) -> ExtractionJob:
    job = db.get(ExtractionJob, job_id)
    if job is None:
        raise ExtractionError(f"ExtractionJob {job_id} not found")
    # Spec 71 (audit 2026-10-31): CONFIRMED é invariante — as transações
    # apontam pro job, e o hash/overlap/bloqueio de exclusão dependem dele.
    if job.status in (ExtractionStatus.CONFIRMED, ExtractionStatus.RUNNING):
        raise ExtractionConflict(
            f"Job {job.status.value} não pode ser descartado"
            + (" — já foi aplicado." if job.status == ExtractionStatus.CONFIRMED else " — extração em curso.")
        )
    job.status = ExtractionStatus.REJECTED
    job.error_message = reason
    job.confirmed_at = datetime.now(timezone.utc)
    job.confirmed_by = user_id
    db.flush()
    AuditService(db).log(
        user_email=user_email or "system",
        action="extraction.rejected",
        workspace_id=job.workspace_id,
        user_id=user_id,
        resource_type="extraction_job",
        resource_id=job.id,
        details={"reason": reason},
    )
    return job


# ── apply per hint ───────────────────────────────────────────────────────────

def _apply_payload(
    db: Session,
    job: ExtractionJob,
    payload: dict,
    *,
    user_id: str | None,
    user_email: str | None,
    institution_short_name: str | None = None,
    manual_mappings: dict[str, str] | None = None,
    manual_prices: dict[str, float] | None = None,
    manual_modes: dict[str, str] | None = None,
) -> ExtractionApplyResult:
    hint = job.source_hint
    # Spec 48 — bulk path: BROKER_POSITION + snapshot scope + no specific
    # pendency → resolve N pendencies in the snapshot.
    if (
        hint == ExtractionSourceHint.BROKER_POSITION
        and job.snapshot_id
        and not job.pendency_id
    ):
        return _apply_bulk_to_snapshot(
            db, job, payload,
            user_id=user_id, user_email=user_email,
            institution_short_name=institution_short_name,
            manual_mappings=manual_mappings,
            manual_prices=manual_prices,
            manual_modes=manual_modes,
        )
    if hint == ExtractionSourceHint.SCREENSHOT_PRICE:
        return _apply_screenshot_price(db, job, payload, user_id=user_id)
    if hint == ExtractionSourceHint.BROKER_POSITION:
        return _apply_broker_position(db, job, payload, user_id=user_id)
    # Spec 58 Stage 4 — BROKER_INCOME (proventos) bulk path.
    if (
        hint == ExtractionSourceHint.BROKER_INCOME
        and job.snapshot_id
        and not job.pendency_id
    ):
        return _apply_bulk_income_to_snapshot(
            db, job, payload, user_id=user_id, user_email=user_email,
        )
    # Other hints are scaffold-only in V1.
    return ExtractionApplyResult(
        applied_count=0, skipped_count=0,
        errors=[f"applying hint {hint.value} not yet implemented in V1"],
    )


def _apply_screenshot_price(
    db: Session, job: ExtractionJob, payload: dict, *, user_id: str | None,
) -> ExtractionApplyResult:
    """SCREENSHOT_PRICE → update Asset.current_price for the matching ticker
    in the same workspace. If the pendency carries an asset_id, prefer that
    over the LLM's `ticker` (the user uploaded the screenshot _for_ that
    asset)."""
    target_asset: Asset | None = None
    pendency = db.get(SnapshotPendency, job.pendency_id) if job.pendency_id else None
    if pendency:
        target_asset = db.get(Asset, pendency.asset_id)
    elif job.asset_id:
        target_asset = db.get(Asset, job.asset_id)
    else:
        ticker = payload.get("ticker")
        if ticker:
            target_asset = (
                db.query(Asset)
                .filter(
                    Asset.workspace_id == job.workspace_id,
                    Asset.ticker == ticker,
                )
                .first()
            )

    if target_asset is None:
        return ExtractionApplyResult(
            applied_count=0, skipped_count=1,
            errors=[
                f"no Asset matches ticker={payload.get('ticker')!r} in workspace",
            ],
        )

    price = payload.get("price")
    if price is None:
        return ExtractionApplyResult(
            applied_count=0, skipped_count=1, errors=["missing price"],
        )

    target_asset.current_price = Decimal(str(price))
    target_asset.price_updated_at = datetime.now(timezone.utc)
    db.flush()
    return ExtractionApplyResult(applied_count=1, skipped_count=0, errors=[])


def _apply_broker_position(
    db: Session, job: ExtractionJob, payload: dict, *, user_id: str | None,
) -> ExtractionApplyResult:
    """BROKER_POSITION → update Asset.current_price for each line we can
    resolve to a workspace asset. Unmatched lines are reported.

    Assets with an automated price source (BRAPI/FINNHUB/COINBASE/TESOURO)
    are skipped — those prices are owned by their provider, not by
    user-uploaded extracts.
    """
    from numis_geek.services.price_freshness import AUTOMATED_SOURCES

    positions = payload.get("positions") or []
    applied = 0
    skipped = 0
    errors: list[str] = []
    now = datetime.now(timezone.utc)
    for pos in positions:
        ticker = pos.get("ticker_normalized") or pos.get("ticker_raw")
        if not ticker:
            skipped += 1
            errors.append("position with no ticker")
            continue
        asset = _resolve_asset_by_ticker_or_name(
            db, job.workspace_id, ticker, institution_id=job.institution_id,
        )
        if asset is None:
            skipped += 1
            errors.append(f"ticker {ticker!r} not found")
            continue
        if asset.price_source in AUTOMATED_SOURCES:
            skipped += 1
            errors.append(
                f"ticker {ticker!r}: preço gerenciado por {asset.price_source.value} "
                "— extrato ignorado (use refresh da API)."
            )
            continue
        price = pos.get("unit_price")
        if price is None:
            skipped += 1
            continue
        asset.current_price = Decimal(str(price))
        asset.price_updated_at = now
        applied += 1
    db.flush()
    return ExtractionApplyResult(
        applied_count=applied, skipped_count=skipped, errors=errors,
    )


# ── Spec 48 — bulk apply to a snapshot ──────────────────────────────────────


def _alnum_lower(s: str | None) -> str:
    """Aggressive normalization for substring matching: keep only
    alphanumeric chars, lowercased. Collapses punctuation/whitespace
    differences (`S/T` vs `-ST`, `U.S.` vs `US`, `A(acc)USD` vs `Aacc`)."""
    if not s:
        return ""
    return "".join(c.lower() for c in s if c.isalnum())


# Date patterns for maturity-based matching across asset name/ticker and
# extracted ticker_raw. Brokers use wildly different formats:
#   - ISO: '2034-05-16'
#   - BR: '16/05/2034' or '16/05/34'
#   - US: '05/16/2034' or '05/16/34'
_DATE_RE_ISO = re.compile(r"(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)")
_DATE_RE_DMY4 = re.compile(r"(?<!\d)(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?!\d)")
_DATE_RE_DMY2 = re.compile(r"(?<!\d)(\d{1,2})[-/](\d{1,2})[-/](\d{2})(?!\d)")


def _extract_dates(s: str | None) -> set[str]:
    """Return all ISO YYYY-MM-DD dates extractable from `s`. For 2-digit
    years with a DD/MM-vs-MM/DD ambiguity (e.g. '11/04/29'), returns BOTH
    interpretations when both are valid month-day combos. Year pivot: YY
    < 70 → 20YY, else 19YY (matches industry convention for maturity
    dates that are always in the future or recent past)."""
    if not s:
        return set()
    out: set[str] = set()
    for m in _DATE_RE_ISO.finditer(s):
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            out.add(f"{y:04d}-{mo:02d}-{d:02d}")
    for m in _DATE_RE_DMY4.finditer(s):
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            out.add(f"{y:04d}-{mo:02d}-{d:02d}")
    for m in _DATE_RE_DMY2.finditer(s):
        a, b, yy = int(m.group(1)), int(m.group(2)), int(m.group(3))
        full_year = 2000 + yy if yy < 70 else 1900 + yy
        # DD/MM/YY interpretation
        if 1 <= b <= 12 and 1 <= a <= 31:
            out.add(f"{full_year:04d}-{b:02d}-{a:02d}")
        # MM/DD/YY interpretation
        if 1 <= a <= 12 and 1 <= b <= 31:
            out.add(f"{full_year:04d}-{a:02d}-{b:02d}")
    return out


def _resolve_asset_by_ticker_or_name(
    db: Session, workspace_id: str, candidate: str,
    *,
    institution_id: str | None = None,
) -> Asset | None:
    """Match an extracted line to a workspace Asset.

    1. Case-insensitive ticker match (with strip) — LLM output isn't
       guaranteed to be uppercase or trimmed; DB tickers may also have
       mixed case for funds/CDBs.
    2. Case-insensitive name match — handles funds, fixed income, and other
       assets registered without a canonical exchange ticker (e.g. the
       `Fundo Verde BTG` case where Asset.ticker carries the fund name)
    3. Normalized substring match against `Asset.name` AND `Asset.ticker`,
       either direction — last-resort fuzz. Normalization strips
       punctuation/whitespace, so `Franklin U.S. Dollar` (ticker) matches
       `Franklin U.S. Dollar-ST MMF Adv` (extract). Only returns when
       exactly one asset matches, to avoid spurious resolutions.
    4. Date-based match for fixed income: extracts ISO/BR/US date formats
       from candidate and from each asset's name+ticker. If exactly one
       asset shares a maturity date with the candidate, return it. Handles
       `JPMorgan Chase 2033-09-14` (extract) ↔ `JPM 5.717 14/09/33`
       (asset) — same date, different formats.

    Spec 58 — when `institution_id` is set, restricts the candidate pool
    to assets whose account belongs to that FI. Shrinks the matcher's
    universe → less ambiguity in steps 3 and 4.
    """
    if not candidate:
        return None
    needle = candidate.strip().lower()
    if not needle:
        return None

    def _scope(q):
        if institution_id is None:
            return q
        return (
            q.join(Account, Asset.account_id == Account.id, isouter=False)
             .filter(Account.financial_institution_id == institution_id)
        )

    base = db.query(Asset).filter(
        Asset.workspace_id == workspace_id,
        Asset.is_active == True,  # noqa: E712
    )
    # Step 1 — ticker, case-insensitive + trimmed on both sides.
    hit = _scope(base.filter(
        func.lower(func.trim(Asset.ticker)) == needle,
    )).first()
    if hit is not None:
        return hit
    # Step 2 — exact name (case-insensitive).
    all_assets = _scope(base).all()
    hit = next(
        (a for a in all_assets if a.name and a.name.lower() == needle),
        None,
    )
    if hit is not None:
        return hit
    # Step 3 — normalized substring against name AND ticker.
    needle_norm = _alnum_lower(candidate)
    if len(needle_norm) < 4:
        return None
    candidates = all_assets
    matches: list[Asset] = []
    for a in candidates:
        for asset_str in (a.name, a.ticker):
            asset_norm = _alnum_lower(asset_str)
            if len(asset_norm) < 4:
                continue
            if asset_norm in needle_norm or needle_norm in asset_norm:
                matches.append(a)
                break  # one hit per asset is enough
    if len(matches) == 1:
        return matches[0]
    # Step 4 — date overlap. Fixed income often shares only a maturity
    # date across naming variants (Asset.ticker='JPM 5.717 14/09/33',
    # extract='JPMorgan Chase 2033-09-14'). Run only when Step 3 didn't
    # already produce a single hit.
    candidate_dates = _extract_dates(candidate)
    if candidate_dates:
        date_matches: list[Asset] = []
        for a in candidates:
            asset_dates = _extract_dates(a.ticker) | _extract_dates(a.name)
            if candidate_dates & asset_dates:
                date_matches.append(a)
        if len(date_matches) == 1:
            return date_matches[0]
        if len(date_matches) > 1:
            # Empate de data (ex.: 'JPM 2.95 01/10/26' casa por data com
            # 'JPM 2.95 10/01/26' E com 'B O 01/10/26' — mesmo vencimento):
            # desempata pelas palavras do nome antes de desistir.
            hit = _token_subset_match(db, candidate, date_matches, institution_id)
            if hit is not None:
                return hit
    # Step 5 — palavras. Todas as palavras do ticker/nome do ativo (menos
    # o nome da instituição) aparecem na linha do extrato, e só UM ativo
    # da instituição satisfaz isso. Ex.: 'Tesouro Renda+ Aposentadoria
    # Extra 2065' → 'Tesouro Renda+ 2065 Itaú'; 'Saldo em conta BRL' →
    # 'Saldo em Conta Itaú' (2026-11-02). Só com escopo de instituição.
    return _token_subset_match(db, candidate, candidates, institution_id)


_TOKEN_STOPWORDS = frozenset({"em", "de", "da", "do", "das", "dos", "e", "the", "of"})


def _tokens(s: str | None) -> set[str]:
    if not s:
        return set()
    import unicodedata
    plain = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return {t for t in re.split(r"[^a-z0-9]+", plain) if t and t not in _TOKEN_STOPWORDS}


def _token_subset_match(
    db: Session, candidate: str, pool: list[Asset], institution_id: str | None,
) -> Asset | None:
    if institution_id is None:
        return None
    cand = _tokens(candidate)
    if not cand:
        return None
    fi = db.get(FinancialInstitution, institution_id)
    fi_tokens = _tokens(fi.short_name) | {
        t for t in _tokens(fi.long_name) if len(t) >= 3
    } if fi else set()
    hits: list[Asset] = []
    for a in pool:
        for asset_str in (a.ticker, a.name):
            need = _tokens(asset_str) - fi_tokens
            # ≥2 palavras: ticker de 1 palavra ('PETR4') não entra aqui —
            # já teve a chance nos passos exatos.
            if len(need) >= 2 and need <= cand:
                hits.append(a)
                break
    return hits[0] if len(hits) == 1 else None


def _institution_short_name_for_asset(db: Session, asset: Asset) -> str | None:
    if not asset.account_id:
        return None
    acc = db.get(Account, asset.account_id)
    if acc is None or not acc.financial_institution_id:
        return None
    fi = db.get(FinancialInstitution, acc.financial_institution_id)
    return fi.short_name if fi else None


def _norm_section(s: str | None) -> str:
    return re.sub(r"\s+", " ", (s or "").strip().lower())


def _integrity_issues(payload: dict) -> list[str]:
    """Compara a soma de market_value por seção com o total que o extrato
    mostra no cabeçalho da seção (`section_totals`, copiado pelo LLM).

    Bug 2026-11-02: com a página ilegível o LLM leu os totais (fonte
    grande) mas inventou as linhas — AAPL/MSFT/VOO que nem estavam no
    extrato. Linha inventada ou faltando quebra a soma da seção. Sem
    `section_totals` no payload (templates antigos) → sem checagem.
    """
    totals = payload.get("section_totals") or []
    positions = payload.get("positions") or []
    issues: list[str] = []
    for st in totals:
        try:
            expected = float(st.get("market_value"))
        except (TypeError, ValueError):
            continue
        name = st.get("section") or "?"
        key = _norm_section(name)
        ccy = (st.get("currency") or "").upper() or None
        rows = [p for p in positions if _norm_section(p.get("section")) == key]
        # Total convertido pra outra moeda (ex.: Wise mostra o total da conta
        # multimoeda em BRL e as linhas em USD) — não dá pra comparar sem
        # câmbio; pula a seção em vez de dar alarme falso.
        if ccy and any((p.get("currency") or ccy).upper() != ccy for p in rows):
            continue
        got = 0.0
        missing_mv = 0
        for p in rows:
            try:
                got += float(p.get("market_value"))
            except (TypeError, ValueError):
                missing_mv += 1
        sym = "US$" if ccy == "USD" else ("R$" if ccy == "BRL" else "")
        if not rows:
            issues.append(
                f"Seção \u201c{name}\u201d: o extrato mostra {sym} {expected:,.2f} "
                f"mas nenhuma linha dela foi extraída."
            )
            continue
        # 0,1%: o total da seção é a soma exata dos valores exibidos. Com 1%
        # o erro de Out/26 (Total investido no lugar de Valor atual em 4
        # bonds = 0,53% da Renda fixa) passava batido (audit 2026-11-02).
        tol = max(abs(expected) * 0.001, 1.0)
        if abs(got - expected) > tol or missing_mv:
            extra = f" ({missing_mv} linha(s) sem valor)" if missing_mv else ""
            issues.append(
                f"Seção \u201c{name}\u201d: as {len(rows)} linhas somam {sym} {got:,.2f}, "
                f"o extrato mostra {sym} {expected:,.2f}{extra} — "
                f"linha faltando, inventada ou com coluna errada."
            )
    return issues


def _classify_bulk_extract(
    db: Session, job: ExtractionJob, payload: dict,
    *,
    institution_short_name: str | None = None,
    manual_mappings: dict[str, str] | None = None,
    manual_prices: dict[str, float] | None = None,
    manual_modes: dict[str, str] | None = None,
) -> tuple[list[dict], "BulkApplyDetail", list[str]]:
    """Classifica e, no bloco de um custodiante, casa sozinho o par óbvio:
    sobrou exatamente 1 linha do extrato sem ativo e exatamente 1 ativo do
    custodiante pendente → são o mesmo (feedback 2026-12-01: print do
    Santander "PGBL Santander Previdência" × único ativo "PGBL Flexprev XVI
    RF 5086" ficava órfão). Mapeamento manual do user sempre vence."""
    kw = dict(institution_short_name=institution_short_name, manual_prices=manual_prices,
              manual_modes=manual_modes)
    plan, detail, errors = _classify_bulk_extract_once(
        db, job, payload, manual_mappings=manual_mappings, **kw,
    )
    if (
        job.institution_id
        and len(detail.orphan) == 1
        and len(detail.pendency_not_in_extract) == 1
    ):
        orphan = detail.orphan[0]
        pend = detail.pendency_not_in_extract[0]
        key = orphan.get("ticker")
        pend_asset = db.get(Asset, pend["asset_id"])
        if (
            key
            and not (manual_mappings or {}).get(key)
            # Só ativo de valor (previdência, fundo, renda fixa, saldo): ação/
            # ETF/cripto têm ticker e casam pelo nome — nada de chute.
            and pend_asset is not None
            and pend_asset.asset_class is not None
            and pend_asset.asset_class not in _COTADO_CLASSES
            # Linha que é ativo conhecido em outro custodiante (ex.: PETR4 no
            # bloco da Avenue) não é "o ativo daqui com outro nome".
            and _resolve_asset_by_ticker_or_name(db, job.workspace_id, key) is None
        ):
            plan2, detail2, errors2 = _classify_bulk_extract_once(
                db, job, payload,
                manual_mappings={**(manual_mappings or {}), key: pend["pendency_id"]}, **kw,
            )
            if any(a.get("pendency_id") == pend["pendency_id"] for a in detail2.applied):
                errors2.append(
                    f"{key}: casado com {pend['asset_name']} por ser o único ativo pendente "
                    f"da instituição e a única linha sem ativo no extrato — confira o valor."
                )
                return plan2, detail2, errors2
    return plan, detail, errors


def _classify_bulk_extract_once(
    db: Session, job: ExtractionJob, payload: dict,
    *,
    institution_short_name: str | None = None,
    manual_mappings: dict[str, str] | None = None,
    manual_prices: dict[str, float] | None = None,
    manual_modes: dict[str, str] | None = None,
) -> tuple[
    list[dict],  # apply_plan: items the writer must process (incl. pendency, asset, price, mode)
    BulkApplyDetail,
    list[str],   # classification-time errors (e.g. missing ticker, snapshot not found)
]:
    # Spec 58 — job-scoped FI overrides body-provided short_name. When
    # set, we ALSO restrict the candidate Asset pool to accounts at this
    # FI (not just filter the matched set at the end). Smaller pool →
    # less ambiguity in the substring/date matcher.
    scoped_fi_id: str | None = job.institution_id
    if scoped_fi_id:
        fi = db.get(FinancialInstitution, scoped_fi_id)
        if fi is None:
            raise ExtractionError(f"institution {scoped_fi_id} not found")
        institution_short_name = fi.short_name
    """Spec 57 follow-up — pure classification, no writes.

    Returns the prospective plan PLUS the categorized buckets the UI shows.
    `_apply_bulk_to_snapshot` calls this and then performs writes for each
    item in `apply_plan`. The preview endpoint calls this and discards
    `apply_plan` (or reuses it to show predicted new/previous prices).
    """
    snap = db.get(PortfolioSnapshot, job.snapshot_id) if job.snapshot_id else None
    if snap is None:
        return [], BulkApplyDetail(
            applied=[], matched_no_pendency=[], orphan=[],
            pendency_not_in_extract=[], auto_skipped=[],
        ), [f"snapshot {job.snapshot_id} not found"]

    # Bulk extract only resolves pendencies whose action is "user edits the
    # price" (EDIT_PRICE/UPLOAD_FILE). RETRY_API pendencies belong to assets
    # with an automated price source — their fix is re-fetching the provider,
    # not overwriting the price from a brokerage extract.
    from numis_geek.models.portfolio_snapshot import PendencyAction
    from numis_geek.services.price_freshness import AUTOMATED_SOURCES

    open_pendencies = (
        db.query(SnapshotPendency)
        .filter(
            SnapshotPendency.snapshot_id == snap.id,
            SnapshotPendency.resolved_at.is_(None),
            SnapshotPendency.action_type != PendencyAction.RETRY_API,
        )
        .all()
    )
    pendency_by_asset = {p.asset_id: p for p in open_pendencies}

    positions = payload.get("positions") or []
    apply_plan: list[dict] = []
    applied_preview: list[dict] = []
    matched_no_pendency: list[dict] = []
    orphan: list[dict] = []
    auto_skipped: list[dict] = []
    matched_asset_ids: set[str] = set()
    errors: list[str] = []

    overrides = dict(manual_mappings or {})
    price_overrides = dict(manual_prices or {})
    mode_overrides = dict(manual_modes or {})

    # Pré-passe: resolve o ativo de cada linha (sem mapeamento manual) e
    # conta colisões. Duas+ linhas caindo no MESMO ativo é ambíguo — ex.:
    # Wise com 'Saldo em conta USD/BRL/ARS/CLP' e um único ativo 'Saldo em
    # Conta (Wise)' cujo valor é o total convertido. Nenhuma é aplicada
    # sozinha: todas viram órfãs pro user decidir (2026-11-02).
    resolved_cache: dict[int, Asset | None] = {}
    hits_by_asset: Counter = Counter()
    for idx, pos in enumerate(positions):
        t = pos.get("ticker_normalized") or pos.get("ticker_raw")
        k = pos.get("ticker_raw") or ""
        if not t or overrides.get(k) or overrides.get(t):
            continue
        a = _resolve_asset_by_ticker_or_name(
            db, job.workspace_id, t, institution_id=scoped_fi_id,
        )
        resolved_cache[idx] = a
        if a is not None:
            hits_by_asset[a.id] += 1

    for idx, pos in enumerate(positions):
        ticker = pos.get("ticker_normalized") or pos.get("ticker_raw")
        ticker_raw_key = pos.get("ticker_raw") or ""
        manual_price = (
            price_overrides.get(ticker_raw_key)
            or price_overrides.get(ticker)
        )
        # Sanity check qty × unit_price ≈ market_value (2026-07-04). Bug
        # sistemático em extração Avenue: Claude misturava custo médio com
        # preço atual, dando erros de 10-50% no total. Quando LLM devolve
        # os três e a conta não bate, o market_value costuma ser o número
        # certo (é o mais destacado no extrato) — reescreve unit_price a
        # partir dele pra preservar o total que o user vê.
        llm_qty = pos.get("quantity")
        llm_unit = pos.get("unit_price")
        llm_mv = pos.get("market_value")
        if (
            manual_price is None
            and llm_qty is not None
            and llm_unit is not None
            and llm_mv is not None
        ):
            try:
                q = float(llm_qty)
                p = float(llm_unit)
                mv = float(llm_mv)
                # Item 3 audit: NaN/Infinity strings de LLM. float("nan")
                # não crasha mas destrói todas as comparações abaixo
                # (nan comparisons são sempre False, pula reconciler
                # silencioso). Detecta e sinaliza review.
                import math
                if not (math.isfinite(q) and math.isfinite(p) and math.isfinite(mv)):
                    errors.append(
                        f"{ticker}: LLM devolveu valor não-finito (NaN/Inf) em qty/unit/mv; revise manualmente"
                    )
                    raise ValueError("non-finite value")
                computed = q * p
                # % de face value: prompt v4 Rule 5 diz Treasuries/bonds
                # cotados em % têm mv = qty × price / 100 (ex.: 10000 face
                # × 99.943 = 9994.30). Se a conta bate com /100, aceita
                # sem reconciliar. Audit 2026-07-05 pegou reconciler
                # destruindo unit_price de Treasuries: 99.943 → 0.99943.
                # Item 3 audit (2026-07-22): tie-breaker. Antes, mv Treasury
                # noisy fora do 1% caía no elif e destruía o preço mesmo
                # sendo obviamente % of face. Fix: se computed/100 tá mais
                # perto de mv que computed direto, é % of face — só avisa.
                if q > 0 and mv > 0:
                    dist_face = abs(computed / 100 - mv) / mv
                    dist_direct = abs(computed - mv) / mv
                    if dist_face <= 0.01:
                        pass  # % of face, invariante tight — OK
                    elif dist_face < dist_direct:
                        # Formato % of face com mv ruidoso — não reconcile,
                        # avisa pra user revisar mv (pode ser accrued
                        # interest, dirty price, ou LLM misread).
                        errors.append(
                            f"{ticker}: qty×price/100 ({computed/100:.2f}) mais perto de mv ({mv:.2f}) "
                            f"que qty×price direto ({computed:.2f}); parece Treasury/bond % of face — "
                            f"unit_price preservado, revisar mv."
                        )
                    elif dist_direct > 0.01:
                        reconciled_unit = mv / q
                        if reconciled_unit <= 0:
                            errors.append(
                                f"{ticker}: reconciled unit_price seria {reconciled_unit:.4f} (≤0); mantendo LLM value e sinalizando review"
                            )
                        else:
                            errors.append(
                                f"{ticker}: qty×price ({computed:.2f}) ≠ mv ({mv:.2f}); "
                                f"unit_price recomputed from mv/qty = {reconciled_unit:.4f}"
                            )
                            llm_unit = reconciled_unit
                elif q == 0 and mv > 0:
                    errors.append(
                        f"{ticker}: qty=0 mas mv={mv:.2f}; verificar se posição zerada ou mv errado"
                    )
            except (TypeError, ValueError, ZeroDivisionError):
                pass
        # Fallback: se LLM omitiu unit_price mas mandou qty + mv, deriva.
        # Não usa llm_mv direto como unit_price (bug pré-existente: setava
        # asset.current_price = valor TOTAL da posição pra STOCK/ETF).
        if manual_price is None and llm_unit is None and llm_qty is not None and llm_mv is not None:
            try:
                q = float(llm_qty)
                if q > 0:
                    llm_unit = float(llm_mv) / q
                    errors.append(
                        f"{ticker}: LLM omitiu unit_price; derivado de mv/qty = {llm_unit:.4f}"
                    )
            except (TypeError, ValueError, ZeroDivisionError):
                pass
        # Fallback llm_mv REMOVIDO (2026-07-05): usar mv como unit_price
        # setava Asset.current_price = valor TOTAL da posição pra
        # STOCK/ETF (ex.: AAPL 100 shares × $150 = mv 15000 virava
        # current_price=15000). Se falta unit_price real, agora é
        # derivado de mv/qty acima antes de chegar aqui.
        # Item 3.2 (2026-07-22, revised por audit Item 3): mv ausente OU
        # inválido (0, negativo) sem manual_price → sem cross-check
        # possível. Warning surfaceada em errors[] rende como card
        # amarelo no BulkExtractReviewModal (linha 201-207 lê errors).
        # Downgrade de pos.confidence foi removido — audit achou que era
        # dead code (job.confidence é persistido no extract, não no
        # confirm; SQLAlchemy não rastreava mutação nested).
        if (
            manual_price is None
            and llm_qty is not None
            and llm_unit is not None
        ):
            mv_invalid = False
            if llm_mv is None:
                mv_invalid = True
            else:
                try:
                    if float(llm_mv) <= 0:
                        mv_invalid = True
                except (TypeError, ValueError):
                    mv_invalid = True
            if mv_invalid:
                errors.append(
                    f"{ticker}: LLM omitiu ou devolveu market_value inválido; "
                    f"qty×unit_price não pôde ser verificado — revise manualmente"
                )
        unit_price_raw = manual_price or llm_unit
        if not ticker:
            errors.append("position with no ticker")
            continue
        manual_pendency_id = overrides.get(ticker_raw_key) or overrides.get(ticker)
        asset: Asset | None = None
        if manual_pendency_id:
            forced_pen = db.get(SnapshotPendency, manual_pendency_id)
            if forced_pen and forced_pen.snapshot_id == snap.id:
                asset = db.get(Asset, forced_pen.asset_id)
        if asset is None and manual_pendency_id:
            # Mapeamento manual inválido (pendência de outro fechamento):
            # cai no matcher automático, como antes.
            asset = _resolve_asset_by_ticker_or_name(
                db, job.workspace_id, ticker, institution_id=scoped_fi_id,
            )
        elif asset is None:
            asset = resolved_cache.get(idx)
            if asset is not None and hits_by_asset[asset.id] > 1:
                errors.append(
                    f"{ticker}: {hits_by_asset[asset.id]} linhas do extrato casam com "
                    f"o mesmo ativo ({asset.name}) — nenhuma aplicada automaticamente; "
                    "mapeie a certa à mão."
                )
                asset = None
        if asset is None:
            # Currency only from LLM payload for orphan (no asset to look up).
            orphan.append({
                "ticker": ticker,
                "unit_price": str(unit_price_raw) if unit_price_raw is not None else None,
                "market_value": str(llm_mv) if llm_mv is not None else None,
                "currency": pos.get("currency") or None,
            })
            continue

        asset_fi = _institution_short_name_for_asset(db, asset)
        asset_currency = asset.currency.value if asset.currency else None

        # Auto-priced asset: extract is informational only. Surface in
        # auto_skipped so the UI can show "recognized, no action needed",
        # but never feed it into the apply plan (provider owns the price).
        if asset.price_source in AUTOMATED_SOURCES and not manual_pendency_id:
            auto_skipped.append({
                "asset_id": asset.id,
                "ticker": ticker,
                "asset_name": asset.name,
                "currency": asset_currency,
                "institution_short_name": asset_fi,
                "price_source": asset.price_source.value,
                "unit_price": str(unit_price_raw) if unit_price_raw is not None else None,
            })
            continue

        if (
            institution_short_name
            and asset_fi != institution_short_name
            and not manual_pendency_id
        ):
            # Different FI than the one scoped: silently out of scope.
            continue

        matched_asset_ids.add(asset.id)
        pendency = pendency_by_asset.get(asset.id)
        if pendency is None:
            matched_no_pendency.append({
                "asset_id": asset.id,
                "ticker": ticker,
                "asset_name": asset.name,
                "currency": asset_currency,
                "institution_short_name": asset_fi,
                "unit_price": str(unit_price_raw) if unit_price_raw is not None else None,
                "market_value": str(llm_mv) if llm_mv is not None else None,
            })
            continue
        is_value_mode_asset = (
            asset.asset_class is not None
            and asset.asset_class not in _COTADO_CLASSES
        )
        # Modo valor só precisa do total (mv); a Avenue nem mostra qty/preço
        # de renda fixa (prompt avenue-v3 manda null).
        if unit_price_raw is None and not (is_value_mode_asset and llm_mv is not None):
            errors.append(
                f"{ticker!r}: sem preço unitário no extrato "
                "(use o input ao lado do dropdown pra informar manualmente)."
            )
            continue

        effective_mode = (
            mode_overrides.get(ticker_raw_key)
            or mode_overrides.get(ticker)
        )
        # Fix 2026-08-01: pra asset value-mode (FUND/PENSION/FIXED_INCOME/
        # CASH/FGTS/etc.), o writer `update_snapshot_item_price` espera
        # new_price=TOTAL (armazena qty=1, unit_price=total). Se enviarmos
        # o unit_price do LLM (per-title), o item fica com mv=unit em vez
        # de mv=total. Bug visto em Tesouro IPCA+ 2035 XP Jul/26: LLM
        # extraiu qty=52.18 unit=2370.25 mv=123656.16; preview mostrava
        # R$ 2.370 em vez de R$ 123.656. Fix: se asset é value-mode e LLM
        # devolveu mv, usa mv como new_price. Cotado (STOCK/ETF/CRYPTO/
        # REIT/OPTION) mantém unit_price.
        if (
            manual_price is None
            and is_value_mode_asset
            and llm_mv is not None
        ):
            try:
                new_price = Decimal(str(llm_mv))
            except (TypeError, ValueError):
                new_price = Decimal(str(unit_price_raw))
        else:
            new_price = Decimal(str(unit_price_raw))
        apply_plan.append({
            "pendency_id": pendency.id,
            "asset_id": asset.id,
            "ticker": ticker,
            "asset_name": asset.name,
            "currency": asset_currency,
            "institution_short_name": asset_fi,
            "new_price": new_price,
            "previous_price": asset.current_price,
            "effective_mode": effective_mode,
            "ticker_raw_key": ticker_raw_key,
        })
        applied_preview.append({
            "pendency_id": pendency.id,
            "asset_id": asset.id,
            "ticker": ticker,
            "asset_name": asset.name,
            "currency": asset_currency,
            "institution_short_name": asset_fi,
            "new_price": str(new_price),
            "previous_price": (
                str(asset.current_price) if asset.current_price is not None else None
            ),
        })

    # Pendencies still open after this pass — scoped to the FI when set.
    not_in_extract: list[dict] = []
    for p in open_pendencies:
        if p.asset_id in matched_asset_ids:
            continue
        asset = db.get(Asset, p.asset_id)
        if asset is None:
            continue
        asset_fi = _institution_short_name_for_asset(db, asset)
        if institution_short_name and asset_fi != institution_short_name:
            continue
        not_in_extract.append({
            "pendency_id": p.id,
            "asset_id": asset.id,
            "ticker": asset.ticker,
            "asset_name": asset.name,
            "currency": asset.currency.value if asset.currency else None,
            "institution_short_name": asset_fi,
        })

    return apply_plan, BulkApplyDetail(
        applied=applied_preview,
        matched_no_pendency=matched_no_pendency,
        orphan=orphan,
        pendency_not_in_extract=not_in_extract,
        auto_skipped=auto_skipped,
        integrity_issues=_integrity_issues(payload),
    ), errors


def preview_bulk_extract(
    db: Session, *, job_id: str,
    institution_short_name: str | None = None,
    manual_mappings: dict[str, str] | None = None,
    manual_prices: dict[str, float] | None = None,
    manual_modes: dict[str, str] | None = None,
) -> ExtractionApplyResult:
    """Read-only classification of an EXTRACTED bulk job. Returns the same
    `BulkApplyDetail` shape the UI gets after Apply, but no writes happen.
    Useful for the review modal so it shows exactly what Apply will do."""
    job = db.get(ExtractionJob, job_id)
    if job is None:
        raise ExtractionError(f"Job {job_id} not found")
    if job.source_hint in (ExtractionSourceHint.BANK_STATEMENT, ExtractionSourceHint.CARD_INVOICE):
        return preview_bank_import(db, job)
    if job.snapshot_id is None:
        raise ExtractionError("Preview only available for bulk jobs (snapshot_id set)")
    # BROKER_INCOME (proventos) tem classificação própria — espelha o
    # dispatch de confirm_extraction. Sem isso o modal de revisão de
    # proventos recebia a classificação de POSIÇÕES (tudo órfão/vazio).
    if (
        job.source_hint == ExtractionSourceHint.BROKER_INCOME
        and not job.pendency_id
    ):
        return preview_bulk_income(db, job_id=job_id)
    payload = job.extracted_json or {}
    apply_plan, detail, errors = _classify_bulk_extract(
        db, job, payload,
        institution_short_name=institution_short_name,
        manual_mappings=manual_mappings,
        manual_prices=manual_prices,
        manual_modes=manual_modes,
    )
    _ = apply_plan  # discarded — preview is read-only
    return ExtractionApplyResult(
        applied_count=len(detail.applied),
        skipped_count=len(detail.orphan) + len(detail.matched_no_pendency),
        errors=errors,
        bulk_detail=detail,
    )


def _apply_bulk_to_snapshot(
    db: Session, job: ExtractionJob, payload: dict,
    *,
    user_id: str | None,
    user_email: str | None,
    institution_short_name: str | None = None,
    manual_mappings: dict[str, str] | None = None,
    manual_prices: dict[str, float] | None = None,
    manual_modes: dict[str, str] | None = None,
) -> ExtractionApplyResult:
    """Bulk path (Spec 48): match positions[] by ticker to open pendencies
    in the snapshot. Each match calls resolve_pendency (which updates
    Asset.current_price + PortfolioSnapshotItem + recomputes totals) with
    the bulk attachment as the resolution attachment.

    Returns categorized lists in BulkApplyDetail so the UI can render
    the review/result panel without re-querying.
    """
    apply_plan, detail, errors = _classify_bulk_extract(
        db, job, payload,
        institution_short_name=institution_short_name,
        manual_mappings=manual_mappings,
        manual_prices=manual_prices,
        manual_modes=manual_modes,
    )
    if not apply_plan and not detail.applied:
        # Snapshot-not-found case: detail is empty + error already set.
        return ExtractionApplyResult(
            applied_count=0, skipped_count=0, errors=errors, bulk_detail=detail,
        )

    from numis_geek.services import snapshot as snapshot_service

    actually_applied: list[dict] = []
    for item in apply_plan:
        note = (
            f"bulk extract (job {job.id})"
            + (f" · FI={institution_short_name}" if institution_short_name else "")
            + (f" · mode={item['effective_mode']}" if item["effective_mode"] else "")
        )
        try:
            snapshot_service.resolve_pendency(
                db,
                pendency_id=item["pendency_id"],
                user_id=user_id,
                user_email=user_email,
                new_price=item["new_price"],
                value_mode=item["effective_mode"],
                file_id=job.attachment_id,
                note=note,
            )
        except ValueError as e:
            errors.append(f"pendency {item['pendency_id']}: {e}")
            continue
        actually_applied.append({
            "pendency_id": item["pendency_id"],
            "asset_id": item["asset_id"],
            "ticker": item["ticker"],
            "asset_name": item["asset_name"],
            "currency": item.get("currency"),
            "institution_short_name": item["institution_short_name"],
            "new_price": str(item["new_price"]),
            "previous_price": (
                str(item["previous_price"]) if item["previous_price"] is not None else None
            ),
        })

    db.flush()
    # Overwrite the prospective `applied` with what actually went through.
    detail.applied = actually_applied
    return ExtractionApplyResult(
        applied_count=len(actually_applied),
        skipped_count=len(detail.orphan) + len(detail.matched_no_pendency),
        errors=errors,
        bulk_detail=detail,
    )


# ── Spec 58 Stage 4 — BROKER_INCOME apply (Distribution rows) ───────────────


_DIST_TYPE_BY_PAYLOAD: dict[str, DistributionType] = {
    "DIVIDEND": DistributionType.DIVIDEND,
    "INTEREST": DistributionType.INTEREST,
    "JCP": DistributionType.JCP,
    "SECURITIES_LENDING": DistributionType.SECURITIES_LENDING,
}


def _income_period_bounds(snap: PortfolioSnapshot) -> tuple[date, date]:
    """Janela mensal coberta pelo snapshot — primeiro dia do mês até
    period_end_date inclusive. Eventos com event_date fora desse range
    não pertencem a esse fechamento."""
    period_end = snap.period_end_date
    period_start = period_end.replace(day=1)
    return period_start, period_end


def _external_id_for_income(
    *, fi_short_name: str, event_date_iso: str, ticker_raw: str | None,
    type_str: str, gross_amount: float,
) -> str:
    """Content-addressed id for idempotency. Re-uploading the same CSV
    (or a re-export with identical rows) won't duplicate Distribution
    rows — the (external_source, external_id) index dedups."""
    safe_fi = (fi_short_name or "unknown").strip().lower().replace(" ", "_")
    safe_ticker = (ticker_raw or "_").strip()
    gross_str = f"{float(gross_amount):.2f}"
    return f"{safe_fi}:{event_date_iso}:{safe_ticker}:{type_str}:{gross_str}"


def _classify_bulk_income(
    db: Session, job: ExtractionJob, payload: dict,
) -> tuple[
    list[dict],   # apply_plan
    list[dict],   # preview rows (matched)
    list[dict],   # orphan: events whose ticker didn't resolve to an Asset
    list[dict],   # duplicate: external_id already present in DB
    list[str],    # errors
]:
    """Read-only classification of a BROKER_INCOME payload. Resolves
    each event to an Asset (when applicable) and looks up existing
    Distribution rows by external_id to flag duplicates."""
    errors: list[str] = []
    apply_plan: list[dict] = []
    preview: list[dict] = []
    orphan: list[dict] = []
    duplicate: list[dict] = []

    if not job.institution_id:
        errors.append("BROKER_INCOME job must be scoped to an institution")
        return apply_plan, preview, orphan, duplicate, errors

    fi = db.get(FinancialInstitution, job.institution_id)
    if fi is None:
        errors.append(f"institution {job.institution_id} not found")
        return apply_plan, preview, orphan, duplicate, errors

    # Garante que só eventos do período do snapshot sejam aplicados —
    # extratos costumam vir multi-mês (ex.: Mar a Mai num único XLSX).
    period_start: date | None = None
    period_end: date | None = None
    if job.snapshot_id:
        snap = db.get(PortfolioSnapshot, job.snapshot_id)
        if snap:
            period_start, period_end = _income_period_bounds(snap)

    events = payload.get("events") or []
    out_of_period = 0
    # Spec 66 — chaves do par já planejadas NESTE arquivo. O dedup contra o
    # banco não vê o que ainda não foi gravado: a mesma recompensa lida duas
    # vezes (fatia de print repetida) viraria 2 proventos + 2 BUYs.
    planned_in_kind: set[tuple] = set()

    for ev in events:
        type_str = (ev.get("type") or "").upper()
        if type_str not in _DIST_TYPE_BY_PAYLOAD:
            errors.append(f"unknown distribution type: {type_str!r}")
            continue
        dist_type = _DIST_TYPE_BY_PAYLOAD[type_str]
        event_date_iso = ev.get("event_date")
        gross = ev.get("gross_amount")
        net = ev.get("net_amount")
        tax = ev.get("tax_amount")
        if event_date_iso is None or gross is None or net is None:
            errors.append(f"event missing required fields: {ev!r}")
            continue
        try:
            event_d = datetime.strptime(event_date_iso, "%Y-%m-%d").date()
        except (TypeError, ValueError):
            errors.append(f"invalid event_date {event_date_iso!r}")
            continue
        if period_start and period_end:
            if event_d < period_start or event_d > period_end:
                out_of_period += 1
                continue

        ticker = ev.get("ticker_raw")
        asset: Asset | None = None
        if ticker:
            asset = _resolve_asset_by_ticker_or_name(
                db, job.workspace_id, ticker, institution_id=job.institution_id,
            )

        currency_str = (ev.get("currency") or "USD").upper()
        try:
            currency_enum = Currency(currency_str)
        except ValueError:
            errors.append(f"unknown currency {currency_str!r}")
            continue

        ext_id = _external_id_for_income(
            fi_short_name=fi.short_name,
            event_date_iso=event_date_iso,
            ticker_raw=ticker,
            type_str=type_str,
            gross_amount=float(gross),
        )

        # Spec 66 — provento pago em cripto (Coinbase: recompensa de USDC
        # paga em BTC). Vira par INTEREST + BUY do ativo recebido.
        in_kind_raw = ev.get("payment_in_kind") or None
        paid_asset: Asset | None = None
        paid_qty: Decimal | None = None
        in_kind_row: dict | None = None
        in_kind_problem: str | None = None
        if in_kind_raw:
            # edited_payload do /confirm não passa pelo schema — tolera lixo.
            try:
                paid_ticker = (in_kind_raw.get("ticker") or "").strip()
                raw_qty = in_kind_raw.get("quantity")
                paid_qty = Decimal(str(raw_qty)) if raw_qty is not None else None
                if paid_qty is not None and not paid_qty.is_finite():
                    paid_qty = None
            except (AttributeError, InvalidOperation, TypeError):
                paid_ticker, paid_qty = "", None
            if not paid_ticker or paid_qty is None or paid_qty <= 0:
                errors.append(f"payment_in_kind inválido: {in_kind_raw!r}")
                continue
            paid_asset = _resolve_asset_by_ticker_or_name(
                db, job.workspace_id, paid_ticker, institution_id=job.institution_id,
            )
            in_kind_row = {
                "ticker": paid_ticker,
                "quantity": str(paid_qty),
                "asset_id": paid_asset.id if paid_asset else None,
                "asset_name": paid_asset.name if paid_asset else None,
                "external_id": f"{ext_id}:in_kind",
            }
            if paid_asset is None:
                in_kind_problem = f"{paid_ticker} não cadastrado na {fi.short_name}"
            elif paid_asset.currency != currency_enum:
                in_kind_problem = (
                    f"provento em {currency_str}, mas {paid_ticker} é "
                    f"{paid_asset.currency.value}"
                )

        existing = (
            db.query(Distribution)
            .filter(
                Distribution.workspace_id == job.workspace_id,
                Distribution.external_source == ExternalSource.MANUAL_CSV,
                Distribution.external_id == ext_id,
            )
            .first()
        )
        # Spec 66 — dedup semântico do par. O valor em R$ que o app da
        # exchange mostra muda de um dia pro outro (e o lançamento manual
        # usa outro formato de external_id), então não dá pra depender do
        # external_id: mesmo provento do ativo no mesmo dia = já registrado,
        # e o BUY do ativo pago com a mesma quantidade no mesmo dia também.
        if existing is None and in_kind_raw and asset is not None:
            existing = (
                db.query(Distribution)
                .filter(
                    Distribution.workspace_id == job.workspace_id,
                    Distribution.asset_id == asset.id,
                    Distribution.type == dist_type,
                    Distribution.event_date == event_d,
                    Distribution.is_active.is_(True),
                )
                .first()
            )
        existing_buy: AssetMovement | None = None
        if existing is None and paid_asset is not None:
            same_day_buys = (
                db.query(AssetMovement)
                .filter(
                    AssetMovement.workspace_id == job.workspace_id,
                    AssetMovement.asset_id == paid_asset.id,
                    AssetMovement.type == AssetMovementType.BUY,
                    AssetMovement.event_date == event_d,
                    AssetMovement.is_active.is_(True),
                )
                .all()
            )
            existing_buy = next(
                (
                    m for m in same_day_buys
                    if m.quantity is not None
                    and abs(Decimal(str(m.quantity)) - paid_qty) < Decimal("1e-8")
                ),
                None,
            )

        row = {
            "external_id": ext_id,
            "event_date": event_date_iso,
            "ticker": ticker,
            "asset_id": asset.id if asset else None,
            "asset_name": asset.name if asset else None,
            "type": type_str,
            "gross_amount": str(Decimal(str(gross))),
            "tax_amount": str(Decimal(str(tax))) if tax is not None else None,
            "net_amount": str(Decimal(str(net))),
            "currency": currency_str,
            "institution_short_name": fi.short_name,
            "in_kind": in_kind_row,
        }

        if existing is not None:
            row["distribution_id"] = existing.id
            duplicate.append(row)
            continue
        if existing_buy is not None:
            row["movement_id"] = existing_buy.id
            duplicate.append(row)
            continue
        if in_kind_raw:
            keys = {
                ("dist", asset.id if asset else ticker, type_str, event_d),
                ("buy", paid_asset.id if paid_asset else in_kind_row["ticker"], event_d, paid_qty),
            }
            if keys & planned_in_kind:
                row["duplicate_reason"] = "repetido no arquivo"
                duplicate.append(row)
                continue
            planned_in_kind |= keys

        # Orphan = ticker present but no asset matched. Lending (ticker=None)
        # is allowed without an asset (Distribution.asset_id is nullable).
        if ticker and asset is None:
            orphan.append(row)
            continue
        # Spec 66 — o par é tudo ou nada: sem o ativo recebido, nem o
        # provento entra (senão o BTC some e o rendimento fica sem contraparte).
        if in_kind_problem is not None:
            row["orphan_reason"] = in_kind_problem
            orphan.append(row)
            continue

        apply_plan.append({
            **row,
            "_currency_enum": currency_enum,
            "_dist_type": dist_type,
            "_event_d": event_d,
            "_gross": Decimal(str(gross)),
            "_net": Decimal(str(net)),
            "_tax": Decimal(str(tax)) if tax is not None else None,
            "_paid_asset": paid_asset,
            "_paid_qty": paid_qty,
        })
        preview.append(row)

    if out_of_period > 0 and period_start and period_end:
        errors.append(
            f"{out_of_period} evento(s) fora do período "
            f"{period_start.isoformat()}–{period_end.isoformat()} ignorado(s)"
        )

    return apply_plan, preview, orphan, duplicate, errors


_OPTION_SIDE_BY_PAYLOAD: dict[str, AssetMovementType] = {
    "SELL_OPEN": AssetMovementType.SELL_OPEN,
    "BUY_TO_CLOSE": AssetMovementType.BUY_TO_CLOSE,
}


def _external_id_for_option_event(
    *, fi_short_name: str, event_date_iso: str, option_ticker_raw: str,
    side: str, gross_amount: float,
) -> str:
    """Content-addressed id for option premium movements. Same shape as
    distribution external_id pra idempotência: re-upload do mesmo extrato
    não duplica AssetMovement."""
    norm_ticker = option_ticker_raw.strip().upper()
    return (
        f"{fi_short_name}|{event_date_iso}|{norm_ticker}|"
        f"OPTION:{side}|{gross_amount:.2f}"
    )


def _classify_bulk_option_events(
    db: Session, job: ExtractionJob, payload: dict,
) -> tuple[
    list[dict],   # apply_plan
    list[dict],   # preview
    list[dict],   # orphan: option_ticker não bate com nenhum Asset OPTION
    list[dict],   # duplicate: external_id já existe em AssetMovement
    list[str],    # errors
]:
    """Classifica option_events do payload do BROKER_INCOME. Roteia pra
    AssetMovement (não Distribution) — single source of truth pra opções."""
    errors: list[str] = []
    apply_plan: list[dict] = []
    preview: list[dict] = []
    orphan: list[dict] = []
    duplicate: list[dict] = []

    if not job.institution_id:
        return apply_plan, preview, orphan, duplicate, errors
    fi = db.get(FinancialInstitution, job.institution_id)
    if fi is None:
        return apply_plan, preview, orphan, duplicate, errors

    period_start: date | None = None
    period_end: date | None = None
    if job.snapshot_id:
        snap = db.get(PortfolioSnapshot, job.snapshot_id)
        if snap:
            period_start, period_end = _income_period_bounds(snap)

    option_events = payload.get("option_events") or []
    out_of_period = 0

    for ev in option_events:
        side_str = (ev.get("side") or "").upper()
        if side_str not in _OPTION_SIDE_BY_PAYLOAD:
            errors.append(f"unknown option side: {side_str!r}")
            continue
        side_enum = _OPTION_SIDE_BY_PAYLOAD[side_str]
        event_date_iso = ev.get("event_date")
        ticker = ev.get("option_ticker_raw")
        qty = ev.get("quantity")
        unit_price = ev.get("unit_price")
        gross = ev.get("gross_amount")
        if event_date_iso is None or ticker is None or qty is None or gross is None:
            errors.append(f"option event missing required fields: {ev!r}")
            continue
        try:
            event_d = datetime.strptime(event_date_iso, "%Y-%m-%d").date()
        except (TypeError, ValueError):
            errors.append(f"invalid event_date {event_date_iso!r}")
            continue
        if period_start and period_end:
            if event_d < period_start or event_d > period_end:
                out_of_period += 1
                continue

        # Lookup do Asset OPTION pelo ticker exato (workspace + class=OPTION).
        asset = (
            db.query(Asset)
            .filter(
                Asset.workspace_id == job.workspace_id,
                Asset.asset_class == AssetClass.OPTION,
                Asset.ticker == ticker.strip().upper(),
            )
            .first()
        )

        currency_str = (ev.get("currency") or "BRL").upper()
        try:
            currency_enum = Currency(currency_str)
        except ValueError:
            errors.append(f"unknown currency {currency_str!r}")
            continue

        net = ev.get("net_amount")
        fee = ev.get("fee")
        net_decimal = (
            Decimal(str(net)) if net is not None else Decimal(str(gross))
        )

        ext_id = _external_id_for_option_event(
            fi_short_name=fi.short_name,
            event_date_iso=event_date_iso,
            option_ticker_raw=ticker,
            side=side_str,
            gross_amount=float(gross),
        )
        # Dedup em 2 camadas:
        # 1) external_id MANUAL_CSV — catches re-upload do mesmo extrato.
        # 2) (asset, type, date, gross) — catches lançamento manual feito
        #    antes do upload (sem external_id). Sem isso, o extrato
        #    duplicaria movements que o user já registrou na mão.
        existing = None
        if asset is not None:
            existing = (
                db.query(AssetMovement)
                .filter(
                    AssetMovement.workspace_id == job.workspace_id,
                    AssetMovement.asset_id == asset.id,
                    AssetMovement.type == side_enum,
                    AssetMovement.event_date == event_d,
                    AssetMovement.gross_amount == Decimal(str(gross)),
                    AssetMovement.is_active.is_(True),
                )
                .first()
            )
        if existing is None:
            existing = (
                db.query(AssetMovement)
                .filter(
                    AssetMovement.workspace_id == job.workspace_id,
                    AssetMovement.external_source == ExternalSource.MANUAL_CSV,
                    AssetMovement.external_id == ext_id,
                )
                .first()
            )

        row = {
            "external_id": ext_id,
            "event_date": event_date_iso,
            "option_ticker": ticker,
            "side": side_str,
            "asset_id": asset.id if asset else None,
            "asset_name": asset.name if asset else None,
            "quantity": str(Decimal(str(qty))),
            "unit_price": str(Decimal(str(unit_price))) if unit_price is not None else None,
            "gross_amount": str(Decimal(str(gross))),
            "fee": str(Decimal(str(fee))) if fee is not None else None,
            "net_amount": str(net_decimal),
            "currency": currency_str,
            "institution_short_name": fi.short_name,
            "row_kind": "option_event",
        }

        if existing is not None:
            row["movement_id"] = existing.id
            duplicate.append(row)
            continue
        if asset is None:
            orphan.append(row)
            continue

        apply_plan.append({
            **row,
            "_asset": asset,
            "_side_enum": side_enum,
            "_currency_enum": currency_enum,
            "_event_d": event_d,
            "_qty": Decimal(str(qty)),
            "_unit_price": Decimal(str(unit_price)) if unit_price is not None else None,
            "_gross": Decimal(str(gross)),
            "_fee": Decimal(str(fee)) if fee is not None else None,
            "_net": net_decimal,
        })
        preview.append(row)

    if out_of_period > 0 and period_start and period_end:
        errors.append(
            f"{out_of_period} option_event(s) fora do período "
            f"{period_start.isoformat()}–{period_end.isoformat()} ignorado(s)"
        )

    return apply_plan, preview, orphan, duplicate, errors


def _apply_bulk_income_to_snapshot(
    db: Session, job: ExtractionJob, payload: dict,
    *,
    user_id: str | None,
    user_email: str | None,
) -> ExtractionApplyResult:
    """BROKER_INCOME path (Spec 58 Stage 4): create Distribution rows
    from a proventos extract. Idempotent via (external_source, external_id).

    Linhas de prêmio de opção (payload.option_events) viram AssetMovement
    SELL_OPEN/BUY_TO_CLOSE em vez de Distribution — o sintético
    OPTION_PREMIUM é derivado disso pelo services/proventos.py."""
    # Upload exige fechamento IN_REVIEW, mas o confirm pode chegar depois do
    # fechamento ter sido confirmado — aí o item congelado não anda junto.
    if job.snapshot_id:
        snap = db.get(PortfolioSnapshot, job.snapshot_id)
        if snap is not None and snap.status != SnapshotStatus.IN_REVIEW:
            raise ExtractionError(
                f"Fechamento {snap.period_end_date.isoformat()} não está em revisão "
                f"({snap.status.value}) — reabra antes de registrar proventos.",
            )

    apply_plan, preview_rows, orphan_rows, duplicate_rows, errors = (
        _classify_bulk_income(db, job, payload)
    )
    (
        opt_plan, opt_preview, opt_orphan, opt_duplicate, opt_errors,
    ) = _classify_bulk_option_events(db, job, payload)
    errors = errors + opt_errors

    created: list[dict] = []
    in_kind_asset_ids: set[str] = set()
    fi_id = job.institution_id
    now = datetime.now(timezone.utc)
    for item in apply_plan:
        # Convenção Distribution: fx_rate é MULTIPLICADOR pra BRL.
        # BRL native → 1.0; USD native → PTAX da event_date.
        # Hardcode antigo de 1.0 fazia $X net virar R$ X na KPI (sub-conta ~5x).
        is_usd = item["_currency_enum"] == Currency.USD
        dist_fx = (
            resolve_fx_rate(db, item["_event_d"]) if is_usd else Decimal("1.0")
        )
        dist = Distribution(
            id=str(uuid.uuid4()),
            workspace_id=job.workspace_id,
            financial_institution_id=fi_id,
            asset_id=item.get("asset_id"),
            type=item["_dist_type"],
            event_date=item["_event_d"],
            gross_amount=item["_gross"],
            tax=item["_tax"],
            net_amount=item["_net"],
            currency=item["_currency_enum"],
            fx_rate=dist_fx,
            notes=f"proventos {item['institution_short_name']} (job {job.id})",
            is_active=True,
            external_id=item["external_id"],
            external_source=ExternalSource.MANUAL_CSV,
            created_at=now, updated_at=now,
            created_by=user_id, updated_by=user_id,
        )
        db.add(dist)
        db.flush()
        applied_row = {
            "distribution_id": dist.id,
            "external_id": item["external_id"],
            "event_date": item["event_date"],
            "ticker": item["ticker"],
            "asset_id": item.get("asset_id"),
            "asset_name": item.get("asset_name"),
            "type": item["type"],
            "gross_amount": item["gross_amount"],
            "tax_amount": item["tax_amount"],
            "net_amount": item["net_amount"],
            "currency": item["currency"],
            "institution_short_name": item["institution_short_name"],
            "in_kind": item.get("in_kind"),
        }

        # Spec 66 — contraparte do provento pago em cripto: BUY do ativo
        # recebido pelo valor do provento. Não sai caixa da conta; entra
        # quantidade e custo (o rendimento vira base de custo do BTC).
        paid_asset: Asset | None = item.get("_paid_asset")
        if paid_asset is not None:
            paid_qty: Decimal = item["_paid_qty"]
            mov = AssetMovement(
                id=str(uuid.uuid4()),
                workspace_id=job.workspace_id,
                asset_id=paid_asset.id,
                type=AssetMovementType.BUY,
                event_date=item["_event_d"],
                settlement_date=item["_event_d"],
                quantity=paid_qty,
                unit_price=item["_net"] / paid_qty,
                gross_amount=item["_net"],
                fee=Decimal("0"),
                tax=Decimal("0"),
                net_amount=item["_net"],
                currency=item["_currency_enum"],
                # Convenção AssetMovement: PTAX do dia sempre (BRL e USD).
                fx_rate=resolve_fx_rate(db, item["_event_d"]),
                notes=(
                    f"Recompensa de {item['ticker']} paga em {paid_asset.ticker or paid_asset.name} "
                    f"— contraparte do provento (job {job.id})"
                ),
                is_active=True,
                external_id=item["in_kind"]["external_id"],
                external_source=ExternalSource.MANUAL_CSV,
                created_at=now, updated_at=now,
                created_by=user_id, updated_by=user_id,
            )
            db.add(mov)
            db.flush()
            applied_row["in_kind"] = {**item["in_kind"], "movement_id": mov.id}
            in_kind_asset_ids.add(paid_asset.id)
        created.append(applied_row)

    # Option premium events → AssetMovement SELL_OPEN / BUY_TO_CLOSE.
    for item in opt_plan:
        asset: Asset = item["_asset"]
        # Convenção AssetMovement (multicurrency_fx_rate_design): fx_rate
        # armazena PTAX do dia SEMPRE (BRL e USD). Consumer normaliza pra
        # multiplicador na hora de exibir (services/proventos.py:273,
        # _build_synthetic_premiums em distributions.py).
        mov_fx = resolve_fx_rate(db, item["_event_d"])
        mov = AssetMovement(
            id=str(uuid.uuid4()),
            workspace_id=job.workspace_id,
            asset_id=asset.id,
            type=item["_side_enum"],
            event_date=item["_event_d"],
            quantity=item["_qty"],
            unit_price=item["_unit_price"],
            gross_amount=item["_gross"],
            fee=item["_fee"],
            net_amount=item["_net"],
            currency=item["_currency_enum"],
            fx_rate=mov_fx,
            notes=f"{job.institution_id and 'XP' or ''} proventos opção (job {job.id})",
            is_active=True,
            external_id=item["external_id"],
            external_source=ExternalSource.MANUAL_CSV,
            created_at=now, updated_at=now,
            created_by=user_id, updated_by=user_id,
        )
        db.add(mov)
        db.flush()
        created.append({
            "movement_id": mov.id,
            "external_id": item["external_id"],
            "event_date": item["event_date"],
            "ticker": item["option_ticker"],
            "asset_id": asset.id,
            "asset_name": asset.name,
            "type": f"OPTION_{item['side']}",
            "gross_amount": item["gross_amount"],
            "tax_amount": None,
            "net_amount": item["net_amount"],
            "currency": item["currency"],
            "institution_short_name": item["institution_short_name"],
            "row_kind": "option_event",
        })

    # Spec 66 — o BUY cai dentro do mês do fechamento em revisão, cujo item
    # do ativo recebido já está congelado. Recalcula só esse item (preço
    # congelado preservado; qty/custo/valor andam juntos).
    if in_kind_asset_ids and job.snapshot_id:
        errors = errors + _recompute_in_kind_items(
            db, job, in_kind_asset_ids, user_id=user_id, user_email=user_email,
        )

    detail = BulkApplyDetail(
        applied=created,
        matched_no_pendency=duplicate_rows + opt_duplicate,  # repurposed: duplicates
        orphan=orphan_rows + opt_orphan,
        pendency_not_in_extract=[],          # n/a for income
        auto_skipped=[],                     # n/a
    )
    return ExtractionApplyResult(
        applied_count=len(created),
        skipped_count=(
            len(duplicate_rows) + len(orphan_rows)
            + len(opt_duplicate) + len(opt_orphan)
        ),
        errors=errors,
        bulk_detail=detail,
    )


def _recompute_in_kind_items(
    db: Session, job: ExtractionJob, asset_ids: set[str],
    *,
    user_id: str | None,
    user_email: str | None,
) -> list[str]:
    """Recalcula o item do ativo recebido em todo fechamento IN_REVIEW a
    partir do mês do job (preço congelado preservado). Fechamento CLOSED
    nunca é reaberto — volta como aviso pra ajuste manual."""
    snap = db.get(PortfolioSnapshot, job.snapshot_id)
    if snap is None or snap.status != SnapshotStatus.IN_REVIEW:
        return []
    warnings: list[str] = []
    period_start, _ = _income_period_bounds(snap)
    for asset_id in sorted(asset_ids):
        asset = db.get(Asset, asset_id)
        label = (asset.ticker or asset.name) if asset else asset_id
        affected = find_affected_snapshots(
            db, workspace_id=job.workspace_id, asset_id=asset_id,
            earliest_event_date=period_start,
        )
        for a in affected:
            if a.status != SnapshotStatus.IN_REVIEW:
                warnings.append(
                    f"{label}: fechamento {a.ym} já está fechado e ficou com a "
                    f"quantidade antiga ({a.old_quantity} → {a.new_quantity}) — ajuste manual"
                )
                continue
            apply_recompute_to_snapshot(
                db, snapshot_id=a.snapshot_id, asset_id=asset_id,
                trigger_event_type="extraction_job", trigger_event_id=job.id,
                user_id=user_id, user_email=user_email,
            )
    return warnings


def preview_bulk_income(
    db: Session, *, job_id: str,
) -> ExtractionApplyResult:
    """Read-only preview of a BROKER_INCOME job — same shape as confirm
    would return, but no writes."""
    job = db.get(ExtractionJob, job_id)
    if job is None:
        raise ExtractionError(f"Job {job_id} not found")
    payload = job.extracted_json or {}
    apply_plan, preview_rows, orphan_rows, duplicate_rows, errors = (
        _classify_bulk_income(db, job, payload)
    )
    (
        opt_plan, opt_preview, opt_orphan, opt_duplicate, opt_errors,
    ) = _classify_bulk_option_events(db, job, payload)
    detail = BulkApplyDetail(
        applied=preview_rows + opt_preview,
        matched_no_pendency=duplicate_rows + opt_duplicate,
        orphan=orphan_rows + opt_orphan,
        pendency_not_in_extract=[],
        auto_skipped=[],
    )
    return ExtractionApplyResult(
        applied_count=len(preview_rows) + len(opt_preview),
        skipped_count=(
            len(orphan_rows) + len(duplicate_rows)
            + len(opt_orphan) + len(opt_duplicate)
        ),
        errors=errors + opt_errors,
        bulk_detail=detail,
    )


# ── Spec 71 — import de extrato / fatura ─────────────────────────────────────

def preview_bank_import(db: Session, job: ExtractionJob) -> ExtractionApplyResult:
    """Read-only classification (buckets novas / duplicadas / pagamento de
    fatura / quita agendamento) — the same one apply executes."""
    from numis_geek.services import bank_import
    if job.extracted_json is None:
        raise ExtractionError("Job sem JSON extraído.")
    if job.classification_json is None and job.status == ExtractionStatus.EXTRACTED:
        # Job extraído antes do System 1 existir: roda uma vez e persiste.
        from numis_geek.services.bank_classifier import classify_job_safely
        classify_job_safely(db, job)
    try:
        c = bank_import._classify_bank_import(db, job)
    except bank_import.BankImportError as exc:
        raise ExtractionError(str(exc))
    preview = bank_import.preview_payload(c)
    return ExtractionApplyResult(
        applied_count=sum(1 for r in c.rows if r["default_action"] != "skip"),
        skipped_count=sum(1 for r in c.rows if r["default_action"] == "skip"),
        errors=c.warnings,
        bank_import=preview,
    )


def _confirm_bank_import(
    db: Session, job: ExtractionJob, decisions: dict | None, *,
    user_id: str | None, user_email: str | None,
) -> ExtractionApplyResult:
    """Apply atômico: qualquer decisão inválida levanta ExtractionError e o
    caller (route → get_db) faz rollback de tudo."""
    from sqlalchemy import update
    from numis_geek.services import bank_import

    # Claim atômico (audit 2026-10-31): dois confirms concorrentes leem
    # EXTRACTED; só um vence o UPDATE ... WHERE status = EXTRACTED. A
    # transição fica na mesma transação do apply — erro no apply desfaz os
    # dois.
    now = datetime.now(timezone.utc)
    res = db.execute(
        update(ExtractionJob)
        .where(ExtractionJob.id == job.id, ExtractionJob.status == ExtractionStatus.EXTRACTED)
        .values(status=ExtractionStatus.CONFIRMED, confirmed_at=now, confirmed_by=user_id)
        .execution_options(synchronize_session=False)
    )
    if res.rowcount != 1:
        raise ExtractionConflict("Import já aplicado (ou sendo aplicado em outra aba).")
    # Audit 2026-12-04: o mesmo arquivo nunca é aplicado em duas contas/cartões.
    sibling = db.query(ExtractionJob.id).filter(
        ExtractionJob.attachment_id == job.attachment_id,
        ExtractionJob.id != job.id,
        ExtractionJob.status == ExtractionStatus.CONFIRMED,
        (ExtractionJob.checking_account_id.isnot(None)) | (ExtractionJob.credit_card_account_id.isnot(None)),
    ).first()
    if sibling is not None:
        raise ExtractionConflict("Esse arquivo já foi importado em outra conta/cartão.")
    job.status = ExtractionStatus.CONFIRMED
    job.confirmed_at = now
    job.confirmed_by = user_id
    try:
        out, c = bank_import.apply_bank_import(db, job, decisions, user_id=user_id)
    except bank_import.BankImportError as exc:
        raise ExtractionError(str(exc))

    job.user_edits = {"decisions": decisions} if decisions else None
    db.flush()

    audit = AuditService(db)
    actor = user_email or "system"
    for p in out.paid_invoices:
        audit.log(
            user_email=actor, action="invoice.paid", workspace_id=job.workspace_id, user_id=user_id,
            resource_type="invoice", resource_id=p["invoice_id"],
            details={**p, "extraction_job_id": job.id},
        )
    for al in out.aliases:
        audit.log(
            user_email=actor, action="party_alias.learned", workspace_id=job.workspace_id,
            user_id=user_id, resource_type="party", resource_id=al["party_id"],
            details={**al, "extraction_job_id": job.id},
        )
    for lr in out.learned:
        audit.log(
            user_email=actor, action="recurrence_rule.amount_learned", workspace_id=job.workspace_id,
            user_id=user_id, resource_type="recurrence_rule", resource_id=lr["rule_id"],
            details={**lr, "extraction_job_id": job.id},
        )
    for s in out.settled:
        audit.log(
            user_email=actor, action="scheduled_transaction.paid", workspace_id=job.workspace_id,
            user_id=user_id, resource_type="scheduled_transaction", resource_id=s["occurrence_id"],
            details={**s, "extraction_job_id": job.id},
        )
    summary = {
        "source_hint": job.source_hint.value,
        "checking_account_id": job.checking_account_id,
        "credit_card_account_id": job.credit_card_account_id,
        "attachment_id": job.attachment_id,
        "created": len(out.created),
        "reconciled": len(out.reconciled),
        "skipped": out.skipped,
        "created_ids": out.created,
        "reconciled_ids": out.reconciled,
        "paid_invoices": [p["invoice_id"] for p in out.paid_invoices],
        "settled_occurrences": [s["occurrence_id"] for s in out.settled],
        "new_parties": out.new_parties,
        "invoice_id": out.invoice_id,
        "model": job.model,
        "input_tokens": job.input_tokens,
        "output_tokens": job.output_tokens,
        "cost_usd": str(job.cost_usd) if job.cost_usd is not None else None,
    }
    audit.log(
        user_email=actor, action="extraction.confirmed", workspace_id=job.workspace_id, user_id=user_id,
        resource_type="extraction_job", resource_id=job.id, details=summary,
    )
    return ExtractionApplyResult(
        applied_count=len(out.created) + len(out.reconciled),
        skipped_count=out.skipped,
        errors=c.warnings,
        bank_import={
            "created": len(out.created),
            "reconciled": len(out.reconciled),
            "skipped": out.skipped,
            "paid_invoices": len(out.paid_invoices),
            "settled": len(out.settled),
            "amounts_learned": len(out.learned),
            "new_parties": len(out.new_parties),
            "invoice_id": out.invoice_id,
        },
    )
