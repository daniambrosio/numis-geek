"""Spec 71 — 2nd adversarial audit (code added after 2026-10-31).

Each test reproduced one finding on the audited code (all failed); the fixes
landed in the same PR and these stay as regression tests.
Fixtures/helpers are reused from tests/test_bank_import.py (LLM faked).
"""
import uuid
from datetime import date
from decimal import Decimal

from numis_geek.models.credit_card import Invoice
from numis_geek.models.party import Party, PartyAlias
from numis_geek.models.scheduled_transaction import RecurrenceRule
from numis_geek.models.transaction import TransactionSourceType
from numis_geek.services import transactions as tx_svc

from tests.test_bank_import import (  # noqa: F401  (fixtures)
    TestSession, _inv_payload, _rule, auth, client, confirm, import_invoice,
    import_statement, line, new_account, new_card, preview, reset_llm, seed,
    setup_db, statement, txs_of, upload,
)


# ── 1. projected installments built from the 1st installment's amount ───────

def test_audit71_projected_installments_from_first_parcel_duplicate_next_invoice(client, seed):
    """R$ 299,99 em 12x: emissor põe o resto na 1ª (25,10) e as demais são
    24,99. O import da 1/12 projeta 2..12 com 25,10; a fatura seguinte traz
    2/12 = 24,99 (difere 0,11 > tolerância 0,05) → vira linha NOVA, a
    prevista de 25,10 fica, e o import gera OUTRO jogo de previstas 3..12."""
    card = new_card(seed)
    original = date(2026, 2, 10)
    j1 = import_invoice(client, seed, card, _inv_payload("2026-03-05", [
        line(original, "LOJA MOVEIS XPTO", -25.10, installment="1/12")]))
    confirm(client, seed, j1["id"])
    j2 = import_invoice(client, seed, card, _inv_payload("2026-04-05", [
        line(original, "LOJA MOVEIS XPTO", -24.99, installment="2/12")]))
    row = preview(client, seed, j2["id"])["rows"][0]
    confirm(client, seed, j2["id"])
    db = TestSession()
    txs = txs_of(db, card_id=card)
    per_k = {}
    for t in txs:
        per_k.setdefault(t.installment_number, []).append(t)
    db.close()
    counts = {k: len(v) for k, v in per_k.items()}
    assert row["bucket"] == "duplicate", (row["bucket"], counts)
    assert len(per_k[2]) == 1, [str(t.amount) for t in per_k[2]]
    assert all(len(v) == 1 for v in per_k.values()), {k: len(v) for k, v in per_k.items()}


# ── 2. cross-file "possible duplicate" swallows a distinct line by default ──

def test_audit71_possible_duplicate_across_consecutive_statements_defaults_to_skip(client, seed):
    """Extrato de março termina 31/03 com UBER 15,90; o de abril começa
    01/04 com IFOOD 15,90. Períodos NÃO se sobrepõem, descrições sem nada
    em comum — mesmo assim a linha do iFood cai em 'possível duplicata'
    com default Pular: a despesa some se o usuário não reparar."""
    acc = new_account(seed)
    mar = import_statement(client, seed, acc, statement(
        [line(date(2026, 3, 31), "UBER TRIP HELP", -15.90)], date(2026, 3, 1), date(2026, 3, 31)))
    confirm(client, seed, mar["id"])
    apr = import_statement(client, seed, acc, statement(
        [line(date(2026, 4, 1), "IFOOD RESTAURANTE", -15.90)], date(2026, 4, 1), date(2026, 4, 30)))
    row = preview(client, seed, apr["id"])["rows"][0]
    assert not (row["bucket"] == "duplicate" and row["default_action"] == "skip"), row.get("duplicate")


# ── 3. invoice import silently links an unrelated debit as its payment ──────

def test_audit71_invoice_import_auto_links_unrelated_debit_and_wipes_its_category(client, seed):
    """Fatura de total redondo (1.000,00). Na conta há um Pix de aluguel
    −1.000,00 no vencimento, categorizado. O apply da fatura vincula esse
    débito como pagamento SEM decisão do usuário (não há ação na linha) e
    `link_invoice_payment` apaga categoria/fornecedor dele."""
    acc = new_account(seed)
    card = new_card(seed)                              # close 5, due 15
    db = TestSession()
    rent = tx_svc.create_transaction(db, seed["ws"], tx_svc.TxInput(
        source_type=TransactionSourceType.CHECKING, checking_account_id=acc, event_date=date(2026, 3, 15),
        description="PIX TRANSF JOAO PROPRIETARIO", amount=Decimal("-1000.00"), category_id=seed["sub"],
    ))[0]
    rent_id = rent.id
    db.commit()
    db.close()
    job = import_invoice(client, seed, card, {
        "invoice": {"close_date": "2026-03-05", "due_date": "2026-03-15", "total": 1000.00},
        "transactions": [line(date(2026, 2, 20), "MERCADO", -1000.00)],
    })
    confirm(client, seed, job["id"])
    db = TestSession()
    from numis_geek.models.transaction import Transaction
    t = db.get(Transaction, rent_id)
    paid_invoice, category = t.paid_invoice_id, t.category_id
    db.close()
    assert paid_invoice is None and category == seed["sub"], (paid_invoice, category)


# ── 4. prefix alias attributes another person's Pix ─────────────────────────

def test_audit71_prefix_alias_matches_a_different_person(client, seed):
    """Memória: 'PIX TRANSF ANA' → Ana. Linha 'PIX TRANSF ANALU 02/04' com
    contraparte 'ANALU SOUZA' vira Ana: o prefixo (≥12 chars, sem limite de
    palavra) ganha até da contraparte extraída."""
    acc = new_account(seed)
    db = TestSession()
    ana = Party(id=str(uuid.uuid4()), workspace_id=seed["ws"], name="Ana diarista", is_active=True)
    db.add(ana)
    db.flush()
    db.add(PartyAlias(id=str(uuid.uuid4()), workspace_id=seed["ws"], party_id=ana.id,
                      alias_normalized="PIX TRANSF ANA"))
    ana_id = ana.id
    db.commit()
    db.close()
    job = import_statement(client, seed, acc, statement([
        line(date(2026, 4, 2), "PIX TRANSF ANALU 02/04", -77.0, line_kind="PIX", counterparty="ANALU SOUZA")]))
    row = preview(client, seed, job["id"])["rows"][0]
    assert row["party"].get("party_id") != ana_id, row["party"]


# ── 5. amount learning depends on line order in the file ────────────────────

def test_audit71_learned_amount_follows_file_order_not_due_date(client, seed):
    """Extrato em ordem decrescente (Wise/Itaú web) com 2 meses da mesma
    conta mensal: maio pago 110, abril pago 105. O apply aprende maio e
    depois abril → regra e ocorrências futuras ficam com 105 (o mais velho)."""
    acc = new_account(seed)
    rid, occ = _rule(seed, "Internet Ordem Zeta", "100", "MONTHLY")
    job = import_statement(client, seed, acc, statement([
        line(date(2026, 5, 5), "DEB AUT INTERNET ORDEM ZETA", -110),
        line(date(2026, 4, 5), "DEB AUT INTERNET ORDEM ZETA", -105),
    ]))
    rows = preview(client, seed, job["id"])["rows"]
    assert [r["bucket"] for r in rows] == ["scheduled", "scheduled"], [r["bucket"] for r in rows]
    confirm(client, seed, job["id"])
    db = TestSession()
    from numis_geek.models.scheduled_transaction import ScheduledTransaction
    rule_amount = db.get(RecurrenceRule, rid).amount
    june = db.get(ScheduledTransaction, occ[date(2026, 6, 5)]).amount
    db.close()
    assert rule_amount == Decimal("110.00") and june == Decimal("110.00"), (rule_amount, june)


# ── 6. files inbox routing: same file imported into two accounts ────────────

def test_audit71_route_file_while_pending_review_in_other_account(client, seed):
    """`_import` recusa (409) arquivo aguardando revisão em outra conta;
    `POST /files/{id}/route` não: cria 2º job na conta B e os dois podem ser
    confirmados → o mesmo extrato entra em duas contas."""
    from tests.test_bank_import import FakeLLM
    from numis_geek.integrations.llm import set_llm_client
    a, b = new_account(seed), new_account(seed)
    payload = statement([line(date(2026, 4, 7), "MERCADO ROTA", -42.0)])
    set_llm_client(FakeLLM(payload))
    f = client.post("/api/files", files={"file": ("e.csv", uuid.uuid4().hex.encode(), "text/csv")},
                    headers=auth(seed["token"])).json()
    ra = client.post(f"/api/files/{f['id']}/route", json={"target_type": "account", "target_id": a},
                     headers=auth(seed["token"]))
    assert ra.status_code == 200, ra.text
    rb = client.post(f"/api/files/{f['id']}/route", json={"target_type": "account", "target_id": b},
                     headers=auth(seed["token"]))
    if rb.status_code == 200:
        confirm(client, seed, ra.json()["job_id"])
        confirm(client, seed, rb.json()["job_id"])
        db = TestSession()
        n = len(txs_of(db, account_id=a)) + len(txs_of(db, account_id=b))
        db.close()
        assert n == 1, f"mesma linha importada em {n} contas"
    assert rb.status_code == 409


# ── 7. layer 1 bypass after unlinking an imported file ──────────────────────

def test_audit71_unlinked_imported_file_can_be_imported_again_elsewhere(client, seed):
    """Arquivo importado (CONFIRMED) na conta A; em Arquivos o usuário 'tira
    daqui' (DELETE do vínculo). Subir o mesmo arquivo na conta B passa
    pela camada 1: `_import` só olha jobs de anexos que ainda TÊM vínculo
    de import."""
    a, b = new_account(seed), new_account(seed)
    payload = statement([line(date(2026, 4, 9), "FARMACIA UNLINK", -33.0)])
    content = uuid.uuid4().hex.encode()
    r, _ = upload(client, seed, f"/accounts/{a}/statement-imports", payload, content=content)
    assert r.status_code == 201, r.text
    confirm(client, seed, r.json()["id"])
    att_id = r.json()["attachment_id"]
    f = client.get(f"/api/files/{att_id}", headers=auth(seed["token"])).json()
    link_id = f["links"][0]["id"]
    d = client.delete(f"/api/files/{att_id}/links/{link_id}", headers=auth(seed["token"]))
    assert d.status_code == 200, d.text
    r2, _ = upload(client, seed, f"/accounts/{b}/statement-imports", payload, content=content)
    assert r2.status_code == 409, r2.status_code
