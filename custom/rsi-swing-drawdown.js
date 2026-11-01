export default {
  name: "RSI swing-high drawdown",
  overlay: true,
  inputs: [
    { key: "source", label: "RSI source (choose your RSI: RSI output)", type: "source", default: "close" },
    { key: "threshold", label: "RSI crosses below", type: "float", default: 10, min: 0, max: 100 },
    { key: "left", label: "Swing high: candles to the left", type: "int", default: 2, min: 1 },
    { key: "right", label: "Swing high: candles to confirm", type: "int", default: 2, min: 1 },
  ],
  outputs: [],
  calc(bars, p, ta, { priceBars } = {}) {
    const drawings = [];
    if (!priceBars) return { drawings, error: "Set Source to the RSI output already on this chart. Keep Timeframe as Same as chart." };
    const left = Math.max(1, Math.floor(Number(p.left) || 2));
    const right = Math.max(1, Math.floor(Number(p.right) || 2));
    const threshold = Number(p.threshold);
    if (!(threshold >= 0 && threshold <= 100)) return { drawings, error: "RSI threshold must be between 0 and 100." };
    let peak = null;
    for (let i = 0; i < bars.length; i++) {
      const candidate = i - right;
      if (candidate >= left) {
        const high = priceBars[candidate].high;
        let confirmed = Number.isFinite(high) && high > 0;
        for (let j = 1; j <= left && confirmed; j++)
          if (priceBars[candidate - j].high >= high) confirmed = false;
        for (let j = 1; j <= right && confirmed; j++)
          if (priceBars[candidate + j].high > high) confirmed = false;
        if (confirmed) peak = priceBars[candidate];
      }
      const rsi = bars[i].close, previous = bars[i - 1]?.close;
      if (!peak || !Number.isFinite(rsi) || !Number.isFinite(previous) || previous < threshold || rsi >= threshold) continue;
      const low = priceBars[i].low;
      if (!Number.isFinite(low) || low >= peak.high) continue;
      const drop = (peak.high - low) / peak.high * 100;
      drawings.push({
        type: "arrow", color: "#f23645", text: `−${drop.toFixed(2)}% · RSI < ${threshold}`,
        points: [{ time: peak.time, price: peak.high }, { time: priceBars[i].time, price: low }],
      });
    }
    const historical = drawings.filter((d) => d.points[1].time < bars.at(-1)?.time);
    const total = historical.reduce((sum, d) => {
      const [peak, low] = d.points;
      return sum + (peak.price - low.price) / peak.price * 100;
    }, 0);
    return {
      drawings,
      table: {
        title: "RSI drawdown history",
        rows: [
          ["Avg drawdown", historical.length ? `${(total / historical.length).toFixed(2)}%` : "—"],
          ["Historical signals", String(historical.length)],
        ],
        note: "Loaded history only · latest candle excluded",
      },
    };
  },
};
