"""Spec 86 — /files: caixa de entrada, vínculos N:N, dedup, destino,
classificação, dependentes e isolamento por workspace."""
from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal

import bcrypt
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from numis_geek.api.app import app
from numis_geek.api.deps import get_db
from numis_geek.db.base import Base
import numis_geek.models  # noqa: F401
from numis_geek.integrations.llm import LLMCall, set_llm_client
from numis_geek.models.account import Account, AccountType, Currency
from numis_geek.models.asset import Asset, AssetClass
from numis_geek.models.attachment import Attachment, AttachmentLink
from numis_geek.models.credit_card import CreditCardAccount
from numis_geek.models.extraction_job import ExtractionJob, ExtractionSourceHint, ExtractionStatus
from numis_geek.models.financial_institution import FinancialInstitution
from numis_geek.models.portfolio_snapshot import PortfolioSnapshot
from numis_geek.models.user import User, UserRole
from numis_geek.services import attachment_storage
from numis_geek.services.auth import AuthService
from numis_geek.services.user import UserService
from numis_geek.services.workspace import WorkspaceService

ENGINE = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool,
)
Session_ = sessionmaker(bind=ENGINE, autoflush=False, autocommit=False)

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


@pytest.fixture(scope="module", autouse=True)
def setup_db(tmp_path_factory):
    Base.metadata.create_all(ENGINE)
    original = attachment_storage.ROOT
    attachment_storage.ROOT = tmp_path_factory.mktemp("files")
    yield
    attachment_storage.ROOT = original
    Base.metadata.drop_all(ENGINE)


def _get_db():
    db = Session_()
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


@pytest.fixture(scope="module")
def client():
    app.dependency_overrides[get_db] = _get_db
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture(autouse=True)
def reset_llm():
    yield
    set_llm_client(None)


class FakeLLM:
    def __init__(self, payload):
        self.payload = payload
        self.calls: list[dict] = []

    def call(self, *, system, user_text, image_bytes=None, image_mime=None,
             image_parts=None, model="x", max_tokens=4096):
        self.calls.append({"system": system, "user_text": user_text, "model": model})
        return LLMCall(text=json.dumps(self.payload), input_tokens=10, output_tokens=5, model=model)


@pytest.fixture(scope="module")
def seed():
    db = Session_()
    ws = WorkspaceService(db).create("Files WS")
    ws2 = WorkspaceService(db).create("Files WS 2")
    UserService(db).create(ws.id, "files_a@test.com", "pass", UserRole.member)
    UserService(db).create(ws2.id, "files_b@test.com", "pass", UserRole.admin)
    now = datetime.now(timezone.utc)
    db.add(User(
        id=str(uuid.uuid4()), workspace_id=None, email="files_sys@test.internal", name="Sys",
        password_hash=bcrypt.hashpw(b"pass", bcrypt.gensalt()).decode(),
        role=UserRole.sysadmin, is_active=True, created_at=now, updated_at=now,
    ))
    fi = FinancialInstitution(
        id=str(uuid.uuid4()), long_name="XP Investimentos", short_name="XP",
        is_active=True, created_at=now, updated_at=now,
    )
    db.add(fi)
    db.flush()
    acc = Account(
        id=str(uuid.uuid4()), workspace_id=ws.id, financial_institution_id=fi.id,
        name="Conta XP", account_type=AccountType.checking, currency=Currency.BRL, is_active=True,
    )
    card = CreditCardAccount(
        id=str(uuid.uuid4()), workspace_id=ws.id, financial_institution_id=fi.id,
        name="Cartão XP", currency=Currency.BRL, credit_limit=Decimal("1000"),
        close_day=5, due_day=15, is_active=True,
    )
    inv_acc = Account(
        id=str(uuid.uuid4()), workspace_id=ws.id, financial_institution_id=fi.id,
        name="Invest XP", account_type=AccountType.investment, currency=Currency.BRL, is_active=True,
    )
    db.add_all([acc, card, inv_acc])
    db.flush()
    asset = Asset(
        id=str(uuid.uuid4()), workspace_id=ws.id, account_id=inv_acc.id, asset_class=AssetClass.STOCK,
        country="BR", name="PETR4", ticker="PETR4", currency=Currency.BRL, is_active=True,
        created_at=now, updated_at=now,
    )
    asset2 = Asset(
        id=str(uuid.uuid4()), workspace_id=ws2.id, account_id=inv_acc.id, asset_class=AssetClass.STOCK,
        country="BR", name="ITUB4", ticker="ITUB4", currency=Currency.BRL, is_active=True,
        created_at=now, updated_at=now,
    )
    snap = PortfolioSnapshot(
        id=str(uuid.uuid4()), workspace_id=ws.id, period_end_date=date(2026, 10, 31),
    )
    db.add_all([asset, asset2, snap])
    db.commit()
    out = {
        "ws": ws.id, "ws2": ws2.id, "fi": fi.id, "acc": acc.id, "card": card.id,
        "asset": asset.id, "asset2": asset2.id, "snap": snap.id,
        "tok": AuthService(db).login("files_a@test.com", "pass"),
        "tok2": AuthService(db).login("files_b@test.com", "pass"),
        "sys": AuthService(db).login("files_sys@test.internal", "pass"),
    }
    db.close()
    return out


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


def _upload(client, tok, content=None, name="a.png", mime="image/png", **form):
    content = content if content is not None else PNG + uuid.uuid4().bytes
    return client.post("/api/files", files={"file": (name, content, mime)}, data=form, headers=H(tok))


# ── upload / inbox ───────────────────────────────────────────────────────────

def test_upload_without_target_lands_in_inbox(client, seed):
    before = client.get("/api/files/inbox-count", headers=H(seed["tok"])).json()["count"]
    r = _upload(client, seed["tok"])
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["in_inbox"] is True and body["links"] == []
    assert client.get("/api/files/inbox-count", headers=H(seed["tok"])).json()["count"] == before + 1
    ids = [f["id"] for f in client.get("/api/files?inbox=true", headers=H(seed["tok"])).json()]
    assert body["id"] in ids


def test_upload_with_target_creates_link(client, seed):
    r = _upload(client, seed["tok"], target_type="asset", target_id=seed["asset"])
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["in_inbox"] is False
    assert body["links"][0]["target_type"] == "asset"
    assert body["links"][0]["label"] == "PETR4"
    assert body["links"][0]["route"] == f"/assets/{seed['asset']}"


def test_duplicate_content_reuses_file_and_adds_link(client, seed):
    content = PNG + b"dup-content"
    r1 = _upload(client, seed["tok"], content=content)
    assert r1.status_code == 201
    r2 = _upload(client, seed["tok"], content=content, target_type="asset", target_id=seed["asset"])
    assert r2.status_code == 200, r2.text
    assert r2.json()["duplicate"] is True
    assert r2.json()["id"] == r1.json()["id"]
    assert len(r2.json()["links"]) == 1
    # Mesmo conteúdo em outro workspace não é duplicata.
    r3 = _upload(client, seed["tok2"], content=content)
    assert r3.status_code == 201 and r3.json()["id"] != r1.json()["id"]


def test_one_file_many_links_and_unlink_returns_to_inbox(client, seed):
    f = _upload(client, seed["tok"]).json()
    r = client.post(f"/api/files/{f['id']}/links", json={"target_type": "asset", "target_id": seed["asset"]},
                    headers=H(seed["tok"]))
    assert r.status_code == 201, r.text
    r = client.post(f"/api/files/{f['id']}/links",
                    json={"target_type": "snapshot", "target_id": seed["snap"],
                          "institution_id": seed["fi"], "purpose": "positions"},
                    headers=H(seed["tok"]))
    body = r.json()
    assert len(body["links"]) == 2
    snap_link = next(l for l in body["links"] if l["target_type"] == "snapshot")
    assert snap_link["purpose"] == "positions" and snap_link["institution_id"] == seed["fi"]
    assert snap_link["route"] == "/snapshots/2026-10"
    assert snap_link["label"] == "Fechamento out/26 · XP"
    # idempotente
    again = client.post(f"/api/files/{f['id']}/links", json={"target_type": "asset", "target_id": seed["asset"]},
                        headers=H(seed["tok"]))
    assert len(again.json()["links"]) == 2
    # aparece na lista legada dos dois donos
    legacy = client.get(f"/api/attachments?source_type=snapshot&source_id={seed['snap']}", headers=H(seed["tok"]))
    row = next(a for a in legacy.json() if a["id"] == f["id"])
    assert row["purpose"] == "positions" and row["source_type"] == "snapshot"
    for l in body["links"]:
        out = client.delete(f"/api/files/{f['id']}/links/{l['id']}", headers=H(seed["tok"])).json()
    assert out["in_inbox"] is True
    assert client.get(f"/api/files/{f['id']}", headers=H(seed["tok"])).status_code == 200


def test_legacy_delete_from_one_owner_keeps_file_for_the_other(client, seed):
    f = _upload(client, seed["tok"], target_type="asset", target_id=seed["asset"]).json()
    client.post(f"/api/files/{f['id']}/links", json={"target_type": "snapshot", "target_id": seed["snap"]},
                headers=H(seed["tok"]))
    r = client.delete(f"/api/attachments/{f['id']}?source_type=asset&source_id={seed['asset']}",
                      headers=H(seed["tok"]))
    assert r.status_code == 204
    body = client.get(f"/api/files/{f['id']}", headers=H(seed["tok"])).json()
    assert [l["target_type"] for l in body["links"]] == ["snapshot"]


def test_filters(client, seed):
    f = _upload(client, seed["tok"], name="extrato-especial-xyz.png", doc_type="BANK_STATEMENT").json()
    assert f["doc_type"] == "BANK_STATEMENT"
    ids = [x["id"] for x in client.get("/api/files?q=especial-xyz", headers=H(seed["tok"])).json()]
    assert ids == [f["id"]]
    ids = [x["id"] for x in client.get("/api/files?doc_type=BANK_STATEMENT", headers=H(seed["tok"])).json()]
    assert f["id"] in ids
    linked = _upload(client, seed["tok"], target_type="account", target_id=seed["acc"]).json()
    ids = [x["id"] for x in client.get(f"/api/files?institution_id={seed['fi']}", headers=H(seed["tok"])).json()]
    assert linked["id"] in ids and f["id"] not in ids
    ids = [x["id"] for x in client.get(
        f"/api/files?target_type=account&target_id={seed['acc']}", headers=H(seed["tok"])).json()]
    assert ids == [linked["id"]]


def test_patch_doc_type_and_name(client, seed):
    f = _upload(client, seed["tok"]).json()
    r = client.patch(f"/api/files/{f['id']}", json={"doc_type": "RECEIPT", "filename": "pix.png"},
                     headers=H(seed["tok"]))
    assert r.json()["doc_type"] == "RECEIPT" and r.json()["filename"] == "pix.png"
    assert client.patch(f"/api/files/{f['id']}", json={"doc_type": "NOPE"}, headers=H(seed["tok"])).status_code == 422


def test_download_and_inline(client, seed):
    content = PNG + b"download-me"
    f = _upload(client, seed["tok"], content=content).json()
    r = client.get(f"/api/files/{f['id']}/download", headers=H(seed["tok"]))
    assert r.status_code == 200 and r.content == content
    assert r.headers["content-disposition"].startswith("attachment")
    r = client.get(f"/api/files/{f['id']}/inline", headers=H(seed["tok"]))
    assert r.headers["content-disposition"].startswith("inline")


def test_rejects_bad_mime_and_empty(client, seed):
    assert _upload(client, seed["tok"], content=b"x", mime="application/x-sh", name="a.sh").status_code == 415
    assert _upload(client, seed["tok"], content=b"").status_code == 422


# ── isolation ────────────────────────────────────────────────────────────────

def test_workspace_isolation(client, seed):
    f = _upload(client, seed["tok"]).json()
    assert client.get(f"/api/files/{f['id']}", headers=H(seed["tok2"])).status_code == 404
    assert client.delete(f"/api/files/{f['id']}", headers=H(seed["tok2"])).status_code == 404
    assert f["id"] not in [x["id"] for x in client.get("/api/files", headers=H(seed["tok2"])).json()]
    # link to another workspace's target is a 404
    r = client.post(f"/api/files/{f['id']}/links", json={"target_type": "asset", "target_id": seed["asset2"]},
                    headers=H(seed["tok"]))
    assert r.status_code == 404
    r = _upload(client, seed["tok"], target_type="asset", target_id=seed["asset2"])
    assert r.status_code == 404


def test_sysadmin_sees_all_and_must_name_workspace_for_inbox_upload(client, seed):
    f = _upload(client, seed["tok"]).json()
    assert client.get(f"/api/files/{f['id']}", headers=H(seed["sys"])).status_code == 200
    assert _upload(client, seed["sys"]).status_code == 422
    r = _upload(client, seed["sys"], workspace_id=seed["ws2"])
    assert r.status_code == 201 and r.json()["workspace_id"] == seed["ws2"]


# ── delete / dependents ──────────────────────────────────────────────────────

def test_delete_unused_file(client, seed):
    f = _upload(client, seed["tok"], target_type="asset", target_id=seed["asset"]).json()
    assert client.delete(f"/api/files/{f['id']}", headers=H(seed["tok"])).status_code == 204
    assert client.get(f"/api/files/{f['id']}", headers=H(seed["tok"])).status_code == 404
    db = Session_()
    assert db.query(AttachmentLink).filter(AttachmentLink.attachment_id == f["id"]).count() == 0
    db.close()


def test_delete_blocked_with_dependents(client, seed):
    f = _upload(client, seed["tok"], target_type="snapshot", target_id=seed["snap"]).json()
    db = Session_()
    db.add(ExtractionJob(
        id=str(uuid.uuid4()), workspace_id=seed["ws"], attachment_id=f["id"], snapshot_id=seed["snap"],
        source_hint=ExtractionSourceHint.BROKER_POSITION, status=ExtractionStatus.CONFIRMED,
        created_at=datetime.now(timezone.utc),
    ))
    db.commit()
    db.close()
    r = client.delete(f"/api/files/{f['id']}", headers=H(seed["tok"]))
    assert r.status_code == 409
    detail = r.json()["detail"]
    assert detail["dependents"][0]["label"] == "Aplicado no fechamento de out/26"
    deps = client.get(f"/api/files/{f['id']}/dependents", headers=H(seed["tok"])).json()
    assert len(deps) == 1


# ── route (confirm destination) ──────────────────────────────────────────────

def _statement_payload():
    return {"transactions": [
        {"event_date": "2026-10-05", "description": "MERCADO", "amount": -50.0, "currency": "BRL"},
    ], "period": {"start": "2026-10-01", "end": "2026-10-31"}}


def test_route_to_account_runs_statement_import(client, seed):
    fake = FakeLLM(_statement_payload())
    set_llm_client(fake)
    f = _upload(client, seed["tok"], content=b"data,valor\n" + uuid.uuid4().hex.encode(),
                name="extrato.csv", mime="text/csv").json()
    r = client.post(f"/api/files/{f['id']}/route",
                    json={"target_type": "account", "target_id": seed["acc"]}, headers=H(seed["tok"]))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["job_status"] == "EXTRACTED"
    assert body["file"]["doc_type"] == "BANK_STATEMENT"
    assert body["file"]["links"][0]["target_type"] == "account"
    assert body["next_route"] == f"/accounts/{seed['acc']}"
    # Aparece no histórico de imports da conta (spec 71).
    hist = client.get(f"/api/accounts/{seed['acc']}/statement-imports", headers=H(seed["tok"])).json()
    assert body["job_id"] in [h["id"] for h in hist]
    # Rotear de novo retoma o mesmo job, sem nova chamada ao LLM.
    n = len(fake.calls)
    again = client.post(f"/api/files/{f['id']}/route",
                        json={"target_type": "account", "target_id": seed["acc"]}, headers=H(seed["tok"]))
    assert again.json()["job_id"] == body["job_id"] and len(fake.calls) == n


def test_route_to_card_runs_invoice_import(client, seed):
    set_llm_client(FakeLLM(_statement_payload()))
    f = _upload(client, seed["tok"], content=b"%PDF-1.4 " + uuid.uuid4().bytes,
                name="fatura.pdf", mime="application/pdf").json()
    r = client.post(f"/api/files/{f['id']}/route",
                    json={"target_type": "credit_card_account", "target_id": seed["card"]}, headers=H(seed["tok"]))
    assert r.status_code == 200, r.text
    db = Session_()
    job = db.get(ExtractionJob, r.json()["job_id"])
    assert job.credit_card_account_id == seed["card"]
    assert job.source_hint == ExtractionSourceHint.CARD_INVOICE
    db.close()


def test_statement_import_reuses_inbox_file(client, seed):
    """Subir na caixa de entrada e depois importar o mesmo arquivo na conta
    não duplica o arquivo."""
    set_llm_client(FakeLLM(_statement_payload()))
    content = b"data,valor\n" + uuid.uuid4().hex.encode()
    f = _upload(client, seed["tok"], content=content, name="e.csv", mime="text/csv").json()
    r = client.post(f"/api/accounts/{seed['acc']}/statement-imports",
                    files={"file": ("e.csv", content, "text/csv")}, headers=H(seed["tok"]))
    assert r.status_code == 201, r.text
    body = client.get(f"/api/files/{f['id']}", headers=H(seed["tok"])).json()
    assert [l["target_type"] for l in body["links"]] == ["account"]
    assert body["doc_type"] == "BANK_STATEMENT"


def test_route_to_snapshot_slot_only_links(client, seed):
    f = _upload(client, seed["tok"]).json()
    r = client.post(f"/api/files/{f['id']}/route",
                    json={"target_type": "snapshot", "target_id": seed["snap"],
                          "institution_id": seed["fi"], "purpose": "income", "doc_type": "BROKER_INCOME"},
                    headers=H(seed["tok"]))
    body = r.json()
    assert body["job_id"] is None
    assert body["file"]["doc_type"] == "BROKER_INCOME"
    assert body["file"]["links"][0]["purpose"] == "income"
    assert body["next_route"] == "/snapshots/2026-10"


def test_route_slot_requires_both_fields(client, seed):
    f = _upload(client, seed["tok"]).json()
    r = client.post(f"/api/files/{f['id']}/route",
                    json={"target_type": "snapshot", "target_id": seed["snap"], "purpose": "income"},
                    headers=H(seed["tok"]))
    assert r.status_code == 422


# ── classification ───────────────────────────────────────────────────────────

def test_classify_sanitizes_ids_and_fills_doc_type(client, seed):
    fake = FakeLLM({
        "doc_type": "card_invoice", "institution_id": None,
        "credit_card_account_id": seed["card"], "account_id": "made-up",
        "period_start": "2026-10-01", "period_end": "bad", "confidence": 1.7,
        "summary": "Fatura XP outubro",
    })
    set_llm_client(fake)
    f = _upload(client, seed["tok"], content=b"%PDF-1.4 " + uuid.uuid4().bytes,
                name="fatura.pdf", mime="application/pdf").json()
    r = client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    assert r.status_code == 200, r.text
    c = r.json()["classification"]
    assert r.json()["doc_type"] == "CARD_INVOICE"
    assert c["credit_card_account_id"] == seed["card"]
    assert c["account_id"] is None              # id inventado é descartado
    assert c["institution_id"] == seed["fi"]    # derivado do cartão
    assert c["period_start"] == "2026-10-01" and c["period_end"] is None
    assert c["confidence"] == 1.0
    assert fake.calls[0]["model"] == "claude-haiku-5-5"
    assert seed["card"] in fake.calls[0]["user_text"]
    # Não vaza cadastro de outro workspace no prompt.
    assert seed["asset2"] not in fake.calls[0]["user_text"]


def test_classify_does_not_override_user_doc_type(client, seed):
    set_llm_client(FakeLLM({"doc_type": "OTHER"}))
    f = _upload(client, seed["tok"], doc_type="RECEIPT").json()
    r = client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    assert r.json()["doc_type"] == "RECEIPT"
    assert r.json()["classification"]["doc_type"] == "OTHER"


def test_classify_garbage_llm_output_falls_back_to_other(client, seed):
    class Garbage(FakeLLM):
        def call(self, **kw):
            return LLMCall(text="não sei", input_tokens=1, output_tokens=1, model="m")
    set_llm_client(Garbage({}))
    f = _upload(client, seed["tok"]).json()
    r = client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    assert r.status_code == 200
    assert r.json()["classification"]["doc_type"] == "OTHER"


def _link_snapshot(client, tok, snap, fi, purpose="positions"):
    f = _upload(client, tok).json()
    r = client.post(f"/api/files/{f['id']}/links",
                    json={"target_type": "snapshot", "target_id": snap,
                          "institution_id": fi, "purpose": purpose},
                    headers=H(tok))
    assert r.status_code in (200, 201), r.text
    return f


def test_classify_other_uses_institution_history(client, seed):
    # Prints anteriores da instituição foram pro fechamento · posições.
    for _ in range(2):
        _link_snapshot(client, seed["tok"], seed["snap"], seed["fi"])
    set_llm_client(FakeLLM({"doc_type": "OTHER", "institution_id": seed["fi"],
                            "summary": "Print do app: saldo total"}))
    f = _upload(client, seed["tok"]).json()
    r = client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    assert r.status_code == 200, r.text
    c = r.json()["classification"]
    assert c["doc_type"] == "BROKER_POSITION"
    assert r.json()["doc_type"] == "BROKER_POSITION"
    assert "posições" in c["reason"] and "XP" in c["reason"]


def test_classify_other_without_history_stays_other(client, seed):
    db = Session_()
    now = datetime.now(timezone.utc)
    fresh_id = str(uuid.uuid4())
    db.add(FinancialInstitution(id=fresh_id, long_name="Sem Histórico", short_name="SH",
                                is_active=True, created_at=now, updated_at=now))
    db.commit()
    db.close()
    set_llm_client(FakeLLM({"doc_type": "OTHER", "institution_id": fresh_id}))
    f = _upload(client, seed["tok"]).json()
    r = client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    assert r.json()["classification"]["doc_type"] == "OTHER"
    assert "reason" not in r.json()["classification"]


def test_reclassify_replaces_auto_doc_type_but_not_users(client, seed):
    set_llm_client(FakeLLM({"doc_type": "OTHER"}))
    f = _upload(client, seed["tok"]).json()
    client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    set_llm_client(FakeLLM({"doc_type": "BANK_STATEMENT"}))
    r = client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    assert r.json()["doc_type"] == "BANK_STATEMENT"


def test_snapshot_item_link_label_names_the_asset(client, seed):
    from numis_geek.models.portfolio_snapshot import PortfolioSnapshotItem
    db = Session_()
    item_id = str(uuid.uuid4())
    db.add(PortfolioSnapshotItem(id=item_id, snapshot_id=seed["snap"], asset_id=seed["asset"], quantity=1))
    db.commit()
    db.close()
    f = _upload(client, seed["tok"]).json()
    r = client.post(f"/api/files/{f['id']}/links", json={"target_type": "snapshot_item", "target_id": item_id},
                    headers=H(seed["tok"]))
    assert r.status_code == 201, r.text
    link = r.json()["links"][0]
    assert link["label"].startswith("Fechamento out/26 · ")
    assert link["route"] == "/snapshots/2026-10"
    legacy = client.get(f"/api/attachments?source_type=snapshot_item&source_id={item_id}", headers=H(seed["tok"]))
    assert [a["id"] for a in legacy.json()] == [f["id"]]


def test_inbox_file_notes_sibling_already_in_open_snapshot(client, seed):
    from numis_geek.models.portfolio_snapshot import SnapshotStatus
    db = Session_()
    open_id = str(uuid.uuid4())
    db.add(PortfolioSnapshot(id=open_id, workspace_id=seed["ws"], period_end_date=date(2026, 11, 30),
                             status=SnapshotStatus.IN_REVIEW))
    db.commit()
    db.close()
    set_llm_client(FakeLLM({"doc_type": "BROKER_POSITION", "institution_id": seed["fi"]}))
    linked = _upload(client, seed["tok"]).json()
    client.post(f"/api/files/{linked['id']}/links",
                json={"target_type": "snapshot", "target_id": open_id,
                      "institution_id": seed["fi"], "purpose": "positions"},
                headers=H(seed["tok"]))
    f = _upload(client, seed["tok"]).json()
    client.post(f"/api/files/{f['id']}/classify", headers=H(seed["tok"]))
    inbox = client.get("/api/files?inbox=true", headers=H(seed["tok"])).json()
    me = next(x for x in inbox if x["id"] == f["id"])
    assert "Fechamento nov/26 · XP" in me["related_note"]
    # o vinculado não leva nota
    every = client.get("/api/files", headers=H(seed["tok"])).json()
    assert next(x for x in every if x["id"] == linked["id"])["related_note"] is None


def test_thumb_is_small_jpeg_and_cached(client, seed, tmp_path, monkeypatch):
    import io
    from PIL import Image
    from numis_geek.api.routes import files as files_route
    monkeypatch.setattr(files_route, "_THUMB_DIR", tmp_path / "thumbs")
    buf = io.BytesIO()
    Image.new("RGB", (1200, 800), (200, 30, 30)).save(buf, "PNG")
    f = _upload(client, seed["tok"], content=buf.getvalue(), name="big.png").json()
    r = client.get(f"/api/files/{f['id']}/thumb", headers=H(seed["tok"]))
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "image/jpeg"
    img = Image.open(io.BytesIO(r.content))
    assert max(img.size) <= 160
    assert (tmp_path / "thumbs" / f"{f['id']}.jpg").exists()
    # outro workspace não vê
    assert client.get(f"/api/files/{f['id']}/thumb", headers=H(seed["tok2"])).status_code == 404


def test_list_files_offset_and_upload_date_filter(client, seed):
    a = _upload(client, seed["tok"]).json()
    b = _upload(client, seed["tok"]).json()
    first = client.get("/api/files?limit=1", headers=H(seed["tok"])).json()
    second = client.get("/api/files?limit=1&offset=1", headers=H(seed["tok"])).json()
    assert len(first) == 1 and len(second) == 1 and first[0]["id"] != second[0]["id"]
    today = date.today().isoformat()
    ids = {x["id"] for x in client.get(f"/api/files?uploaded_from={today}&limit=1000", headers=H(seed["tok"])).json()}
    assert {a["id"], b["id"]} <= ids
    none = client.get("/api/files?uploaded_to=2000-01-01", headers=H(seed["tok"])).json()
    assert none == []


def test_snapshot_income_check_marks_and_clears(client, seed):
    from numis_geek.models.portfolio_snapshot import SnapshotStatus
    db = Session_()
    snap_id = str(uuid.uuid4())
    db.add(PortfolioSnapshot(id=snap_id, workspace_id=seed["ws"], period_end_date=date(2026, 12, 31),
                             status=SnapshotStatus.IN_REVIEW))
    db.commit()
    db.close()
    base = f"/api/snapshots/{snap_id}/income-checks"
    assert client.get(base, headers=H(seed["tok"])).json() == []
    r = client.put(f"{base}/{seed['fi']}", headers=H(seed["tok"]))
    assert r.status_code == 200, r.text
    again = client.put(f"{base}/{seed['fi']}", headers=H(seed["tok"]))   # idempotente
    assert again.status_code == 200
    rows = client.get(base, headers=H(seed["tok"])).json()
    assert [(x["institution_id"], x["status"]) for x in rows] == [(seed["fi"], "none")]
    # outro workspace não vê nem marca
    assert client.get(base, headers=H(seed["tok2"])).status_code == 404
    assert client.delete(f"{base}/{seed['fi']}", headers=H(seed["tok"])).status_code == 204
    assert client.get(base, headers=H(seed["tok"])).json() == []
    # fechamento fechado não aceita marcação
    closed = client.put(f"/api/snapshots/{seed['snap']}/income-checks/{seed['fi']}", headers=H(seed["tok"]))
    assert closed.status_code == 409


def test_table_preview_for_xlsx_and_csv(client, seed):
    import io
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "Extrato"
    ws.append(["Data", "Descrição", "Valor"])
    ws.append(["2026-11-30", "Contribuição", 1500.5])
    ws.append([uuid.uuid4().hex, None, None])   # conteúdo único (dedup por hash)
    buf = io.BytesIO()
    wb.save(buf)
    f = _upload(client, seed["tok"], content=buf.getvalue(), name="Extrato_do_Participante.xlsx",
                mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").json()
    r = client.get(f"/api/files/{f['id']}/table", headers=H(seed["tok"]))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["sheets"][0]["name"] == "Extrato"
    assert body["sheets"][0]["rows"][:2] == [["Data", "Descrição", "Valor"], ["2026-11-30", "Contribuição", "1500.5"]]

    c = _upload(client, seed["tok"], content=f"a,b\n1,{uuid.uuid4().hex}\n".encode(), name="x.csv", mime="text/csv").json()
    rows = client.get(f"/api/files/{c['id']}/table", headers=H(seed["tok"])).json()["sheets"][0]["rows"]
    assert rows[0] == ["a", "b"] and len(rows) == 2
    # imagem não tem tabela; outro workspace não vê
    img = _upload(client, seed["tok"]).json()
    assert client.get(f"/api/files/{img['id']}/table", headers=H(seed["tok"])).status_code == 415
    assert client.get(f"/api/files/{f['id']}/table", headers=H(seed["tok2"])).status_code == 404


def test_remove_from_only_owner_unlinks_and_returns_to_inbox(client, seed):
    """Feedback 2026-12-01 — o botão de tirar do fechamento/ativo não apaga o
    arquivo: desfaz o vínculo e ele volta pra caixa de entrada."""
    f = _upload(client, seed["tok"], target_type="asset", target_id=seed["asset"]).json()
    r = client.delete(f"/api/attachments/{f['id']}?source_type=asset&source_id={seed['asset']}",
                      headers=H(seed["tok"]))
    assert r.status_code == 204
    body = client.get(f"/api/files/{f['id']}", headers=H(seed["tok"])).json()
    assert body["links"] == [] and body["in_inbox"] is True
