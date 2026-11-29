"""Attachment — a user-uploaded file (image/pdf/csv/other). Spec 86: the file
is its own entity; where it belongs lives in `AttachmentLink` (N:N). A file
with no link is in the inbox ("caixa de entrada" in /files).

See `docs/conceptual-model.md` §2.9 for the design rationale: notes & files
are user-authored content separate from reconciliation files (StatementFile,
TradeNote, InvoiceFile). Storage is local filesystem (V1); migrate to object
storage when moving to VPS.
"""
from __future__ import annotations

import enum
import uuid
from datetime import datetime, timezone

from typing import Any

from sqlalchemy import (
    JSON, Boolean, DateTime, Enum, ForeignKey, Index, Integer, String,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from numis_geek.db.base import Base


class AttachmentSourceType(str, enum.Enum):
    ASSET = "asset"
    MOVEMENT = "movement"
    DISTRIBUTION = "distribution"
    SNAPSHOT = "snapshot"
    SNAPSHOT_ITEM = "snapshot_item"
    TRANSACTION = "transaction"  # spec 70 — comprovante da movimentação
    # Spec 71 — extrato bancário ancorado na conta corrente / fatura no cartão.
    ACCOUNT = "account"
    CREDIT_CARD_ACCOUNT = "credit_card_account"


class AttachmentKind(str, enum.Enum):
    IMAGE = "image"
    PDF = "pdf"
    CSV = "csv"
    OTHER = "other"


class FileDocType(str, enum.Enum):
    """Spec 86 — what the document is. Filled by classification or by the
    user; drives the destination suggested in the inbox."""
    BROKER_POSITION = "BROKER_POSITION"
    BROKER_INCOME = "BROKER_INCOME"
    TRADE_NOTE = "TRADE_NOTE"
    BANK_STATEMENT = "BANK_STATEMENT"
    CARD_INVOICE = "CARD_INVOICE"
    RECEIPT = "RECEIPT"
    PAYSLIP = "PAYSLIP"
    PRICE_SCREENSHOT = "PRICE_SCREENSHOT"
    OTHER = "OTHER"


class AttachmentPurpose(str, enum.Enum):
    """Pra que o anexo de fechamento foi subido (spec 58 — slot por FI).
    POSITIONS = extrato de posições (atualiza preços / resolve pendências);
    INCOME = extrato de proventos (cria Distribution)."""
    POSITIONS = "positions"
    INCOME = "income"


class Attachment(Base):
    """The file. `storage_key` is the only contract with the storage layer.

    Convenience: `Attachment(..., source_type=X, source_id=Y,
    institution_id=…, purpose=…)` creates the file already linked to that
    target (one `AttachmentLink`). Spec 86 moved those four columns to the
    link table; the kwargs keep call sites short.
    """
    __tablename__ = "attachment"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    workspace_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("workspace.id"), nullable=False
    )

    kind: Mapped[AttachmentKind] = mapped_column(Enum(AttachmentKind), nullable=False)
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    mime_type: Mapped[str] = mapped_column(String(100), nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    # Relative path under ./data/attachments/, e.g. "{workspace_id}/{uuid}.png".
    storage_key: Mapped[str] = mapped_column(String(500), nullable=False)

    uploaded_at: Mapped[datetime] = mapped_column(
        DateTime, default=lambda: datetime.now(timezone.utc), nullable=False
    )
    uploaded_by: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("user.id"), nullable=True
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)

    # Spec 71 — SHA-256 do conteúdo (dedup camada 1: o mesmo extrato não
    # entra duas vezes). Nullable: anexo antigo cujo arquivo sumiu do disco
    # fica sem hash no backfill.
    content_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)

    # Spec 86 — o que o documento é + a sugestão da classificação
    # ({doc_type, institution_id, account_id, credit_card_account_id,
    #   period_start, period_end, confidence, summary}).
    doc_type: Mapped[FileDocType | None] = mapped_column(Enum(FileDocType), nullable=True)
    classification: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    classified_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    links: Mapped[list["AttachmentLink"]] = relationship(
        back_populates="attachment",
        cascade="all, delete-orphan",
        lazy="selectin",
        order_by="AttachmentLink.created_at",
    )

    __table_args__ = (
        Index("ix_attachment_workspace", "workspace_id"),
        Index("ix_attachment_ws_hash", "workspace_id", "content_hash"),
    )

    def __init__(
        self,
        *,
        source_type: AttachmentSourceType | None = None,
        source_id: str | None = None,
        institution_id: str | None = None,
        purpose: AttachmentPurpose | None = None,
        **kw: Any,
    ) -> None:
        super().__init__(**kw)
        if source_type is not None and source_id is not None:
            self.links.append(AttachmentLink(
                workspace_id=self.workspace_id,
                target_type=source_type,
                target_id=source_id,
                institution_id=institution_id,
                purpose=purpose,
                created_at=self.uploaded_at or datetime.now(timezone.utc),
                created_by=self.uploaded_by,
            ))

    def link_for(
        self, target_type: AttachmentSourceType, target_id: str,
    ) -> "AttachmentLink | None":
        return next(
            (l for l in self.links
             if l.target_type == target_type and l.target_id == target_id),
            None,
        )


class AttachmentLink(Base):
    """Spec 86 — where a file belongs. N:N between `attachment` and any of
    the `AttachmentSourceType` targets. `institution_id` + `purpose` are the
    closing-slot of spec 58 (only for SNAPSHOT targets)."""
    __tablename__ = "attachment_link"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    workspace_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("workspace.id"), nullable=False
    )
    attachment_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("attachment.id", ondelete="CASCADE"), nullable=False
    )
    target_type: Mapped[AttachmentSourceType] = mapped_column(
        Enum(AttachmentSourceType), nullable=False
    )
    # App-level FK (polymorphic) — validated against the target's workspace
    # before insert, like the old attachment.source_id.
    target_id: Mapped[str] = mapped_column(String(36), nullable=False)
    institution_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("financial_institution.id"), nullable=True
    )
    purpose: Mapped[AttachmentPurpose | None] = mapped_column(
        Enum(AttachmentPurpose), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=lambda: datetime.now(timezone.utc), nullable=False
    )
    created_by: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("user.id"), nullable=True
    )

    attachment: Mapped[Attachment] = relationship(back_populates="links")

    __table_args__ = (
        UniqueConstraint(
            "attachment_id", "target_type", "target_id", "purpose",
            name="uq_attachment_link",
        ),
        Index("ix_attachment_link_target", "target_type", "target_id"),
        Index("ix_attachment_link_workspace", "workspace_id"),
        Index("ix_attachment_link_attachment", "attachment_id"),
    )
