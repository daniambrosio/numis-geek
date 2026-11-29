"""Spec 86 — confere que a migration attachment → attachment_link não perdeu
nenhuma associação.

Uso (SQLite):

    # 1) antes da migration (schema spec85): fotografa os donos de cada anexo
    python scripts/verify_spec86_migration.py dump --db numis_geek.db --out /tmp/spec86-before.json

    # 2) alembic upgrade head

    # 3) depois: compara vínculo a vínculo + jobs + arquivos no disco
    python scripts/verify_spec86_migration.py check --db numis_geek.db \
        --before /tmp/spec86-before.json --attachments-root data/attachments

Sai com código 1 se qualquer verificação falhar. Só lê o banco.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path


def _connect(db: str) -> sqlite3.Connection:
    # mode=ro: nunca escreve no banco que está sendo verificado.
    return sqlite3.connect(f"file:{db}?mode=ro", uri=True)


def dump(db: str, out: str) -> int:
    c = _connect(db)
    cols = {r[1] for r in c.execute("PRAGMA table_info(attachment)")}
    if "source_type" not in cols:
        print("ERRO: este banco já está no schema da spec 86 — rode o dump ANTES do upgrade.")
        return 1
    rows = c.execute(
        "SELECT id, workspace_id, source_type, source_id, institution_id, purpose, "
        "storage_key, is_active FROM attachment"
    ).fetchall()
    jobs = c.execute("SELECT id, attachment_id FROM extraction_job").fetchall()
    data = {
        "attachments": {
            r[0]: {
                "workspace_id": r[1], "source_type": r[2], "source_id": r[3],
                "institution_id": r[4], "purpose": r[5], "storage_key": r[6], "is_active": r[7],
            }
            for r in rows
        },
        "jobs": {j[0]: j[1] for j in jobs},
    }
    Path(out).write_text(json.dumps(data, indent=1))
    print(f"{len(rows)} anexos e {len(jobs)} jobs fotografados em {out}")
    return 0


def check(db: str, before_path: str, attachments_root: str | None) -> int:
    before = json.loads(Path(before_path).read_text())
    c = _connect(db)
    problems: list[str] = []

    links: dict[str, list[tuple]] = {}
    for att_id, tt, tid, fi, purpose in c.execute(
        "SELECT attachment_id, target_type, target_id, institution_id, purpose FROM attachment_link"
    ):
        links.setdefault(att_id, []).append((tt, tid, fi, purpose))

    atts = {
        r[0]: {"workspace_id": r[1], "storage_key": r[2], "is_active": r[3]}
        for r in c.execute("SELECT id, workspace_id, storage_key, is_active FROM attachment")
    }

    for att_id, old in before["attachments"].items():
        now = atts.get(att_id)
        if now is None:
            problems.append(f"anexo {att_id} sumiu")
            continue
        if now["storage_key"] != old["storage_key"]:
            problems.append(f"anexo {att_id}: storage_key mudou")
        if now["workspace_id"] != old["workspace_id"]:
            problems.append(f"anexo {att_id}: workspace mudou")
        expected = (old["source_type"], old["source_id"], old["institution_id"], old["purpose"])
        got = links.get(att_id, [])
        if expected not in got:
            problems.append(f"anexo {att_id}: vínculo {expected} não encontrado (tem {got})")

    jobs_now = dict(c.execute("SELECT id, attachment_id FROM extraction_job").fetchall())
    for job_id, att_id in before["jobs"].items():
        if jobs_now.get(job_id) != att_id:
            problems.append(f"job {job_id}: attachment_id mudou ou job sumiu")
        elif att_id not in atts:
            problems.append(f"job {job_id}: aponta pra anexo inexistente {att_id}")

    missing_on_disk = 0
    if attachments_root:
        root = Path(attachments_root)
        for att_id, a in atts.items():
            if a["is_active"] and not (root / a["storage_key"]).exists():
                missing_on_disk += 1
        # Arquivo ausente no disco já era um problema antes (spec 43); só reporta.

    n_links = sum(len(v) for v in links.values())
    print(f"anexos antes: {len(before['attachments'])} · depois: {len(atts)}")
    print(f"vínculos criados: {n_links}")
    print(f"jobs antes: {len(before['jobs'])} · depois: {len(jobs_now)}")
    if attachments_root:
        print(f"anexos ativos sem arquivo no disco: {missing_on_disk}")
    doc_types = c.execute(
        "SELECT COALESCE(doc_type, '(vazio)'), COUNT(*) FROM attachment GROUP BY 1 ORDER BY 2 DESC"
    ).fetchall()
    print("doc_type:", ", ".join(f"{d}={n}" for d, n in doc_types))

    if problems:
        print(f"\n{len(problems)} PROBLEMA(S):")
        for p in problems[:50]:
            print(" -", p)
        return 1
    print("\nOK — todas as associações preservadas.")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("dump")
    d.add_argument("--db", required=True)
    d.add_argument("--out", required=True)
    k = sub.add_parser("check")
    k.add_argument("--db", required=True)
    k.add_argument("--before", required=True)
    k.add_argument("--attachments-root")
    args = ap.parse_args()
    if args.cmd == "dump":
        return dump(args.db, args.out)
    return check(args.db, args.before, args.attachments_root)


if __name__ == "__main__":
    sys.exit(main())
