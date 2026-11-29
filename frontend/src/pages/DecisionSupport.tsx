/* Suporte à Decisão — desde a spec 85 a página gira em torno do método ARCA.
 * Os cards antigos (gap por classe/país, Markowitz e valuation por ativo)
 * saíram em 2026-11-29 a pedido do user; o valuation continua na página de
 * cada ativo. */
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Compass } from 'lucide-react'

import AppLayout from '../components/AppLayout'
import ArcaCard from '../components/ArcaCard'
import { Card, PageHeader } from '../components/ui'
import { api, type ArcaSummaryOut, type PortfolioOut, type UserOut } from '../lib/api'

export default function DecisionSupport() {
  const navigate = useNavigate()
  const [me, setMe] = useState<UserOut | null>(null)
  const [portfolio, setPortfolio] = useState<PortfolioOut | null>(null)
  const [arca, setArca] = useState<ArcaSummaryOut | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    api.me().then(setMe).catch(() => navigate('/login'))
  }, [navigate])

  useEffect(() => {
    if (!me || !me.workspace_id) return
    api.getPortfolio()
      .then(setPortfolio)
      .catch((e) => { console.warn('portfolio', e); setPortfolio(null) })
      .finally(() => setLoading(false))
  }, [me])

  useEffect(() => {
    if (!me || !me.workspace_id) return
    api.getArcaSummary(me.workspace_id)
      .then(setArca)
      .catch((e) => {
        console.warn('arca', e)
        setArca(null)
        setError(e instanceof Error ? e.message : 'Erro ao carregar o ARCA.')
      })
  }, [me])

  if (!me) return null

  const hasPortfolio = portfolio && portfolio.source !== 'empty'

  return (
    <AppLayout user={me}>
      <div className="space-y-6">
        <PageHeader
          title="Suporte à Decisão"
          countLabel="ativos"
          count={portfolio?.top_holdings.length ?? null}
        />
        <p className="text-[13px] text-gray-500 dark:text-gray-400 -mt-2 max-w-3xl">
          Alocação pelo método ARCA (Ações, Real Estate, Caixa, Ativos
          internacionais): quanto falta ou sobra em cada letra e onde colocar o
          próximo aporte. Configure as metas em{' '}
          <a className="underline" href="/admin/target-allocation">Alocação alvo</a>.
        </p>

        {loading && (
          <div className="text-[12px] text-gray-500">Carregando…</div>
        )}
        {error && (
          <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-900/20 p-4 text-[13px] text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {!hasPortfolio && !loading && (
          <Card>
            <div className="text-center py-8" data-testid="ds-empty">
              <Compass className="w-7 h-7 mx-auto text-indigo-500 dark:text-indigo-400 mb-3" />
              <p className="text-sm font-medium">Sem snapshots de portfólio.</p>
              <p className="text-[12px] text-gray-500 dark:text-gray-400 mt-2">
                O ARCA usa o último snapshot da carteira. Crie um em /snapshots primeiro.
              </p>
            </div>
          </Card>
        )}

        {hasPortfolio && arca && me.workspace_id && (
          <ArcaCard workspaceId={me.workspace_id} summary={arca} />
        )}
      </div>
    </AppLayout>
  )
}
