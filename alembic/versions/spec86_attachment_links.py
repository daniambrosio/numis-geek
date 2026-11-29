"""spec 86 — arquivos: vínculos N:N (attachment_link) + classificação

- Nova tabela `attachment_link` (attachment ↔ alvo polimórfico, + slot
  institution_id/purpose do fechamento).
- Backfill: **um vínculo por anexo existente**, copiando source_type,
  source_id, institution_id, purpose, uploaded_at, uploaded_by.
- `attachment.doc_type` / `classification` / `classified_at`; doc_type
  derivado do source_hint do job de extração mais recente do anexo.
- Remove `attachment.source_type`, `source_id`, `institution_id`, `purpose`
  (+ índice ix_attachment_source).

Nenhum arquivo é movido no disco: `storage_key` e `extraction_job.attachment_id`
não mudam.

Downgrade: recria as 4 colunas a partir do vínculo mais antigo de cada arquivo.
Vínculos extras (N:N criados depois do upgrade) se perdem; o downgrade recusa se
existir arquivo sem nenhum vínculo (caixa de entrada), porque o schema antigo
exige dono.

Revision ID: spec86_attachment_links
Revises: spec85_arca
Create Date: 2026-11-29
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "spec86_attachment_links"
down_revision = "spec85_arca"
branch_labels = None
depends_on = None

_SOURCE_VALUES = (
    "ASSET", "MOVEMENT", "DISTRIBUTION", "SNAPSHOT", "SNAPSHOT_ITEM",
    "TRANSACTION", "ACCOUNT", "CREDIT_CARD_ACCOUNT",
)
_PURPOSE_VALUES = ("POSITIONS", "INCOME")
_DOC_TYPE_VALUES = (
    "BROKER_POSITION", "BROKER_INCOME", "TRADE_NOTE", "BANK_STATEMENT",
    "CARD_INVOICE", "RECEIPT", "PAYSLIP", "PRICE_SCREENSHOT", "OTHER",
)

# extraction_job.source_hint → attachment.doc_type
_HINT_TO_DOC = {
    "BROKER_POSITION": "BROKER_POSITION",
    "BROKER_INCOME": "BROKER_INCOME",
    "B3_TRADE_NOTE": "TRADE_NOTE",
    "BANK_STATEMENT": "BANK_STATEMENT",
    "CARD_INVOICE": "CARD_INVOICE",
    "SCREENSHOT_PRICE": "PRICE_SCREENSHOT",
    "FGTS_BALANCE": "OTHER",
    "GENERIC": "OTHER",
}


def _enum(values, name, *, existing: bool):
    if op.get_bind().dialect.name == "postgresql":
        return postgresql.ENUM(*values, name=name, create_type=not existing)
    return sa.Enum(*values, name=name)


def upgrade() -> None:
    op.create_table(
        "attachment_link",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("workspace_id", sa.String(36), sa.ForeignKey("workspace.id"), nullable=False),
        sa.Column(
            "attachment_id", sa.String(36),
            sa.ForeignKey("attachment.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column("target_type", _enum(_SOURCE_VALUES, "attachmentsourcetype", existing=True), nullable=False),
        sa.Column("target_id", sa.String(36), nullable=False),
        sa.Column(
            "institution_id", sa.String(36),
            sa.ForeignKey("financial_institution.id"), nullable=True,
        ),
        sa.Column("purpose", _enum(_PURPOSE_VALUES, "attachmentpurpose", existing=True), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("user.id"), nullable=True),
        sa.UniqueConstraint(
            "attachment_id", "target_type", "target_id", "purpose",
            name="uq_attachment_link",
        ),
    )
    op.create_index("ix_attachment_link_target", "attachment_link", ["target_type", "target_id"])
    op.create_index("ix_attachment_link_workspace", "attachment_link", ["workspace_id"])
    op.create_index("ix_attachment_link_attachment", "attachment_link", ["attachment_id"])

    # 1 vínculo por anexo. id do vínculo = id do anexo: determinístico, único
    # (1:1 neste ponto) e fácil de auditar no verify script.
    op.execute(
        """
        INSERT INTO attachment_link
            (id, workspace_id, attachment_id, target_type, target_id,
             institution_id, purpose, created_at, created_by)
        SELECT id, workspace_id, id, source_type, source_id,
               institution_id, purpose, uploaded_at, uploaded_by
        FROM attachment
        """
    )

    doc_type = _enum(_DOC_TYPE_VALUES, "filedoctype", existing=False)
    if op.get_bind().dialect.name == "postgresql":
        doc_type.create(op.get_bind(), checkfirst=True)
    with op.batch_alter_table("attachment") as batch:
        batch.add_column(sa.Column("doc_type", doc_type, nullable=True))
        batch.add_column(sa.Column("classification", sa.JSON(), nullable=True))
        batch.add_column(sa.Column("classified_at", sa.DateTime(), nullable=True))

    bind = op.get_bind()
    rows = bind.execute(sa.text(
        """
        SELECT attachment_id, source_hint FROM extraction_job
        ORDER BY created_at
        """
    )).fetchall()
    latest: dict[str, str] = {}
    for att_id, hint in rows:
        latest[att_id] = hint  # ordered by created_at → last wins
    for att_id, hint in latest.items():
        doc = _HINT_TO_DOC.get(hint)
        if doc:
            bind.execute(
                sa.text("UPDATE attachment SET doc_type = :d WHERE id = :i"),
                {"d": doc, "i": att_id},
            )

    op.drop_index("ix_attachment_source", table_name="attachment")
    with op.batch_alter_table("attachment") as batch:
        batch.drop_constraint("fk_attachment_institution", type_="foreignkey")
        batch.drop_column("purpose")
        batch.drop_column("institution_id")
        batch.drop_column("source_id")
        batch.drop_column("source_type")


def downgrade() -> None:
    bind = op.get_bind()
    orphan = bind.execute(sa.text(
        """
        SELECT COUNT(*) FROM attachment a
        WHERE NOT EXISTS (SELECT 1 FROM attachment_link l WHERE l.attachment_id = a.id)
        """
    )).scalar()
    if orphan:
        raise RuntimeError(
            f"spec86 downgrade: {orphan} arquivo(s) sem vínculo (caixa de entrada). "
            "Vincule ou apague antes de voltar ao schema antigo."
        )

    with op.batch_alter_table("attachment") as batch:
        batch.add_column(sa.Column("source_type", _enum(_SOURCE_VALUES, "attachmentsourcetype", existing=True), nullable=True))
        batch.add_column(sa.Column("source_id", sa.String(36), nullable=True))
        batch.add_column(sa.Column(
            "institution_id", sa.String(36),
            sa.ForeignKey("financial_institution.id", name="fk_attachment_institution"),
            nullable=True,
        ))
        batch.add_column(sa.Column("purpose", _enum(_PURPOSE_VALUES, "attachmentpurpose", existing=True), nullable=True))

    links = bind.execute(sa.text(
        """
        SELECT attachment_id, target_type, target_id, institution_id, purpose
        FROM attachment_link ORDER BY created_at DESC
        """
    )).fetchall()
    first: dict[str, tuple] = {}
    for row in links:
        first[row[0]] = row  # DESC order → oldest wins
    for att_id, tt, tid, fi, purpose in first.values():
        bind.execute(
            sa.text(
                "UPDATE attachment SET source_type = :tt, source_id = :tid, "
                "institution_id = :fi, purpose = :p WHERE id = :i"
            ),
            {"tt": tt, "tid": tid, "fi": fi, "p": purpose, "i": att_id},
        )

    with op.batch_alter_table("attachment") as batch:
        batch.alter_column("source_type", nullable=False, existing_type=sa.Enum(*_SOURCE_VALUES, name="attachmentsourcetype"))
        batch.alter_column("source_id", nullable=False, existing_type=sa.String(36))
        batch.drop_column("classified_at")
        batch.drop_column("classification")
        batch.drop_column("doc_type")
    op.create_index("ix_attachment_source", "attachment", ["source_type", "source_id"])
    if bind.dialect.name == "postgresql":
        sa.Enum(name="filedoctype").drop(bind, checkfirst=True)

    op.drop_index("ix_attachment_link_attachment", table_name="attachment_link")
    op.drop_index("ix_attachment_link_workspace", table_name="attachment_link")
    op.drop_index("ix_attachment_link_target", table_name="attachment_link")
    op.drop_table("attachment_link")
