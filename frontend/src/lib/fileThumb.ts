/* Spec 86 — miniatura autenticada de um arquivo (prints viram thumb). */
import { useEffect, useState } from 'react'

import { getToken, type FileOut } from './api'

export function authedBlob(path: string): Promise<Blob> {
  const token = getToken()
  return fetch(path, { headers: token ? { Authorization: `Bearer ${token}` } : undefined })
    .then(r => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
}

export function useThumb(file: FileOut): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (file.kind !== 'image') return
    let cancelled = false
    let objectUrl: string | null = null
    authedBlob(`/api/files/${file.id}/download`)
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
  }, [file.id, file.kind])
  return url
}
