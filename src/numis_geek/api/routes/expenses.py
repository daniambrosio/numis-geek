"""Spec 74 — Despesas: despesa mensal média (12 meses fechados) e quebras.

Somente leitura; qualquer usuário do workspace. Sysadmin passa `workspace_id`.
As regras de o-que-é-despesa vivem em `services/expenses.py`.
"""
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from numis_geek.api.deps import get_current_user, get_db
from numis_geek.models.user import UserRole
from numis_geek.services import expenses as svc
from numis_geek.services.auth import UserContext

router = APIRouter(prefix="/expenses", tags=["expenses"])


@router.get("/summary")
def summary(
    workspace_id: str | None = Query(default=None),
    db: Session = Depends(get_db, scope="function"),
    current_user: UserContext = Depends(get_current_user),
) -> dict:
    if current_user.role == UserRole.sysadmin:
        ws = workspace_id or current_user.workspace_id
        if not ws:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="workspace_id required for sysadmin.")
    else:
        ws = current_user.workspace_id
    return svc.expense_summary(db, ws)
