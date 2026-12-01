import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import PendencyPanel, { groupPendenciesByFI } from './PendencyPanel'
import { api, type AssetOut, type SnapshotPendencyOut } from '../lib/api'

function makePendency(overrides: Partial<SnapshotPendencyOut> = {}): SnapshotPendencyOut {
  return {
    id: 'p-1',
    snapshot_id: 's-1',
    asset_id: 'a-1',
    asset_ticker: 'PETR4',
    asset_name: 'Petrobras',
    asset_currency: 'BRL',
    asset_institution_short_name: null,
    reason: 'API_FAILED',
    action_type: 'RETRY_API',
    detail: 'brapi timeout',
    resolved_at: null,
    resolved_by: null,
    resolution_note: null,
    created_at: '2026-05-25T00:00:00Z',
    previous_unit_price: null,
    previous_period_end: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

function wrap(children: React.ReactNode) {
  return <MemoryRouter>{children}</MemoryRouter>
}

interface PanelOverrides {
  pendencies: SnapshotPendencyOut[]
  onConfirm?: () => void
  assetById?: Map<string, AssetOut>
  pendingTotal?: number
  totalAssetsCount?: number
  resolvedAssets?: number
  periodEndDate?: string
}

function renderPanel(opts: PanelOverrides) {
  const open = opts.pendencies.filter(p => !p.resolved_at).length
  const pendingTotal = opts.pendingTotal ?? open
  const totalAssetsCount =
    opts.totalAssetsCount ?? Math.max(opts.pendencies.length, 1)
  const resolvedAssets =
    opts.resolvedAssets ?? (totalAssetsCount - open)
  return render(wrap(<PendencyPanel
    snapshotId="snap-1"
    pendencies={opts.pendencies}
    assetById={opts.assetById ?? new Map()}
    pendingTotal={pendingTotal}
    totalAssetsCount={totalAssetsCount}
    resolvedAssets={resolvedAssets}
    periodEndDate={opts.periodEndDate ?? '2026-05-31'}
    onResolved={() => {}}
    onConfirm={opts.onConfirm}
  />))
}

describe('PendencyPanel', () => {
  it('renders header with pending/total counts', () => {
    renderPanel({
      pendencies: [makePendency()],
      pendingTotal: 3, totalAssetsCount: 10, resolvedAssets: 7,
    })
    expect(screen.getByText(/Resolver pendências antes de fechar/)).toBeInTheDocument()
    expect(screen.getByText(/3 de 10 ativos/)).toBeInTheDocument()
    expect(screen.getByText(/7 de 10 resolvidos/)).toBeInTheDocument()
  })

  it('lists each open pendency with the asset ticker', () => {
    renderPanel({
      pendencies: [
        makePendency({ id: '1', asset_ticker: 'PETR4' }),
        makePendency({ id: '2', asset_ticker: 'AAPL' }),
      ],
    })
    expect(screen.getByText('PETR4')).toBeInTheDocument()
    expect(screen.getByText('AAPL')).toBeInTheDocument()
  })

  it('disables Confirm button while any pendency is open', () => {
    renderPanel({
      pendencies: [makePendency()],
      onConfirm: () => {},
      pendingTotal: 1, totalAssetsCount: 1, resolvedAssets: 0,
    })
    const btn = screen.getByRole('button', { name: /Confirmar/ })
    expect(btn).toBeDisabled()
  })

  it('enables Confirm button when no pendencies remain', () => {
    renderPanel({
      pendencies: [makePendency({ resolved_at: '2026-05-25T12:00:00Z' })],
      onConfirm: () => {},
      pendingTotal: 0, totalAssetsCount: 1, resolvedAssets: 1,
    })
    const btn = screen.getByRole('button', { name: /Confirmar/ })
    expect(btn).not.toBeDisabled()
  })

  it('shows Retry button for RETRY_API action', () => {
    renderPanel({ pendencies: [makePendency({ action_type: 'RETRY_API' })] })
    expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument()
  })

  it('shows Editar button for EDIT_PRICE action', () => {
    renderPanel({
      pendencies: [makePendency({ action_type: 'EDIT_PRICE', reason: 'MANUAL_SOURCE' })],
    })
    expect(screen.getByRole('button', { name: /Editar/ })).toBeInTheDocument()
  })

  it('shows the extract icon on every manual pendency (2026-09-05)', () => {
    // Antes o botão dependia de action_type=UPLOAD_FILE, que vinha da
    // heurística `_is_avenue_generic` (aposentada). Agora toda pendência
    // manual tem o atalho pro modal de extração de 1 ativo.
    renderPanel({
      pendencies: [makePendency({ action_type: 'EDIT_PRICE', reason: 'MANUAL_SOURCE' })],
    })
    expect(
      screen.getByRole('button', { name: /Extrair de screenshot/ }),
    ).toBeInTheDocument()
  })

  it('does not show the extract icon on API pendencies', () => {
    renderPanel({
      pendencies: [makePendency({ action_type: 'RETRY_API', reason: 'API_FAILED' })],
    })
    expect(
      screen.queryByRole('button', { name: /Extrair de screenshot/ }),
    ).not.toBeInTheDocument()
  })

  it('groups pendencies by financial institution with ungrouped last', () => {
    renderPanel({
      pendencies: [
        makePendency({ id: '1', asset_ticker: 'PETR4', asset_institution_short_name: 'XP' }),
        makePendency({ id: '2', asset_ticker: 'CASA', asset_institution_short_name: null }),
        makePendency({ id: '3', asset_ticker: 'AAPL', asset_institution_short_name: 'Avenue' }),
      ],
    })
    expect(screen.getByTestId('pendency-group-Avenue')).toBeInTheDocument()
    expect(screen.getByTestId('pendency-group-XP')).toBeInTheDocument()
    expect(screen.getByTestId('pendency-group-Sem instituição')).toBeInTheDocument()
  })

  it('shows Repetir button when previous_unit_price is present', () => {
    renderPanel({
      pendencies: [makePendency({
        action_type: 'EDIT_PRICE',
        reason: 'MANUAL_SOURCE',
        previous_unit_price: '250000.00',
        previous_period_end: '2026-04-30',
      })],
    })
    expect(screen.getByRole('button', { name: /Repetir/ })).toBeInTheDocument()
    expect(screen.getByText(/Abr\/26/)).toBeInTheDocument()
  })

  it('hides Repetir button when previous_unit_price is null', () => {
    renderPanel({
      pendencies: [makePendency({
        action_type: 'EDIT_PRICE',
        reason: 'MANUAL_SOURCE',
        previous_unit_price: null,
        previous_period_end: null,
      })],
    })
    expect(screen.queryByRole('button', { name: /Repetir/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Editar/ })).toBeInTheDocument()
  })

  it('institution with assets but no pendency still gets a group (Coinbase, upload area)', () => {
    const groups = groupPendenciesByFI(
      [makePendency({ asset_institution_short_name: 'XP' })],
      ['XP', 'Coinbase'],
    )
    const coinbase = groups.find(g => g.name === 'Coinbase')
    expect(coinbase).toBeDefined()
    expect(coinbase!.openItems).toHaveLength(0)
    // Grupos com pendência aberta continuam primeiro.
    expect(groups[0].name).toBe('XP')
    expect(groups.filter(g => g.name === 'XP')).toHaveLength(1)
  })
})


describe('PendencyPanel — etapas do fechamento (feedback 2026-12-01)', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listFinancialInstitutions').mockResolvedValue([
      { id: 'fi-xp', short_name: 'XP' }, { id: 'fi-cb', short_name: 'Coinbase' }, { id: 'fi-w', short_name: 'Wise' },
    ] as never)
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([
      { id: 'a1', institution_id: 'fi-w', purpose: 'income' },
    ] as never)
    vi.spyOn(api, 'listSnapshotExtractions').mockResolvedValue([
      { id: 'j1', attachment_id: 'x', institution_id: 'fi-cb', source_hint: 'BROKER_INCOME', status: 'CONFIRMED', created_at: '' },
    ] as never)
    vi.spyOn(api, 'listFiles').mockResolvedValue([])
    vi.spyOn(api, 'listIncomeChecks').mockResolvedValue([])
  })

  function renderWithFis() {
    return render(wrap(<PendencyPanel
      snapshotId="snap-1"
      pendencies={[makePendency({ asset_institution_short_name: 'XP', action_type: 'EDIT_PRICE', reason: 'MANUAL' as never })]}
      assetById={new Map()}
      pendingTotal={1} totalAssetsCount={5} resolvedAssets={4}
      periodEndDate="2026-11-30"
      onResolved={() => {}}
      snapshotFiNames={['XP', 'Coinbase', 'Wise']}
    />))
  }

  it('etapa 1: instituição pendente aberta, resolvida fechada e marcada ok', async () => {
    renderWithFis()
    expect(screen.getByTestId('closing-step-positions')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('group-status-XP')).toHaveTextContent('1 sem valor')
    expect(screen.getByTestId('group-status-Coinbase')).toHaveTextContent('valores ok')
    expect(screen.getByTestId('pendency-group-toggle-XP')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('pendency-group-toggle-Coinbase')).toHaveAttribute('aria-expanded', 'false')
  })

  it('etapa 2: status de proventos por instituição, lançadas por último', async () => {
    renderWithFis()
    fireEvent.click(screen.getByTestId('closing-step-income'))
    await waitFor(() => expect(screen.getByTestId('group-status-Coinbase')).toHaveTextContent('proventos lançados'))
    expect(screen.getByTestId('group-status-Wise')).toHaveTextContent('arquivo anexado')
    expect(screen.getByTestId('group-status-XP')).toHaveTextContent('sem arquivo de proventos')
    expect(screen.getByTestId('closing-step-income')).toHaveTextContent('1 de 3 instituições lançadas')
    const order = screen.getAllByTestId(/^pendency-group-(?!toggle)/).map(el => el.getAttribute('data-testid'))
    expect(order[order.length - 1]).toBe('pendency-group-Coinbase')
    expect(screen.queryByText('Posições do mês')).toBeNull()   // etapa 2 só mostra proventos
  })

  it('etapa 2: "Sem proventos este mês" marca o custodiante como concluído', async () => {
    const put = vi.spyOn(api, 'setIncomeCheck').mockResolvedValue({ institution_id: 'fi-xp', status: 'none', created_at: '' })
    renderWithFis()
    fireEvent.click(screen.getByTestId('closing-step-income'))
    await waitFor(() => expect(screen.getByTestId('group-status-XP')).toHaveTextContent('sem arquivo de proventos'))
    fireEvent.click(screen.getByTestId('no-income-XP'))
    await waitFor(() => expect(put).toHaveBeenCalledWith('snap-1', 'fi-xp'))
    await waitFor(() => expect(screen.getByTestId('group-status-XP')).toHaveTextContent('sem proventos no mês'))
    expect(screen.getByTestId('closing-step-income')).toHaveTextContent('2 de 3 instituições lançadas')
  })

})
