import { ConstraintDrawer } from "./components/ConstraintDrawer";
import { GanttPane } from "./components/GanttPane";
import { LeftSidebar } from "./components/LeftSidebar";
import { LogPanel } from "./components/LogPanel";
import { ResultsPanel } from "./components/ResultsPanel";
import { ScenePane } from "./components/ScenePane";
import { StatusBar } from "./components/StatusBar";
import { TopBar } from "./components/TopBar";
import { WindowDetailDrawer } from "./components/WindowDetailDrawer";
import { usePlannerBridge } from "./hooks/usePlannerBridge";
import { useCalcProgress } from "./hooks/useCalcProgress";

/**
 * 单窗口 Docking 布局（100vh 自适应）：
 *   顶部 54px 工具栏 / 左侧 300px / 中间主视图（3fr 场景 + 2fr 甘特）/ 右侧 400px / 底部 32px 状态栏
 */
export default function App() {
  usePlannerBridge();
  useCalcProgress();

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg text-[12px] text-ink">
      <TopBar />
      <div className="flex min-h-0 flex-1">
        <LeftSidebar />
        <main className="flex min-w-0 flex-1 flex-col" aria-label="主视图">
          <ScenePane className="flex-[3]" />
          <GanttPane className="flex-[2]" />
        </main>
        <ResultsPanel />
      </div>
      <StatusBar />

      <ConstraintDrawer />
      <WindowDetailDrawer />
      <LogPanel />
    </div>
  );
}