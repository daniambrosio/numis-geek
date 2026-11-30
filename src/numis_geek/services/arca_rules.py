"""Spec 85 — classificação ARCA automática (letra + subcategoria).

Ações BR e FIIs:

Ordem de decisão (a primeira que responde ganha):
1. Lista curada de tickers conhecidos (B3) — melhor esforço, revisável.
2. Setor/indústria dos fundamentos (brapi `summaryProfile` / yfinance), quando
   o refresh diário já trouxe.
3. Palavras-chave no nome do ativo (FIIs: "recebíveis", "logística", "FOF"…).
4. Padrão: ação → aceleradora; FII → tijolo (o tipo mais comum).

Demais classes (spec 85, rev. 2 — "quase tudo classificado sem intervenção"):
- Renda fixa sem detalhes (indexador) → pelo nome: IPCA/NTN-B/Renda+ →
  inflação; prefixado/LTN → pré; Selic/LFT/CDB/LCA/CDI… → pós (padrão).
- ETF BR → lista curada (BOVA11, SMAL11, DIVO11, IVVB11, GOLD11, HASH11,
  LFTB11, IMAB11, XFIX11…) e depois palavras do nome; padrão ações BR.
- ETF/ativo de fora → ouro, renda fixa USD, REIT, cripto ou ações exterior
  por ticker conhecido e palavras do nome.
- Fundos e previdência → pelo nome (FIA/ações, cambial/dólar, S&P/exterior,
  inflação/IPCA, pré, RF/DI); multimercado e sem pista → Caixa pós-fixado
  (o benchmark deles é o CDI).
- Opção → mesma letra/subcategoria do ativo-objeto (raiz do ticker).
- Stablecoin de dólar → renda fixa internacional (é caixa em dólar).

Cada resposta traz uma nota curta ("lista de tickers", "setor: Utilities",
"padrão") que a página de classificação mostra, para o user conferir e
sobrescrever o que estiver errado.
"""
from __future__ import annotations

import json
import re
import unicodedata

from numis_geek.models.arca import ArcaSubcategory as S

# ── Ações BR: raiz do ticker (4 letras) → subcategoria ──────────────────
# Defensivas (vídeo): energia elétrica, saneamento, grandes bancos. Somamos
# seguradoras e teles, que se comportam igual. Dolarizadas: exportadoras de
# commodities, proteína, celulose, aeronaves.
_STOCK_ROOTS: dict[str, S] = {
    **{r: S.EQ_DEFENSIVE for r in (
        # energia
        "TAEE", "TRPL", "ISAE", "EGIE", "CPLE", "CMIG", "ELET", "ENGI", "EQTL",
        "CPFE", "NEOE", "ALUP", "AURE", "ENBR", "TRAN", "CESP", "EMAE",
        "GEPA", "CEEB", "COCE", "CLSC", "CEBR", "REDE", "LIGT", "ENMT", "AFLT",
        "RNEW", "CEED", "EKTR", "CSRN", "SRNA",
        # saneamento
        "SBSP", "SAPR", "CSMG", "AMBP", "ORVR",
        # bancos grandes e holdings
        "ITUB", "BBDC", "BBAS", "SANB", "BPAC", "ITSA", "BRSR", "ABCB",
        "BAZA", "BNBR", "BMEB", "BEES", "BGIP", "BMIN", "BSLI", "PINE", "BRBI",
        # seguros / teles
        "BBSE", "CXSE", "PSSA", "IRBR", "VIVT", "TIMS", "WIZC",
    )},
    **{r: S.EQ_DOLLAR for r in (
        "VALE", "CMIN", "SUZB", "KLBN", "GGBR", "GOAU", "CSNA", "USIM", "BRAP",
        "PETR", "PRIO", "RECV", "BRAV", "RRRP", "ENAT", "UGPA",
        "JBSS", "MRFG", "BEEF", "BRFS", "MBRF", "MDIA",
        "EMBR", "WEGE", "SLCE", "SOJA", "AGRO", "RAIZ", "BRKM", "TTEN", "FRAS",
        "TUPY", "RAPT", "POMO", "LEVE", "SMTO", "JALL", "RANI", "DXCO", "EUCA",
        "CBAV", "PMAM", "FESA", "CSAN", "VBBR",
    )},
}

# ── FIIs: ticker completo → subcategoria (melhor esforço) ────────────────
_FII_TICKERS: dict[str, S] = {
    **{t: S.RE_BRICK for t in (
        "HGLG11", "XPLG11", "BTLG11", "VILG11", "LVBI11", "BRCO11", "GGRC11",
        "XPML11", "VISC11", "HGBS11", "MALL11", "HSML11", "PVBI11", "HGRE11",
        "JSRE11", "RBRP11", "KNRI11", "HGRU11", "TRXF11", "ALZR11", "RBVA11",
        "HGPO11", "BRCR11", "TGAR11", "RZTR11", "GARE11", "PATL11", "LGCP11",
        "XPIN11", "VINO11", "RCRB11", "GTWR11", "SNEL11", "KNHF11", "PMLL11",
        "FIIB11", "TVRI11", "RBRL11", "CPSH11",
    )},
    **{t: S.RE_FOF for t in (
        "BCFF11", "HFOF11", "KFOF11", "RBRF11", "MGFF11", "XPSF11", "BTHF11",
        "KISU11", "OUFF11", "SNFF11", "ITRI11", "BLMG11", "RFOF11", "HGFF11",
    )},
    **{t: S.RE_PAPER_CDI for t in (
        "KNCR11", "VGIR11", "RZAK11", "KCRE11", "HGCR11", "MXRF11", "KNUQ11",
        "RBHG11", "VCRI11",
    )},
    **{t: S.RE_PAPER_IPCA for t in (
        "KNIP11", "KNSC11", "KNHY11", "CPTS11", "RECR11", "IRDM11", "VRTA11",
        "CVBI11", "RBRR11", "XPCI11", "BCRI11", "VCJR11", "HCTR11", "DEVA11",
        "RBRY11", "PLCR11", "AFHI11", "HABT11",
    )},
}


def _norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode()
    return s.upper()


_FII_PAPER_WORDS = re.compile(
    r"RECEB|CREDITO|PAPEL|\bCRI\b|HIGH YIELD|SECURITIES|HIGH GRADE|RENDA IMOBILIARIA FIXA"
)
_FII_CDI_WORDS = re.compile(r"\bCDI\b|POS[- ]?FIX|HIGH GRADE")
_FII_FOF_WORDS = re.compile(r"\bFOF\b|FUNDO DE FUNDOS|FUNDOS DE FUNDOS|MULTIESTRATEGIA|HEDGE FUND")
_FII_BRICK_WORDS = re.compile(
    r"LOGIST|SHOPPING|\bMALLS?\b|LAJES|CORPORATE|RENDA URBANA|GALP|AGRO|HOSPITAL|EDUCACIONAL|VAREJO|INDUSTRIAL"
)


def sector_hint_from_payload(raw_payload: str | None) -> str | None:
    """'setor | indústria' do raw_payload dos fundamentos (brapi/yfinance)."""
    if not raw_payload:
        return None
    try:
        data = json.loads(raw_payload)
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict):
        return None
    prof = data.get("summaryProfile") if isinstance(data.get("summaryProfile"), dict) else data
    sector = prof.get("sector") or prof.get("sectorDisp")
    industry = prof.get("industry") or prof.get("industryDisp")
    parts = [p for p in (sector, industry) if isinstance(p, str) and p.strip()]
    return " | ".join(parts) or None


def _stock_from_sector(hint: str) -> S | None:
    h = hint.upper()
    if "UTILITIES" in h or "UTILIDADE" in h or "ENERGIA ELETRICA" in _norm(h) or "SANEAMENTO" in _norm(h):
        return S.EQ_DEFENSIVE
    if "BANK" in h or "INSURANCE" in h or "TELECOM" in h or "BANCO" in _norm(h):
        return S.EQ_DEFENSIVE
    if any(w in h for w in (
        "BASIC MATERIALS", "ENERGY", "OIL", "STEEL", "MINING", "PAPER", "PULP",
        "FARM PRODUCTS", "PACKAGED FOODS", "AGRICULTURAL", "AEROSPACE",
    )):
        return S.EQ_DOLLAR
    return None


def stock_subcategory(ticker: str | None, name: str | None, hint: str | None) -> tuple[S, str]:
    t = (ticker or "").upper().strip()
    root = t[:4]
    if root in _STOCK_ROOTS:
        return _STOCK_ROOTS[root], "lista de tickers"
    if hint:
        sub = _stock_from_sector(hint)
        if sub:
            return sub, f"setor: {hint}"
    return S.EQ_ACCELERATOR, "padrão (fora da lista de defensivas/dolarizadas)"


def fii_subcategory(ticker: str | None, name: str | None, hint: str | None) -> tuple[S, str]:
    t = (ticker or "").upper().strip()
    if t in _FII_TICKERS:
        return _FII_TICKERS[t], "lista de tickers"
    n = _norm(f"{name or ''} {hint or ''}")
    if _FII_FOF_WORDS.search(n):
        return S.RE_FOF, "nome do fundo"
    if _FII_PAPER_WORDS.search(n):
        if _FII_CDI_WORDS.search(n):
            return S.RE_PAPER_CDI, "nome do fundo"
        return S.RE_PAPER_IPCA, "nome do fundo (papel; IPCA por padrão)"
    if _FII_BRICK_WORDS.search(n):
        return S.RE_BRICK, "nome do fundo"
    return S.RE_BRICK, "padrão (tijolo é o tipo mais comum)"


# ── Renda fixa sem detalhes: pelo nome ─────────────────────────────────

_RF_INFLATION = re.compile(
    r"IPCA|NTN-?B|NTNB|RENDA ?\+|RENDA MAIS|EDUCA ?\+|INFLA|IMA-?B|JUROS REAIS"
)
_RF_PRE = re.compile(r"PREFIXAD|PRE-FIXAD|\bPRE\b|\bLTN\b|NTN-?F|IRF-?M")
_RF_POST = re.compile(
    r"SELIC|\bLFT|\bCDI\b|\bDI\b|POS[- ]?FIX|\bCDB\b|\bLCA\b|\bLCI\b|\bLIG\b|\bLC\b|"
    r"\bRDB\b|COFRINHO|CAIXINHA|LIQUIDEZ|SEGURANCA|RESERVA|\bCRA\b|\bCRI\b|DEBENTURE|"
    r"POUPANCA|TESOURO SELIC"
)


def fixed_income_br_subcategory(ticker: str | None, name: str | None) -> tuple[S, str]:
    n = _norm(f"{ticker or ''} {name or ''}")
    if _RF_INFLATION.search(n):
        return S.CASH_INFLATION, "nome (IPCA/NTN-B/Renda+)"
    if _RF_PRE.search(n):
        return S.CASH_PRE_FIXED, "nome (prefixado)"
    if _RF_POST.search(n):
        return S.CASH_POST_FIXED, "nome (Selic/CDI/CDB/LCA…)"
    return S.CASH_POST_FIXED, "padrão (sem indexador: pós-fixado é o mais comum)"


# ── Ativos internacionais: ETF/REIT/ouro/renda fixa USD ─────────────────

_GLOBAL_TICKERS: dict[str, S] = {
    **{t: S.GL_GOLD for t in (
        "GLD", "IAU", "GLDM", "SGOL", "IAUM", "BAR", "AAAU", "OUNZ", "PHYS", "SLV",
        "GDX", "GDXJ", "SIVR", "PPLT",
    )},
    **{t: S.GL_FIXED_INCOME for t in (
        "BIL", "SGOV", "SHV", "TFLO", "USFR", "VCLT", "BND", "AGG", "TLT", "IEF",
        "SHY", "VGSH", "VGIT", "VGLT", "LQD", "HYG", "JNK", "BNDX", "TIP", "SCHP",
        "VTIP", "MINT", "JPST", "VCIT", "VCSH", "IGSB", "EMB", "GOVT", "SCHO",
        "SCHR", "SCHZ", "MUB", "BSV", "BIV", "BLV", "SPTL", "SPTS", "SPTI", "STIP",
        "FLOT", "ICSH", "GBIL", "TBIL", "XHLF", "PULS", "USIG", "IGIB", "SPAB",
    )},
    **{t: S.GL_REIT for t in (
        "VNQ", "VNQI", "SCHH", "XLRE", "IYR", "RWO", "USRT", "REET", "RWR", "ICF",
        "FREL", "REZ", "INDS", "SRVR",
    )},
    **{t: S.GL_CRYPTO for t in (
        "IBIT", "FBTC", "GBTC", "BITO", "ETHA", "ARKB", "BITB", "HODL", "BTCO",
        "FETH", "ETHE", "BTC", "MSTR",
    )},
}

_GL_GOLD_WORDS = re.compile(r"\bGOLD\b|\bOURO\b|SILVER|\bPRATA\b|PRECIOUS|BULLION")
_GL_CRYPTO_WORDS = re.compile(r"BITCOIN|\bBTC\b|ETHER|CRYPTO|CRIPTO|BLOCKCHAIN|SOLANA")
_GL_REIT_WORDS = re.compile(r"REAL ESTATE|\bREIT")
_GL_FI_WORDS = re.compile(
    r"TREASUR|\bBOND|T-BILL|\bBILLS?\b|FLOATING RATE|FIXED INCOME|AGGREGATE|\bTIPS\b|"
    r"CORPORATE|MONEY MARKET|\bMMF\b|RENDA FIXA|\bNOTE\b|MUNICIPAL"
)


def global_subcategory(ticker: str | None, name: str | None) -> tuple[S, str] | None:
    """Ouro / renda fixa / REIT / cripto por ticker conhecido ou nome.
    None = nada específico (ações exterior)."""
    t = (ticker or "").upper().strip()
    if t in _GLOBAL_TICKERS:
        return _GLOBAL_TICKERS[t], "lista de tickers"
    n = _norm(name or "")
    for rx, sub in (
        (_GL_GOLD_WORDS, S.GL_GOLD),
        (_GL_CRYPTO_WORDS, S.GL_CRYPTO),
        (_GL_REIT_WORDS, S.GL_REIT),
        (_GL_FI_WORDS, S.GL_FIXED_INCOME),
    ):
        if rx.search(n):
            return sub, "nome"
    return None


# ── ETFs brasileiros ─────────────────────────────────────────────────────

_ETF_BR: dict[str, tuple[S, str]] = {
    # índice amplo: Ibovespa mistura bancos, commodities e o resto — conta como
    # ataque (risco de bolsa), não como defensiva.
    **{t: (S.EQ_ACCELERATOR, "índice amplo de ações BR") for t in (
        "BOVA11", "BOVV11", "BOVX11", "BOVB11", "XBOV11", "PIBB11", "BRAX11",
        "ECOO11", "BOVS11", "SMAL11", "SMAC11", "ISUS11", "GOVE11", "ESGB11",
    )},
    **{t: (S.EQ_DEFENSIVE, "ETF de dividendos/utilities") for t in (
        "DIVO11", "DIVD11", "YDIV11", "UTIL11", "FIND11", "BBSD11", "NDIV11",
    )},
    **{t: (S.EQ_DOLLAR, "ETF de commodities/exportadoras") for t in (
        "MATB11", "AGRI11",
    )},
    **{t: (S.GL_EQUITY, "ETF de ações exterior") for t in (
        "IVVB11", "SPXI11", "SPXB11", "NASD11", "QQQM11", "WRLD11", "ACWI11",
        "EURP11", "XINA11", "TECK11", "HTEK11", "BIVB11", "USAL11", "BOTZ11",
        "ASIA11", "EMEG11", "JOGO11",
    )},
    "ALUG11": (S.GL_REIT, "ETF de REITs"),
    **{t: (S.GL_GOLD, "ETF de ouro") for t in ("GOLD11", "BGLD11")},
    **{t: (S.GL_CRYPTO, "ETF de cripto") for t in (
        "HASH11", "BITH11", "QBTC11", "BITI11", "ETHE11", "QETH11", "DEFI11",
        "WEB311", "NFTS11", "SOLH11", "QSOL11", "BLOK11", "CRPT11", "XRPH11",
    )},
    **{t: (S.CASH_POST_FIXED, "ETF de Tesouro Selic") for t in (
        "LFTS11", "LFTB11", "SELC11", "TSEL11",
    )},
    **{t: (S.CASH_INFLATION, "ETF de Tesouro IPCA+") for t in (
        "IMAB11", "B5P211", "IB5M11", "B5MB11", "IMBB11", "NTNS11",
    )},
    **{t: (S.CASH_PRE_FIXED, "ETF de prefixados") for t in ("FIXA11", "IRFM11")},
    **{t: (S.RE_FOF, "ETF de FIIs (IFIX)") for t in ("XFIX11", "FIIX11")},
}

_EQ_DIV_WORDS = re.compile(r"DIVIDEND|DIVIDENDO|UTILIT|ENERGIA|ELETRIC|SANEAMENTO|\bBANCO")
_EQ_SMALL_WORDS = re.compile(r"SMALL|MID ?CAP|GROWTH|CRESCIMENTO|TECNOLOG|IBOV|ACOES|\bFIA\b|EQUITY")
_GL_EQ_WORDS = re.compile(
    r"S&P|S ?& ?P|SP ?500|\b500\b|NASDAQ|\bUS INDEX|MSCI|WORLD|GLOBAL|EXTERIOR|"
    r"INTERNACIONA|\bBDR|EUROPA|EUROPE|CHINA|EMERG|\bUSA\b|\bEUA\b|DOW JONES|ACWI"
)


def etf_br_classification(ticker: str | None, name: str | None) -> tuple[S, str]:
    t = (ticker or "").upper().strip()
    if t in _ETF_BR:
        return _ETF_BR[t]
    n = _norm(name or "")
    if _GL_GOLD_WORDS.search(n):
        return S.GL_GOLD, "nome (ouro)"
    if _GL_CRYPTO_WORDS.search(n):
        return S.GL_CRYPTO, "nome (cripto)"
    if _GL_EQ_WORDS.search(n):
        return S.GL_EQUITY, "nome (índice do exterior)"
    if re.search(r"IMOBILI|\bFII|IFIX", n):
        return S.RE_FOF, "nome (FIIs)"
    if _RF_INFLATION.search(n):
        return S.CASH_INFLATION, "nome (IPCA)"
    if re.search(r"TREASURY|TESOURO|SELIC|\bLFT|RENDA FIXA|\bDI\b", n):
        return S.CASH_POST_FIXED, "nome (Tesouro/renda fixa)"
    if _RF_PRE.search(n):
        return S.CASH_PRE_FIXED, "nome (prefixado)"
    if _EQ_DIV_WORDS.search(n):
        return S.EQ_DEFENSIVE, "nome (dividendos)"
    return S.EQ_ACCELERATOR, "padrão (ETF de ações BR)"


# ── Fundos e previdência: pelo nome ─────────────────────────────────────

_FUND_FX = re.compile(r"CAMBIAL|DOLAR|\bUSD\b|\bEURO\b")
_FUND_EQ_BR = re.compile(
    r"\bFIA\b|FIC FIA|\bACOES\b|SMALL|MID ?CAP|IBOVESPA|\bIBOV|DIVIDEND|EQUITY|LONG ONLY"
)
_FUND_RF = re.compile(
    r"\bRF\b|FIRF|RENDA FIXA|\bDI\b|REFERENCIADO|SIMPLES|POS[- ]?FIX|SOBERANO|"
    r"\bCP\b|CREDITO PRIVADO|CORPORATE|TESOURO|SELIC|\bCDI\b|LIQUIDEZ|CONSERVADOR"
)
_FUND_MM = re.compile(r"\bFIM\b|\bMM\b|MULTIMERCADO|MACRO|HEDGE|\bFIC FIM\b|ARBITRAGEM|VERDE")


def fund_classification(ticker: str | None, name: str | None) -> tuple[S, str]:
    """Fundos e previdência (PGBL/VGBL): o nome quase sempre diz a classe CVM."""
    n = _norm(f"{name or ''} {ticker or ''}")
    if _GL_GOLD_WORDS.search(n):
        return S.GL_GOLD, "nome do fundo (ouro)"
    if _GL_CRYPTO_WORDS.search(n):
        return S.GL_CRYPTO, "nome do fundo (cripto)"
    if _GL_EQ_WORDS.search(n):
        return S.GL_EQUITY, "nome do fundo (ações exterior)"
    if _FUND_FX.search(n):
        return S.GL_FIXED_INCOME, "nome do fundo (cambial/dólar)"
    if re.search(r"IMOBILI|\bFII\b", n):
        return S.RE_FOF, "nome do fundo (imobiliário)"
    if _FUND_EQ_BR.search(n):
        if re.search(r"DIVIDEND", n):
            return S.EQ_DEFENSIVE, "nome do fundo (ações dividendos)"
        return S.EQ_ACCELERATOR, "nome do fundo (ações)"
    if _RF_INFLATION.search(n):
        return S.CASH_INFLATION, "nome do fundo (inflação/IPCA)"
    if _RF_PRE.search(n):
        return S.CASH_PRE_FIXED, "nome do fundo (prefixado)"
    if _FUND_RF.search(n):
        return S.CASH_POST_FIXED, "nome do fundo (renda fixa/DI)"
    if _FUND_MM.search(n):
        return S.CASH_POST_FIXED, "multimercado (benchmark CDI) — revise se preferir outra letra"
    return S.CASH_POST_FIXED, "padrão (fundo sem pista no nome: benchmark CDI)"


# ── Cripto ───────────────────────────────────────────────────────────────

_STABLECOINS = {"USDC", "USDT", "DAI", "PYUSD", "FDUSD", "TUSD", "USDP", "BUSD", "USDE"}


def crypto_subcategory(ticker: str | None, name: str | None) -> tuple[S, str]:
    t = (ticker or "").upper().strip()
    n = _norm(name or "")
    if t in _STABLECOINS or "STABLECOIN" in n or re.search(r"\bDOLAR\b|\bUSD\b", _norm(t + " " + n)):
        return S.GL_FIXED_INCOME, "stablecoin de dólar = caixa em dólar"
    return S.GL_CRYPTO, "classe"
