"""spec 86b — snapshot_income_check (fechamento: "sem proventos este mês")

Etapa 2 do fechamento: marca por custodiante que não houve proventos no mês,
para o bloco contar como concluído sem arquivo.

Revision ID: spec86b_income_check
Revises: spec86_attachment_links
Create Date: 2026-12-01
"""
from alembic import op
import sqlalchemy as sa


revision = "spec86b_income_check"
down_revision = "spec86_attachment_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "snapshot_income_check",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("snapshot_id", sa.String(length=36),
                  sa.ForeignKey("portfolio_snapshot.id", ondelete="CASCADE"), nullable=False),
        sa.Column("institution_id", sa.String(length=36),
                  sa.ForeignKey("financial_institution.id"), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("created_by", sa.String(length=36), nullable=True),
        sa.UniqueConstraint("snapshot_id", "institution_id", name="uq_snapshot_income_check"),
    )


def downgrade() -> None:
    op.drop_table("snapshot_income_check")
