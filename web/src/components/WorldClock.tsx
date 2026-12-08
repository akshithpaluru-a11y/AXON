// Bloomberg-style world clock. Crypto trades 24/7; the session tag shows whether that city's equity market is open,
// because liquidity and volatility shift with those sessions. Hours are local exchange hours, weekdays only,
// ignoring exchange holidays (labelled "approx").
import { useEffect, useState } from 'react';

const CITIES: { city: string; tz: string; open?: [number, number]; close?: [number, number]; ex?: string }[] = [
  { city: 'New York', tz: 'America/New_York', open: [9, 30], close: [16, 0], ex: 'NYSE' },
  { city: 'Chicago', tz: 'America/Chicago', open: [8, 30], close: [15, 0], ex: 'CME day' },
  { city: 'London', tz: 'Europe/London', open: [8, 0], close: [16, 30], ex: 'LSE' },
  { city: 'Frankfurt', tz: 'Europe/Berlin', open: [9, 0], close: [17, 30], ex: 'Xetra' },
  { city: 'Hong Kong', tz: 'Asia/Hong_Kong', open: [9, 30], close: [16, 0], ex: 'HKEX' },
  { city: 'Tokyo', tz: 'Asia/Tokyo', open: [9, 0], close: [15, 30], ex: 'TSE' },
  { city: 'Sydney', tz: 'Australia/Sydney', open: [10, 0], close: [16, 0], ex: 'ASX' },
];

function parts(now: Date, tz: string) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(now);
  const g = (t: string) => f.find((p) => p.type === t)?.value ?? '';
  return { h: Number(g('hour')), m: Number(g('minute')), s: g('second'), hm: `${g('hour')}:${g('minute')}`, wd: g('weekday') };
}

export function WorldClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(t); }, []);
  return (
    <div className="clock-strip">
      {CITIES.map((c) => {
        const p = parts(now, c.tz);
        const mins = p.h * 60 + p.m;
        const open = c.open && c.close && !['Sat', 'Sun'].includes(p.wd) && mins >= c.open[0] * 60 + c.open[1] && mins < c.close[0] * 60 + c.close[1];
        return (
          <div className="clock" key={c.city} title={`${c.ex} regular session ${c.open?.join(':').replace(/:0$/, ':00')}–${c.close?.join(':').replace(/:0$/, ':00')} local, weekdays (approx: holidays ignored)`}>
            <div className="tm">{p.hm}<span className="sec">:{p.s}</span></div>
            <div className="city">{c.city} <span className={`sess ${open ? 'open' : ''}`}>{open ? `● ${c.ex} open` : `${c.ex} closed`}</span></div>
          </div>
        );
      })}
      <div className="clock utc"><div className="tm">{now.toISOString().slice(11, 16)}<span className="sec">:{now.toISOString().slice(17, 19)}</span></div><div className="city">UTC <span className="sess open">● crypto 24/7</span></div></div>
    </div>
  );
}
