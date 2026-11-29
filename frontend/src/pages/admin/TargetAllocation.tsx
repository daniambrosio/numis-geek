/* Alocação alvo — desde 2026-11-29 só metas ARCA (spec 85). As metas por
 * classe e por país saíram da tela; as linhas antigas continuam no banco,
 * sem uso. */
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'

import AppLayout from '../../components/AppLayout'
import ArcaTargetsEditor from '../../components/ArcaTargetsEditor'
import { Card, PageHeader } from '../../components/ui'
import { api, type TargetAllocationOut, type UserOut } from '../../lib/api'

export default function TargetAllocation() {
  const navigate = useNavigate()
  const [me, setMe] = useState<UserOut | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [raw, setRaw] = useState<TargetAllocationOut | null>(null)

  useEffect(() => {
    api.me().then(setMe).catch(() => navigate('/login'))
  }, [navigate])

  useEffect(() => {
    if (!me || !me.workspace_id) return
    api
      .getTargetAllocation(me.workspace_id)
      .then(setRaw)
      .catch((e) => setError(e instanceof Error ? e.message : 'Erro ao carregar.'))
      .finally(() => setLoading(false))
  }, [me])

  if (!me) return null

  return (
    <AppLayout user={me}>
      <div className="space-y-6">
        <PageHeader title="Alocação alvo" />
        <p className="text-[13px] text-gray-500 dark:text-gray-400 -mt-2">
          Metas do método ARCA por letra e subcategoria. O Suporte à Decisão usa
          essas metas pra mostrar quanto falta ou sobra e onde colocar o próximo
          aporte.
        </p>

        <Card padding="p-0">
          {error && (
            <div
              data-testid="ta-error"
              className="m-5 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-900/20 p-3 text-[13px] text-red-700 dark:text-red-300"
            >
              {error}
            </div>
          )}
          {loading ? (
            <div className="p-12 text-center text-sm text-gray-400 dark:text-gray-600">
              Carregando…
            </div>
          ) : me.workspace_id ? (
            <ArcaTargetsEditor
              key={JSON.stringify([raw?.ARCA.entries, raw?.ARCA_SUB.entries])}
              workspaceId={me.workspace_id}
              data={raw}
              onSaved={(d) => {
                setRaw(d)
                setToast('Metas ARCA salvas.')
                window.setTimeout(() => setToast(''), 2500)
              }}
            />
          ) : null}
        </Card>
      </div>

      {toast && (
        <div className="fixed bottom-6 right-6 z-50 px-3 py-2 rounded-lg bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-[12px] shadow-lg">
          {toast}
        </div>
      )}
    </AppLayout>
  )
}
