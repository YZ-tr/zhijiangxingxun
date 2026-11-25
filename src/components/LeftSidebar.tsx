import { useRef, useState, type DragEvent } from "react";
import { ChevronDown, Settings2, Upload, X } from "lucide-react";
import { useStore } from "../store/useStore";
import type { GroundStation } from "../types";
import { fmtNumber } from "../lib/format";

const STATION_COLORS = ["#4fa3c0", "#5b9b93", "#7a8fa4", "#c8a45c", "#8f7f9e"];

/** 解析站址 CSV：列顺序 name,code,lat,lon,alt,min_elev；缺列时按默认值补齐 */
export function parseStationCsv(text: string): GroundStation[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  const body = /name|station|站/i.test(lines[0]) && Number.isNaN(Number(lines[0].split(/[,\t]/)[2])) ? lines.slice(1) : lines;
  const out: GroundStation[] = [];
  body.forEach((line, index) => {
    const cols = line.split(/[,\t;]/).map((cell) => cell.trim());
    if (cols.length < 4) return;
    const lat = Number(cols[2]);
    const lon = Number(cols[3]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const name = cols[0] || "ST" + index;
    const code = (cols[1] || name.slice(0, 3)).toUpperCase().slice(0, 4);
    const altM = Number(cols[4]);
    const minElev = Number(cols[5]);
    out.push({
      id: "ST" + String(index + 1).padStart(2, "0"),
      name,
      code,
      lat,
      lon,
      altM: Number.isFinite(altM) ? altM : 0,
      minElevDeg: Number.isFinite(minElev) ? minElev : 10,
      color: STATION_COLORS[index % STATION_COLORS.length],
    });
  });
  return out;
}

type SourceCardProps = {
  zone: "tle" | "csv";
  main: string;
  hint: string;
  fileName: string | null;
  loadedText: string;
  status: string;
  dragging: boolean;
  onDragging: (zone: "tle" | "csv" | null) => void;
  onPick: () => void;
  onDropFile: (file: File) => void;
  onClear: () => void;
};

function SourceCard({ zone, main, hint, fileName, loadedText, status, dragging, onDragging, onPick, onDropFile, onClear }: SourceCardProps) {
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    onDragging(null);
    const file = event.dataTransfer.files?.[0];
    if (file) onDropFile(file);
  };

  return (
    <div className="grid gap-2">
      <div
        role="button"
        tabIndex={0}
        className="dropzone"
        data-dragging={dragging}
        onClick={onPick}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onPick();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          onDragging(zone);
        }}
        onDragLeave={() => onDragging(null)}
        onDrop={handleDrop}
      >
        <Upload size={16} className="text-muted" />
        <span className="text-[12px] leading-tight text-ink-2">{main}</span>
        <span className="num text-[11px] leading-tight text-faint">{hint}</span>
      </div>

      <div className="flex items-center gap-2">
        <span className="dot h-[5px] w-[5px] flex-none rounded-full" style={{ background: status === "ready" ? "var(--color-ok)" : status === "error" ? "var(--color-danger)" : "var(--color-faint)" }} />
        <span className="num min-w-0 flex-1 truncate text-[11px] text-muted">
          {loadedText}
          {fileName ? <span className="text-faint"> · {fileName}</span> : null}
        </span>
        {fileName ? (
          <button type="button" className="icon-btn h-[24px] w-[24px]" aria-label="清空该数据源" onClick={onClear}>
            <X size={12} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** 左侧面板：数据源卡片 + 地面站清单 + 高级约束入口 */
export function LeftSidebar() {
  const satelliteSource = useStore((state) => state.satelliteSource);
  const stationSource = useStore((state) => state.stationSource);
  const stations = useStore((state) => state.stations);
  const constraints = useStore((state) => state.constraints);
  const importTrajectory = useStore((state) => state.importTrajectory);
  const clearTrajectory = useStore((state) => state.clearTrajectory);
  const importStations = useStore((state) => state.importStations);
  const setDrawer = useStore((state) => state.setDrawer);
  const pushAlert = useStore((state) => state.pushAlert);

  const [dragging, setDragging] = useState<"tle" | "csv" | null>(null);
  const tleInput = useRef<HTMLInputElement | null>(null);
  const csvInput = useRef<HTMLInputElement | null>(null);

  const handleTleFile = async (file: File) => {
    const text = await file.text();
    const lineCount = text.split(/\r?\n/).filter((line) => line.trim().startsWith("1 ")).length;
    importTrajectory({
      fileName: file.name,
      count: lineCount,
      message: lineCount > 0 ? "TLE · 两行根数 " + lineCount + " 组" : "未识别到 TLE 两行根数",
    });
    if (lineCount === 0) pushAlert("error", "TLE 解析失败：未找到以 1 / 2 开头的两行根数");
    else pushAlert("info", "TLE 导入完成：" + lineCount + " 颗目标");
  };

  const handleCsvFile = async (file: File) => {
    const text = await file.text();
    const parsed = parseStationCsv(text);
    importStations({ fileName: file.name, stations: parsed, message: parsed.length > 0 ? "CSV · 解析 " + parsed.length + " 行" : "CSV 解析为空" });
    if (parsed.length === 0) pushAlert("error", "站址 CSV 解析失败：至少需要 name,code,lat,lon 四列");
    else pushAlert("info", "站址导入完成：" + parsed.length + " 个地面站");
  };

  const minElevList = stations.map((station) => station.minElevDeg);

  return (
    <aside className="flex w-[300px] flex-none flex-col border-r border-line-strong bg-panel">
      <div className="flex h-[34px] flex-none items-center gap-2 border-b border-line bg-panel-2 px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">数据源与约束</span>
        <span className="flex-1" />
        <span className="num text-[11px] text-faint">STEP 1</span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <section className="grid gap-2 border-b border-line px-3 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold text-ink">卫星数据源</span>
            <span className="tag-badge" data-tone={satelliteSource.count > 0 ? "primary" : "warn"}>
              {fmtNumber(satelliteSource.count)} 颗
            </span>
          </div>
          <SourceCard
            zone="tle"
            main="拖拽导入 TLE"
            hint=".txt · 两行根数，10,000 颗"
            fileName={satelliteSource.fileName}
            loadedText={"已加载: " + fmtNumber(satelliteSource.count) + " 颗"}
            status={satelliteSource.status}
            dragging={dragging === "tle"}
            onDragging={setDragging}
            onPick={() => tleInput.current?.click()}
            onDropFile={(file) => void handleTleFile(file)}
            onClear={clearTrajectory}
          />
          <p className="text-[11px] leading-relaxed text-faint">{satelliteSource.message ?? "尚未载入轨道数据"}</p>
          <input
            ref={tleInput}
            type="file"
            accept=".txt,.tle,text/plain"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handleTleFile(file);
              event.target.value = "";
            }}
          />
        </section>

        <section className="grid gap-2 border-b border-line px-3 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold text-ink">地面站</span>
            <span className="tag-badge" data-tone={stations.length > 0 ? "primary" : "warn"}>
              {stations.length} 站
            </span>
          </div>
          <SourceCard
            zone="csv"
            main="导入 CSV"
            hint="name,code,lat,lon,alt,min_elev"
            fileName={stationSource.fileName}
            loadedText={"已加载: " + stations.length + " 个地面站"}
            status={stationSource.status}
            dragging={dragging === "csv"}
            onDragging={setDragging}
            onPick={() => csvInput.current?.click()}
            onDropFile={(file) => void handleCsvFile(file)}
            onClear={() => importStations({ fileName: "站址.txt", stations, message: "已恢复为默认站址" })}
          />
          <input
            ref={csvInput}
            type="file"
            accept=".csv,.txt,text/csv"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handleCsvFile(file);
              event.target.value = "";
            }}
          />
        </section>

        <section className="border-b border-line">
          <button
            type="button"
            className="flex w-full items-center gap-2 bg-panel-2 px-3 py-[9px] text-left transition-colors hover:bg-raised"
            onClick={() => setDrawer("constraints", true)}
            aria-expanded={false}
          >
            <ChevronDown size={12} className="-rotate-90 text-muted" />
            <span className="text-[12px] font-semibold text-ink">高级约束</span>
            <span className="flex-1" />
            <span className="num text-[11px] text-faint">6 项</span>
            <Settings2 size={12} className="text-faint" />
          </button>
          <div className="grid gap-1 px-3 pb-3 pt-2">
            <SummaryRow label="最小仰角" value={"≥ " + constraints.minElevDeg + "°"} />
            <SummaryRow label="单次驻留" value={constraints.dwellS + " – " + constraints.maxDwellS + " s"} />
            <SummaryRow label="目标切换" value={constraints.guardS + " s"} />
            <SummaryRow label="复测冷却" value={constraints.cooldownHours + " h"} />
            <SummaryRow label="同站上限" value={constraints.maxSimultaneous + " 目标"} />
            <button type="button" className="btn mt-1 h-[26px] justify-center" onClick={() => setDrawer("constraints", true)}>
              展开抽屉修改
            </button>
          </div>
        </section>

        <section className="border-b border-line">
          <div className="flex h-[30px] items-center gap-2 px-3">
            <span className="text-[11px] tracking-[0.06em] text-faint">地面站清单</span>
            <span className="flex-1" />
            <span className="num text-[11px] text-faint">仰角下限 {Math.min(...minElevList)}° – {Math.max(...minElevList)}°</span>
          </div>
          <ul className="pb-2">
            {stations.map((station) => (
              <li key={station.id} className="flex items-center gap-2 px-3 py-[5px] transition-colors hover:bg-raised">
                <span className="h-[6px] w-[6px] flex-none rounded-[1px]" style={{ background: station.color }} />
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-2">{station.name}</span>
                <span className="num text-[11px] text-faint">{station.code}</span>
                <span className="num w-[54px] text-right text-[11px] text-muted">{station.lat.toFixed(1)}°N</span>
                <span className="num w-[48px] text-right text-[11px] text-muted">{station.lon.toFixed(1)}°E</span>
                <span className="num w-[34px] text-right text-[11px] text-faint">{station.minElevDeg}°</span>
              </li>
            ))}
          </ul>
        </section>

      </div>
    </aside>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-[11px] text-muted">{label}</span>
      <span className="num ml-auto text-[11px] text-ink-2">{value}</span>
    </div>
  );
}