import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import BulkAttachmentManager from './BulkAttachmentManager'
import { api, type AttachmentOut, type FileOut } from '../lib/api'
import { resetInboxFilesCache } from '../lib/filesInbox'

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
  resetInboxFilesCache()
  vi.spyOn(api, 'listSnapshotExtractions').mockResolvedValue([])
  vi.spyOn(api, 'listFiles').mockResolvedValue([])
})

function inboxFile(over: Partial<FileOut>): FileOut {
  return {
    id: 'f-wise', workspace_id: 'ws', filename: 'Screenshot wise.png', kind: 'image', mime_type: 'image/png',
    size_bytes: 1000, uploaded_at: '2026-12-01T01:09:00', uploaded_by: null, doc_type: 'BROKER_POSITION',
    classification: {
      doc_type: 'BROKER_POSITION', institution_id: 'fi-wise', account_id: null, credit_card_account_id: null,
      period_start: null, period_end: null, confidence: 0.8, summary: 'Print do app Wise: saldo',
    },
    classified_at: null, in_inbox: true, links: [], jobs: [],
    ...over,
  }
}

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


describe('BulkAttachmentManager — escolher da caixa de entrada (feedback 2026-12-01)', () => {
  it('sugere o arquivo do custodiante e "Usar aqui" vincula ao bloco', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.mocked(api.listFiles).mockResolvedValue([
      inboxFile({}),
      inboxFile({ id: 'f-xp', filename: 'xp.pdf', classification: { ...inboxFile({}).classification!, institution_id: 'fi-xp' } }),
    ])
    const route = vi.spyOn(api, 'routeFile').mockResolvedValue({} as never)
    mount('positions', 'fi-wise')
    const box = await screen.findByTestId('bulk-inbox-suggested')
    expect(within(box).getByText('Screenshot wise.png')).toBeInTheDocument()
    expect(within(box).queryByText('xp.pdf')).toBeNull()   // outro custodiante não é sugerido
    fireEvent.click(within(box).getByRole('button', { name: /Usar aqui/ }))
    await waitFor(() => expect(route).toHaveBeenCalledWith(
      'f-wise', { type: 'snapshot', id: 'snap-1', institution_id: 'fi-wise', purpose: 'positions' }, 'BROKER_POSITION',
    ))
  })

  it('seletor lista toda a caixa de entrada, filtra pelo nome e fecha no ESC', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.mocked(api.listFiles).mockResolvedValue([
      inboxFile({}),
      inboxFile({ id: 'f-other', filename: 'nota.pdf', doc_type: null, classification: null }),
    ])
    const route = vi.spyOn(api, 'routeFile').mockResolvedValue({} as never)
    mount('income', 'fi-xp')
    fireEvent.click(await screen.findByRole('button', { name: /Caixa de entrada \(2\)/ }))
    const dialog = screen.getByRole('dialog', { name: 'Escolher da caixa de entrada' })
    fireEvent.change(within(dialog).getByLabelText('Buscar na caixa de entrada'), { target: { value: 'nota' } })
    expect(within(dialog).queryByText('Screenshot wise.png')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: /Usar aqui/ }))
    await waitFor(() => expect(route).toHaveBeenCalledWith(
      'f-other', { type: 'snapshot', id: 'snap-1', institution_id: 'fi-xp', purpose: 'income' }, 'BROKER_INCOME',
    ))
    fireEvent.click(screen.getByRole('button', { name: /Caixa de entrada/ }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Escolher da caixa de entrada' })).toBeNull()
  })
})


describe('BulkAttachmentManager — sugestão respeita o bloco e tem preview', () => {
  it('extrato de proventos não é sugerido em Posições; clicar no arquivo abre o preview', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.mocked(api.listFiles).mockResolvedValue([
      inboxFile({ id: 'f-pos', filename: 'posicoes.png' }),
      inboxFile({ id: 'f-inc', filename: 'proventos.png', doc_type: 'BROKER_INCOME',
        classification: { ...inboxFile({}).classification!, doc_type: 'BROKER_INCOME' } }),
    ])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Blob(['x'], { type: 'image/png' }))))
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
    mount('positions', 'fi-wise')
    const box = await screen.findByTestId('bulk-inbox-suggested')
    expect(within(box).getByText('posicoes.png')).toBeInTheDocument()
    expect(within(box).queryByText('proventos.png')).toBeNull()
    fireEvent.click(within(box).getByText('posicoes.png'))
    const dialog = await screen.findByRole('dialog', { name: 'Pré-visualização' })
    expect(within(dialog).getByRole('button', { name: /Usar aqui/ })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Pré-visualização' })).toBeNull())
    vi.unstubAllGlobals()
  })
})


describe('BulkAttachmentManager — extrato bancário não é sugerido no fechamento', () => {
  it('extrato de conta da mesma instituição fica fora do "parece ser daqui" e mostra o tipo no seletor', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.mocked(api.listFiles).mockResolvedValue([
      inboxFile({ id: 'f-pos', filename: 'posicoes.png' }),
      inboxFile({ id: 'f-bank', filename: 'extrato-conta.xls', kind: 'csv', doc_type: 'BANK_STATEMENT',
        classification: { ...inboxFile({}).classification!, doc_type: 'BANK_STATEMENT' } }),
    ])
    mount('positions', 'fi-wise')
    const box = await screen.findByTestId('bulk-inbox-suggested')
    expect(within(box).queryByText('extrato-conta.xls')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Caixa de entrada \(2\)/ }))
    const dialog = screen.getByRole('dialog', { name: 'Escolher da caixa de entrada' })
    expect(within(dialog).getByTestId('inbox-file-type-f-bank')).toHaveTextContent('Extrato bancário')
  })
})

describe('BulkAttachmentManager — tirar do bloco não apaga o arquivo', () => {
  it('desfaz só o vínculo deste bloco (o arquivo volta pra caixa de entrada)', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([
      att({ id: 'att-n', institution_id: 'fi-xp', purpose: 'positions', link_id: 'lnk-1' }),
    ])
    const unlink = vi.spyOn(api, 'unlinkFile').mockResolvedValue({} as never)
    const del = vi.spyOn(api, 'deleteAttachment').mockResolvedValue(undefined)
    mount('positions')
    await screen.findByTestId('attachment-row-att-n')
    fireEvent.click(screen.getByTitle(/Tirar deste fechamento/))
    await waitFor(() => expect(unlink).toHaveBeenCalledWith('att-n', 'lnk-1'))
    expect(del).not.toHaveBeenCalled()
  })
})


describe('BulkAttachmentManager — Proventos em 1 clique (decisão 2026-12-01)', () => {
  it('"Usar aqui" no bloco de Proventos já extrai e abre a revisão', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.mocked(api.listFiles).mockResolvedValue([
      inboxFile({ id: 'f-inc', filename: 'proventos-xp.pdf', doc_type: 'BROKER_INCOME',
        classification: { ...inboxFile({}).classification!, doc_type: 'BROKER_INCOME', institution_id: 'fi-xp' } }),
    ])
    vi.spyOn(api, 'routeFile').mockResolvedValue({} as never)
    const extract = vi.spyOn(api, 'createBulkIncomeForFI').mockResolvedValue({
      id: 'job-1', status: 'FAILED', extracted_json: null, error_message: 'sem eventos',
    } as never)
    mount('income')
    const box = await screen.findByTestId('bulk-inbox-suggested')
    fireEvent.click(within(box).getByRole('button', { name: /Usar aqui/ }))
    await waitFor(() => expect(extract).toHaveBeenCalledWith('snap-1', 'fi-xp', 'f-inc'))
  })

  it('subir arquivo no bloco de Proventos já extrai', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    vi.spyOn(api, 'uploadAttachment').mockResolvedValue(
      att({ id: 'att-new', institution_id: 'fi-xp', purpose: 'income' }),
    )
    const extract = vi.spyOn(api, 'createBulkIncomeForFI').mockResolvedValue({
      id: 'job-1', status: 'FAILED', extracted_json: null, error_message: 'x',
    } as never)
    const { container } = mount('income')
    await waitFor(() => expect(api.listSnapshotAttachments).toHaveBeenCalled())
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['a,b'], 'extrato.csv', { type: 'text/csv' })] } })
    await waitFor(() => expect(extract).toHaveBeenCalledWith('snap-1', 'fi-xp', 'att-new'))
  })

  it('em Posições subir não extrai sozinho', async () => {
    vi.spyOn(api, 'listSnapshotAttachments').mockResolvedValue([])
    const upload = vi.spyOn(api, 'uploadAttachment').mockResolvedValue(
      att({ id: 'att-new', institution_id: 'fi-xp', purpose: 'positions' }),
    )
    const extract = vi.spyOn(api, 'createBulkExtractForFI')
    const { container } = mount('positions')
    await waitFor(() => expect(api.listSnapshotAttachments).toHaveBeenCalled())
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['a,b'], 'extrato.csv', { type: 'text/csv' })] } })
    await waitFor(() => expect(upload).toHaveBeenCalled())
    expect(extract).not.toHaveBeenCalled()
  })
})
