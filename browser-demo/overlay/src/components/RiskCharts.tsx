import { BarChart3, TrendingUp } from "lucide-react";
import { useMemo } from "react";
import { AreaChartBox, BarChartBox } from "../../../common/charts";
import { DECISION_STYLE, riskDecision } from "../lib/format";
import type { TrafficPoint } from "../types/transaction";

/** Live traffic volume (stacked by decision) and risk-score distribution. */
export default function RiskCharts({ traffic, riskScores }: { traffic: TrafficPoint[]; riskScores: number[] }) {
  const histogram = useMemo(() => {
    const bins = Array.from({ length: 10 }, (_, i) => ({ range: `${i * 10}`, count: 0, mid: i * 10 }));
    for (const s of riskScores) bins[Math.min(9, Math.floor(s / 10))].count += 1;
    return bins;
  }, [riskScores]);

  return (
    <div className="grid min-h-0 grid-cols-1 gap-4 lg:grid-cols-5">
      <section className="panel p-4 lg:col-span-3">
        <div className="mb-3 flex items-center justify-between">
          <span className="panel-title">
            <TrendingUp size={14} /> Traffic volume · last 60s
          </span>
          <div className="flex gap-3 text-[11px] text-zinc-500">
            {(["APPROVE", "REVIEW", "BLOCK"] as const).map((d) => (
              <span key={d} className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm" style={{ background: DECISION_STYLE[d].hex }} />
                {d.toLowerCase()}
              </span>
            ))}
          </div>
        </div>
        <div>
          <AreaChartBox
            data={traffic}
            xKey="time"
            height={300}
            series={(["APPROVE", "REVIEW", "BLOCK"] as const).map((d) => ({ key: d.toLowerCase(), color: DECISION_STYLE[d].hex, label: d.toLowerCase() }))}
          />
        </div>
      </section>

      <section className="panel p-4 lg:col-span-2">
        <div className="mb-3 flex items-center justify-between">
          <span className="panel-title">
            <BarChart3 size={14} /> Risk score distribution
          </span>
          <span className="num text-[11px] text-zinc-500">n={riskScores.length}</span>
        </div>
        <div>
          <BarChartBox
            height={300}
            sqrt
            bars={histogram.map((b) => ({ label: b.range, value: b.count, color: DECISION_STYLE[riskDecision(b.mid)].hex }))}
            labelFmt={(l) => `Score ${l}–${Number(l) + 9}`}
          />
        </div>
      </section>
    </div>
  );
}
