import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import BulkAttachmentManager from './BulkAttachmentManager'
import { api, type AttachmentOut, type FileOut } from '../lib/api'

// 2026-09-05 — regressão: anexo subido num bloco por FI sem clicar em
// "Extrair" sumia de todos os blocos após refresh, porque o filtro só
// aceitava anexos com extraction job. Agora o slot (FI + purpose) é
// persistido no upload e o filtro usa isso.

function att(over: Partial<AttachmentOut>): AttachmentOut {
  return {
    id: 'att-1', workspace_id: 'ws', source_type: 'snapshot', source_id: 'snap-1',
    kind: 'csv', filename: 'proventos-xp.xlsx', mime_type: 'text/csv', size_bytes: 100,
    uploaded_at: '2026-09-05T17:48:00Z', uploaded_by: null, is_active: true,
    ...over,
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(api, 'listSnapshotExtractions').mockResolvedValue([])
  vi.spyOn(api, 'filesInboxCount').mockResolvedValue({ count: 2 })
})

function mount(purpose: 'positions' | 'income', institutionId = 'fi-xp') {
  return render(
    <BulkAttachmentManager
      snapshotId="snap-1" pendencies={[]} onResolved={() => {}}
      institutionId={institutionId} purpose={purpose}
    />,
  )
}

describe('BulkAttachmentManager — slot persistido no anexo', () => {
  it('mostra anexo do slot mesmo sem extraction job (após refresh)', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([
      att({ institution_id: 'fi-xp', purpose: 'income' }),
    ])
    mount('income')
    await waitFor(() => expect(screen.getByTestId('attachment-row-att-1')).toBeInTheDocument())
    expect(screen.getByTestId('attachment-row-att-1')).toHaveTextContent('proventos-xp.xlsx')
  })

  it('não mostra anexo de outro purpose nem de outra FI', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([
      att({ id: 'att-inc', institution_id: 'fi-xp', purpose: 'income' }),
      att({ id: 'att-other-fi', institution_id: 'fi-btg', purpose: 'positions' }),
    ])
    mount('positions')
    await waitFor(() => expect(api.listSnapshotAttachments).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText(/Carregando/)).toBeNull())
    expect(screen.queryByTestId('attachment-row-att-inc')).toBeNull()
    expect(screen.queryByTestId('attachment-row-att-other-fi')).toBeNull()
  })

  it('anexo antigo sem slot ainda aparece via extraction job da FI', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([
      att({ id: 'att-legacy', institution_id: null, purpose: null }),
    ])
    vi.spyOn(api, 'listSnapshotExtractions').mockResolvedValue([{
      id: 'job-1', attachment_id: 'att-legacy', status: 'CONFIRMED',
      source_hint: 'BROKER_INCOME', institution_id: 'fi-xp', institution_short_name: 'XP',
      created_at: '2026-09-01T00:00:00Z',
    } as never])
    mount('income')
    await waitFor(() => expect(screen.getByTestId('attachment-row-att-legacy')).toBeInTheDocument())
  })

  it('upload envia o slot (FI + purpose) junto com o arquivo', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    const upload = vi.spyOn(api, 'uploadAttachment').mockResolvedValue(
      att({ id: 'att-new', institution_id: 'fi-xp', purpose: 'income' }),
    )
    const { container } = mount('income')
    await waitFor(() => expect(api.listSnapshotAttachments).toHaveBeenCalled())
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['a,b'], 'extrato.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(upload).toHaveBeenCalled())
    expect(upload).toHaveBeenCalledWith(
      'snapshot', 'snap-1', expect.any(File),
      { institution_id: 'fi-xp', purpose: 'income' },
    )
  })
})

describe('BulkAttachmentManager — escolher dos meus arquivos (spec 86)', () => {
  const inboxFile = (id: string, over: Partial<FileOut> = {}): FileOut => ({
    id, workspace_id: 'ws', filename: `${id}.png`, kind: 'pdf', mime_type: 'application/pdf',
    size_bytes: 10, uploaded_at: '2026-12-01T10:00:00', uploaded_by: null, doc_type: null,
    classification: null, classified_at: null, in_inbox: true, links: [], jobs: [], ...over,
  })

  it('vincula os arquivos marcados ao bloco do custodiante', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.spyOn(api, 'listFiles').mockResolvedValue([
      inboxFile('outro'),
      inboxFile('wise', { doc_type: 'BROKER_POSITION', classification: {
        doc_type: 'BROKER_POSITION', institution_id: 'fi-wise', account_id: null, credit_card_account_id: null,
        period_start: null, period_end: '2026-11-30', confidence: 0.9, summary: 'Saldo Wise',
      } }),
    ])
    const route = vi.spyOn(api, 'routeFile').mockResolvedValue({
      file: inboxFile('wise', { in_inbox: false }), job_id: null, job_status: null, next_route: null,
    })
    mount('positions', 'fi-wise')
    const pick = await screen.findByTestId('bulk-pick-from-files')
    await waitFor(() => expect(pick).toHaveTextContent('Dos meus arquivos (2)'))
    fireEvent.click(pick)
    const dialog = await screen.findByRole('dialog', { name: 'Escolher arquivos de posições' })
    const rows = await within(dialog).findAllByTestId('file-picker-row')
    expect(rows[0]).toHaveTextContent('wise.png')  // o provável vem primeiro
    expect(api.listFiles).toHaveBeenCalledWith(expect.objectContaining({ inbox: true }))
    fireEvent.click(within(dialog).getByLabelText('wise.png'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Usar 1 arquivo' }))
    await waitFor(() => expect(route).toHaveBeenCalledWith(
      'wise', { type: 'snapshot', id: 'snap-1', institution_id: 'fi-wise', purpose: 'positions' }, 'BROKER_POSITION',
    ))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('o seletor fecha no ESC', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.spyOn(api, 'listFiles').mockResolvedValue([])
    mount('income')
    fireEvent.click(await screen.findByTestId('bulk-pick-from-files'))
    expect(await screen.findByRole('dialog', { name: 'Escolher arquivos de proventos' })).toBeInTheDocument()
    expect(await screen.findByTestId('file-picker-empty')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

