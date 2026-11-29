"""Conversão de ativo (incorporação / troca de ticker), ex.: RBRR11 → PCIP11.

O modelo já entende `ASSET_CONVERSION` (zera a posição do ativo de origem na
data do evento), mas o ativo de destino precisa da própria movimentação. Este
script faz as três coisas de uma vez, numa transação só:

1. Cria o ativo de destino se ainda não existe (mesma conta, classe, país,
   moeda e classificação ARCA do de origem; preço via brapi).
2. Registra o evento `ASSET_CONVERSION` no ativo de origem.
3. Lança uma Bonificação no destino com a quantidade convertida
   (arredondada pra baixo — as frações vêm em dinheiro) e o custo transferido.

Também põe a fonte de preço do ativo de origem em MANUAL, pra ele parar de
aparecer como desatualizado.

Sem `--apply` só mostra o que faria (dry-run). A sobra em dinheiro, se houver,
entra depois como movimentação comum na conta.

Uso (no diretório do app, com o .env de produção):
    python -m scripts.convert_asset --workspace "Família Ambrosio" \\
        --from RBRR11 --to PCIP11 --factor 0.987654 --date 2026-12-07
    python -m scripts.convert_asset ... --apply

    # só congelar o preço do de origem (sem converter):
    python -m scripts.convert_asset --workspace "Família Ambrosio" --from RBRR11 --freeze --apply

--factor     cotas novas por cota antiga (fator de proporção divulgado)
--cost-brl   custo a transferir pro destino; padrão = custo total do de origem
"""
from __future__ import annotations

import argparse
import sys
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import ROUND_FLOOR, Decimal

from sqlalchemy.orm import Session

from numis_geek.models.asset import Asset, PriceSource
from numis_geek.models.asset_movement import AssetMovement, AssetMovementType
from numis_geek.models.corporate_action import CorporateAction, CorporateActionType
from numis_geek.models.workspace import Workspace
from numis_geek.services.arca import derive_arca
from numis_geek.services.audit import AuditService
from numis_geek.services.positions import compute_position

USER_EMAIL = "system@script"


class ConversionError(RuntimeError):
    pass


@dataclass
class ConversionPlan:
    source_ticker: str
    source_qty: Decimal
    source_cost_brl: Decimal
    target_ticker: str
    target_exists: bool
    target_qty: Decimal
    fraction_qty: Decimal
    cost_brl: Decimal
    event_date: date
    factor: Decimal

    def describe(self) -> str:
        return "\n".join([
            f"Origem:  {self.source_ticker} — {self.source_qty} cotas, custo R$ {self.source_cost_brl}",
            f"Destino: {self.target_ticker} ({'já existe' if self.target_exists else 'será criado'})",
            f"Fator:   {self.factor} → {self.target_qty} cotas inteiras"
            + (f" (fração {self.fraction_qty} vem em dinheiro)" if self.fraction_qty else ""),
            f"Custo transferido: R$ {self.cost_brl}",
            f"Data do evento: {self.event_date.isoformat()}",
        ])


def _find_asset(db: Session, workspace_id: str, ticker: str) -> Asset | None:
    return (
        db.query(Asset)
        .filter(Asset.workspace_id == workspace_id, Asset.ticker == ticker.upper())
        .order_by(Asset.is_active.desc())
        .first()
    )


def freeze_price(db: Session, workspace_id: str, ticker: str) -> Asset:
    src = _find_asset(db, workspace_id, ticker)
    if src is None:
        raise ConversionError(f"{ticker} não encontrado no workspace")
    old = src.price_source
    src.price_source = PriceSource.MANUAL
    AuditService(db).log(
        user_email=USER_EMAIL, action="asset.update", workspace_id=workspace_id,
        resource_type="asset", resource_id=src.id,
        details={"ticker": src.ticker, "price_source": {
            "old": old.value if old else None, "new": PriceSource.MANUAL.value,
        }, "reason": "ativo parou de negociar (conversão)"},
    )
    db.flush()
    return src


def plan_conversion(
    db: Session, workspace_id: str, *, source: str, target: str,
    factor: Decimal, event_date: date, cost_brl: Decimal | None = None,
) -> ConversionPlan:
    if factor <= 0:
        raise ConversionError("fator precisa ser > 0")
    src = _find_asset(db, workspace_id, source)
    if src is None:
        raise ConversionError(f"{source} não encontrado no workspace")
    dup = db.query(CorporateAction).filter(
        CorporateAction.asset_id == src.id,
        CorporateAction.event_type == CorporateActionType.ASSET_CONVERSION,
        CorporateAction.is_active == True,  # noqa: E712
    ).first()
    if dup is not None:
        raise ConversionError(f"{source} já tem uma conversão registrada ({dup.event_date})")
    pos = compute_position(db, src.id, as_of=event_date)
    qty = pos["quantity_held"]
    if qty <= 0:
        raise ConversionError(f"{source} não tem posição em {event_date}")
    raw = qty * factor
    whole = raw.to_integral_value(rounding=ROUND_FLOOR)
    src_cost = Decimal(pos["total_invested_brl"]).quantize(Decimal("0.01"))
    tgt = _find_asset(db, workspace_id, target)
    return ConversionPlan(
        source_ticker=src.ticker or source, source_qty=qty, source_cost_brl=src_cost,
        target_ticker=target.upper(), target_exists=tgt is not None,
        target_qty=whole, fraction_qty=raw - whole,
        cost_brl=(cost_brl if cost_brl is not None else src_cost).quantize(Decimal("0.01")),
        event_date=event_date, factor=factor,
    )


def apply_conversion(db: Session, workspace_id: str, plan: ConversionPlan) -> CorporateAction:
    now = datetime.now(timezone.utc)
    src = _find_asset(db, workspace_id, plan.source_ticker)
    assert src is not None
    tgt = _find_asset(db, workspace_id, plan.target_ticker)
    audit = AuditService(db)
    if tgt is None:
        # Herda a classificação ARCA do de origem (override, ou a derivada).
        cat, sub = src.arca_category, src.arca_subcategory
        if cat is None:
            d_cat, d_sub = derive_arca(src)
            cat = d_cat.value if d_cat else None
            sub = d_sub.value if d_sub else None
        tgt = Asset(
            id=str(uuid.uuid4()), workspace_id=workspace_id, account_id=src.account_id,
            asset_class=src.asset_class, country=src.country, currency=src.currency,
            name=plan.target_ticker, ticker=plan.target_ticker,
            price_source=PriceSource.BRAPI, is_active=True,
            arca_category=cat, arca_subcategory=sub,
            notes=f"Criado pela conversão de {plan.source_ticker} em {plan.event_date.isoformat()}.",
            created_at=now, updated_at=now,
        )
        db.add(tgt)
        db.flush()
        audit.log(
            user_email=USER_EMAIL, action="asset.create", workspace_id=workspace_id,
            resource_type="asset", resource_id=tgt.id,
            details={"ticker": tgt.ticker, "reason": f"conversão de {plan.source_ticker}"},
        )

    note = (
        f"Conversão {plan.source_ticker} → {plan.target_ticker}: fator {plan.factor}, "
        f"{plan.source_qty} → {plan.target_qty} cotas"
        + (f" (fração {plan.fraction_qty} em dinheiro)" if plan.fraction_qty else "")
    )
    ca = CorporateAction(
        id=str(uuid.uuid4()), workspace_id=workspace_id, asset_id=src.id,
        event_date=plan.event_date, event_type=CorporateActionType.ASSET_CONVERSION,
        ratio=Decimal("1"), target_asset_id=tgt.id, target_ratio=plan.factor,
        notes=note, is_active=True, created_at=now, updated_at=now,
    )
    db.add(ca)
    if plan.target_qty > 0:
        db.add(AssetMovement(
            id=str(uuid.uuid4()), workspace_id=workspace_id, asset_id=tgt.id,
            type=AssetMovementType.BONUS, event_date=plan.event_date,
            quantity=plan.target_qty, gross_amount=plan.cost_brl, net_amount=Decimal("0"),
            currency=tgt.currency, fx_rate=Decimal("1"), notes=note,
            is_active=True, created_at=now, updated_at=now,
        ))
    if src.price_source != PriceSource.MANUAL:
        src.price_source = PriceSource.MANUAL
    db.flush()
    audit.log(
        user_email=USER_EMAIL, action="corporate_action.create", workspace_id=workspace_id,
        resource_type="corporate_action", resource_id=ca.id,
        details={
            "type": "ASSET_CONVERSION", "from": plan.source_ticker, "to": plan.target_ticker,
            "factor": str(plan.factor), "source_qty": str(plan.source_qty),
            "target_qty": str(plan.target_qty), "cost_brl": str(plan.cost_brl),
            "event_date": plan.event_date.isoformat(),
        },
    )
    return ca


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--workspace", required=True)
    p.add_argument("--from", dest="source", required=True)
    p.add_argument("--to", dest="target")
    p.add_argument("--factor", type=Decimal)
    p.add_argument("--date", type=date.fromisoformat)
    p.add_argument("--cost-brl", type=Decimal)
    p.add_argument("--freeze", action="store_true", help="só põe o preço do de origem em MANUAL")
    p.add_argument("--apply", action="store_true", help="grava (sem isso é dry-run)")
    a = p.parse_args(argv)

    from numis_geek.db.session import SessionLocal

    db = SessionLocal()
    try:
        ws = db.query(Workspace).filter(Workspace.name == a.workspace).first()
        if not ws:
            print(f"Workspace '{a.workspace}' não encontrado", file=sys.stderr)
            return 2
        if a.freeze:
            src = freeze_price(db, ws.id, a.source)
            print(f"{src.ticker}: fonte de preço → MANUAL")
        else:
            if not (a.target and a.factor and a.date):
                p.error("--to, --factor e --date são obrigatórios na conversão")
            plan = plan_conversion(
                db, ws.id, source=a.source, target=a.target,
                factor=a.factor, event_date=a.date, cost_brl=a.cost_brl,
            )
            print(plan.describe())
            if a.apply:
                apply_conversion(db, ws.id, plan)
        if a.apply:
            db.commit()
            print("Gravado.")
        else:
            db.rollback()
            print("Dry-run: nada gravado. Rode de novo com --apply.")
        return 0
    except ConversionError as e:
        db.rollback()
        print(f"Erro: {e}", file=sys.stderr)
        return 1
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
