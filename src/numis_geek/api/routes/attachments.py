"""Attachment routes — legacy contract (upload / list / download / delete
seen from one owner). Spec 86 moved the model to file + N:N links; the
new API lives in `files.py`. This router keeps the old request/response
shape so the closing/pendency flows keep working.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session

from numis_geek.api.deps import get_current_user, get_db
from numis_geek.models.attachment import Attachment, AttachmentLink
from numis_geek.models.user import User, UserRole
from numis_geek.services import attachment_storage
from numis_geek.services import files as files_service
from numis_geek.services.audit import AuditService
from numis_geek.services.auth import UserContext

router = APIRouter(prefix="/attachments", tags=["attachments"])


# ── schemas ───────────────────────────────────────────────────────────────────

class AttachmentOut(BaseModel):
    """Legacy contract (specs 19/37/49/58): a file seen from one owner.
    `source_*`, `institution_id` and `purpose` come from the link to that
    owner (spec 86 — the file itself can have several links)."""
    id: str
    workspace_id: str
    source_type: str
    source_id: str
    kind: str
    filename: str
    mime_type: str
    size_bytes: int
    uploaded_at: str
    uploaded_by: str | None
    is_active: bool
    # Slot de origem (anexos de SNAPSHOT subidos num bloco por FI).
    institution_id: str | None = None
    purpose: str | None = None
    link_id: str | None = None

    @classmethod
    def from_orm(cls, a: Attachment, link: AttachmentLink | None = None) -> "AttachmentOut":
        link = link or (a.links[0] if a.links else None)
        return cls(
            id=a.id,
            workspace_id=a.workspace_id,
            source_type=link.target_type.value if link else "",
            source_id=link.target_id if link else "",
            kind=a.kind.value,
            filename=a.filename,
            mime_type=a.mime_type,
            size_bytes=a.size_bytes,
            uploaded_at=a.uploaded_at.isoformat(),
            uploaded_by=a.uploaded_by,
            is_active=a.is_active,
            institution_id=link.institution_id if link else None,
            purpose=link.purpose.value if link and link.purpose else None,
            link_id=link.id if link else None,
        )


def _raise(exc: files_service.FileError):
    raise HTTPException(status_code=exc.status_code, detail=exc.detail)


# ── routes ────────────────────────────────────────────────────────────────────

@router.post("", response_model=AttachmentOut, status_code=status.HTTP_201_CREATED)
async def upload_attachment(
    source_type: str = Form(...),
    source_id: str = Form(...),
    file: UploadFile = File(...),
    # Slot de origem — obrigatório pra anexos de SNAPSHOT subidos num
    # bloco por FI; sem ele o arquivo sumia da UI após refresh.
    institution_id: str | None = Form(None),
    purpose: str | None = Form(None),
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    try:
        source_enum = files_service.parse_target_type(source_type)
        workspace_id = files_service.verify_target_access(db, source_enum, source_id, current_user)
        slot_fi, slot_purpose = files_service.parse_slot(db, institution_id, purpose)
        payload = await file.read()
        att = files_service.store_file(
            db, workspace_id=workspace_id, payload=payload, mime=file.content_type or "",
            filename=file.filename or "unnamed", user_id=current_user.user_id,
        )
        link, _ = files_service.add_link(
            db, att, target_type=source_enum, target_id=source_id,
            institution_id=slot_fi, purpose=slot_purpose, user_id=current_user.user_id,
        )
    except files_service.FileError as exc:
        _raise(exc)

    actor = db.get(User, current_user.user_id)
    AuditService(db).log(
        user_email=actor.email if actor else current_user.user_id,
        action="attachment.uploaded",
        resource_type="attachment",
        resource_id=att.id,
        details={
            "source_type": source_enum.value,
            "source_id": source_id,
            "filename": att.filename,
            "size_bytes": att.size_bytes,
            "institution_id": slot_fi,
            "purpose": slot_purpose.value if slot_purpose else None,
        },
    )
    return AttachmentOut.from_orm(att, link)


@router.get("", response_model=list[AttachmentOut])
def list_attachments(
    source_type: str,
    source_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    try:
        source_enum = files_service.parse_target_type(source_type)
        files_service.verify_target_access(db, source_enum, source_id, current_user)
    except files_service.FileError as exc:
        _raise(exc)
    return [
        AttachmentOut.from_orm(a, l)
        for a, l in files_service.files_for_target(db, source_enum, source_id)
    ]


@router.get("/{attachment_id}/download")
def download_attachment(
    attachment_id: str,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    att = db.get(Attachment, attachment_id)
    if not att or not att.is_active:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found.")
    if current_user.role != UserRole.sysadmin and att.workspace_id != current_user.workspace_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found.")
    try:
        path = attachment_storage.absolute_path_for(att)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid storage path for attachment.",
        )
    if not path.exists():
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="Attachment file is missing on disk.",
        )
    return FileResponse(
        path,
        media_type=att.mime_type,
        filename=att.filename,
    )


@router.delete("/{attachment_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_attachment(
    attachment_id: str,
    source_type: str | None = None,
    source_id: str | None = None,
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
):
    """Hard delete: remove the file from disk **and** the DB row.

    Spec 43 + 49 — rejected (409) only when an ExtractionJob attached to
    the file is still RUNNING (LLM call in flight) or has been CONFIRMED
    against a STILL-EXISTING snapshot (applied — removing the file would
    orphan audit trail). Jobs whose snapshot was already destroyed (cron
    cascade, manual revert) are orphan and cascade-deletable along with
    the attachment.
    """
    from numis_geek.models.extraction_job import ExtractionJob, ExtractionStatus  # local import to keep route loose
    from numis_geek.models.portfolio_snapshot import PortfolioSnapshot

    att = db.get(Attachment, attachment_id)
    if not att:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found.")
    if current_user.role != UserRole.sysadmin and att.workspace_id != current_user.workspace_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found.")

    # Spec 86 — "remover" de um lugar (fechamento, ativo, lançamento…) só
    # desfaz o vínculo; o arquivo fica (sem vínculo volta pra caixa de
    # entrada). Apagar de vez é só na página Arquivos (feedback 2026-12-01).
    if source_type and source_id:
        try:
            source_enum = files_service.parse_target_type(source_type)
        except files_service.FileError as exc:
            _raise(exc)
        link = att.link_for(source_enum, source_id)
        if link is not None:
            att.links.remove(link)
            db.flush()
            actor = db.get(User, current_user.user_id)
            AuditService(db).log(
                user_email=actor.email if actor else current_user.user_id,
                action="attachment.unlinked",
                resource_type="attachment",
                resource_id=attachment_id,
                details={"target_type": source_enum.value, "target_id": source_id},
            )
            return None

    # Inspect linked jobs. A CONFIRMED job blocks delete ONLY if its
    # snapshot still exists — orphan jobs (snapshot destroyed by cron or
    # revert) are cascade-deletable since the audit trail they protected
    # is already broken.
    linked_jobs = (
        db.query(ExtractionJob)
        .filter(ExtractionJob.attachment_id == att.id)
        .all()
    )

    def _snapshot_alive(job: ExtractionJob) -> bool:
        if not job.snapshot_id:
            # Spec 71 — import de extrato/fatura confirmado: as transações
            # apontam pro job (rastreabilidade); o arquivo fica.
            return bool(job.checking_account_id or job.credit_card_account_id)
        return db.get(PortfolioSnapshot, job.snapshot_id) is not None

    confirmed_live = next(
        (j for j in linked_jobs
         if j.status == ExtractionStatus.CONFIRMED and _snapshot_alive(j)),
        None,
    )
    if confirmed_live is not None:
        if not confirmed_live.snapshot_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "Esse arquivo já foi importado (job "
                    f"{confirmed_live.id}) — as movimentações apontam pra ele."
                ),
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "Esse anexo já foi aplicado em pendências (job "
                f"{confirmed_live.id}). Reabra o fechamento antes de remover."
            ),
        )
    running = next(
        (j for j in linked_jobs if j.status == ExtractionStatus.RUNNING), None,
    )
    if running is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"Extração em curso (job {running.id}). Aguarde terminar antes de remover."
            ),
        )
    # Safe to cascade — drop the throwaway jobs first to honor the FK.
    cascaded_job_ids: list[str] = []
    for j in linked_jobs:
        cascaded_job_ids.append(j.id)
        db.delete(j)
    if cascaded_job_ids:
        db.flush()

    snapshot = {
        "filename": att.filename,
        "storage_key": att.storage_key,
        "size_bytes": att.size_bytes,
        "workspace_id": att.workspace_id,
        "cascaded_extraction_jobs": cascaded_job_ids,
    }

    # Best-effort unlink: if the file is missing on disk we still drop the
    # row (the FS was already out of sync).
    try:
        attachment_storage.delete_for(att)
    except (FileNotFoundError, ValueError):
        pass

    db.delete(att)
    db.flush()

    actor = db.get(User, current_user.user_id)
    AuditService(db).log(
        user_email=actor.email if actor else current_user.user_id,
        action="attachment.deleted",
        resource_type="attachment",
        resource_id=attachment_id,
        details=snapshot,
    )
    return None
