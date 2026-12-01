/* Miniatura e blob autenticado dos arquivos (spec 86). `/files/{id}/thumb`
 * devolve JPEG ≤160px; a miniatura só é buscada quando o elemento aparece. */
import { useEffect, useState } from 'react'

import { getToken, type FileOut } from './api'

export function authedBlob(path: string): Promise<Blob> {
  const token = getToken()
  return fetch(path, { headers: token ? { Authorization: `Bearer ${token}` } : undefined })
    .then(r => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
}

/** Miniatura leve (`/thumb`, ≤160px) e só quando a linha aparece na tela. */
export function useThumb(file: Pick<FileOut, 'id' | 'kind'>): [string | null, (el: HTMLElement | null) => void] {
  const [url, setUrl] = useState<string | null>(null)
  const [el, setEl] = useState<HTMLElement | null>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!el || visible) return
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { setVisible(true); io.disconnect() }
    }, { rootMargin: '200px' })
    io.observe(el)
    return () => io.disconnect()
  }, [el, visible])
  useEffect(() => {
    if (file.kind !== 'image' || !visible) return
    let cancelled = false
    let objectUrl: string | null = null
    authedBlob(`/api/files/${file.id}/thumb`)
      .then(b => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(b)
        setUrl(objectUrl)
      })
      .catch(() => { /* ícone */ })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [file.id, file.kind, visible])
  return [url, setEl]
}
