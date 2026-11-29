/* Spec 86 — o mecanismo único de entrada de arquivo do app.
 *
 * Toda área que recebe arquivo (composers, painéis, fechamento, extrato,
 * fatura, tela de Arquivos) usa este hook. Ele junta os três gestos:
 *
 *   - arrastar e soltar sobre a zona;
 *   - clicar pra abrir o seletor (`open()` / `inputRef` + `inputAttrs`);
 *   - **hover + ⌘V**: cola o print/arquivo quando o cursor está sobre a zona
 *     (via `usePasteFiles`, mesmo comportamento de sempre).
 *
 * Ignora um segundo ⌘V idêntico dentro de 1,5 s (o user repetia o paste
 * achando que o primeiro não pegou).
 *
 * Uso (desestruture — as regras de refs do React não deixam ler campos de
 * um objeto que carrega refs durante o render):
 *   const { zoneRef, inputRef, inputAttrs, dropProps, open, dragging } =
 *     useFileIntake({ onFiles: upload, multiple: true })
 *   <div ref={zoneRef} {...dropProps}> … </div>
 *   <input ref={inputRef} {...inputAttrs} />
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import { usePasteFiles } from './usePasteFiles'

const DUPLICATE_WINDOW_MS = 1500

export interface FileIntakeOptions {
  onFiles: (files: File[]) => void
  /** Accept attribute do <input>; também filtra drop/paste por extensão/MIME. */
  accept?: string
  multiple?: boolean
  /** false pausa os três gestos (ex.: durante um upload). */
  enabled?: boolean
  /** Ver `usePasteFiles` — aceita paste vindo de dentro da zona sem hover. */
  acceptEventTargetInZone?: boolean
}

export interface FileIntake {
  zoneRef: RefObject<HTMLDivElement | null>
  dragging: boolean
  /** Pisca true por ~600 ms quando algo entrou (paste/drop/seleção). */
  flash: boolean
  open: () => void
  dropProps: {
    onDrop: (e: React.DragEvent<HTMLElement>) => void
    onDragOver: (e: React.DragEvent<HTMLElement>) => void
    onDragLeave: (e: React.DragEvent<HTMLElement>) => void
  }
  inputRef: RefObject<HTMLInputElement | null>
  inputAttrs: {
    type: 'file'
    accept?: string
    multiple?: boolean
    className: string
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => void
  }
  /** Entrada manual (ex.: onPaste local de uma textarea). */
  take: (files: File[] | FileList) => void
}

/** `accept` no formato do <input> (".pdf,image/png,image/*"). */
export function matchesAccept(file: File, accept: string | undefined): boolean {
  if (!accept) return true
  const name = (file.name || '').toLowerCase()
  const type = (file.type || '').toLowerCase()
  return accept.split(',').map(s => s.trim().toLowerCase()).filter(Boolean).some(rule => {
    if (rule.startsWith('.')) return name.endsWith(rule)
    if (rule.endsWith('/*')) return type.startsWith(rule.slice(0, -1))
    return type === rule
  })
}

export function useFileIntake(opts: FileIntakeOptions): FileIntake {
  const { onFiles, accept, multiple = true, enabled = true, acceptEventTargetInZone } = opts
  const zoneRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [dragging, setDragging] = useState(false)
  const [flash, setFlash] = useState(false)
  const recent = useRef<{ key: string; at: number }[]>([])
  const onFilesRef = useRef(onFiles)
  useEffect(() => { onFilesRef.current = onFiles }, [onFiles])

  const take = useCallback((raw: File[] | FileList) => {
    if (!enabled) return
    const now = Date.now()
    recent.current = recent.current.filter(r => now - r.at < DUPLICATE_WINDOW_MS)
    let files = Array.from(raw)
    if (!multiple) files = files.slice(0, 1)
    const out: File[] = []
    for (const f of files) {
      const key = `${f.name}:${f.size}:${f.type}`
      if (recent.current.some(r => r.key === key)) continue
      recent.current.push({ key, at: now })
      out.push(f)
    }
    if (out.length === 0) return
    setFlash(true)
    setTimeout(() => setFlash(false), 600)
    onFilesRef.current(out)
  }, [enabled, multiple])

  usePasteFiles(zoneRef, take, { enabled, acceptEventTargetInZone })

  const dropProps = {
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault(); e.stopPropagation()
      setDragging(false)
      if (enabled && e.dataTransfer?.files?.length) take(e.dataTransfer.files)
    },
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault(); e.stopPropagation()
      if (enabled) setDragging(true)
    },
    onDragLeave: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault(); e.stopPropagation()
      setDragging(false)
    },
  }

  const inputAttrs = {
    type: 'file' as const,
    accept,
    multiple,
    className: 'hidden',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const list = e.target.files
      if (list?.length) take(Array.from(list))
      e.target.value = ''
    },
  }

  return {
    zoneRef, inputRef, dragging, flash, take, dropProps, inputAttrs,
    open: () => { if (enabled) inputRef.current?.click() },
  }
}
