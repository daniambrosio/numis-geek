"""Spec 86 — /files: caixa de entrada única + vínculos N:N.

Upload em qualquer lugar do app passa por aqui. Sem destino, o arquivo cai na
caixa de entrada (arquivo sem vínculo); com destino, já nasce vinculado.
Mesmo conteúdo (SHA-256) no workspace reaproveita o arquivo existente.
"""
from __future__ import annotations

from datetime import date, datetime, time, timedelta
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from numis_geek.api.deps import get_current_user, get_db
from numis_geek.models.account import Account
from numis_geek.models.attachment import (
    Attachment, AttachmentLink, AttachmentPurpose, AttachmentSourceType, FileDocType,
)
from numis_geek.models.credit_card import CreditCardAccount
from numis_geek.models.extraction_job import ExtractionJob, ExtractionSourceHint, ExtractionStatus
from numis_geek.models.portfolio_snapshot import PortfolioSnapshot, SnapshotStatus
from numis_geek.models.user import User, UserRole
from numis_geek.services import attachment_storage
from numis_geek.services import extraction as extraction_service
from numis_geek.services import files as files_service
from numis_geek.services.audit import AuditService
from numis_geek.services.auth import UserContext

router = APIRouter(prefix="/files", tags=["files"])


# ── schemas ───────────────────────────────────────────────────────────────────

class FileLinkOut(BaseModel):
    id: str
    target_type: str
    target_id: str
    institution_id: str | None
    purpose: str | None
    label: str
    route: str | None
    created_at: str


class FileJobOut(BaseModel):
    id: str
    status: str
    source_hint: str
    created_at: str | None
    snapshot_id: str | None
    checking_account_id: str | None
    credit_card_account_id: str | None


class FileOut(BaseModel):
    id: str
    workspace_id: str
    filename: str
    kind: str
    mime_type: str
    size_bytes: int
    uploaded_at: str
    uploaded_by: str | None
    doc_type: str | None
    classification: dict | None
    classified_at: str | None
    in_inbox: bool
    links: list[FileLinkOut]
    jobs: list[FileJobOut]
    duplicate: bool = False
    # Arquivo na caixa de entrada cuja instituição já tem arquivo vinculado
    # (ex.: um segundo print da Wise) — evita achar que é o mesmo arquivo.
    related_note: str | None = None


class LinkIn(BaseModel):
    target_type: str
    target_id: str
    institution_id: str | None = None
    purpose: str | None = None


class FilePatch(BaseModel):
    doc_type: str | None = None
    filename: str | None = None


class RouteIn(LinkIn):
    doc_type: str | None = None


class RouteOut(BaseModel):
    file: FileOut
    job_id: str | None = None
    job_status: str | None = None
    next_route: str | None = None


def _iso(d: datetime | None) -> str | None:
    return d.isoformat() if d else None


def _related_note(db: Session, att: Attachment) -> str | None:
    if att.links:
        return None
    fi_id = (att.classification or {}).get("institution_id")
    if not fi_id:
        return None
    last = (
        db.query(AttachmentLink)
        .join(PortfolioSnapshot, PortfolioSnapshot.id == AttachmentLink.target_id)
        .filter(
            PortfolioSnapshot.status != SnapshotStatus.CLOSED,  # só o fechamento em aberto
            AttachmentLink.workspace_id == att.workspace_id,
            AttachmentLink.institution_id == fi_id,
            AttachmentLink.target_type == AttachmentSourceType.SNAPSHOT,
            AttachmentLink.attachment_id != att.id,
        )
        .order_by(AttachmentLink.created_at.desc())
        .first()
    )
    if last is None:
        return None
    n = db.query(AttachmentLink).filter(
        AttachmentLink.target_type == last.target_type,
        AttachmentLink.target_id == last.target_id,
        AttachmentLink.institution_id == fi_id,
    ).count()
    label = files_service.target_label(db, last.target_type, last.target_id, fi_id)
    return f"Outro arquivo desta instituição já está em {label}" if n == 1 else \
        f"{n} arquivos desta instituição já estão em {label}"


def _out(db: Session, att: Attachment, *, duplicate: bool = False) -> FileOut:
    jobs = (
        db.query(ExtractionJob)
        .filter(ExtractionJob.attachment_id == att.id)
        .order_by(ExtractionJob.created_at.desc())
        .all()
    )
    return FileOut(
        id=att.id,
        workspace_id=att.workspace_id,
        filename=att.filename,
        kind=att.kind.value,
        mime_type=att.mime_type,
        size_bytes=att.size_bytes,
        uploaded_at=att.uploaded_at.isoformat(),
        uploaded_by=att.uploaded_by,
        doc_type=att.doc_type.value if att.doc_type else None,
        classification=att.classification,
        classified_at=_iso(att.classified_at),
        in_inbox=not att.links,
        related_note=_related_note(db, att),
        links=[
            FileLinkOut(
                id=l.id,
                target_type=l.target_type.value,
                target_id=l.target_id,
                institution_id=l.institution_id,
                purpose=l.purpose.value if l.purpose else None,
                label=files_service.target_label(db, l.target_type, l.target_id, l.institution_id),
                route=files_service.target_route(db, l.target_type, l.target_id),
                created_at=l.created_at.isoformat(),
            )
            for l in att.links
        ],
        jobs=[
            FileJobOut(
                id=j.id,
                status=j.status.value,
                source_hint=j.source_hint.value,
                created_at=_iso(j.created_at),
                snapshot_id=j.snapshot_id,
                checking_account_id=j.checking_account_id,
                credit_card_account_id=j.credit_card_account_id,
            )
            for j in jobs
        ],
        duplicate=duplicate,
    )


def _raise(exc: files_service.FileError):
    raise HTTPException(status_code=exc.status_code, detail=exc.detail)


def _actor_email(db: Session, user: UserContext) -> str:
    actor = db.get(User, user.user_id)
    return actor.email if actor else user.user_id


def _parse_doc_type(value: str | None) -> FileDocType | None:
    if not value:
        return None
    try:
        return FileDocType(value.upper())
    except ValueError:
        raise HTTPException(status_code=422, detail=f"doc_type inválido: {value}")


def _link_from_input(
    db: Session, user: UserContext, att: Attachment, body: LinkIn,
) -> tuple[AttachmentSourceType, str, str | None, AttachmentPurpose | None]:
    target_type = files_service.parse_target_type(body.target_type)
    ws = files_service.verify_target_access(db, target_type, body.target_id, user)
    if ws != att.workspace_id:
        raise files_service.NotFound(f"{target_type.value} {body.target_id} not found.")
    fi, purpose = files_service.parse_slot(db, body.institution_id, body.purpose)
    return target_type, body.target_id, fi, purpose


def _workspace_for_upload(user: UserContext, workspace_id: str | None) -> str:
    if user.role == UserRole.sysadmin:
        if not workspace_id:
            raise HTTPException(
                status_code=422,
                detail="sysadmin precisa informar workspace_id para subir sem destino.",
            )
        return workspace_id
    return user.workspace_id


# ── routes ────────────────────────────────────────────────────────────────────

@router.post("", response_model=FileOut, status_code=status.HTTP_201_CREATED)
async def upload_file(
    file: UploadFile = File(...),
    target_type: str | None = Form(None),
    target_id: str | None = Form(None),
    institution_id: str | None = Form(None),
    purpose: str | None = Form(None),
    doc_type: str | None = Form(None),
    workspace_id: str | None = Form(None),
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Upload one file. Without a target it lands in the inbox.

    Dedup: same content already in the workspace → reuse that file (and just
    add the link). Response has `duplicate: true` and status 200."""
    doc = _parse_doc_type(doc_type)
    try:
        target = None
        if target_type or target_id:
            if not (target_type and target_id):
                raise files_service.Invalid("target_type and target_id must be provided together.")
            t_enum = files_service.parse_target_type(target_type)
            ws = files_service.verify_target_access(db, t_enum, target_id, current_user)
            fi, purp = files_service.parse_slot(db, institution_id, purpose)
            target = (t_enum, target_id, fi, purp)
        else:
            ws = _workspace_for_upload(current_user, workspace_id)

        payload = await file.read()
        if not payload:
            raise files_service.Invalid("Arquivo vazio.")
        mime = file.content_type or ""
        digest = attachment_storage.content_hash(payload)
        att = files_service.find_duplicate(db, ws, digest)
        duplicate = att is not None
        if att is None:
            att = files_service.store_file(
                db, workspace_id=ws, payload=payload, mime=mime,
                filename=file.filename, user_id=current_user.user_id, doc_type=doc,
            )
        elif doc is not None and att.doc_type is None:
            att.doc_type = doc
        link_created = False
        if target is not None:
            _, link_created = files_service.add_link(
                db, att, target_type=target[0], target_id=target[1],
                institution_id=target[2], purpose=target[3], user_id=current_user.user_id,
            )
    except files_service.FileError as exc:
        _raise(exc)

    AuditService(db).log(
        user_email=_actor_email(db, current_user),
        action="file.uploaded" if not duplicate else "file.reused",
        workspace_id=ws,
        user_id=current_user.user_id,
        resource_type="attachment",
        resource_id=att.id,
        details={
            "filename": file.filename,
            "size_bytes": att.size_bytes,
            "target_type": target[0].value if target else None,
            "target_id": target[1] if target else None,
            "link_created": link_created,
        },
    )
    out = _out(db, att, duplicate=duplicate)
    if duplicate:
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=200, content=out.model_dump())
    return out


@router.get("", response_model=list[FileOut])
def list_files(
    inbox: bool = False,
    doc_type: str | None = None,
    institution_id: str | None = None,
    q: str | None = None,
    target_type: str | None = None,
    target_id: str | None = None,
    uploaded_from: date | None = None,
    uploaded_to: date | None = None,
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    query = db.query(Attachment).filter(Attachment.is_active == True)  # noqa: E712
    if current_user.role != UserRole.sysadmin:
        query = query.filter(Attachment.workspace_id == current_user.workspace_id)
    if inbox:
        query = query.filter(files_service.inbox_filter())
    if doc_type:
        query = query.filter(Attachment.doc_type == _parse_doc_type(doc_type))
    if q:
        query = query.filter(Attachment.filename.ilike(f"%{q.strip()}%"))
    if target_type and target_id:
        try:
            t_enum = files_service.parse_target_type(target_type)
        except files_service.FileError as exc:
            _raise(exc)
        query = query.filter(
            Attachment.links.any(
                (AttachmentLink.target_type == t_enum) & (AttachmentLink.target_id == target_id)
            )
        )
    if institution_id:
        acc_ids = [a.id for a in db.query(Account.id).filter(Account.financial_institution_id == institution_id)]
        card_ids = [c.id for c in db.query(CreditCardAccount.id).filter(
            CreditCardAccount.financial_institution_id == institution_id)]
        query = query.filter(or_(
            Attachment.links.any(AttachmentLink.institution_id == institution_id),
            Attachment.links.any(
                (AttachmentLink.target_type == AttachmentSourceType.ACCOUNT)
                & AttachmentLink.target_id.in_(acc_ids or [""])
            ),
            Attachment.links.any(
                (AttachmentLink.target_type == AttachmentSourceType.CREDIT_CARD_ACCOUNT)
                & AttachmentLink.target_id.in_(card_ids or [""])
            ),
            func.json_extract(Attachment.classification, "$.institution_id") == institution_id
            if db.bind.dialect.name == "sqlite"
            else Attachment.classification["institution_id"].as_string() == institution_id,
        ))
    if uploaded_from:
        query = query.filter(Attachment.uploaded_at >= datetime.combine(uploaded_from, time.min))
    if uploaded_to:
        query = query.filter(Attachment.uploaded_at < datetime.combine(uploaded_to + timedelta(days=1), time.min))
    rows = (
        query.order_by(Attachment.uploaded_at.desc(), Attachment.id)
        .offset(offset).limit(limit).all()
    )
    return [_out(db, a) for a in rows]


@router.get("/inbox-count")
def inbox_count(
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    query = db.query(func.count(Attachment.id)).filter(
        Attachment.is_active == True,  # noqa: E712
        files_service.inbox_filter(),
    )
    if current_user.role != UserRole.sysadmin:
        query = query.filter(Attachment.workspace_id == current_user.workspace_id)
    return {"count": query.scalar() or 0}


@router.get("/{file_id}", response_model=FileOut)
def get_file(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    try:
        att = files_service.get_file(db, file_id, current_user)
    except files_service.FileError as exc:
        _raise(exc)
    return _out(db, att)


@router.get("/{file_id}/dependents")
def get_dependents(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    try:
        att = files_service.get_file(db, file_id, current_user)
    except files_service.FileError as exc:
        _raise(exc)
    return [d.as_dict() for d in files_service.dependents(db, att)]


def _file_response(db: Session, file_id: str, user: UserContext, *, inline: bool):
    try:
        att = files_service.get_file(db, file_id, user)
        path = attachment_storage.absolute_path_for(att)
    except files_service.FileError as exc:
        _raise(exc)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid storage path for file.")
    if not path.exists():
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="File is missing on disk.")
    return FileResponse(
        path, media_type=att.mime_type, filename=att.filename,
        content_disposition_type="inline" if inline else "attachment",
    )


@router.get("/{file_id}/download")
def download_file(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    return _file_response(db, file_id, current_user, inline=False)


_THUMB_DIR = Path("./data/.thumbs")
_THUMB_PX = 160


@router.get("/{file_id}/thumb")
def thumb_file(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Miniatura JPEG (≤160px) para a lista — a lista baixava o print inteiro
    (≈500 KB cada) só para mostrar 44px. Cache em disco por id."""
    try:
        att = files_service.get_file(db, file_id, current_user)
        path = attachment_storage.absolute_path_for(att)
    except files_service.FileError as exc:
        _raise(exc)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid storage path for file.")
    if att.kind.value != "image":
        raise HTTPException(status_code=404, detail="Sem miniatura para este tipo.")
    if not path.exists():
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="File is missing on disk.")
    cached = _THUMB_DIR / f"{att.id}.jpg"
    if not cached.exists():
        from PIL import Image
        try:
            with Image.open(path) as img:
                img.thumbnail((_THUMB_PX, _THUMB_PX))
                _THUMB_DIR.mkdir(parents=True, exist_ok=True)
                tmp = cached.with_suffix(".part")
                img.convert("RGB").save(tmp, "JPEG", quality=80)
                tmp.replace(cached)
        except Exception:
            raise HTTPException(status_code=415, detail="Não deu para gerar a miniatura.")
    return FileResponse(cached, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=604800"})


_TABLE_MAX_ROWS = 1000
_TABLE_MAX_COLS = 40


class SheetOut(BaseModel):
    name: str
    rows: list[list[str]]


class FileTableOut(BaseModel):
    sheets: list[SheetOut]
    truncated: bool = False
    text: str | None = None   # OFX e outros textos que não são tabela


@router.get("/{file_id}/table", response_model=FileTableOut)
def table_file(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Planilha (xlsx/xls/csv) como linhas, para a pré-visualização na tela —
    o browser não abre .xlsx (feedback 2026-12-01). Mesmo leitor da extração."""
    import csv as _csv
    from io import StringIO
    try:
        att = files_service.get_file(db, file_id, current_user)
    except files_service.FileError as exc:
        _raise(exc)
    if att.kind.value in ("image", "pdf"):
        raise HTTPException(status_code=415, detail="Use a pré-visualização da imagem/PDF.")
    try:
        payload = extraction_service._read_attachment_payload(att)
    except FileNotFoundError:
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="File is missing on disk.")
    except Exception as exc:  # planilha ilegível etc.
        raise HTTPException(status_code=415, detail=f"Não deu para ler o arquivo: {exc}")
    text = payload.text or ""
    is_sheet = att.kind.value == "csv" or att.mime_type in extraction_service._XLSX_MIMES
    if not is_sheet:
        return FileTableOut(sheets=[], text=text[:200_000])
    blocks: list[tuple[str, str]] = []
    if text.startswith("# Sheet: "):
        for chunk in text.split("# Sheet: ")[1:]:
            name, _, body = chunk.partition("\n")
            blocks.append((name.strip(), body))
    else:
        blocks.append((att.filename, text))
    truncated = False
    sheets: list[SheetOut] = []
    for name, body in blocks:
        rows: list[list[str]] = []
        for i, row in enumerate(_csv.reader(StringIO(body.strip()))):
            if i >= _TABLE_MAX_ROWS:
                truncated = True
                break
            if len(row) > _TABLE_MAX_COLS:
                truncated = True
            rows.append(row[:_TABLE_MAX_COLS])
        sheets.append(SheetOut(name=name, rows=rows))
    return FileTableOut(sheets=sheets, truncated=truncated)


@router.get("/{file_id}/inline")
def inline_file(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    return _file_response(db, file_id, current_user, inline=True)


@router.patch("/{file_id}", response_model=FileOut)
def patch_file(
    file_id: str,
    body: FilePatch,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    try:
        att = files_service.get_file(db, file_id, current_user)
    except files_service.FileError as exc:
        _raise(exc)
    changes = {}
    if body.doc_type is not None:
        att.doc_type = _parse_doc_type(body.doc_type)
        changes["doc_type"] = att.doc_type.value if att.doc_type else None
    if body.filename is not None and body.filename.strip():
        att.filename = body.filename.strip()[:255]
        changes["filename"] = att.filename
    db.flush()
    if changes:
        AuditService(db).log(
            user_email=_actor_email(db, current_user), action="file.updated",
            workspace_id=att.workspace_id, user_id=current_user.user_id,
            resource_type="attachment", resource_id=att.id, details=changes,
        )
    return _out(db, att)


@router.post("/{file_id}/classify", response_model=FileOut)
def classify_file(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Sugestão de tipo + destino (LLM barato). Sync route: roda no threadpool."""
    try:
        att = files_service.get_file(db, file_id, current_user)
        files_service.classify(db, att)
    except files_service.FileError as exc:
        _raise(exc)
    except RuntimeError as exc:  # LLM não configurado
        raise HTTPException(status_code=503, detail=str(exc))
    return _out(db, att)


@router.post("/{file_id}/links", response_model=FileOut, status_code=status.HTTP_201_CREATED)
def create_link(
    file_id: str,
    body: LinkIn,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    try:
        att = files_service.get_file(db, file_id, current_user)
        tt, tid, fi, purpose = _link_from_input(db, current_user, att, body)
        link, created = files_service.add_link(
            db, att, target_type=tt, target_id=tid, institution_id=fi, purpose=purpose,
            user_id=current_user.user_id,
        )
    except files_service.FileError as exc:
        _raise(exc)
    if created:
        AuditService(db).log(
            user_email=_actor_email(db, current_user), action="file.linked",
            workspace_id=att.workspace_id, user_id=current_user.user_id,
            resource_type="attachment", resource_id=att.id,
            details={"target_type": tt.value, "target_id": tid, "link_id": link.id},
        )
    return _out(db, att)


@router.delete("/{file_id}/links/{link_id}", response_model=FileOut)
def delete_link(
    file_id: str,
    link_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Remove one link. A file left without links goes back to the inbox."""
    try:
        att = files_service.get_file(db, file_id, current_user)
    except files_service.FileError as exc:
        _raise(exc)
    link = next((l for l in att.links if l.id == link_id), None)
    if link is None:
        raise HTTPException(status_code=404, detail="Vínculo não encontrado.")
    details = {"target_type": link.target_type.value, "target_id": link.target_id}
    att.links.remove(link)
    db.flush()
    AuditService(db).log(
        user_email=_actor_email(db, current_user), action="file.unlinked",
        workspace_id=att.workspace_id, user_id=current_user.user_id,
        resource_type="attachment", resource_id=att.id, details=details,
    )
    return _out(db, att)


_IMPORT_HINT = {
    AttachmentSourceType.ACCOUNT: ExtractionSourceHint.BANK_STATEMENT,
    AttachmentSourceType.CREDIT_CARD_ACCOUNT: ExtractionSourceHint.CARD_INVOICE,
}
_IMPORT_DOC = {
    AttachmentSourceType.ACCOUNT: FileDocType.BANK_STATEMENT,
    AttachmentSourceType.CREDIT_CARD_ACCOUNT: FileDocType.CARD_INVOICE,
}


@router.post("/{file_id}/route", response_model=RouteOut)
def route_file(
    file_id: str,
    body: RouteIn,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Confirma o destino: cria o vínculo e, quando o destino tem fluxo de
    extração próprio, dispara-o.

    - conta corrente com extrato / cartão com fatura → import da spec 71
      (job criado e rodado; o review abre na página da conta/cartão);
    - fechamento + custodiante + propósito → slot do bloco por FI (spec 58);
      a extração segue manual ("Extrair") na tela do fechamento;
    - qualquer outro destino → só o vínculo.
    """
    try:
        att = files_service.get_file(db, file_id, current_user)
        tt, tid, fi, purpose = _link_from_input(db, current_user, att, body)
    except files_service.FileError as exc:
        _raise(exc)
    doc = _parse_doc_type(body.doc_type)
    if doc is not None:
        att.doc_type = doc

    actor_email = _actor_email(db, current_user)
    job: ExtractionJob | None = None
    is_import = tt in _IMPORT_HINT and (
        att.doc_type in (None, _IMPORT_DOC[tt])
    )
    if is_import:
        jobs = db.query(ExtractionJob).filter(ExtractionJob.attachment_id == att.id).all()
        if any(j.status == ExtractionStatus.CONFIRMED and (j.checking_account_id or j.credit_card_account_id)
               for j in jobs):
            raise HTTPException(status_code=409, detail="Esse arquivo já foi importado.")
        if any(j.status == ExtractionStatus.RUNNING for j in jobs):
            raise HTTPException(status_code=409, detail="Esse arquivo já está sendo extraído.")
        pending = next(
            (j for j in jobs if j.status == ExtractionStatus.EXTRACTED and (
                j.checking_account_id == tid or j.credit_card_account_id == tid)),
            None,
        )
        if pending is not None:
            job = pending
        elif any(j.status == ExtractionStatus.EXTRACTED and (j.checking_account_id or j.credit_card_account_id)
                 for j in jobs):
            # Audit 2026-12-04: mesma regra do upload direto — revisão pendente
            # em outra conta/cartão segura o arquivo (senão entra nas duas).
            raise HTTPException(
                status_code=409,
                detail="Esse arquivo está aguardando revisão em outra conta/cartão. Descarte a revisão lá antes.",
            )
        att.doc_type = _IMPORT_DOC[tt]

    files_service.add_link(
        db, att, target_type=tt, target_id=tid, institution_id=fi, purpose=purpose,
        user_id=current_user.user_id,
    )
    AuditService(db).log(
        user_email=actor_email, action="file.routed",
        workspace_id=att.workspace_id, user_id=current_user.user_id,
        resource_type="attachment", resource_id=att.id,
        details={"target_type": tt.value, "target_id": tid,
                 "doc_type": att.doc_type.value if att.doc_type else None},
    )

    if is_import and job is None:
        try:
            job = extraction_service.create_and_run(
                db,
                workspace_id=att.workspace_id,
                attachment_id=att.id,
                source_hint=_IMPORT_HINT[tt],
                checking_account_id=tid if tt == AttachmentSourceType.ACCOUNT else None,
                credit_card_account_id=tid if tt == AttachmentSourceType.CREDIT_CARD_ACCOUNT else None,
                user_id=current_user.user_id,
                user_email=actor_email,
            )
        except extraction_service.ExtractionError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    return RouteOut(
        file=_out(db, att),
        job_id=job.id if job else None,
        job_status=job.status.value if job else None,
        next_route=files_service.target_route(db, tt, tid),
    )


@router.delete("/{file_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_file(
    file_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Hard delete. 409 `{message, dependents}` when the file produced data."""
    try:
        att = files_service.get_file(db, file_id, current_user, active_only=False)
        ws = att.workspace_id
        snapshot = files_service.delete_file(db, att)
    except files_service.FileError as exc:
        _raise(exc)
    AuditService(db).log(
        user_email=_actor_email(db, current_user), action="attachment.deleted",
        workspace_id=ws, user_id=current_user.user_id,
        resource_type="attachment", resource_id=file_id, details=snapshot,
    )
    return None
