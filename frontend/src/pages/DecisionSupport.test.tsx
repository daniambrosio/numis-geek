/* Suporte à Decisão — só o card ARCA (gap classe/país, Markowitz e valuation saíram). */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import DecisionSupport from './DecisionSupport'
import { api, type ArcaSummaryOut, type PortfolioOut, type UserOut } from '../lib/api'

vi.mock('../components/AppLayout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('../components/ArcaCard', () => ({
  default: () => <div data-testid="arca-card-stub" />,
}))

const me: UserOut = {
  id: 'u1', email: 'd@x.com', name: 'Dani', role: 'admin',
  workspace_id: 'ws1', workspace_name: 'Família', is_active: true,
  created_at: '2026-01-01T00:00:00Z',
}

function renderPage() {
  return render(<MemoryRouter><DecisionSupport /></MemoryRouter>)
}

beforeEach(() => vi.restoreAllMocks())

describe('DecisionSupport page', () => {
  it('renders the ARCA card and none of the removed sections', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(me)
    vi.spyOn(api, 'getPortfolio').mockResolvedValue({ source: 'snapshot', top_holdings: [] } as unknown as PortfolioOut)
    vi.spyOn(api, 'getArcaSummary').mockResolvedValue({} as ArcaSummaryOut)
    const valuation = vi.spyOn(api, 'getValuation')
    renderPage()
    expect(await screen.findByTestId('arca-card-stub')).toBeInTheDocument()
    expect(screen.queryByText('Valuation por ativo')).toBeNull()
    expect(screen.queryByText('Gap vs Alocação Alvo')).toBeNull()
    expect(screen.queryByText('Otimização Markowitz')).toBeNull()
    expect(valuation).not.toHaveBeenCalled()
  })

  it('shows the empty state without a portfolio snapshot', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(me)
    vi.spyOn(api, 'getPortfolio').mockResolvedValue({ source: 'empty', top_holdings: [] } as unknown as PortfolioOut)
    vi.spyOn(api, 'getArcaSummary').mockResolvedValue({} as ArcaSummaryOut)
    renderPage()
    expect(await screen.findByTestId('ds-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('arca-card-stub')).toBeNull()
  })
})
