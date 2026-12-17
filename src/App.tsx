import { useState } from "react";
import { useActiveDb } from "./hooks/useActiveDb";
import { useCalcProgress } from "./hooks/useCalcProgress";
import { useFileDrop } from "./hooks/useFileDrop";
import { usePlayback } from "./hooks/usePlayback";
import { usePlannerBridge } from "./hooks/usePlannerBridge";
import { useTaskPersistence } from "./hooks/useTaskPersistence";
import { SplashScreen } from "./components/SplashScreen";
import { Launchpad } from "./pages/Launchpad";
import { Workspace } from "./pages/Workspace";
import { useStore } from "./store/useStore";

/**
 * 视图切换：isInWorkspace = false 时展示任务中心，true 时展示工作区。
 * 事件桥 / 环境探测 / 拖拽 / 任务自动保存都挂在这一层，切页面不会丢监听。
 * 启动页只在应用启动时出现一次（点「进入使用」后卸载），之后在任务中心/工作区之间切换不会再出现。
 */
export default function App() {
  usePlannerBridge();
  useCalcProgress();
  useFileDrop();
  useTaskPersistence();
  useActiveDb();
  usePlayback();

  const isInWorkspace = useStore((state) => state.isInWorkspace);
  const [booted, setBooted] = useState(false);

  return (
    <>
      {isInWorkspace ? <Workspace /> : <Launchpad />}
      {booted ? null : <SplashScreen onEnter={() => setBooted(true)} />}
    </>
  );
}
