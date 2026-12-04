"""Spec 74 — Despesa mensal média e agregação de despesas/receitas.

Uma tx é DESPESA ou RECEITA conforme estas regras, nesta ordem:

1. Exclusões estruturais (independem de categoria): `paid_invoice_id` (é
   pagamento de fatura) e `transfer_group_id` (perna de transferência entre
   contas próprias) nunca contam.
2. Pelo `kind` da subcategoria:
   - `TRANSFER` → fora;
   - `EXPENSE`  → despesa, **líquida**: estorno (valor positivo numa sub de
     despesa) abate a despesa do mês;
   - `INCOME`   → receita, líquida do mesmo jeito (estorno de salário abate);
   - sem categoria (ou tx apontando pra uma raiz, que não tem kind) → valor
     negativo conta como despesa "sem categoria" (não deixa buraco
     silencioso); valor positivo sem categoria fica fora (não sabemos se é
     receita) e só aparece no contador de qualidade.

Valores em `amount_brl` / `amount_usd` (sempre positivos na saída: despesa
de R$ 100 → 100). Card tx conta no `event_date` da parcela. Janela: 12 meses
fechados + mês corrente (parcial, cortado em hoje — parcelas futuras nunca
entram). A média divide pelos meses fechados **desde o primeiro mês com
movimento** (no máximo 12): com 3 meses de histórico, divide por 3.

Agregação em Python: o volume (milhares de tx/ano) não justifica SQL
agrupado, e as regras de sinal/kind ficam legíveis num lugar só.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal

from sqlalchemy.orm import Session, aliased

from numis_geek.models.category import Category, CategoryKind
from numis_geek.models.party import Party
from numis_geek.models.transaction import Transaction
from numis_geek.services.transactions import add_months

ZERO = Decimal("0")
CLOSED_MONTHS = 12
UNCATEGORIZED_ID = None
UNCATEGORIZED_NAME = "Sem categoria"


def _ym(d: date) -> str:
    return f"{d.year:04d}-{d.month:02d}"


def window(today: date) -> tuple[date, list[str]]:
    """(primeiro dia da janela, lista de 13 `YYYY-MM` — 12 fechados + corrente)."""
    current = today.replace(day=1)
    start = add_months(current, -CLOSED_MONTHS)
    return start, [_ym(add_months(start, i)) for i in range(CLOSED_MONTHS + 1)]


@dataclass
class Pair:
    brl: Decimal = ZERO
    usd: Decimal = ZERO

    def add(self, brl: Decimal, usd: Decimal) -> None:
        self.brl += brl
        self.usd += usd

    def out(self) -> dict:
        return {"brl": float(self.brl), "usd": float(self.usd)}


@dataclass
class _Bucket:
    expense: Pair = field(default_factory=Pair)
    income: Pair = field(default_factory=Pair)
    count: int = 0


@dataclass
class _Month:
    expense: Pair = field(default_factory=Pair)
    income: Pair = field(default_factory=Pair)
    uncategorized: Pair = field(default_factory=Pair)
    uncategorized_count: int = 0
    by_root: dict = field(default_factory=lambda: defaultdict(_Bucket))
    by_sub: dict = field(default_factory=lambda: defaultdict(_Bucket))
    has_data: bool = False


def classify(paid_invoice_id, transfer_group_id, kind: CategoryKind | None, amount: Decimal) -> str | None:
    """'expense' | 'income' | 'uncategorized' | None (fora). Pura — testável."""
    if paid_invoice_id or transfer_group_id:
        return None
    if kind == CategoryKind.TRANSFER:
        return None
    if kind == CategoryKind.EXPENSE:
        return "expense"
    if kind == CategoryKind.INCOME:
        return "income"
    return "uncategorized" if amount < 0 else None


def expense_summary(db: Session, workspace_id: str, today: date | None = None) -> dict:
    today = today or date.today()
    start, yms = window(today)
    closed = yms[:-1]

    sub = aliased(Category)
    root = aliased(Category)
    rows = (
        db.query(
            Transaction.event_date, Transaction.amount_brl, Transaction.amount_usd,
            Transaction.paid_invoice_id, Transaction.transfer_group_id,
            Transaction.party_id,
            sub.id, sub.name, sub.kind, sub.parent_id, sub.color,
            root.id, root.name, root.color,
        )
        .outerjoin(sub, sub.id == Transaction.category_id)
        .outerjoin(root, root.id == sub.parent_id)
        .filter(
            Transaction.workspace_id == workspace_id,
            Transaction.event_date >= start,
            Transaction.event_date <= today,
        )
        .all()
    )

    months: dict[str, _Month] = {ym: _Month() for ym in yms}
    cat_meta: dict[str | None, dict] = {}
    parties: dict[str, _Bucket] = defaultdict(_Bucket)
    first_ym: str | None = None

    for (ev, brl, usd, paid_inv, tgroup, party_id,
         sub_id, sub_name, sub_kind, sub_parent, sub_color,
         root_id, root_name, root_color) in rows:
        ym = _ym(ev)
        m = months[ym]
        m.has_data = True
        if first_ym is None or ym < first_ym:
            first_ym = ym
        kind = sub_kind if sub_parent else None  # tx numa raiz = sem categoria
        what = classify(paid_inv, tgroup, kind, brl)
        if what is None:
            continue

        if what == "uncategorized":
            gid, sid = UNCATEGORIZED_ID, UNCATEGORIZED_ID
            cat_meta.setdefault(None, {"name": UNCATEGORIZED_NAME, "color": None})
        else:
            gid, sid = root_id, sub_id
            cat_meta.setdefault(root_id, {"name": root_name, "color": root_color})
            cat_meta.setdefault(sub_id, {"name": sub_name, "color": sub_color or root_color,
                                         "parent_id": root_id, "kind": kind.value})

        # despesa sai positiva: -amount; receita fica com o sinal do valor.
        sign = Decimal(-1) if what in ("expense", "uncategorized") else Decimal(1)
        v_brl, v_usd = brl * sign, usd * sign
        side = "income" if what == "income" else "expense"
        getattr(m, side).add(v_brl, v_usd)
        if what == "uncategorized":
            m.uncategorized.add(v_brl, v_usd)
            m.uncategorized_count += 1
        rb = m.by_root[gid]
        getattr(rb, side).add(v_brl, v_usd)
        rb.count += 1
        if sid is not None:
            sb = m.by_sub[sid]
            getattr(sb, side).add(v_brl, v_usd)
            sb.count += 1
        if ym in closed and side == "expense" and party_id:
            pb = parties[party_id]
            pb.expense.add(v_brl, v_usd)
            pb.count += 1

    # meses fechados que entram na média: do primeiro mês com movimento até o último fechado.
    avg_months = [ym for ym in closed if first_ym is not None and ym >= first_ym]
    n = len(avg_months)

    def avg(attr: str) -> dict:
        tot = Pair()
        for ym in avg_months:
            p = getattr(months[ym], attr)
            tot.add(p.brl, p.usd)
        if not n:
            return {"brl": 0.0, "usd": 0.0}
        return {"brl": float(tot.brl / n), "usd": float(tot.usd / n)}

    def cat_rows(buckets: dict, with_parent: bool) -> list[dict]:
        out = []
        for cid, b in buckets.items():
            meta = cat_meta.get(cid, {})
            row = {
                "category_id": cid, "name": meta.get("name"), "color": meta.get("color"),
                "expense": b.expense.out(), "income": b.income.out(), "count": b.count,
            }
            if with_parent:
                row["parent_id"] = meta.get("parent_id")
                row["kind"] = meta.get("kind")
            out.append(row)
        out.sort(key=lambda r: (-(r["expense"]["brl"] + r["income"]["brl"]), r["name"] or ""))
        return out

    months_out = []
    for ym in yms:
        m = months[ym]
        pct = float(m.uncategorized.brl / m.expense.brl * 100) if m.expense.brl > 0 else 0.0
        months_out.append({
            "ym": ym,
            "is_partial": ym == yms[-1],
            "in_average": ym in avg_months,
            "expense": m.expense.out(), "income": m.income.out(),
            "net": {"brl": float(m.income.brl - m.expense.brl), "usd": float(m.income.usd - m.expense.usd)},
            "uncategorized": m.uncategorized.out(),
            "uncategorized_count": m.uncategorized_count,
            "uncategorized_pct": pct,
            "by_category": cat_rows(m.by_root, with_parent=False),
            "by_subcategory": cat_rows(m.by_sub, with_parent=True),
        })

    # top categorias (raízes) nos meses fechados da média
    agg: dict[str | None, _Bucket] = defaultdict(_Bucket)
    for ym in avg_months:
        for cid, b in months[ym].by_root.items():
            a = agg[cid]
            a.expense.add(b.expense.brl, b.expense.usd)
            a.income.add(b.income.brl, b.income.usd)
            a.count += b.count
    top_categories = [r for r in cat_rows(agg, with_parent=False) if r["expense"]["brl"] > 0]
    top_categories.sort(key=lambda r: -r["expense"]["brl"])
    for r in top_categories:
        r["avg_monthly"] = {k: (v / n if n else 0.0) for k, v in r["expense"].items()}

    party_names = dict(
        db.query(Party.id, Party.name).filter(Party.id.in_(list(parties))).all()
    ) if parties else {}
    top_parties = [
        {
            "party_id": pid, "name": party_names.get(pid), "count": b.count,
            "total": b.expense.out(),
            "avg_monthly": {"brl": float(b.expense.brl / n) if n else 0.0,
                            "usd": float(b.expense.usd / n) if n else 0.0},
        }
        for pid, b in parties.items() if b.expense.brl > 0
    ]
    top_parties.sort(key=lambda r: -r["total"]["brl"])

    return {
        "as_of": today.isoformat(),
        "avg_months": n,
        "avg_monthly_expense_12m": avg("expense"),
        "avg_monthly_income_12m": avg("income"),
        "avg_monthly_net_12m": {
            k: avg("income")[k] - avg("expense")[k] for k in ("brl", "usd")
        },
        "months": months_out,
        "top_categories_12m": top_categories,
        "top_parties_12m": top_parties,
    }
