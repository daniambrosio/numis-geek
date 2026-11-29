"""scripts/convert_asset — conversão RBRR11 → PCIP11 (incorporação de FII)."""
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from numis_geek.db.base import Base
import numis_geek.models  # noqa: F401
from numis_geek.models.account import Account, AccountType, Currency
from numis_geek.models.asset import Asset, AssetClass, PriceSource
from numis_geek.models.asset_movement import AssetMovement, AssetMovementType
from numis_geek.models.financial_institution import FinancialInstitution
from numis_geek.models.workspace import Workspace
from numis_geek.services.positions import compute_position
from scripts.convert_asset import (
    ConversionError, apply_conversion, freeze_price, plan_conversion,
)

ENGINE = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool,
)
Session = sessionmaker(bind=ENGINE, autoflush=False, autocommit=False)


@pytest.fixture(scope="module", autouse=True)
def setup_db():
    Base.metadata.create_all(ENGINE)
    yield
    Base.metadata.drop_all(ENGINE)


@pytest.fixture
def db():
    s = Session()
    yield s
    s.rollback()
    s.close()


def _seed(db) -> dict:
    now = datetime.now(timezone.utc)
    ws = Workspace(id=str(uuid.uuid4()), name="WS")
    fi = FinancialInstitution(
        id=str(uuid.uuid4()), long_name="BTG", short_name="BTG", logo_slug="btg",
        is_active=True, created_at=now, updated_at=now,
    )
    acc = Account(
        id=str(uuid.uuid4()), workspace_id=ws.id, financial_institution_id=fi.id,
        name="BTG", account_type=AccountType.investment, currency=Currency.BRL,
        is_active=True, created_at=now, updated_at=now,
    )
    src = Asset(
        id=str(uuid.uuid4()), workspace_id=ws.id, account_id=acc.id,
        asset_class=AssetClass.REIT, country="BR", name="RBR Rendimento", ticker="RBRR11",
        currency=Currency.BRL, price_source=PriceSource.BRAPI, is_active=True,
        created_at=now, updated_at=now,
    )
    db.add_all([ws, fi, acc, src])
    db.add(AssetMovement(
        id=str(uuid.uuid4()), workspace_id=ws.id, asset_id=src.id,
        type=AssetMovementType.BUY, event_date=date(2025, 3, 10),
        quantity=Decimal("150"), unit_price=Decimal("90"),
        gross_amount=Decimal("13500"), net_amount=Decimal("13500"),
        currency=Currency.BRL, fx_rate=Decimal("1"),
        is_active=True, created_at=now, updated_at=now,
    ))
    db.flush()
    return {"ws": ws.id, "src": src}


def test_dry_run_plan(db):
    w = _seed(db)
    plan = plan_conversion(
        db, w["ws"], source="RBRR11", target="PCIP11",
        factor=Decimal("0.95"), event_date=date(2026, 12, 7),
    )
    assert plan.source_qty == Decimal("150")
    assert plan.target_qty == Decimal("142")          # 142.5 → 142 inteiras
    assert plan.fraction_qty == Decimal("0.5")
    assert plan.cost_brl == Decimal("13500.00")
    assert not plan.target_exists


def test_apply_closes_source_opens_target_with_cost(db):
    w = _seed(db)
    plan = plan_conversion(
        db, w["ws"], source="RBRR11", target="PCIP11",
        factor=Decimal("0.95"), event_date=date(2026, 12, 7),
    )
    apply_conversion(db, w["ws"], plan)
    db.flush()
    tgt = db.query(Asset).filter(Asset.ticker == "PCIP11").one()
    assert tgt.asset_class == AssetClass.REIT
    assert tgt.price_source == PriceSource.BRAPI
    assert tgt.arca_category == "REAL_ESTATE"
    assert tgt.arca_subcategory == "RE_PAPER_IPCA"   # herdado do RBRR11
    assert w["src"].price_source == PriceSource.MANUAL

    src_pos = compute_position(db, w["src"].id, as_of=date(2026, 12, 31))
    assert src_pos["quantity_held"] == Decimal("0")
    tgt_pos = compute_position(db, tgt.id, as_of=date(2026, 12, 31))
    assert tgt_pos["quantity_held"] == Decimal("142")
    assert Decimal(tgt_pos["total_invested_brl"]) == Decimal("13500")

    with pytest.raises(ConversionError, match="já tem uma conversão"):
        plan_conversion(
            db, w["ws"], source="RBRR11", target="PCIP11",
            factor=Decimal("0.95"), event_date=date(2026, 12, 7),
        )


def test_cost_override_and_freeze(db):
    w = _seed(db)
    plan = plan_conversion(
        db, w["ws"], source="RBRR11", target="PCIP11", factor=Decimal("1"),
        event_date=date(2026, 12, 7), cost_brl=Decimal("12000"),
    )
    assert plan.cost_brl == Decimal("12000.00")
    freeze_price(db, w["ws"], "RBRR11")
    assert w["src"].price_source == PriceSource.MANUAL


def test_unknown_source(db):
    _seed(db)
    with pytest.raises(ConversionError):
        plan_conversion(
            db, str(uuid.uuid4()), source="XXXX11", target="YYYY11",
            factor=Decimal("1"), event_date=date(2026, 12, 7),
        )
