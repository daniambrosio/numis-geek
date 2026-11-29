/* Spec 86 — ⌘V fora de qualquer área de upload vai pra caixa de entrada. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import GlobalPasteToInbox from './GlobalPasteToInbox'
import { api, type FileOut, type UserOut } from '../lib/api'

const user: UserOut = {
  id: 'u1', email: 'd@x.com', name: 'Dani', role: 'admin',
  workspace_id: 'ws1', workspace_name: 'Família', is_active: true,
  created_at: '2026-01-01T00:00:00Z',
}

function fileOut(partial: Partial<FileOut> = {}): FileOut {
  return {
    id: 'f1', workspace_id: 'ws1', filename: 'print.png', kind: 'image', mime_type: 'image/png',
    size_bytes: 3, uploaded_at: '2026-11-29T10:00:00', uploaded_by: 'u1', doc_type: null,
    classification: null, classified_at: null, in_inbox: true, links: [], jobs: [],
    ...partial,
  }
}

const png = () => new File(['png'], 'image.png', { type: 'image/png' })

function renderIt(u: UserOut = user) {
  return render(<MemoryRouter><GlobalPasteToInbox user={u} /></MemoryRouter>)
}

describe('GlobalPasteToInbox (spec 86)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(api, 'uploadFile').mockResolvedValue(fileOut())
    vi.spyOn(api, 'classifyFile').mockResolvedValue(fileOut())
  })
  afterEach(() => vi.restoreAllMocks())

  it('sobe o print pra caixa de entrada, renomeado, e avisa', async () => {
    renderIt()
    fireEvent.paste(document.body, { clipboardData: { files: [png()] } })
    expect(await screen.findByText('1 arquivo na caixa de entrada')).toBeInTheDocument()
    const sent = vi.mocked(api.uploadFile).mock.calls[0]
    expect(sent[0].name).toMatch(/^print-\d{14}\.png$/)
    expect(sent[1]).toEqual({ workspace_id: undefined })
    expect(screen.getByRole('link', { name: 'Ver' })).toHaveAttribute('href', '/files')
    await waitFor(() => expect(api.classifyFile).toHaveBeenCalledWith('f1'))
  })

  it('não age quando uma área de upload já consumiu o paste', () => {
    renderIt()
    const consume = (e: Event) => e.preventDefault()
    document.addEventListener('paste', consume)
    fireEvent.paste(document.body, { clipboardData: { files: [png()] } })
    document.removeEventListener('paste', consume)
    expect(api.uploadFile).not.toHaveBeenCalled()
  })

  it('não age com o foco num campo de texto', () => {
    render(<MemoryRouter><input data-testid="txt" /><GlobalPasteToInbox user={user} /></MemoryRouter>)
    fireEvent.paste(screen.getByTestId('txt'), { clipboardData: { files: [png()] } })
    expect(api.uploadFile).not.toHaveBeenCalled()
  })

  it('não age quando o clipboard só tem texto', () => {
    renderIt()
    fireEvent.paste(document.body, { clipboardData: { files: [], items: [] } })
    expect(api.uploadFile).not.toHaveBeenCalled()
  })

  it('mostra o erro do upload', async () => {
    vi.mocked(api.uploadFile).mockRejectedValue(new Error('MIME type not allowed'))
    renderIt()
    fireEvent.paste(document.body, { clipboardData: { files: [png()] } })
    expect(await screen.findByText(/MIME type not allowed/)).toBeInTheDocument()
  })

  it('sysadmin sem workspace é orientado a usar a tela de Arquivos', async () => {
    renderIt({ ...user, role: 'sysadmin', workspace_id: null })
    fireEvent.paste(document.body, { clipboardData: { files: [png()] } })
    expect(await screen.findByText(/escolhendo o workspace/)).toBeInTheDocument()
    expect(api.uploadFile).not.toHaveBeenCalled()
  })
})
