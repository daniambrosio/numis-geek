"""One-off datafix (2026-12-03): Distribution em BRL com fx_rate ≠ 1.

Convenção: Distribution.fx_rate é MULTIPLICADOR pra BRL (1.0 se já é BRL,
PTAX do dia se USD). O form de provento (POST/PUT /distributions) e imports
antigos da Coinbase gravavam a PTAX em provento BRL; a tela de Proventos
(net × fx_rate) contava esses ~5×.

    uv run python scripts/fix_brl_distribution_fx.py            # dry-run
    uv run python scripts/fix_brl_distribution_fx.py --apply    # grava
"""
from __future__ import annotations

import argparse
from decimal import Decimal

from numis_geek.db.session import SessionLocal
from numis_geek.models.account import Currency
from numis_geek.models.distribution import Distribution


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="Escreve no DB (default: dry-run)")
    args = parser.parse_args()
    db = SessionLocal()
    try:
        rows = (
            db.query(Distribution)
            .filter(Distribution.currency == Currency.BRL, Distribution.fx_rate != Decimal("1"))
            .order_by(Distribution.event_date)
            .all()
        )
        inflated = sum((r.net_amount * (r.fx_rate - 1) for r in rows if r.is_active), Decimal("0"))
        print(f"Candidatos: {len(rows)} provento(s) BRL com fx_rate ≠ 1 "
              f"(excesso na soma net×fx dos ativos: R$ {inflated:,.2f})")
        for r in rows:
            print(f"  {r.event_date} {r.id} net={r.net_amount} fx={r.fx_rate} ativo={r.is_active}")
            r.fx_rate = Decimal("1")
        if args.apply:
            db.commit()
            print(f"OK: {len(rows)} atualizado(s) para fx_rate=1.")
        else:
            db.rollback()
            print("Dry-run — nada gravado. Rode com --apply.")
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
