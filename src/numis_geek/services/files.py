"""Spec 86 — arquivos: upload, vínculos N:N, dependentes, classificação.

O arquivo (`Attachment`) é uma entidade própria; onde ele pertence vive em
`AttachmentLink`. Caixa de entrada = arquivo ativo sem vínculo.

Este módulo concentra a regra compartilhada por `/files` e pelo contrato
legado `/attachments` (e pelos imports de extrato/fatura).
"""
from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Any

from sqlalchemy import exists, select
from sqlalchemy.orm import Session

from numis_geek.models.account import Account
from numis_geek.models.asset import Asset
from numis_geek.models.asset_movement import AssetMovement
from numis_geek.models.attachment import (
    Attachment, AttachmentLink, AttachmentPurpose, AttachmentSourceType, FileDocType,
)
from numis_geek.models.credit_card import CreditCardAccount
from numis_geek.models.distribution import Distribution
from numis_geek.models.extraction_job import ExtractionJob, ExtractionStatus
from numis_geek.models.financial_institution import FinancialInstitution
from numis_geek.models.portfolio_snapshot import PortfolioSnapshot, PortfolioSnapshotItem
from numis_geek.models.transaction import Transaction
from numis_geek.models.user import UserRole
from numis_geek.services import attachment_storage
from numis_geek.services.auth import UserContext


TARGET_MODEL: dict[AttachmentSourceType, type] = {
    AttachmentSourceType.ASSET: Asset,
    AttachmentSourceType.MOVEMENT: AssetMovement,
    AttachmentSourceType.DISTRIBUTION: Distribution,
    AttachmentSourceType.SNAPSHOT: PortfolioSnapshot,
    AttachmentSourceType.SNAPSHOT_ITEM: PortfolioSnapshotItem,
    AttachmentSourceType.TRANSACTION: Transaction,
    AttachmentSourceType.ACCOUNT: Account,
    AttachmentSourceType.CREDIT_CARD_ACCOUNT: CreditCardAccount,
}


# ── errors ───────────────────────────────────────────────────────────────────

class FileError(Exception):
    """Base — carries the HTTP status the route should answer with."""
    status_code = 400

    def __init__(self, detail: Any):
        super().__init__(str(detail))
        self.detail = detail


class NotFound(FileError):
    status_code = 404


class Invalid(FileError):
    status_code = 422


class UnsupportedMedia(FileError):
    status_code = 415


class TooLarge(FileError):
    status_code = 413


class InUse(FileError):
    """Delete blocked: `detail = {"message": str, "dependents": [...]}`."""
    status_code = 409


# ── access ───────────────────────────────────────────────────────────────────

def parse_target_type(value: str) -> AttachmentSourceType:
    try:
        return AttachmentSourceType(value)
    except ValueError:
        try:
            return AttachmentSourceType[value]
        except KeyError:
            raise FileError(
                f"Invalid source_type '{value}'. Must be one of: "
                f"{[t.value for t in AttachmentSourceType]}."
            )


def target_workspace(db: Session, target_type: AttachmentSourceType, target_id: str) -> str | None:
    row = db.get(TARGET_MODEL[target_type], target_id)
    if row is None:
        return None
    if target_type == AttachmentSourceType.SNAPSHOT_ITEM:
        parent = db.get(PortfolioSnapshot, row.snapshot_id)
        return parent.workspace_id if parent else None
    return getattr(row, "workspace_id")


def verify_target_access(
    db: Session, target_type: AttachmentSourceType, target_id: str, user: UserContext,
) -> str:
    """Target exists and the user can write to it → its workspace_id.
    Same masking as the other routes: another workspace's row is a 404."""
    ws = target_workspace(db, target_type, target_id)
    if ws is None or (user.role != UserRole.sysadmin and ws != user.workspace_id):
        raise NotFound(f"{target_type.value} {target_id} not found.")
    return ws


def get_file(db: Session, file_id: str, user: UserContext, *, active_only: bool = True) -> Attachment:
    att = db.get(Attachment, file_id)
    if att is None or (active_only and not att.is_active):
        raise NotFound("Arquivo não encontrado.")
    if user.role != UserRole.sysadmin and att.workspace_id != user.workspace_id:
        raise NotFound("Arquivo não encontrado.")
    return att


def parse_slot(
    db: Session, institution_id: str | None, purpose: str | None,
) -> tuple[str | None, AttachmentPurpose | None]:
    """(institution_id, purpose) of a closing slot: both or neither."""
    institution_id = (institution_id or "").strip() or None
    purpose = (purpose or "").strip() or None
    if institution_id is None and purpose is None:
        return None, None
    if institution_id is None or purpose is None:
        raise Invalid("institution_id and purpose must be provided together.")
    try:
        purpose_enum = AttachmentPurpose(purpose.lower())
    except ValueError:
        raise Invalid(f"Invalid purpose '{purpose}'.")
    fi = db.get(FinancialInstitution, institution_id)
    if fi is None:
        raise NotFound("Institution not found.")
    return fi.id, purpose_enum


# ── create / link ────────────────────────────────────────────────────────────

def find_duplicate(db: Session, workspace_id: str, digest: str) -> Attachment | None:
    return (
        db.query(Attachment)
        .filter(
            Attachment.workspace_id == workspace_id,
            Attachment.content_hash == digest,
            Attachment.is_active == True,  # noqa: E712
        )
        .order_by(Attachment.uploaded_at)
        .first()
    )


def store_file(
    db: Session,
    *,
    workspace_id: str,
    payload: bytes,
    mime: str,
    filename: str | None,
    user_id: str | None,
    doc_type: FileDocType | None = None,
) -> Attachment:
    """Save bytes to storage and create the (unlinked) file row."""
    if not payload:
        raise Invalid("Arquivo vazio.")
    try:
        saved = attachment_storage.save_bytes(workspace_id, payload, mime)
    except attachment_storage.AttachmentMimeNotAllowedError:
        raise UnsupportedMedia(f"MIME type '{mime}' not allowed.")
    except attachment_storage.AttachmentTooLargeError as exc:
        raise TooLarge(str(exc))
    now = datetime.now(timezone.utc)
    att = Attachment(
        id=str(uuid.uuid4()),
        workspace_id=workspace_id,
        kind=saved.kind,
        filename=(filename or "").strip() or "arquivo",
        mime_type=saved.mime_type,
        size_bytes=saved.size_bytes,
        storage_key=saved.storage_key,
        uploaded_at=now,
        uploaded_by=user_id,
        content_hash=attachment_storage.content_hash(payload),
        doc_type=doc_type,
    )
    db.add(att)
    db.flush()
    return att


def add_link(
    db: Session,
    att: Attachment,
    *,
    target_type: AttachmentSourceType,
    target_id: str,
    institution_id: str | None = None,
    purpose: AttachmentPurpose | None = None,
    user_id: str | None = None,
) -> tuple[AttachmentLink, bool]:
    """Idempotent: returns (link, created)."""
    for l in att.links:
        if l.target_type == target_type and l.target_id == target_id and l.purpose == purpose:
            if institution_id and not l.institution_id:
                l.institution_id = institution_id
            return l, False
    link = AttachmentLink(
        id=str(uuid.uuid4()),
        workspace_id=att.workspace_id,
        target_type=target_type,
        target_id=target_id,
        institution_id=institution_id,
        purpose=purpose,
        created_at=datetime.now(timezone.utc),
        created_by=user_id,
    )
    att.links.append(link)
    db.flush()
    return link, True


def files_for_target(
    db: Session, target_type: AttachmentSourceType, target_id: str,
) -> list[tuple[Attachment, AttachmentLink]]:
    rows = (
        db.query(Attachment, AttachmentLink)
        .join(AttachmentLink, AttachmentLink.attachment_id == Attachment.id)
        .filter(
            AttachmentLink.target_type == target_type,
            AttachmentLink.target_id == target_id,
            Attachment.is_active == True,  # noqa: E712
        )
        .order_by(Attachment.uploaded_at.desc())
        .all()
    )
    return [(a, l) for a, l in rows]


def inbox_filter():
    return ~exists(select(AttachmentLink.id).where(AttachmentLink.attachment_id == Attachment.id))


# ── dependents / delete ──────────────────────────────────────────────────────

@dataclass
class Dependent:
    kind: str          # "extraction_job" | "transactions"
    id: str
    label: str
    status: str | None = None
    extra: dict = field(default_factory=dict)

    def as_dict(self) -> dict:
        return {"kind": self.kind, "id": self.id, "label": self.label,
                "status": self.status, **self.extra}


def _job_live(db: Session, job: ExtractionJob) -> bool:
    """CONFIRMED job whose output still exists. Spec 43/49: a confirmed job of
    a destroyed snapshot is orphan and cascade-deletable; a confirmed
    statement/invoice import always holds (transactions point to it)."""
    if not job.snapshot_id:
        return bool(job.checking_account_id or job.credit_card_account_id)
    return db.get(PortfolioSnapshot, job.snapshot_id) is not None


def dependents(db: Session, att: Attachment) -> list[Dependent]:
    """What blocks deleting this file."""
    out: list[Dependent] = []
    jobs = db.query(ExtractionJob).filter(ExtractionJob.attachment_id == att.id).all()
    for j in jobs:
        if j.status == ExtractionStatus.RUNNING:
            out.append(Dependent("extraction_job", j.id, "Extração em curso", j.status.value))
        elif j.status == ExtractionStatus.CONFIRMED and _job_live(db, j):
            if j.snapshot_id:
                snap = db.get(PortfolioSnapshot, j.snapshot_id)
                label = f"Aplicado no fechamento de {_month_label(snap.period_end_date)}"
                extra = {"snapshot_id": j.snapshot_id}
            else:
                n = db.query(Transaction).filter(Transaction.extraction_job_id == j.id).count()
                label = f"Importado: {n} movimentaç{'ão' if n == 1 else 'ões'}"
                extra = {
                    "transactions": n,
                    "account_id": j.checking_account_id,
                    "credit_card_account_id": j.credit_card_account_id,
                }
            out.append(Dependent("extraction_job", j.id, label, j.status.value, extra))
    return out


def delete_file(db: Session, att: Attachment) -> dict:
    """Hard delete (spec 43). Raises InUse with the dependents list.
    Returns the audit snapshot of what was removed."""
    deps = dependents(db, att)
    if deps:
        running = any(d.status == ExtractionStatus.RUNNING.value for d in deps)
        msg = (
            "Extração em curso. Aguarde terminar antes de remover."
            if running else
            "Esse arquivo gerou dados no sistema e não pode ser apagado."
        )
        raise InUse({"message": msg, "dependents": [d.as_dict() for d in deps]})

    jobs = db.query(ExtractionJob).filter(ExtractionJob.attachment_id == att.id).all()
    cascaded = []
    for j in jobs:
        cascaded.append(j.id)
        db.delete(j)
    if cascaded:
        db.flush()
    snapshot = {
        "filename": att.filename,
        "storage_key": att.storage_key,
        "size_bytes": att.size_bytes,
        "workspace_id": att.workspace_id,
        "links": [
            {"target_type": l.target_type.value, "target_id": l.target_id}
            for l in att.links
        ],
        "cascaded_extraction_jobs": cascaded,
    }
    try:
        attachment_storage.delete_for(att)
    except (FileNotFoundError, ValueError):
        pass
    db.delete(att)
    db.flush()
    return snapshot


# ── presentation ─────────────────────────────────────────────────────────────

_MONTHS = ("jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez")


def _month_label(d: date | None) -> str:
    if d is None:
        return "?"
    return f"{_MONTHS[d.month - 1]}/{str(d.year)[2:]}"


def _fmt_date(d: date | None) -> str:
    return d.strftime("%d/%m/%Y") if d else ""


def _asset_name(db: Session, asset_id: str | None) -> str:
    a = db.get(Asset, asset_id) if asset_id else None
    return (a.ticker or a.name) if a else "?"


def target_label(
    db: Session, target_type: AttachmentSourceType, target_id: str,
    institution_id: str | None = None,
) -> str:
    row = db.get(TARGET_MODEL[target_type], target_id)
    if row is None:
        return "(removido)"
    T = AttachmentSourceType
    if target_type == T.ASSET:
        return row.ticker or row.name
    if target_type == T.MOVEMENT:
        return f"Lançamento {_asset_name(db, row.asset_id)} {_fmt_date(row.event_date)}"
    if target_type == T.DISTRIBUTION:
        return f"Provento {_asset_name(db, row.asset_id)} {_fmt_date(row.event_date)}"
    if target_type == T.SNAPSHOT:
        fi = db.get(FinancialInstitution, institution_id) if institution_id else None
        base = f"Fechamento {_month_label(row.period_end_date)}"
        return f"{base} · {fi.short_name}" if fi else base
    if target_type == T.SNAPSHOT_ITEM:
        snap = db.get(PortfolioSnapshot, row.snapshot_id)
        a = db.get(Asset, row.asset_id) if row.asset_id else None
        name = (a.name or a.ticker) if a else "?"
        return f"Fechamento {_month_label(snap.period_end_date if snap else None)} · {name}"
    if target_type == T.TRANSACTION:
        return f"{row.description} {_fmt_date(row.event_date)}"
    if target_type in (T.ACCOUNT, T.CREDIT_CARD_ACCOUNT):
        return row.name
    return target_id


def target_route(db: Session, target_type: AttachmentSourceType, target_id: str) -> str | None:
    """Frontend path that shows the target (canonical EN routes)."""
    T = AttachmentSourceType
    row = db.get(TARGET_MODEL[target_type], target_id)
    if row is None:
        return None
    if target_type == T.ASSET:
        return f"/assets/{target_id}"
    if target_type in (T.MOVEMENT, T.DISTRIBUTION):
        return f"/assets/{row.asset_id}" if row.asset_id else None
    if target_type in (T.SNAPSHOT, T.SNAPSHOT_ITEM):
        snap = row if target_type == T.SNAPSHOT else db.get(PortfolioSnapshot, row.snapshot_id)
        return f"/snapshots/{snap.period_end_date:%Y-%m}" if snap else None
    if target_type == T.TRANSACTION:
        return "/transactions"
    if target_type == T.ACCOUNT:
        return f"/accounts/{target_id}"
    if target_type == T.CREDIT_CARD_ACCOUNT:
        return f"/credit-cards/{target_id}"
    return None


# ── classification (LLM) ─────────────────────────────────────────────────────

CLASSIFIER_MODEL = "claude-haiku-5-5"
CLASSIFIER_PROMPT_VERSION = "files-v2"
_CLASSIFY_TEXT_CAP = 12_000

_CLASSIFY_SYSTEM = """Você classifica documentos financeiros pessoais de um investidor brasileiro.
Responda SOMENTE um objeto JSON, sem texto fora dele, com as chaves:
- "doc_type": um de BROKER_POSITION (extrato de posições/custódia de corretora),
  BROKER_INCOME (extrato de proventos/dividendos/rendimentos), TRADE_NOTE (nota de
  corretagem), BANK_STATEMENT (extrato de conta corrente), CARD_INVOICE (fatura de
  cartão de crédito), RECEIPT (comprovante de pagamento/transferência/Pix/compra),
  PAYSLIP (holerite/contracheque), PRICE_SCREENSHOT (print de cotação/preço de um
  ativo), OTHER.
  Print/captura de tela do app ou site de um banco/corretora/carteira mostrando
  saldo, carteira ou posições (ex.: app da Wise, Nomad, Avenue) é BROKER_POSITION —
  vai pro fechamento mensal daquela instituição.
- "institution_id": id da instituição da lista, ou null.
- "account_id": id da conta corrente da lista, só para BANK_STATEMENT/RECEIPT, ou null.
- "credit_card_account_id": id do cartão da lista, só para CARD_INVOICE, ou null.
- "period_start", "period_end": datas ISO (YYYY-MM-DD) do período coberto, ou null.
- "confidence": número de 0 a 1.
- "summary": até 80 caracteres em português descrevendo o documento.
Use apenas ids que aparecem nas listas. Se não tiver certeza, use null."""


def _classification_context(db: Session, workspace_id: str) -> dict:
    fis = db.query(FinancialInstitution).filter(FinancialInstitution.is_active == True).all()  # noqa: E712
    accounts = db.query(Account).filter(
        Account.workspace_id == workspace_id, Account.is_active == True,  # noqa: E712
    ).all()
    cards = db.query(CreditCardAccount).filter(CreditCardAccount.workspace_id == workspace_id).all()
    fi_name = {f.id: f.short_name for f in fis}
    return {
        "instituicoes": [{"id": f.id, "nome": f.short_name, "nome_longo": f.long_name} for f in fis],
        "contas": [
            {"id": a.id, "nome": a.name, "tipo": a.account_type.value,
             "instituicao": fi_name.get(a.financial_institution_id)}
            for a in accounts
        ],
        "cartoes": [
            {"id": c.id, "nome": c.name, "instituicao": fi_name.get(c.financial_institution_id)}
            for c in cards
        ],
    }


def _parse_iso(v: Any) -> str | None:
    if not isinstance(v, str):
        return None
    try:
        return date.fromisoformat(v[:10]).isoformat()
    except ValueError:
        return None


def _sanitize(raw: dict, ctx: dict) -> dict:
    fi_ids = {f["id"] for f in ctx["instituicoes"]}
    acc_ids = {a["id"] for a in ctx["contas"]}
    card_ids = {c["id"] for c in ctx["cartoes"]}
    try:
        doc = FileDocType(str(raw.get("doc_type") or "OTHER").upper()).value
    except ValueError:
        doc = FileDocType.OTHER.value
    try:
        conf = max(0.0, min(1.0, float(raw.get("confidence") or 0)))
    except (TypeError, ValueError):
        conf = 0.0
    out = {
        "doc_type": doc,
        "institution_id": raw.get("institution_id") if raw.get("institution_id") in fi_ids else None,
        "account_id": raw.get("account_id") if raw.get("account_id") in acc_ids else None,
        "credit_card_account_id": (
            raw.get("credit_card_account_id") if raw.get("credit_card_account_id") in card_ids else None
        ),
        "period_start": _parse_iso(raw.get("period_start")),
        "period_end": _parse_iso(raw.get("period_end")),
        "confidence": round(conf, 2),
        "summary": str(raw.get("summary") or "")[:120],
    }
    # Conta/cartão escolhido implica a instituição.
    if out["institution_id"] is None:
        for coll, key in ((ctx["contas"], "account_id"), (ctx["cartoes"], "credit_card_account_id")):
            if out[key]:
                acc = next(x for x in coll if x["id"] == out[key])
                fi = next((f for f in ctx["instituicoes"] if f["nome"] == acc["instituicao"]), None)
                out["institution_id"] = fi["id"] if fi else None
    return out


_HISTORY_MIN = 2
_HISTORY_SHARE = 0.6


def _apply_history(db: Session, workspace_id: str, result: dict, ctx: dict) -> None:
    """Sem tipo claro mas com instituição reconhecida: usa para onde os arquivos
    anteriores dessa instituição foram (ex.: prints da Wise → fechamento ·
    posições). Muda `doc_type` e explica em `reason`."""
    fi_id = result.get("institution_id")
    if result["doc_type"] != FileDocType.OTHER.value or not fi_id:
        return
    rows = db.query(AttachmentLink.purpose).filter(
        AttachmentLink.workspace_id == workspace_id,
        AttachmentLink.institution_id == fi_id,
        AttachmentLink.target_type == AttachmentSourceType.SNAPSHOT,
    ).all()
    counts: dict[str, int] = {}
    for (purpose,) in rows:
        key = purpose.value if purpose else AttachmentPurpose.POSITIONS.value
        counts[key] = counts.get(key, 0) + 1
    total = sum(counts.values())
    if total < _HISTORY_MIN:
        return
    purpose, n = max(counts.items(), key=lambda kv: kv[1])
    if n / total < _HISTORY_SHARE:
        return
    fi_name = next((f["nome"] for f in ctx["instituicoes"] if f["id"] == fi_id), "esta instituição")
    is_income = purpose == AttachmentPurpose.INCOME.value
    result["doc_type"] = (FileDocType.BROKER_INCOME if is_income else FileDocType.BROKER_POSITION).value
    result["reason"] = (
        f"{n} de {total} arquivos anteriores da {fi_name} foram para o fechamento · "
        f"{'proventos' if is_income else 'posições'}"
    )


def classify(db: Session, att: Attachment) -> dict:
    """Ask a small model what the document is and where it probably goes.
    Writes `classification`, `classified_at`, and `doc_type` when empty."""
    from numis_geek.integrations.llm import get_llm_client, parse_json_block
    from numis_geek.services.extraction import ExtractionError, _read_attachment_payload

    ctx = _classification_context(db, att.workspace_id)
    try:
        payload = _read_attachment_payload(att)
    except (ExtractionError, FileNotFoundError, ValueError) as exc:
        raise FileError(f"Não consegui ler o arquivo: {exc}")

    user = [
        f"Nome do arquivo: {att.filename}",
        "Cadastro do usuário (use só estes ids):",
        json.dumps(ctx, ensure_ascii=False),
    ]
    if payload.text:
        user += ["----", payload.text[:_CLASSIFY_TEXT_CAP]]
    parts = (payload.image_parts or [])[:2] or (
        [(payload.image_bytes, payload.image_mime)] if payload.image_bytes else None
    )
    client = get_llm_client(db)
    call = client.call(
        system=_CLASSIFY_SYSTEM,
        user_text="\n".join(user),
        image_parts=parts,
        model=CLASSIFIER_MODEL,
        max_tokens=600,
    )
    try:
        raw = parse_json_block(call.text)
    except Exception:
        raw = {}
    result = _sanitize(raw if isinstance(raw, dict) else {}, ctx)
    _apply_history(db, att.workspace_id, result, ctx)
    result["model"] = call.model
    result["prompt_version"] = CLASSIFIER_PROMPT_VERSION
    # doc_type preenchido pela classificação anterior (não pelo user) pode ser
    # refeito; o que o user escolheu fica.
    prev_auto = (att.classification or {}).get("doc_type")
    att.classification = result
    att.classified_at = datetime.now(timezone.utc)
    if att.doc_type is None or (prev_auto and att.doc_type.value == prev_auto):
        att.doc_type = FileDocType(result["doc_type"])
    db.flush()
    return result
