import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

import FilePreviewModal from './FilePreviewModal'
import { api } from '../lib/api'

describe('FilePreviewModal — planilha', () => {
  it('xlsx vira tabela com abas (o browser não abre xlsx)', async () => {
    vi.spyOn(api, 'fileTable').mockResolvedValue({
      sheets: [
        { name: 'Extrato', rows: [['Data', 'Valor'], ['30/11/2026', '1500,50']] },
        { name: 'Resumo', rows: [['Saldo', '508528']] },
      ],
      truncated: false, text: null,
    })
    render(<FilePreviewModal file={{ id: 'f1', filename: 'Extrato_do_Participante.xlsx', kind: 'other',
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }} onClose={() => {}} />)
    const table = await screen.findByTestId('preview-table')
    expect(within(table).getByText('1500,50')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Resumo' }))
    expect(within(screen.getByTestId('preview-table')).getByText('508528')).toBeInTheDocument()
    expect(screen.queryByText('Abrir arquivo')).toBeNull()
  })
})
