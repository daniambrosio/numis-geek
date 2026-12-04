/* Spec 74 — página /expenses: hero, barras com média, matriz, top
 * fornecedores, badge de qualidade com link filtrado e redirect /despesas. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Navigate, Route, Routes } from 'react-router-dom'

import Expenses from './Expenses'
import { api, type UserOut } from '../lib/api'
import { month, summaryFixture } from '../test/expensesFixture'

const member: UserOut = {
  id: 'u2', email: 'm@x.com', name: 'M', role: 'member',
  workspace_id: 'ws1', workspace_name: 'Família', is_active: true, created_at: '2026-01-01T00:00:00Z',
}

function renderAt(path = '/expenses') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/expenses" element={<Expenses />} />
        <Route path="/despesas" element={<Navigate to="/expenses" replace />} />
        <Route path="/transactions" element={<div>movimentações</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Expenses page (spec 74)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(api, 'listSnapshots').mockResolvedValue([])
    vi.spyOn(api, 'listCreditCards').mockResolvedValue([])
    vi.spyOn(api, 'listInvoices').mockResolvedValue([])
    vi.spyOn(api, 'me').mockResolvedValue(member)
  })

  it('hero mostra a média, explica as exclusões e alterna para US$', async () => {
    vi.spyOn(api, 'expensesSummary').mockResolvedValue(summaryFixture())
    renderAt()
    const tile = (await screen.findByText('Despesa mensal média')).parentElement!
    expect(within(tile).getByText('R$ 1.000')).toBeInTheDocument()
    expect(screen.getByText(/2 meses fechados/)).toBeInTheDocument()
    expect(screen.getByTestId('hero-hint').getAttribute('title')).toMatch(/pagamento de fatura/)
    fireEvent.click(screen.getAllByRole('button', { name: 'US$' })[0])
    expect(within(tile).getByText('US$ 200')).toBeInTheDocument()
  })

  it('13 barras, mês corrente marcado e linha da média', async () => {
    vi.spyOn(api, 'expensesSummary').mockResolvedValue(summaryFixture())
    renderAt()
    await screen.findByTestId('avg-line')
    expect(screen.getAllByTestId(/^bar-/)).toHaveLength(13)
    expect(screen.getByText('Dez*')).toBeInTheDocument()
  })

  it('matriz categoria × mês e top fornecedores', async () => {
    vi.spyOn(api, 'expensesSummary').mockResolvedValue(summaryFixture())
    renderAt()
    const table = await screen.findByTestId('category-matrix')
    expect(within(table).getByText('Alimentação')).toBeInTheDocument()
    expect(within(table).getByText('Sem categoria')).toBeInTheDocument()
    expect(within(screen.getByTestId('top-parties')).getByText('Pão de Açúcar')).toBeInTheDocument()
  })

  it('badge de qualidade leva pra Movimentações filtrada sem categoria', async () => {
    vi.spyOn(api, 'expensesSummary').mockResolvedValue(summaryFixture())
    renderAt()
    const badge = await screen.findByTestId('uncategorized-badge')
    expect(badge).toHaveAttribute('href', '/transactions?uncategorized=1&from=2025-12-01')
    expect(badge.textContent).toMatch(/15%/)  // 300 de 2.000 nos meses da média
  })

  it('sem movimento: empty state', async () => {
    const s = summaryFixture()
    s.avg_months = 0
    s.months = s.months.map(m => month(m.ym, m.is_partial, false))
    vi.spyOn(api, 'expensesSummary').mockResolvedValue(s)
    renderAt()
    expect(await screen.findByText(/Ainda não há movimentações/)).toBeInTheDocument()
  })

  it('erro do summary aparece na página e não desloga', async () => {
    vi.spyOn(api, 'expensesSummary').mockRejectedValue(new Error('falhou 500'))
    renderAt()
    expect(await screen.findByText('falhou 500')).toBeInTheDocument()
  })

  it('/despesas redireciona pra /expenses', async () => {
    vi.spyOn(api, 'expensesSummary').mockResolvedValue(summaryFixture())
    renderAt('/despesas')
    expect(await screen.findByText('Despesa mensal média')).toBeInTheDocument()
  })
})
