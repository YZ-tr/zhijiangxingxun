import { useRef, useState, type DragEvent, type RefObject } from "react";
import { ChevronDown, Settings2, Upload, X } from "lucide-react";
import { useStore } from "../store/useStore";
import { fmtNumber } from "../lib/format";
import { importByContent } from "../lib/importFiles";
import { savePriorityFile } from "../lib/backend";
import { countPriorityEntries } from "../lib/importers";
import type { PriorityLevel } from "../types";

const PRIORITY_META: Record<PriorityLevel, { label: string; points: number; color: string }> = {
  high: { label: "高", points: 5, color: "#c8a45c" },
  mid: { label: "中", points: 3, color: "#4fa3c0" },
  low: { label: "低", points: 2, color: "#8694a1" },
};
const PRIORITY_LEVELS: PriorityLevel[] = ["high", "mid", "low"];

type SourceCardProps = {
  zone: string;
  main: string;
  hint: string;
  fileName: string | null;
  loadedText: string;
  status: string;
  dragging: boolean;
  onDragging: (zone: string | null) => void;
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
        <span
          className="h-[5px] w-[5px] flex-none rounded-full"
          style={{
            background:
              status === "ready" ? "var(--color-ok)" : status === "error" ? "var(--color-danger)" : "var(--color-faint)",
          }}
        />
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

/** 左侧面板：数据源（TLE / 站址 / 窗口表）+ 地面站清单 + 高级约束入口 */
export function LeftSidebar() {
  const satelliteSource = useStore((state) => state.satelliteSource);
  const stationSource = useStore((state) => state.stationSource);
  const stations = useStore((state) => state.stations);
  const constraints = useStore((state) => state.constraints);
  const clearTrajectory = useStore((state) => state.clearTrajectory);
  const currentTask = useStore((state) => state.currentTask);
  const priorityFiles = {
    high: currentTask?.filePaths.highPriority ?? null,
    mid: currentTask?.filePaths.midPriority ?? null,
    low: currentTask?.filePaths.lowPriority ?? null,
  };
  const setPriorityFile = useStore((state) => state.setPriorityFile);
  const pushLog = useStore((state) => state.pushLog);
  const importStations = useStore((state) => state.importStations);
  const setDrawer = useStore((state) => state.setDrawer);

  const [dragging, setDragging] = useState<string | null>(null);
  const tleInput = useRef<HTMLInputElement | null>(null);
  const csvInput = useRef<HTMLInputElement | null>(null);
  const highPriorityInput = useRef<HTMLInputElement | null>(null);
  const midPriorityInput = useRef<HTMLInputElement | null>(null);
  const lowPriorityInput = useRef<HTMLInputElement | null>(null);

  const priorityInputs: Record<PriorityLevel, RefObject<HTMLInputElement | null>> = {
    high: highPriorityInput,
    mid: midPriorityInput,
    low: lowPriorityInput,
  };

  const handlePriorityFile = async (level: PriorityLevel, file: File) => {
    try {
      const text = await file.text();
      const count = countPriorityEntries(text);
      const path = await savePriorityFile(level, text);
      setPriorityFile(level, { fileName: file.name, path, count });
      if (!path) {
        pushLog("warn", "浏览器预览无法落盘：" + file.name + "（桌面端会写入应用数据目录）", "import");
      }
    } catch (error) {
      pushLog("error", "优先级文件处理失败：" + String(error), "import");
    }
  };

  const pickText = async (file: File) => {
    const text = await file.text();
    await importByContent(file.name, text);
  };

  const minElev = stations.length > 0 ? Math.min(...stations.map((station) => station.minElevDeg)) : 0;
  const maxElev = stations.length > 0 ? Math.max(...stations.map((station) => station.minElevDeg)) : 0;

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
            hint=".txt · 两行根数"
            fileName={satelliteSource.fileName}
            loadedText={"已加载: " + fmtNumber(satelliteSource.count) + " 颗"}
            status={satelliteSource.status}
            dragging={dragging === "tle"}
            onDragging={setDragging}
            onPick={() => tleInput.current?.click()}
            onDropFile={(file) => void pickText(file)}
            onClear={clearTrajectory}
          />
          <p className="text-[11px] leading-relaxed text-faint">{satelliteSource.message ?? "未导入时使用随引擎分发的 轨道.txt"}</p>
          <input
            ref={tleInput}
            type="file"
            accept=".txt,.tle,text/plain"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void pickText(file);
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
            main="导入站址文件"
            hint="站址.txt / name,code,lat,lon"
            fileName={stationSource.fileName}
            loadedText={"已加载: " + stations.length + " 个地面站"}
            status={stationSource.status}
            dragging={dragging === "csv"}
            onDragging={setDragging}
            onPick={() => csvInput.current?.click()}
            onDropFile={(file) => void pickText(file)}
            onClear={() => importStations({ fileName: "站址.txt", message: "已恢复为结果库里的站址", count: stations.length })}
          />
          <input
            ref={csvInput}
            type="file"
            accept=".csv,.txt,text/csv"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void pickText(file);
              event.target.value = "";
            }}
          />
        </section>

        <section className="grid gap-2 border-b border-line px-3 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold text-ink">优先级目标</span>
            <span
              className="tag-badge"
              data-tone={PRIORITY_LEVELS.filter((level) => priorityFiles[level]).length > 0 ? "primary" : "warn"}
            >
              {PRIORITY_LEVELS.filter((level) => priorityFiles[level]).length}/3 已上传
            </span>
          </div>

          {PRIORITY_LEVELS.map((level) => {
            const meta = PRIORITY_META[level];
            const file = priorityFiles[level];
            return (
              <div key={level} className="flex items-center gap-1.5">
                <span
                  className="flex h-[18px] w-[46px] flex-none items-center justify-center rounded-[2px] border text-[10px]"
                  style={{ borderColor: meta.color + "88", color: meta.color }}
                >
                  {meta.label} {meta.points} 分
                </span>
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate rounded-[2px] px-1 text-left text-[11px] text-ink-2 transition-colors hover:bg-raised hover:text-ink"
                  title={file?.path ?? "点击选择文件，或直接把 .txt 拖进窗口"}
                  onClick={() => priorityInputs[level].current?.click()}
                >
                  {file ? file.fileName : "点击选择 / 拖入"}
                </button>
                {file ? <span className="num flex-none text-[10px] text-faint">{file.count}</span> : null}
                {file ? (
                  <button
                    type="button"
                    className="icon-btn h-[20px] w-[20px]"
                    aria-label={"清除" + meta.label + "优先级清单"}
                    onClick={() => setPriorityFile(level, null)}
                  >
                    <X size={10} />
                  </button>
                ) : null}
              </div>
            );
          })}

          <p className="text-[11px] leading-relaxed text-faint">
            逗号分隔的编目号；高 5 / 中 3 / 低 2 分。未上传的等级沿用随包清单。
          </p>

          {PRIORITY_LEVELS.map((level) => (
            <input
              key={level}
              ref={priorityInputs[level]}
              type="file"
              accept=".txt,text/plain"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handlePriorityFile(level, file);
                event.target.value = "";
              }}
            />
          ))}
        </section>

        <section className="border-b border-line">
          <div className="flex h-[30px] items-center gap-2 px-3">
            <span className="text-[11px] tracking-[0.06em] text-faint">地面站清单</span>
            <span className="flex-1" />
            <span className="num text-[11px] text-faint">
              {stations.length > 0 ? "仰角下限 " + minElev + "° – " + maxElev + "°" : "尚未载入"}
            </span>
          </div>
          {stations.length === 0 ? (
            <p className="px-3 pb-3 text-[11px] leading-relaxed text-faint">结果库生成后会从 stations 表读取真实站址。</p>
          ) : (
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
          )}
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