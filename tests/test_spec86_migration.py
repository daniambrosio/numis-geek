"""Spec 86 — migration attachment → attachment_link preserves every association.

Builds a real SQLite file at the revision before spec 86, seeds attachments
of every source type (+ closing slot + extraction jobs), upgrades to head and
checks the links are identical; then downgrades and checks the old columns
come back.
"""
from __future__ import annotations

import sqlite3
import uuid
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config

ROOT = Path(__file__).resolve().parent.parent

SOURCES = (
    "ASSET", "MOVEMENT", "DISTRIBUTION", "SNAPSHOT", "SNAPSHOT_ITEM",
    "TRANSACTION", "ACCOUNT", "CREDIT_CARD_ACCOUNT",
)


def _cfg(db_path: Path, monkeypatch) -> Config:
    url = f"sqlite:///{db_path}"
    monkeypatch.setenv("DATABASE_URL", url)
    import numis_geek.config as config
    monkeypatch.setattr(config, "DATABASE_URL", url)
    cfg = Config(str(ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(ROOT / "alembic"))
    cfg.set_main_option("sqlalchemy.url", url)
    return cfg


def _seed(c: sqlite3.Connection) -> dict:
    ws = str(uuid.uuid4())
    fi = str(uuid.uuid4())
    c.execute("INSERT INTO workspace (id, name, created_at) VALUES (?, 'w', '2026-01-01')", (ws,))
    c.execute(
        "INSERT INTO financial_institution (id, long_name, short_name, is_active, created_at, updated_at) "
        "VALUES (?, 'XP Investimentos', 'XP', 1, '2026-01-01', '2026-01-01')", (fi,),
    )
    expected = {}
    for i, st in enumerate(SOURCES):
        att = str(uuid.uuid4())
        src = str(uuid.uuid4())
        slot_fi = fi if st == "SNAPSHOT" else None
        purpose = "INCOME" if st == "SNAPSHOT" else None
        c.execute(
            "INSERT INTO attachment (id, workspace_id, source_type, source_id, kind, filename, "
            "mime_type, size_bytes, storage_key, uploaded_at, is_active, institution_id, purpose, content_hash) "
            "VALUES (?, ?, ?, ?, 'PDF', ?, 'application/pdf', 10, ?, ?, 1, ?, ?, ?)",
            (att, ws, st, src, f"f{i}.pdf", f"{ws}/{att}.pdf", f"2026-01-{i + 1:02d} 10:00:00",
             slot_fi, purpose, f"hash{i}"),
        )
        expected[att] = (st, src, slot_fi, purpose)
    # Jobs: a SNAPSHOT file extracted twice (latest hint wins) and a statement.
    snap_att = next(a for a, v in expected.items() if v[0] == "SNAPSHOT")
    acc_att = next(a for a, v in expected.items() if v[0] == "ACCOUNT")
    for jid, att, hint, created in (
        (str(uuid.uuid4()), snap_att, "BROKER_POSITION", "2026-02-01"),
        (str(uuid.uuid4()), snap_att, "BROKER_INCOME", "2026-02-02"),
        (str(uuid.uuid4()), acc_att, "BANK_STATEMENT", "2026-02-03"),
    ):
        c.execute(
            "INSERT INTO extraction_job (id, workspace_id, attachment_id, source_hint, status, created_at) "
            "VALUES (?, ?, ?, ?, 'CONFIRMED', ?)",
            (jid, ws, att, hint, created),
        )
    c.commit()
    return {"expected": expected, "snap_att": snap_att, "acc_att": acc_att}


@pytest.fixture
def migrated(tmp_path, monkeypatch):
    db = tmp_path / "m.db"
    cfg = _cfg(db, monkeypatch)
    command.upgrade(cfg, "spec85_arca")
    c = sqlite3.connect(db)
    seed = _seed(c)
    c.close()
    command.upgrade(cfg, "spec86_attachment_links")
    return cfg, db, seed


def test_upgrade_creates_one_identical_link_per_attachment(migrated):
    _, db, seed = migrated
    c = sqlite3.connect(db)
    rows = c.execute(
        "SELECT id, attachment_id, target_type, target_id, institution_id, purpose, created_at "
        "FROM attachment_link"
    ).fetchall()
    assert len(rows) == len(seed["expected"])
    for lid, att, tt, tid, fi, purpose, created in rows:
        assert lid == att
        assert (tt, tid, fi, purpose) == seed["expected"][att]
        assert created is not None
    cols = {r[1] for r in c.execute("PRAGMA table_info(attachment)")}
    assert not cols & {"source_type", "source_id", "institution_id", "purpose"}
    assert {"doc_type", "classification", "classified_at"} <= cols


def test_upgrade_backfills_doc_type_from_latest_job(migrated):
    _, db, seed = migrated
    c = sqlite3.connect(db)
    doc = dict(c.execute("SELECT id, doc_type FROM attachment").fetchall())
    assert doc[seed["snap_att"]] == "BROKER_INCOME"
    assert doc[seed["acc_att"]] == "BANK_STATEMENT"
    others = [v for k, v in doc.items() if k not in (seed["snap_att"], seed["acc_att"])]
    assert all(v is None for v in others)


def test_orm_reads_migrated_links(migrated):
    _, db, seed = migrated
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from numis_geek.models.attachment import Attachment

    eng = create_engine(f"sqlite:///{db}")
    with Session(eng) as s:
        att = s.get(Attachment, seed["snap_att"])
        assert len(att.links) == 1
        assert att.links[0].purpose.value == "income"


def test_downgrade_restores_columns(migrated):
    cfg, db, seed = migrated
    command.downgrade(cfg, "spec85_arca")
    c = sqlite3.connect(db)
    rows = c.execute(
        "SELECT id, source_type, source_id, institution_id, purpose FROM attachment"
    ).fetchall()
    assert {r[0]: tuple(r[1:]) for r in rows} == seed["expected"]
    tables = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "attachment_link" not in tables


def test_downgrade_refuses_with_inbox_files(migrated):
    cfg, db, _ = migrated
    c = sqlite3.connect(db)
    c.execute("DELETE FROM attachment_link WHERE target_type = 'ASSET'")
    c.commit()
    c.close()
    with pytest.raises(RuntimeError, match="sem vínculo"):
        command.downgrade(cfg, "spec85_arca")


def test_verify_script_passes_on_real_upgrade_and_catches_loss(tmp_path, monkeypatch):
    import importlib.util
    spec = importlib.util.spec_from_file_location("verify86", ROOT / "scripts" / "verify_spec86_migration.py")
    verify = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(verify)

    db = tmp_path / "v.db"
    cfg = _cfg(db, monkeypatch)
    command.upgrade(cfg, "spec85_arca")
    c = sqlite3.connect(db)
    _seed(c)
    c.close()
    before = tmp_path / "before.json"
    assert verify.dump(str(db), str(before)) == 0
    command.upgrade(cfg, "spec86_attachment_links")
    assert verify.dump(str(db), str(tmp_path / "x.json")) == 1  # já migrado
    assert verify.check(str(db), str(before), None) == 0

    c = sqlite3.connect(db)
    c.execute("DELETE FROM attachment_link WHERE target_type = 'TRANSACTION'")
    c.commit()
    c.close()
    assert verify.check(str(db), str(before), None) == 1
