# 云层贴图占位说明

`public/earth/clouds.png` 是 UI 预留的云层贴图，不是实时天气数据。

## 规格

- 等经纬度（equirectangular）投影；
- 当前为 **2048 × 1024 RGBA PNG**；
- 白色云体 + Alpha 透明背景；
- 图层默认 `alpha = 0.52`，可在 `CesiumViewer.tsx` 调整。

## 替换成真实云图

1. 准备同投影的云图：
   - 2048×1024 或 4096×2048；
   - PNG，透明背景；
   - 云体白色，Alpha 表示云量。
2. 覆盖 `public/earth/clouds.png`；
3. 重新执行 `pnpm build`；
4. 场景中打开「云层」开关。

## 后续接实时天气

当前是静态占位。要接 Himawari/ERA5：

- 按时间生成多帧 `clouds_YYYYMMDDHH.png`；
- 在 `CesiumViewer` 中按任务时间选择贴图；
- 或改用 `WebMapTileServiceImageryProvider` / 自定义 `ImageryProvider`；
- 不要直接把云图当“硬约束”，应同时输出 `q_weather` 质量因子。

## 注意

- Cesium 的 `SingleTileImageryProvider` 必须显式给 `tileWidth/tileHeight`，且与图片尺寸一致；
- 若替换后尺寸变化，同步修改 `CesiumViewer.tsx` 中的 `tileWidth/tileHeight`；
- 云层失败不应阻塞地球/轨道显示，当前已用 `try/catch` 保护。
