import { pageByCode } from './registry';
import { ChartPage } from './ChartPage';
import { MktPage, HeatPage, CapPage, FundPage, XvenPage, NewsPage } from './MarketPages';
import { FlowPage, LiqPage, DerivPage, WhalePage } from './FlowPages';
import { RadarPage, RegimePage, MemPage, OraclePage, SysPage } from './IntelPages';
import { AgentPage, AlphaPage } from './AgentPages';
import { ExecPage, RiskPage, PortPage, LabPage } from './TradePages';
import { BotPage } from './BotPage';
import { GuidePage } from './GuidePage';
import { TradesPage } from './TradesPage';
import { StocksPage } from './StocksPage';
import { CopyPage } from './CopyPage';
import { OptionsPage } from './OptionsPage';

const MAP: Record<string, () => React.ReactElement> = {
  MKT: MktPage, CHART: ChartPage, FLOW: FlowPage, LIQ: LiqPage, DERIV: DerivPage, XVEN: XvenPage, HEAT: HeatPage, CAP: CapPage,
  RADAR: RadarPage, REGIME: RegimePage, ALPHA: AlphaPage, AGENT: AgentPage, BOT: BotPage, TRADES: TradesPage, STOCK: StocksPage, COPY: CopyPage, SPX: OptionsPage, GUIDE: GuidePage, EXEC: ExecPage, RISK: RiskPage, PORT: PortPage,
  LAB: LabPage, MEM: MemPage, ORACLE: OraclePage, NEWS: NewsPage, FUND: FundPage, WHALE: WhalePage, SYS: SysPage,
};

export default function Pages({ code }: { code: string }) {
  const def = pageByCode.get(code);
  if (def?.blocked) return <Blocked code={code} />;
  const C = MAP[code] ?? MktPage;
  return (
    <div className="col" style={{ height: '100%', minHeight: 0 }}>
      {def?.partial && <div style={{ padding: '3px 10px', background: '#14110a', borderBottom: '1px solid #3a2f10', fontSize: 11 }} className="warn">PARTIAL · {def.partial}</div>}
      <div className="grow" style={{ minHeight: 0 }}><C /></div>
    </div>
  );
}

function Blocked({ code }: { code: string }) {
  const d = pageByCode.get(code)!;
  return (
    <div className="blocked-page">
      <div className="blocked-box">
        <h2>{d.code} · {d.name} — UNAVAILABLE</h2>
        <div className="dim" style={{ marginBottom: 10 }}>{d.desc}</div>
        <div>{d.blocked}</div>
        <div className="note" style={{ marginTop: 12 }}>AXON does not display simulated or placeholder data. This page will activate when a qualifying data provider is configured.</div>
      </div>
    </div>
  );
}
