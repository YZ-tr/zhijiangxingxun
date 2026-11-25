import { useEffect, useRef } from "react";
import { echarts, type ChartOption } from "../lib/echarts";

type ChartProps = {
  option: ChartOption;
  className?: string;
  ariaLabel?: string;
};

/** 极薄的 ECharts 封装：挂载初始化、尺寸自适应、option 变化增量刷新 */
export function Chart({ option, className, ariaLabel }: ChartProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const chart = echarts.init(host, undefined, { renderer: "canvas" });
    chartRef.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(host);
    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    chartRef.current?.setOption(option, true);
  }, [option]);

  return <div ref={hostRef} className={className} role="img" aria-label={ariaLabel} />;
}
