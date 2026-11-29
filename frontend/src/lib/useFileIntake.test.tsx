/* Spec 86 — mecanismo único de entrada: arrastar, clicar, hover + ⌘V. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { useFileIntake } from './useFileIntake'
import { ImportButton } from '../components/BankImport'

function Harness({ onFiles, multiple = true }: { onFiles: (f: File[]) => void; multiple?: boolean }) {
  const { zoneRef, inputRef, inputAttrs, dropProps, open, dragging } = useFileIntake({ onFiles, multiple })
  return (
    <div>
      <div ref={zoneRef} {...dropProps} onClick={open} data-testid="zone" data-dragging={dragging}>
        zona
      </div>
      <div data-testid="outside">fora</div>
      <input ref={inputRef} {...inputAttrs} data-testid="input" />
    </div>
  )
}

const png = (name = 'image.png') => new File(['png'], name, { type: 'image/png' })

/** jsdom não tem layout: simula "o cursor está sobre `el`". */
function hover(el: Element) {
  document.elementFromPoint = vi.fn(() => el) as typeof document.elementFromPoint
  fireEvent.mouseMove(document, { clientX: 10, clientY: 10 })
}

describe('useFileIntake (spec 86)', () => {
  const original = document.elementFromPoint
  beforeEach(() => { vi.useRealTimers() })
  afterEach(() => { document.elementFromPoint = original })

  it('⌘V com o cursor sobre a zona entrega o arquivo', () => {
    const onFiles = vi.fn()
    render(<Harness onFiles={onFiles} />)
    hover(screen.getByTestId('zone'))
    fireEvent.paste(document, { clipboardData: { files: [png()] } })
    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles.mock.calls[0][0][0].name).toBe('image.png')
  })

  it('⌘V com o cursor fora da zona não entrega nada', () => {
    const onFiles = vi.fn()
    render(<Harness onFiles={onFiles} />)
    hover(screen.getByTestId('outside'))
    fireEvent.paste(document, { clipboardData: { files: [png()] } })
    expect(onFiles).not.toHaveBeenCalled()
  })

  it('o paste consumido pela zona é marcado (o ⌘V global não age)', () => {
    render(<Harness onFiles={() => {}} />)
    hover(screen.getByTestId('zone'))
    const seen: boolean[] = []
    const onWindow = (e: Event) => seen.push(e.defaultPrevented)
    window.addEventListener('paste', onWindow)
    fireEvent.paste(document.body, { clipboardData: { files: [png()] } })
    window.removeEventListener('paste', onWindow)
    expect(seen).toEqual([true])
  })

  it('ignora o mesmo ⌘V repetido logo em seguida', () => {
    const onFiles = vi.fn()
    render(<Harness onFiles={onFiles} />)
    hover(screen.getByTestId('zone'))
    fireEvent.paste(document, { clipboardData: { files: [png()] } })
    fireEvent.paste(document, { clipboardData: { files: [png()] } })
    expect(onFiles).toHaveBeenCalledTimes(1)
  })

  it('arrastar e soltar entrega os arquivos', () => {
    const onFiles = vi.fn()
    render(<Harness onFiles={onFiles} />)
    const zone = screen.getByTestId('zone')
    fireEvent.dragOver(zone)
    expect(zone).toHaveAttribute('data-dragging', 'true')
    fireEvent.drop(zone, { dataTransfer: { files: [png('a.png'), png('b.png')] } })
    expect(onFiles.mock.calls[0][0].map((f: File) => f.name)).toEqual(['a.png', 'b.png'])
    expect(zone).toHaveAttribute('data-dragging', 'false')
  })

  it('multiple=false fica só com o primeiro', () => {
    const onFiles = vi.fn()
    render(<Harness onFiles={onFiles} multiple={false} />)
    fireEvent.drop(screen.getByTestId('zone'), { dataTransfer: { files: [png('a.png'), png('b.png')] } })
    expect(onFiles.mock.calls[0][0].map((f: File) => f.name)).toEqual(['a.png'])
  })

  it('seleção pelo input entrega o arquivo', async () => {
    const onFiles = vi.fn()
    render(<Harness onFiles={onFiles} />)
    await userEvent.upload(screen.getByTestId('input'), png('c.png'))
    expect(onFiles.mock.calls[0][0][0].name).toBe('c.png')
  })
})

describe('ImportButton — extrato/fatura aceita hover + ⌘V (spec 86)', () => {
  const original = document.elementFromPoint
  afterEach(() => { document.elementFromPoint = original })

  it('cola o print com o mouse sobre o botão', () => {
    const onFile = vi.fn()
    render(<ImportButton label="Importar extrato" importing={false} onFile={onFile} />)
    hover(screen.getByRole('button', { name: /Importar extrato/ }))
    fireEvent.paste(document, { clipboardData: { files: [png('extrato.png')] } })
    expect(onFile).toHaveBeenCalledWith(expect.objectContaining({ name: 'extrato.png' }))
  })

  it('não aceita enquanto importa', () => {
    const onFile = vi.fn()
    render(<ImportButton label="Importar extrato" importing onFile={onFile} />)
    hover(screen.getByTestId('import-dropzone'))
    fireEvent.paste(document, { clipboardData: { files: [png()] } })
    expect(onFile).not.toHaveBeenCalled()
  })
})
