/* Alocação alvo — só ARCA desde 2026-11-29 (spec 85). */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import TargetAllocation from './TargetAllocation'
import {
  api,
  type TargetAllocationOut,
  type UserOut,
} from '../../lib/api'

const me: UserOut = {
  id: 'u1', email: 'd@x.com', name: 'Dani', role: 'admin',
  workspace_id: 'ws1', workspace_name: 'Família', is_active: true,
  created_at: '2026-01-01T00:00:00Z',
}

const emptyTargets: TargetAllocationOut = {
  workspace_id: 'ws1',
  CLASS: { dimension: 'CLASS', entries: [], total: '0', is_valid: false },
  COUNTRY: { dimension: 'COUNTRY', entries: [], total: '0', is_valid: false },
  ARCA: { dimension: 'ARCA', entries: [], total: '0', is_valid: false },
  ARCA_SUB: { dimension: 'ARCA_SUB', entries: [], total: '0', is_valid: false },
}

const populatedTargets: TargetAllocationOut = {
  workspace_id: 'ws1',
  CLASS: {
    dimension: 'CLASS',
    entries: [
      { key: 'REIT', target_pct: '0.4' },
      { key: 'STOCK', target_pct: '0.6' },
    ],
    total: '1',
    is_valid: true,
  },
  COUNTRY: {
    dimension: 'COUNTRY',
    entries: [
      { key: 'BR', target_pct: '0.7' },
      { key: 'US', target_pct: '0.3' },
    ],
    total: '1',
    is_valid: true,
  },
  ARCA: { dimension: 'ARCA', entries: [], total: '0', is_valid: false },
  ARCA_SUB: { dimension: 'ARCA_SUB', entries: [], total: '0', is_valid: false },
}

function renderPage() {
  return render(
    <MemoryRouter>
      <TargetAllocation />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('TargetAllocation page', () => {
  it('shows only the ARCA editor, without class/country tabs', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(me)
    vi.spyOn(api, 'getTargetAllocation').mockResolvedValue(populatedTargets)
    renderPage()
    expect(await screen.findByTestId('arca-editor')).toBeInTheDocument()
    expect(screen.queryByText('Por classe')).toBeNull()
    expect(screen.queryByText('Por país')).toBeNull()
  })

  it('loads ARCA targets into the editor', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(me)
    vi.spyOn(api, 'getTargetAllocation').mockResolvedValue({
      ...emptyTargets,
      ARCA: {
        dimension: 'ARCA', total: '1', is_valid: true,
        entries: [{ key: 'CASH', target_pct: '0.4', min_pct: '0.1', max_pct: '0.4' }],
      },
    })
    renderPage()
    const input = await screen.findByLabelText('meta CASH') as HTMLInputElement
    expect(input.value).toBe('40')
  })

  it('shows an error when loading fails', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(me)
    vi.spyOn(api, 'getTargetAllocation').mockRejectedValue(new Error('boom'))
    renderPage()
    expect(await screen.findByTestId('ta-error')).toHaveTextContent('boom')
  })
})
