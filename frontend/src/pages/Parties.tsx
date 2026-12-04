/* Spec 68 (fix de placement) — Fornecedores/Clientes (/parties), grupo
 * Caixa & Cartões.
 *
 * Página REPORT-FIRST, acessível a member: quanto saiu por fornecedor nos
 * meses fechados da média (spec 74 — /api/expenses/summary.top_parties_12m:
 * total, média mensal e nº de movimentações). Lista read-only; gestão
 * (CRUD + merge) em /admin/registry.
 */
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Settings2 } from 'lucide-react'
import { api, type ExpenseSummaryOut, type PartyOut, type UserOut } from '../lib/api'
import { fmtChart } from '../lib/chart'
import AppLayout from '../components/AppLayout'
import { Card, PageHeader, SectionTitle, INPUT_CLS } from '../components/ui'
import { PARTY_KIND_META } from './Registry'

export default function Parties() {
  const navigate = useNavigate()
  const [me, setMe] = useState<UserOut | null>(null)
  const [parties, setParties] = useState<PartyOut[]>([])
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [report, setReport] = useState<ExpenseSummaryOut | null>(null)
  const [reportError, setReportError] = useState('')

  useEffect(() => {
    api.me().then(setMe).catch(() => navigate('/login'))
  }, [navigate])

  useEffect(() => {
    if (!me) return
    setLoading(true)
    setLoadError('')
    api.listParties()
      .then(setParties)
      .catch(err => setLoadError(err instanceof Error ? err.message : 'Erro ao carregar.'))
      .finally(() => setLoading(false))
  }, [me])

  // Relatório (spec 74) separado da lista: falha aqui não derruba a página.
  useEffect(() => {
    if (!me) return
    api.expensesSummary()
      .then(setReport)
      .catch(err => setReportError(err instanceof Error ? err.message : 'Erro ao carregar o relatório.'))
  }, [me])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return parties
    return parties.filter(p => p.name.toLowerCase().includes(q))
  }, [parties, search])

  const isAdmin = me?.role === 'admin' || me?.role === 'sysadmin'

  if (!me) return null

  return (
    <AppLayout user={me}>
      <div className="space-y-6">
        <PageHeader
          title="Fornecedores/Clientes"
          count={parties.length}
          countLabel="contrapartes de transações"
          action={isAdmin ? (
            <Link to="/admin/registry" className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg text-[12px] bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors">
              <Settings2 className="w-3.5 h-3.5" /> Gerenciar
            </Link>
          ) : undefined}
        />

        <Card>
          <SectionTitle>Despesa por fornecedor · {report && report.avg_months > 0 ? `${report.avg_months} ${report.avg_months === 1 ? 'mês fechado' : 'meses fechados'}` : '12 meses'}</SectionTitle>
          {reportError ? (
            <div className="text-sm text-red-600 dark:text-red-400 text-center py-6">{reportError}</div>
          ) : !report ? (
            <div className="text-sm text-gray-400 dark:text-gray-600 text-center py-8">Carregando…</div>
          ) : report.top_parties_12m.length === 0 ? (
            <div className="text-[12px] text-gray-400 dark:text-gray-600 text-center py-10" data-testid="parties-report-empty">
              Nenhuma despesa com fornecedor nos meses fechados.
            </div>
          ) : (
            <table className="w-full text-[12px]" data-testid="parties-report">
              <thead>
                <tr className="text-[10px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  <th className="text-left font-medium py-1.5">Fornecedor</th>
                  <th className="text-right font-medium py-1.5 px-2">Mov.</th>
                  <th className="text-right font-medium py-1.5 px-2">Total</th>
                  <th className="text-right font-medium py-1.5 pl-2">Média/mês</th>
                </tr>
              </thead>
              <tbody>
                {report.top_parties_12m.slice(0, 20).map(p => (
                  <tr key={p.party_id} className="border-t border-gray-100 dark:border-gray-800">
                    <td className="py-1.5 text-gray-800 dark:text-gray-200 truncate">{p.name ?? '—'}</td>
                    <td className="text-right tnum px-2 text-gray-500">{p.count}</td>
                    <td className="text-right tnum money px-2 text-gray-900 dark:text-white">{fmtChart(p.total.brl, 'BRL')}</td>
                    <td className="text-right tnum money pl-2 text-gray-700 dark:text-gray-300">{fmtChart(p.avg_monthly.brl, 'BRL')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card>
          <div className="flex items-center justify-between gap-3 mb-3">
            <SectionTitle>Contrapartes</SectionTitle>
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Buscar…"
              className={`${INPUT_CLS} max-w-[220px]`}
            />
          </div>
          {loadError ? (
            <div className="text-sm text-red-600 dark:text-red-400 text-center py-6">{loadError}</div>
          ) : loading ? (
            <div className="text-sm text-gray-400 dark:text-gray-600 text-center py-8">Carregando…</div>
          ) : filtered.length === 0 ? (
            <div className="text-[12px] text-gray-400 dark:text-gray-600 text-center py-8">
              {parties.length === 0
                ? 'Nenhum fornecedor/cliente ainda — o import de extrato (spec 71) cria automaticamente a partir das descrições.'
                : 'Nada encontrado.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1">
              {filtered.map(p => (
                <div key={p.id} className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800/40">
                  <span className="text-[13px] text-gray-900 dark:text-white flex-1 truncate">{p.name}</span>
                  <span className="text-[10px] uppercase tracking-wider text-gray-500">{PARTY_KIND_META[p.kind]}</span>
                  {p.alias_count > 0 && <span className="text-[10px] text-gray-500 tnum">{p.alias_count} alias</span>}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </AppLayout>
  )
}
