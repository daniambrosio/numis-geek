/* Spec 86 — /files: caixa de entrada, sugestão de destino, escolher destino,
 * apagar com dependentes, upload em lote. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

import Files from './Files'
import {
  api, ApiError,
  type AccountOut, type CreditCardOut, type FileOut, type FinancialInstitutionOut, type SnapshotOut,
  type UserOut,
} from '../lib/api'
import { periodRange, suggestTarget } from '../lib/filesInbox'

const me: UserOut = {
  id: 'u1', email: 'd@x.com', name: 'Dani', role: 'admin',
  workspace_id: 'ws1', workspace_name: 'Família', is_active: true,
  created_at: '2026-01-01T00:00:00Z',
}

const account = {
  id: 'acc1', workspace_id: 'ws1', financial_institution_id: 'fi1', financial_institution_name: 'Itaú',
  name: 'Itaú CC', account_type: 'checking', currency: 'BRL', is_active: true,
} as unknown as AccountOut
const card = {
  id: 'card1', workspace_id: 'ws1', financial_institution_id: 'fi1', financial_institution_name: 'Itaú',
  name: 'Itaú Visa', is_active: true,
} as unknown as CreditCardOut
const snapOpen = { id: 'snap-oct', workspace_id: 'ws1', period_end_date: '2026-10-31', status: 'IN_REVIEW' } as unknown as SnapshotOut
const snapClosed = { id: 'snap-sep', workspace_id: 'ws1', period_end_date: '2026-09-30', status: 'CLOSED' } as unknown as SnapshotOut
const xp = { id: 'fi-xp', long_name: 'XP Investimentos', short_name: 'XP' } as unknown as FinancialInstitutionOut

function fileOut(partial: Partial<FileOut> = {}): FileOut {
  return {
    id: 'f1', workspace_id: 'ws1', filename: 'extrato-out.pdf', kind: 'pdf', mime_type: 'application/pdf',
    size_bytes: 2048, uploaded_at: '2026-11-29T10:00:00', uploaded_by: 'u1', doc_type: 'BANK_STATEMENT',
    classification: {
      doc_type: 'BANK_STATEMENT', institution_id: 'fi1', account_id: 'acc1', credit_card_account_id: null,
      period_start: '2026-10-01', period_end: '2026-10-31', confidence: 0.92, summary: 'Extrato Itaú outubro',
    },
    classified_at: '2026-11-29T10:00:05', in_inbox: true, links: [], jobs: [],
    ...partial,
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/files']}>
      <Routes>
        <Route path="/files" element={<Files />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Files page (spec 86)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(api, 'me').mockResolvedValue(me)
    vi.spyOn(api, 'listFiles').mockResolvedValue([fileOut()])
    vi.spyOn(api, 'filesInboxCount').mockResolvedValue({ count: 1 })
    vi.spyOn(api, 'listAccounts').mockResolvedValue([account])
    vi.spyOn(api, 'listCreditCards').mockResolvedValue([card])
    vi.spyOn(api, 'listSnapshots').mockResolvedValue([snapOpen, snapClosed])
    vi.spyOn(api, 'listFinancialInstitutions').mockResolvedValue([xp])
    vi.spyOn(api, 'listInvoices').mockResolvedValue([])
  })

  it('mostra a sugestão e confirma o destino (extrato → import da conta)', async () => {
    vi.spyOn(api, 'routeFile').mockResolvedValue({
      file: fileOut({ in_inbox: false }), job_id: 'job1', job_status: 'EXTRACTED', next_route: '/accounts/acc1',
    })
    renderPage()
    const row = await screen.findByTestId('file-row')
    expect(await within(row).findByText('Extrato bancário → Itaú CC')).toBeInTheDocument()
    expect(within(row).getByText('92%')).toBeInTheDocument()
    await userEvent.click(within(row).getByRole('button', { name: /Confirmar/ }))
    expect(api.routeFile).toHaveBeenCalledWith('f1', { type: 'account', id: 'acc1' }, 'BANK_STATEMENT')
    const notice = await screen.findByTestId('files-notice')
    expect(within(notice).getByRole('link', { name: 'Revisar' })).toHaveAttribute('href', '/accounts/acc1')
  })

  it('escolher destino: modal pré-preenchido, fecha no ESC', async () => {
    renderPage()
    const row = await screen.findByTestId('file-row')
    await userEvent.click(within(row).getByRole('button', { name: 'Escolher destino' }))
    const dialog = screen.getByRole('dialog', { name: 'Escolher destino' })
    expect(within(dialog).getByLabelText('Conta')).toHaveValue('acc1')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Escolher destino' })).not.toBeInTheDocument()
  })

  it('escolher destino: fechamento + custodiante + proventos', async () => {
    vi.spyOn(api, 'routeFile').mockResolvedValue({
      file: fileOut({ in_inbox: false }), job_id: null, job_status: null, next_route: '/snapshots/2026-10',
    })
    vi.mocked(api.listFiles).mockResolvedValue([fileOut({ doc_type: null, classification: null })])
    renderPage()
    const row = await screen.findByTestId('file-row')
    await userEvent.click(within(row).getByRole('button', { name: 'Escolher destino' }))
    const dialog = screen.getByRole('dialog', { name: 'Escolher destino' })
    await userEvent.click(within(dialog).getByLabelText(/Fechamento \(bloco do custodiante\)/))
    expect(within(dialog).getByLabelText('Fechamento')).toHaveValue('snap-oct')  // o aberto, não o fechado
    await userEvent.selectOptions(within(dialog).getByLabelText('Custodiante'), 'fi-xp')
    await userEvent.selectOptions(within(dialog).getByLabelText('Bloco'), 'income')
    await userEvent.selectOptions(within(dialog).getByLabelText('Tipo do documento'), 'BROKER_INCOME')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirmar' }))
    expect(api.routeFile).toHaveBeenCalledWith(
      'f1', { type: 'snapshot', id: 'snap-oct', institution_id: 'fi-xp', purpose: 'income' }, 'BROKER_INCOME',
    )
  })

  it('sugerir destino sem resultado explica o que fazer', async () => {
    const base = fileOut().classification!
    const other = fileOut({
      doc_type: 'OTHER',
      classification: { ...base, doc_type: 'OTHER', account_id: null, institution_id: 'fi-xp', summary: 'Print do app: saldo' },
    })
    vi.mocked(api.listFiles).mockResolvedValue([fileOut({ doc_type: null, classification: null })])
    vi.spyOn(api, 'classifyFile').mockResolvedValue(other)
    renderPage()
    const row = await screen.findByTestId('file-row')
    vi.mocked(api.listFiles).mockResolvedValue([other])
    await userEvent.click(within(row).getByRole('button', { name: /Sugerir destino/ }))
    expect(await screen.findByTestId('files-notice')).toHaveTextContent(/não achei um destino automático/)
    expect(await screen.findByTestId('file-no-suggestion')).toHaveTextContent(/Sem destino automático · Print do app: saldo/)
    await userEvent.click(within(screen.getByTestId('file-row')).getByRole('button', { name: 'Escolher destino' }))
    const dialog = screen.getByRole('dialog', { name: 'Escolher destino' })
    expect(within(dialog).getByLabelText(/Fechamento \(bloco do custodiante\)/)).toBeChecked()
  })

  it('escolher destino: fechamento + custodiante + ativo do fechamento', async () => {
    vi.spyOn(api, 'routeFile').mockResolvedValue({
      file: fileOut({ in_inbox: false }), job_id: null, job_status: null, next_route: '/snapshots/2026-10',
    })
    const link = vi.spyOn(api, 'linkFile').mockResolvedValue(fileOut({ in_inbox: false }))
    vi.spyOn(api, 'listSnapshotItems').mockResolvedValue([
      { id: 'item-wise', asset_id: 'a-wise' }, { id: 'item-btg', asset_id: 'a-btg' },
    ] as never)
    vi.spyOn(api, 'listAssets').mockResolvedValue([
      { id: 'a-wise', name: 'Saldo em Conta XP', ticker: null, financial_institution_id: 'fi-xp' },
      { id: 'a-btg', name: 'CDB BTG', ticker: null, financial_institution_id: 'fi-btg' },
    ] as never)
    vi.mocked(api.listFiles).mockResolvedValue([fileOut({ doc_type: null, classification: null })])
    renderPage()
    const row = await screen.findByTestId('file-row')
    await userEvent.click(within(row).getByRole('button', { name: 'Escolher destino' }))
    const dialog = screen.getByRole('dialog', { name: 'Escolher destino' })
    await userEvent.click(within(dialog).getByLabelText(/Fechamento \(bloco do custodiante\)/))
    await userEvent.selectOptions(within(dialog).getByLabelText('Custodiante'), 'fi-xp')
    const item = await within(dialog).findByLabelText('Ativo no fechamento')
    expect(item).toHaveValue('item-wise')                 // único ativo da XP já vem marcado
    expect(within(item).queryByText('CDB BTG')).toBeNull() // de outro custodiante não aparece
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirmar' }))
    await waitFor(() => expect(link).toHaveBeenCalledWith('f1', { type: 'snapshot_item', id: 'item-wise' }))
    expect(api.routeFile).toHaveBeenCalledWith(
      'f1', { type: 'snapshot', id: 'snap-oct', institution_id: 'fi-xp', purpose: 'positions' }, null,
    )
  })

  it('trocar de aba: resposta antiga não sobrescreve a nova (um clique basta)', async () => {
    let resolveAll: (v: FileOut[]) => void = () => {}
    vi.mocked(api.listFiles).mockImplementation(params =>
      params?.inbox
        ? Promise.resolve([fileOut({ id: 'in1', filename: 'sem-destino.png' })])
        : new Promise<FileOut[]>(r => { resolveAll = r }))
    renderPage()
    await screen.findByText('sem-destino.png')
    await userEvent.click(screen.getByRole('tab', { name: 'Todos' }))
    expect(screen.queryByText('sem-destino.png')).toBeNull()        // lista antiga sai na hora
    await userEvent.click(screen.getByRole('tab', { name: /Caixa de entrada/ }))
    await screen.findByText('sem-destino.png')
    resolveAll([fileOut({ id: 'old', filename: 'vinculado.png', in_inbox: false })])  // chega atrasada
    await new Promise(r => setTimeout(r, 0))
    expect(screen.queryByText('vinculado.png')).toBeNull()
    expect(screen.getByText('sem-destino.png')).toBeInTheDocument()
  })

  it('mostra quando outro arquivo da mesma instituição já tem destino', async () => {
    vi.mocked(api.listFiles).mockResolvedValue([fileOut({ related_note: 'Outro arquivo desta instituição já está em Fechamento nov/26 · Wise' })])
    renderPage()
    expect(await screen.findByTestId('file-related-note')).toHaveTextContent(/Fechamento nov\/26 · Wise\. Este é outro arquivo/)
  })

  it('paginação: carrega 50 e "Carregar mais" busca o resto', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => fileOut({ id: `p${i}`, filename: `p${i}.pdf` }))
    vi.mocked(api.listFiles).mockImplementation(params =>
      Promise.resolve(params?.offset ? [fileOut({ id: 'p50', filename: 'p50.pdf' })] : page1))
    renderPage()
    // 50 linhas renderizam devagar com a suíte inteira rodando em paralelo.
    await screen.findByText('p0.pdf', {}, { timeout: 5000 })
    expect(api.listFiles).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, inbox: true }))
    await userEvent.click(await screen.findByRole('button', { name: /Carregar mais/ }, { timeout: 5000 }))
    expect(await screen.findByText('p50.pdf', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(api.listFiles).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, offset: 50 }))
    expect(screen.queryByRole('button', { name: /Carregar mais/ })).toBeNull()
  }, 20_000)

  it('filtro "Enviados em" vai para a busca', async () => {
    renderPage()
    await screen.findByTestId('file-row')
    await userEvent.selectOptions(screen.getByLabelText('Enviados em'), 'prev_month')
    await waitFor(() => expect(api.listFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({ uploaded_from: expect.any(String), uploaded_to: expect.any(String) })))
  })

  it('sysadmin com um workspace só não vê o seletor de workspace', async () => {
    vi.mocked(api.me).mockResolvedValue({ ...me, role: 'sysadmin' })
    vi.spyOn(api, 'listWorkspaces').mockResolvedValue([{ id: 'ws1', name: 'Família' }] as never)
    renderPage()
    await screen.findByTestId('file-row')
    await waitFor(() => expect(api.listWorkspaces).toHaveBeenCalled())
    expect(screen.queryByLabelText('Workspace')).toBeNull()
  })

  it('apagar bloqueado mostra o que depende do arquivo', async () => {
    vi.spyOn(api, 'deleteFile').mockRejectedValue(new ApiError('Esse arquivo gerou dados', 409, {
      message: 'Esse arquivo gerou dados no sistema e não pode ser apagado.',
      dependents: [{ kind: 'extraction_job', id: 'j1', label: 'Importado: 12 movimentações', status: 'CONFIRMED' }],
    }))
    renderPage()
    const row = await screen.findByTestId('file-row')
    await userEvent.click(within(row).getByRole('button', { name: 'Apagar' }))
    const dialog = screen.getByRole('dialog', { name: 'Apagar arquivo' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apagar' }))
    expect(await within(dialog).findByText('Importado: 12 movimentações')).toBeInTheDocument()
    expect(within(dialog).getByText(/não pode ser apagado/)).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Apagar arquivo' })).not.toBeInTheDocument()
  })

  it('sobe vários arquivos pra caixa de entrada', async () => {
    const upload = vi.spyOn(api, 'uploadFile').mockResolvedValue(fileOut({ id: 'new', classification: null }))
    vi.spyOn(api, 'classifyFile').mockResolvedValue(fileOut({ id: 'new' }))
    renderPage()
    await screen.findByTestId('file-row')
    await userEvent.upload(screen.getByTestId('files-input'), [
      new File(['a'], 'a.pdf', { type: 'application/pdf' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ])
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(api.classifyFile).toHaveBeenCalledTimes(2))
  })

  it('aba Todos mostra os vínculos com link pro destino', async () => {
    vi.mocked(api.listFiles).mockImplementation(async params => params?.inbox ? [] : [fileOut({
      in_inbox: false,
      links: [{
        id: 'l1', target_type: 'account', target_id: 'acc1', institution_id: null, purpose: null,
        label: 'Itaú CC', route: '/accounts/acc1', created_at: '2026-11-29T10:00:00',
      }],
    })])
    renderPage()
    expect(await screen.findByTestId('files-empty')).toHaveTextContent('Caixa de entrada vazia')
    await userEvent.click(screen.getByRole('tab', { name: 'Todos' }))
    const links = await screen.findByTestId('file-links')
    expect(within(links).getByRole('link', { name: 'Itaú CC' })).toHaveAttribute('href', '/accounts/acc1')
  })
})

describe('suggestTarget (spec 86)', () => {
  const ctx = { accounts: [account], cards: [card], snapshots: [snapOpen, snapClosed], institutions: [xp] }

  it('proventos vão pro fechamento do mês do período, no bloco do custodiante', () => {
    const s = suggestTarget(fileOut({
      doc_type: 'BROKER_INCOME',
      classification: {
        doc_type: 'BROKER_INCOME', institution_id: 'fi-xp', account_id: null, credit_card_account_id: null,
        period_start: '2026-09-01', period_end: '2026-09-30', confidence: 0.8, summary: '',
      },
    }), ctx)
    expect(s?.target).toEqual({ type: 'snapshot', id: 'snap-sep', institution_id: 'fi-xp', purpose: 'income' })
    expect(s?.label).toBe('Extrato de proventos → Fechamento set/26 · XP')
  })

  it('fatura vai pro cartão; sem cadastro correspondente não sugere', () => {
    const base = fileOut().classification!
    expect(suggestTarget(fileOut({
      doc_type: 'CARD_INVOICE',
      classification: { ...base, doc_type: 'CARD_INVOICE', account_id: null, credit_card_account_id: 'card1' },
    }), ctx)?.target).toEqual({ type: 'credit_card_account', id: 'card1' })
    expect(suggestTarget(fileOut({
      doc_type: 'CARD_INVOICE',
      classification: { ...base, doc_type: 'CARD_INVOICE', account_id: null, credit_card_account_id: 'nope' },
    }), ctx)).toBeNull()
  })

  it('tipo escolhido pelo user vence a classificação', () => {
    expect(suggestTarget(fileOut({ doc_type: 'RECEIPT' }), ctx)).toBeNull()
  })
})


describe('periodRange', () => {
  const now = new Date(2026, 11, 1, 10)  // 01/12/2026
  it('intervalos de envio', () => {
    expect(periodRange('', now)).toEqual({})
    expect(periodRange('today', now)).toEqual({ uploaded_from: '2026-12-01' })
    expect(periodRange('7d', now)).toEqual({ uploaded_from: '2026-11-25' })
    expect(periodRange('month', now)).toEqual({ uploaded_from: '2026-12-01' })
    expect(periodRange('prev_month', now)).toEqual({ uploaded_from: '2026-11-01', uploaded_to: '2026-11-30' })
  })
})
