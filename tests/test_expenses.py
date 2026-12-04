"""Spec 74 — despesa mensal média e agregação por categoria/fornecedor.

Cobre: exclusões estruturais (pagamento de fatura, transferência), kind
TRANSFER/INCOME, sem-categoria conta como despesa, estorno abate, janela de
12 meses fechados + corrente parcial, parcela futura fora, média só desde o
primeiro mês com movimento, dual-currency, top categorias/fornecedores,
isolamento de workspace e o endpoint.
"""
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from numis_geek.api.app import app
from numis_geek.api.deps import get_db
from numis_geek.db.base import Base
import numis_geek.models  # noqa: F401
from numis_geek.models.account import Account, AccountType, Currency
from numis_geek.models.category import Category, CategoryKind
from numis_geek.models.financial_institution import FinancialInstitution
from numis_geek.models.party import Party
from numis_geek.models.transaction import FxSource, Transaction, TransactionSourceType
from numis_geek.models.user import UserRole
from numis_geek.services import expenses as svc
from numis_geek.services.auth import AuthService
from numis_geek.services.user import UserService
from numis_geek.services.workspace import WorkspaceService

ENGINE = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
Session = sessionmaker(bind=ENGINE, autoflush=False, autocommit=False)

TODAY = date(2026, 12, 4)  # janela: 2025-12 .. 2026-11 fechados + 2026-12 parcial
FX = Decimal("5")


@pytest.fixture(scope="module", autouse=True)
def setup_db():
    Base.metadata.create_all(ENGINE)
    yield
    Base.metadata.drop_all(ENGINE)


def _tx(db, ws, acc, day, amount, category=None, party=None, **extra):
    amount = Decimal(amount)
    tx = Transaction(
        id=str(uuid.uuid4()), workspace_id=ws, source_type=TransactionSourceType.CHECKING,
        checking_account_id=acc, event_date=day, description="x", amount=amount,
        currency=Currency.BRL, fx_rate=FX, fx_source=FxSource.PTAX,
        amount_brl=amount, amount_usd=(amount / FX).quantize(Decimal("0.01")),
        category_id=category, party_id=party, fingerprint=uuid.uuid4().hex, **extra,
    )
    db.add(tx)
    return tx


@pytest.fixture(scope="module")
def seed():
    db = Session()
    ws = WorkspaceService(db).create("EXP WS")
    ws2 = WorkspaceService(db).create("EXP WS 2")
    UserService(db).create(ws.id, "exp_member@test.com", "memberpass", UserRole.member)
    now = datetime.now(timezone.utc)
    fi = FinancialInstitution(id=str(uuid.uuid4()), long_name="Banco", short_name="B", logo_slug="b",
                              is_active=True, created_at=now, updated_at=now)
    db.add(fi)
    db.flush()
    acc = Account(id=str(uuid.uuid4()), workspace_id=ws.id, financial_institution_id=fi.id, name="CC",
                  account_type=AccountType.checking, currency=Currency.BRL, is_active=True)
    acc2 = Account(id=str(uuid.uuid4()), workspace_id=ws2.id, financial_institution_id=fi.id, name="CC2",
                   account_type=AccountType.checking, currency=Currency.BRL, is_active=True)
    db.add_all([acc, acc2])

    def cat(name, parent=None, kind=None, color=None):
        c = Category(id=str(uuid.uuid4()), workspace_id=ws.id, name=name,
                     parent_id=parent, kind=kind, color=color)
        db.add(c)
        db.flush()
        return c.id

    alim = cat("Alimentação", color="#ff0000")
    mercado = cat("Mercado", alim, CategoryKind.EXPENSE)
    restaurante = cat("Restaurante", alim, CategoryKind.EXPENSE)
    trab = cat("Trabalho", color="#00ff00")
    salario = cat("Salário", trab, CategoryKind.INCOME)
    transf = cat("Transferências")
    resgate = cat("Resgate de Investimento", transf, CategoryKind.TRANSFER)
    pao = Party(id=str(uuid.uuid4()), workspace_id=ws.id, name="Pão de Açúcar")
    db.add(pao)
    db.flush()

    a = acc.id
    # Primeiro mês com movimento: 2026-09 → média divide por 3 (set, out, nov).
    _tx(db, ws.id, a, date(2026, 9, 10), "-1000", mercado, pao.id)
    _tx(db, ws.id, a, date(2026, 9, 12), "10000", salario)
    _tx(db, ws.id, a, date(2026, 10, 3), "-500", restaurante)
    _tx(db, ws.id, a, date(2026, 10, 5), "-300")                    # sem categoria → despesa
    _tx(db, ws.id, a, date(2026, 10, 6), "200")                     # positivo sem categoria → fora
    _tx(db, ws.id, a, date(2026, 10, 7), "-2000", paid_invoice_id=str(uuid.uuid4()))  # pagto fatura
    _tx(db, ws.id, a, date(2026, 10, 8), "-700", transfer_group_id=str(uuid.uuid4()))  # transferência
    _tx(db, ws.id, a, date(2026, 10, 9), "5000", resgate)          # TRANSFER → fora
    _tx(db, ws.id, a, date(2026, 11, 2), "-800", mercado, pao.id)
    _tx(db, ws.id, a, date(2026, 11, 20), "100", mercado)          # estorno abate
    _tx(db, ws.id, a, date(2026, 11, 25), "-50", alim)             # tx na raiz → sem categoria
    _tx(db, ws.id, a, date(2026, 12, 1), "-999", mercado)          # mês corrente (parcial)
    _tx(db, ws.id, a, date(2026, 12, 20), "-777", mercado)         # parcela futura → fora
    _tx(db, ws.id, a, date(2025, 11, 30), "-12345", mercado)       # antes da janela → fora
    _tx(db, ws2.id, acc2.id, date(2026, 10, 1), "-99999")          # outro workspace
    db.commit()
    ids = {"ws": ws.id, "alim": alim, "trab": trab, "mercado": mercado, "pao": pao.id,
           "token": AuthService(db).login("exp_member@test.com", "memberpass")}
    db.close()
    return ids


@pytest.fixture(scope="module")
def summary(seed):
    db = Session()
    try:
        return svc.expense_summary(db, seed["ws"], today=TODAY)
    finally:
        db.close()


def _month(summary, ym):
    return next(m for m in summary["months"] if m["ym"] == ym)


def test_classify_rules():
    E, I, T = CategoryKind.EXPENSE, CategoryKind.INCOME, CategoryKind.TRANSFER
    assert svc.classify("inv", None, E, Decimal("-1")) is None
    assert svc.classify(None, "grp", E, Decimal("-1")) is None
    assert svc.classify(None, None, T, Decimal("-1")) is None
    assert svc.classify(None, None, E, Decimal("5")) == "expense"  # estorno
    assert svc.classify(None, None, I, Decimal("5")) == "income"
    assert svc.classify(None, None, None, Decimal("-5")) == "uncategorized"
    assert svc.classify(None, None, None, Decimal("5")) is None


def test_window_is_12_closed_plus_current():
    start, yms = svc.window(TODAY)
    assert start == date(2025, 12, 1)
    assert yms[0] == "2025-12" and yms[-1] == "2026-12" and len(yms) == 13


def test_monthly_totals(summary):
    sep, oct_, nov, dec = (_month(summary, ym) for ym in ("2026-09", "2026-10", "2026-11", "2026-12"))
    assert sep["expense"]["brl"] == 1000 and sep["income"]["brl"] == 10000
    # out: 500 restaurante + 300 sem categoria; fatura, transferência, resgate e +200 sem cat. fora
    assert oct_["expense"]["brl"] == 800 and oct_["income"]["brl"] == 0
    # nov: 800 − 100 de estorno + 50 na raiz (sem categoria)
    assert nov["expense"]["brl"] == 750
    assert dec["expense"]["brl"] == 999 and dec["is_partial"] and not dec["in_average"]
    assert sep["net"]["brl"] == 9000


def test_dual_currency(summary):
    sep = _month(summary, "2026-09")
    assert sep["expense"]["usd"] == 200 and sep["income"]["usd"] == 2000


def test_average_counts_only_months_since_first_movement(summary):
    assert summary["avg_months"] == 3
    assert summary["avg_monthly_expense_12m"]["brl"] == pytest.approx((1000 + 800 + 750) / 3)
    assert summary["avg_monthly_income_12m"]["brl"] == pytest.approx(10000 / 3)
    assert summary["avg_monthly_net_12m"]["brl"] == pytest.approx((10000 - 2550) / 3)
    assert [m["ym"] for m in summary["months"] if m["in_average"]] == ["2026-09", "2026-10", "2026-11"]


def test_uncategorized_quality(summary):
    oct_ = _month(summary, "2026-10")
    assert oct_["uncategorized"]["brl"] == 300 and oct_["uncategorized_count"] == 1
    assert oct_["uncategorized_pct"] == pytest.approx(300 / 800 * 100)
    nov = _month(summary, "2026-11")
    assert nov["uncategorized"]["brl"] == 50


def test_by_category_groups_by_root(summary, seed):
    oct_ = _month(summary, "2026-10")
    roots = {r["category_id"]: r for r in oct_["by_category"]}
    assert roots[seed["alim"]]["expense"]["brl"] == 500 and roots[seed["alim"]]["color"] == "#ff0000"
    assert roots[None]["name"] == "Sem categoria" and roots[None]["expense"]["brl"] == 300
    sep_subs = {r["category_id"]: r for r in _month(summary, "2026-09")["by_subcategory"]}
    assert sep_subs[seed["mercado"]]["parent_id"] == seed["alim"]
    assert sep_subs[seed["mercado"]]["kind"] == "EXPENSE"


def test_top_categories_and_parties(summary, seed):
    top = summary["top_categories_12m"]
    assert top[0]["category_id"] == seed["alim"]
    assert top[0]["expense"]["brl"] == 1000 + 500 + 700
    assert top[0]["avg_monthly"]["brl"] == pytest.approx(2200 / 3)
    assert seed["trab"] not in [r["category_id"] for r in top]  # só receita
    parties = summary["top_parties_12m"]
    assert parties[0]["party_id"] == seed["pao"] and parties[0]["name"] == "Pão de Açúcar"
    assert parties[0]["total"]["brl"] == 1800 and parties[0]["count"] == 2


def test_empty_workspace_has_zero_average():
    db = Session()
    try:
        ws = WorkspaceService(db).create("EMPTY")
        db.commit()
        out = svc.expense_summary(db, ws.id, today=TODAY)
    finally:
        db.close()
    assert out["avg_months"] == 0 and out["avg_monthly_expense_12m"] == {"brl": 0.0, "usd": 0.0}
    assert len(out["months"]) == 13


def test_endpoint_scopes_to_user_workspace(seed):
    def override():
        db = Session()
        try:
            yield db
            db.commit()
        finally:
            db.close()

    app.dependency_overrides[get_db] = override
    try:
        with TestClient(app) as c:
            r = c.get("/api/expenses/summary", headers={"Authorization": f"Bearer {seed['token']}"})
            assert r.status_code == 200
            body = r.json()
            assert len(body["months"]) == 13
            # nenhum mês carrega os −99.999 do outro workspace
            assert all(m["expense"]["brl"] < 99999 for m in body["months"])
            assert c.get("/api/expenses/summary").status_code in (401, 403)
            # filtro "sem categoria" de Movimentações: mesmo critério do badge
            h = {"Authorization": f"Bearer {seed['token']}"}
            r = c.get("/api/transactions?uncategorized=true&from=2026-09-01&to=2026-11-30", headers=h)
            amounts = sorted(i["amount"] for i in r.json()["items"])
            # −300 e +200 sem categoria, −50 na raiz; fatura/transferência fora
            assert amounts == [-300, -50, 200]
            r = c.get("/api/transactions/summary?uncategorized=true&from=2026-09-01&to=2026-11-30", headers=h)
            assert r.json()["count"] == 3
    finally:
        app.dependency_overrides.clear()
