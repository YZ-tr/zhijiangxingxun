import { useState } from "react";
import { GanttPane } from "./components/GanttPane";
import { IconSprite } from "./components/IconSprite";
import { ParamsPanel } from "./components/ParamsPanel";
import { ResultsPanel } from "./components/ResultsPanel";
import { ScenePane } from "./components/ScenePane";
import { StatusBar } from "./components/StatusBar";
import { TopBar } from "./components/TopBar";

export default function App() {
  const [mission, setMission] = useState("CNSA-LEO-2407 · 高价值目标普查");
  const [start, setStart] = useState("2026-11-25 00:00");
  const [end, setEnd] = useState("2026-11-27 00:00");
  const [range, setRange] = useState<"48h" | "72h">("48h");
  const [preset, setPreset] = useState("光学常规测控 v2");
  const [weight, setWeight] = useState("均衡覆盖模式");

  return (
    <>
      <IconSprite />
      <TopBar
        mission={mission}
        onMissionChange={setMission}
        start={start}
        end={end}
        onStartChange={setStart}
        onEndChange={setEnd}
        range={range}
        onRangeChange={setRange}
      />
      <ParamsPanel
        preset={preset}
        onPresetChange={setPreset}
        weight={weight}
        onWeightChange={setWeight}
      />
      <main className="center" aria-label="主视图">
        <ScenePane />
        <GanttPane />
      </main>
      <ResultsPanel />
      <StatusBar />
    </>
  );
}
