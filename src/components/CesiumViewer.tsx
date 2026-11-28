import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Cesium from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import { fetchSatelliteTrajectory } from "../lib/backend";
import type { GroundStation, SceneFrame, SceneLayers, TrackPoint, WindowData } from "../types";

type CesiumViewerProps = {
  stations: GroundStation[];
  selectedWindow: WindowData | null;
  layers: SceneLayers;
  /** 地固系（ECEF）/ 惯性系（TEME） */
  frame: SceneFrame;
  /** 惯性系的参考时刻（ISO）：以该时刻的恒星时为基准 */
  referenceTime: string | null;
  /** 时间游标（ms）：卫星沿轨道移动到该时刻 */
  cursorMs: number | null;
};

const HOME = { lon: 100, lat: 28, height: 2.2e7 };
const EARTH_MEAN_RADIUS_M = 6_371_000;

/**
 * 标签清晰度：
 *   Cesium 默认 useBrowserRecommendedResolution=true，画布按 CSS 像素渲染，
 *   在 150%/200% 缩放的屏幕上文字就会被放大变虚。这里按物理像素渲染，
 *   并给标签开「2 倍字号纹理 + 0.5 缩放」兜底。
 */
const MIN_ZOOM_M = 5e5;
const MAX_ZOOM_M = 4e7;
const LABEL_FONT_PX = 28;
const LABEL_SCALE = 0.5;
const MAX_RESOLUTION_SCALE = 3;

/**
 * FXAA：全屏后处理，对细线有轻微抗锯齿收益，但会把标签纹理一起磨糊。
 * 场景里只有地球、点、折线与文字，锐度更重要 —— 默认关闭。
 */
const ENABLE_FXAA = false;

/**
 * 格林尼治恒星时（弧度）。
 * Cesium 1.147 的 Transforms.computeTemeToPseudoFixedMatrix 返回的矩阵缺列（NaN），
 * 这里直接用 IAU-82 GMST 公式构造「地固 -> 准惯性」的旋转，稳定且完全离线。
 */
function greenwichSiderealTime(date: Cesium.JulianDate): number {
  const julianDay = date.dayNumber + date.secondsOfDay / 86400.0;
  const centuries = (julianDay - 2451545.0) / 36525.0;
  const degrees =
    280.46061837 +
    360.98564736629 * (julianDay - 2451545.0) +
    0.000387933 * centuries * centuries -
    (centuries * centuries * centuries) / 38710000.0;
  return Cesium.Math.toRadians(((degrees % 360) + 360) % 360);
}

/** 在轨迹上按时间插值出卫星位置（线性插值，60 s 采样下足够平滑） */
function sampleTrack(points: TrackPoint[], ms: number, frame: SceneFrame): Cesium.Cartesian3 | null {
  if (points.length === 0) return null;
  const toCartesian = (point: TrackPoint) =>
    frame === "eci" && typeof point.x === "number"
      ? new Cesium.Cartesian3(point.x * 1000, (point.y ?? 0) * 1000, (point.z ?? 0) * 1000)
      : Cesium.Cartesian3.fromDegrees(point.lon, point.lat, point.alt * 1000);

  const first = points[0];
  const last = points[points.length - 1];
  if (ms <= Date.parse(first.t)) return toCartesian(first);
  if (ms >= Date.parse(last.t)) return toCartesian(last);

  let low = 0;
  let high = points.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (Date.parse(points[mid].t) <= ms) low = mid;
    else high = mid;
  }
  const t0 = Date.parse(points[low].t);
  const t1 = Date.parse(points[high].t);
  const ratio = t1 > t0 ? (ms - t0) / (t1 - t0) : 0;
  return Cesium.Cartesian3.lerp(toCartesian(points[low]), toCartesian(points[high]), ratio, new Cesium.Cartesian3());
}

/** 线段（地面站 -> 卫星）到地心的最短距离，用来判断视线是否穿过地球 */
function distanceToEarthCenter(from: Cesium.Cartesian3, to: Cesium.Cartesian3): number {
  const segment = Cesium.Cartesian3.subtract(to, from, new Cesium.Cartesian3());
  const lengthSquared = Cesium.Cartesian3.dot(segment, segment);
  const t = lengthSquared > 0 ? Cesium.Math.clamp(-Cesium.Cartesian3.dot(from, segment) / lengthSquared, 0, 1) : 0;
  const closest = Cesium.Cartesian3.add(
    from,
    Cesium.Cartesian3.multiplyByScalar(segment, t, new Cesium.Cartesian3()),
    new Cesium.Cartesian3(),
  );
  return Cesium.Cartesian3.magnitude(closest);
}

/**
 * 离线 CesiumJS 场景。
 *   · baseLayer: false + EllipsoidTerrainProvider —— 不访问任何在线底图 / 地形 / Ion 服务；
 *   · 默认只画地球与当前任务的地面站；
 *   · 只有选中某条窗口时才向后端要这一颗星的轨迹（绝不全量加载）；
 *   · 地固系 / 惯性系切换只改变实体的坐标表达，不动相机参考系
 *     （Cesium 的 globe 不支持旋转相机参考系，会在渲染里抛 NaN）。
 */
export function CesiumViewer({ stations, selectedWindow, layers, frame, referenceTime, cursorMs }: CesiumViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<Cesium.Viewer | null>(null);
  const satArrowRef = useRef<HTMLDivElement | null>(null);
  const satArrowSvgRef = useRef<SVGSVGElement | null>(null);
  const earthArrowRef = useRef<HTMLDivElement | null>(null);
  const earthArrowSvgRef = useRef<SVGSVGElement | null>(null);
  const stationEntitiesRef = useRef<Cesium.Entity[]>([]);
  const trackEntitiesRef = useRef<Cesium.Entity[]>([]);
  const cacheRef = useRef<{ key: string; frame: SceneFrame; points: TrackPoint[] } | null>(null);
  /** 当前画出来的轨道：供游标插值使用 */
  const trackRef = useRef<{ points: TrackPoint[]; frame: SceneFrame; stationPosition: Cesium.Cartesian3 | null } | null>(null);
  const satelliteEntityRef = useRef<Cesium.Entity | null>(null);
  const beamEntityRef = useRef<Cesium.Entity | null>(null);

  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  /**
   * 惯性系：ECEF -> 准惯性系的旋转矩阵（绕极轴转一个恒星时角，只旋转、不平移）。
   * 卫星轨迹用后端给的 GCRS 坐标；地面站用这个矩阵旋过去，
   * 两者相差约 0.4°（GCRS 与平春分点的岁差），对可视化无影响。
   */
  const fixedToInertial = useMemo(() => {
    if (frame !== "eci") return null;
    const date = Cesium.JulianDate.fromIso8601(referenceTime ?? new Date().toISOString());
    const rotation = Cesium.Matrix3.fromRotationZ(greenwichSiderealTime(date));
    return Cesium.Matrix4.fromRotationTranslation(rotation, Cesium.Cartesian3.ZERO, new Cesium.Matrix4());
  }, [frame, referenceTime]);

  const toWorld = useCallback(
    (lon: number, lat: number, height: number) => {
      const raw = Cesium.Cartesian3.fromDegrees(lon, lat, height);
      return fixedToInertial
        ? Cesium.Matrix4.multiplyByPoint(fixedToInertial, raw, new Cesium.Cartesian3())
        : raw;
    },
    [fixedToInertial],
  );

  /* ---------------- 初始化 Viewer（一次） ---------------- */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let viewer: Cesium.Viewer;
    try {
      viewer = new Cesium.Viewer(container, {
        baseLayer: false,
        terrainProvider: new Cesium.EllipsoidTerrainProvider(),
        animation: false,
        timeline: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        sceneModePicker: false,
        navigationHelpButton: false,
        fullscreenButton: false,
        infoBox: false,
        selectionIndicator: false,
        skyBox: false,
        skyAtmosphere: false,
        shouldAnimate: false,
        requestRenderMode: true,
        maximumRenderTimeChange: Number.POSITIVE_INFINITY,
      });
    } catch (rawError) {
      setError("Cesium 初始化失败（当前环境可能不支持 WebGL）：" + String(rawError));
      return;
    }

    // 高 DPI：按物理像素渲染（否则 150%/200% 缩放下整屏文字都会发虚）
    const applyResolution = () => {
      const dpr = Math.max(1, Math.min(MAX_RESOLUTION_SCALE, window.devicePixelRatio || 1));
      viewer.resolutionScale = dpr;
    };
    applyResolution();
    window.addEventListener("resize", applyResolution);
    if (ENABLE_FXAA) viewer.scene.postProcessStages.fxaa.enabled = true;

    viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#05080b");
    viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#0b141b");
    viewer.scene.globe.showGroundAtmosphere = false;
    viewer.scene.globe.enableLighting = false;
    const controller = viewer.scene.screenSpaceCameraController;
    controller.minimumZoomDistance = MIN_ZOOM_M;
    controller.maximumZoomDistance = MAX_ZOOM_M;
    // 关掉 Cesium 默认滚轮缩放（每格直接跳一大截，很容易缩过头），改成下面的自定义比例缩放
    controller.zoomEventTypes = [];
    if (viewer.cesiumWidget?.creditContainer instanceof HTMLElement) {
      viewer.cesiumWidget.creditContainer.style.display = "none";
    }
    viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(HOME.lon, HOME.lat, HOME.height),
    });

    // 自定义滚轮缩放：按当前视高的百分比推进，并夹在可视范围内
    const canvas = viewer.scene.canvas;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const height = viewer.camera.positionCartographic.height;
      if (!Number.isFinite(height) || height <= 0) return;
      const magnitude = Math.min(0.18, Math.max(0.03, Math.abs(event.deltaY) / 500));
      const target = Cesium.Math.clamp(height * (1 + magnitude * (event.deltaY > 0 ? 1 : -1)), MIN_ZOOM_M, MAX_ZOOM_M);
      const delta = target - height;
      if (Math.abs(delta) < 1) return;
      if (delta > 0) viewer.camera.zoomOut(delta);
      else viewer.camera.zoomIn(-delta);
      viewer.scene.requestRender();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });

    // 屏幕外指示箭头：卫星 / 地球不在视野里时贴着边缘指方向
    const placeArrow = (
      container: HTMLDivElement | null,
      svg: SVGSVGElement | null,
      world: Cesium.Cartesian3 | null,
    ) => {
      if (!container || !svg) return;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (!world || width < 40 || height < 40) {
        container.style.display = "none";
        return;
      }
      // 边缘留白：左右 34、上 28、下 58（避开底部图例条，箭头文字不被裁掉）
      const marginX = 34;
      const marginTop = 28;
      const marginBottom = 58;
      const projected = Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, world);
      if (
        projected &&
        projected.x > marginX &&
        projected.x < width - marginX &&
        projected.y > marginTop &&
        projected.y < height - marginBottom
      ) {
        container.style.display = "none";
        return;
      }
      const camera = viewer.camera;
      const direction = Cesium.Cartesian3.normalize(
        Cesium.Cartesian3.subtract(world, camera.positionWC, new Cesium.Cartesian3()),
        new Cesium.Cartesian3(),
      );
      let dx = Cesium.Cartesian3.dot(direction, camera.rightWC);
      let dy = Cesium.Cartesian3.dot(direction, camera.upWC);
      const dz = Cesium.Cartesian3.dot(direction, camera.directionWC);
      if (dz < 0) {
        dx = -dx;
        dy = -dy;
      }
      let length = Math.hypot(dx, dy);
      if (length < 1e-6) {
        dx = 0;
        dy = 1;
        length = 1;
      }
      const ux = dx / length;
      const uy = dy / length;
      const centerX = width / 2;
      const centerY = (marginTop + (height - marginBottom)) / 2;
      const halfWidth = width / 2 - marginX;
      const halfHeight = (height - marginBottom - marginTop) / 2;
      const scale = Math.min(
        halfWidth / Math.max(Math.abs(ux), 1e-6),
        halfHeight / Math.max(Math.abs(uy), 1e-6),
      );
      container.style.display = "flex";
      container.style.left = centerX + ux * scale + "px";
      container.style.top = centerY - uy * scale + "px";
      svg.style.transform = "rotate(" + (Math.atan2(-uy, ux) * 180) / Math.PI + "deg)";
    };

    const updateIndicators = () => {
      const satellite = satelliteEntityRef.current;
      const satellitePosition =
        satellite?.position?.getValue(viewer.clock.currentTime) ?? null;
      placeArrow(satArrowRef.current, satArrowSvgRef.current, satellitePosition ?? null);
      placeArrow(earthArrowRef.current, earthArrowSvgRef.current, Cesium.Cartesian3.ZERO);
    };
    const removePostRender = viewer.scene.postRender.addEventListener(updateIndicators);

    viewerRef.current = viewer;
    setReady(true);

    return () => {
      window.removeEventListener("resize", applyResolution);
      canvas.removeEventListener("wheel", onWheel);
      removePostRender();
      stationEntitiesRef.current = [];
      trackEntitiesRef.current = [];
      cacheRef.current = null;
      viewerRef.current = null;
      viewer.destroy();
    };
  }, []);

  /* ---------------- 地面站实体 ---------------- */
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !ready) return;

    stationEntitiesRef.current.forEach((entity) => viewer.entities.remove(entity));
    stationEntitiesRef.current = stations.map((station) => {
      const position = toWorld(station.lon, station.lat, station.altM);
      return viewer.entities.add({
        name: station.name,
        position,
        point: {
          pixelSize: 7,
          color: Cesium.Color.fromCssColorString(station.color ?? "#4fa3c0"),
          outlineColor: Cesium.Color.fromCssColorString("#041419"),
          outlineWidth: 1,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: station.name,
          font: LABEL_FONT_PX + "px monospace",
          scale: LABEL_SCALE,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          fillColor: Cesium.Color.fromCssColorString("#cfdae4"),
          outlineColor: Cesium.Color.fromCssColorString("#05080b"),
          outlineWidth: 2,
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString("#0b1218b0"),
          pixelOffset: new Cesium.Cartesian2(0, -14),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    });
    viewer.scene.requestRender();
  }, [stations, ready, toWorld]);

  /* ---------------- 选中窗口 -> 只取这一颗星的轨迹 ---------------- */
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !ready) return;

    trackEntitiesRef.current.forEach((entity) => viewer.entities.remove(entity));
    trackEntitiesRef.current = [];
    satelliteEntityRef.current = null;
    beamEntityRef.current = null;
    trackRef.current = null;

    if (!selectedWindow) {
      cacheRef.current = null;
      trackRef.current = null;
      satelliteEntityRef.current = null;
      beamEntityRef.current = null;
      viewer.scene.requestRender();
      return;
    }

    const startMs = Date.parse(selectedWindow.startTime);
    const fromIso = new Date(startMs - 45 * 60 * 1000).toISOString();
    const toIso = new Date(startMs + (selectedWindow.duration + 45 * 60) * 1000).toISOString();
    const pointsKey = selectedWindow.id + "|" + selectedWindow.satellite + "|" + selectedWindow.satId;

    let cancelled = false;

    const draw = (points: TrackPoint[], fly: boolean) => {
      if (cancelled || points.length < 2) return;

      const orbitPositions = points.map((point) =>
        frame === "eci" && typeof point.x === "number"
          ? new Cesium.Cartesian3(point.x * 1000, (point.y ?? 0) * 1000, (point.z ?? 0) * 1000)
          : Cesium.Cartesian3.fromDegrees(point.lon, point.lat, point.alt * 1000),
      );
      const groundPositions = points.map((point) => toWorld(point.lon, point.lat, 1000));

      if (layers.orbit) {
        trackEntitiesRef.current.push(
          viewer.entities.add({
            name: selectedWindow.satellite + " 轨道",
            polyline: {
              positions: orbitPositions,
              width: 2.5,
              arcType: Cesium.ArcType.NONE,
              material: new Cesium.ColorMaterialProperty(Cesium.Color.fromCssColorString("#67b9d5").withAlpha(0.9)),
              // 被地球挡住的弧段用虚影显示，工程视角下始终能看全轨道
              depthFailMaterial: new Cesium.PolylineDashMaterialProperty({
                color: Cesium.Color.fromCssColorString("#67b9d5").withAlpha(0.28),
                dashLength: 6,
              }),
            },
          }),
        );
        // 轨迹点：部分无头/软件渲染环境对 polyline 支持不好时，点阵也能看清轨道
        const step = Math.max(1, Math.round(points.length / 48));
        points.forEach((point, index) => {
          if (index % step !== 0) return;
          trackEntitiesRef.current.push(
            viewer.entities.add({
              position:
                frame === "eci" && typeof point.x === "number"
                  ? new Cesium.Cartesian3(point.x * 1000, (point.y ?? 0) * 1000, (point.z ?? 0) * 1000)
                  : Cesium.Cartesian3.fromDegrees(point.lon, point.lat, point.alt * 1000),
              point: {
                pixelSize: 3,
                color: Cesium.Color.fromCssColorString("#8fd0e8").withAlpha(0.85),
                disableDepthTestDistance: Number.POSITIVE_INFINITY,
              },
            }),
          );
        });
      }

      if (layers.subpoint) {
        trackEntitiesRef.current.push(
          viewer.entities.add({
            name: selectedWindow.satellite + " 星下点",
            polyline: {
              positions: groundPositions,
              width: 1.4,
              clampToGround: true,
              material: new Cesium.PolylineDashMaterialProperty({
                color: Cesium.Color.fromCssColorString("#c8a45c").withAlpha(0.8),
                dashLength: 12,
              }),
            },
          }),
        );
      }

      // 选择窗口起点附近的位置画卫星 + 地面站波束
      const nearest = points.reduce((best, point) =>
        Math.abs(Date.parse(point.t) - startMs) < Math.abs(Date.parse(best.t) - startMs) ? point : best,
      points[0]);
      const satellitePosition =
        frame === "eci" && typeof nearest.x === "number"
          ? new Cesium.Cartesian3(nearest.x * 1000, (nearest.y ?? 0) * 1000, (nearest.z ?? 0) * 1000)
          : Cesium.Cartesian3.fromDegrees(nearest.lon, nearest.lat, nearest.alt * 1000);

      const satelliteEntity = viewer.entities.add({
        name: selectedWindow.satellite,
        position: satellitePosition,
          point: {
            pixelSize: 8,
            color: Cesium.Color.fromCssColorString("#c8a45c"),
            outlineColor: Cesium.Color.fromCssColorString("#041419"),
            outlineWidth: 1,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: selectedWindow.satellite,
            font: LABEL_FONT_PX + "px monospace",
            scale: LABEL_SCALE,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            fillColor: Cesium.Color.fromCssColorString("#f2d9a4"),
            outlineColor: Cesium.Color.fromCssColorString("#05080b"),
            outlineWidth: 2,
            showBackground: true,
            backgroundColor: Cesium.Color.fromCssColorString("#0b1218b0"),
        pixelOffset: new Cesium.Cartesian2(0, -16),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      });
      satelliteEntityRef.current = satelliteEntity;
      trackEntitiesRef.current.push(satelliteEntity);

      let stationPosition: Cesium.Cartesian3 | null = null;
      const station = stations.find((item) => item.name === selectedWindow.station);
      if (station) {
        stationPosition = toWorld(station.lon, station.lat, station.altM);
        // 防御：站星连线若穿过地球（说明取到的不是同一颗星），宁可不画也不画错
        if (distanceToEarthCenter(stationPosition, satellitePosition) > EARTH_MEAN_RADIUS_M) {
          const beamEntity = viewer.entities.add({
            name: "可见性波束",
            polyline: {
              positions: [stationPosition, satellitePosition],
              width: 1,
              // 直线的站星视线：不按测地线插值，否则 2 个点会被画成沿地表弯出去的弧
              arcType: Cesium.ArcType.NONE,
              material: new Cesium.PolylineDashMaterialProperty({
                color: Cesium.Color.fromCssColorString("#61aa84").withAlpha(0.9),
                dashLength: 10,
              }),
            },
          });
          beamEntityRef.current = beamEntity;
          trackEntitiesRef.current.push(beamEntity);
        }
      }

      trackRef.current = { points, frame, stationPosition };

      if (fly) {
        if (fixedToInertial) {
          // 惯性系：直接框住整段轨道
          const sphere = Cesium.BoundingSphere.fromPoints(orbitPositions);
          viewer.camera.flyToBoundingSphere(sphere, {
            duration: 1.2,
            offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-55), sphere.radius * 2.6),
          });
        } else {
          // 地固系：飞到卫星星下点上方，保证轨道弧段落在可见半球
          viewer.camera.flyTo({
            destination: Cesium.Cartesian3.fromDegrees(
              nearest.lon,
              Math.max(-55, Math.min(55, nearest.lat - 22)),
              9.5e6,
            ),
            orientation: { heading: 0, pitch: Cesium.Math.toRadians(-72), roll: 0 },
            duration: 1.4,
          });
        }
      }
      viewer.scene.requestRender();
    };

    const cached = cacheRef.current;
    const frameChanged = cached !== null && cached.frame !== frame;
    if (cached && cached.key === pointsKey) {
      cacheRef.current = { ...cached, frame };
      draw(cached.points, frameChanged);
      return () => {
        cancelled = true;
      };
    }

    setLoading(true);
    setError(null);
    void fetchSatelliteTrajectory(selectedWindow.satellite, selectedWindow.satId ?? "", fromIso, toIso)
      .then((track) => {
        if (cancelled) return;
        cacheRef.current = { key: pointsKey, frame, points: track.points };
        setLoading(false);
        draw(track.points, true);
      })
      .catch((rawError) => {
        if (cancelled) return;
        setLoading(false);
        setError(String(rawError));
      });

    return () => {
      cancelled = true;
    };
  }, [selectedWindow, layers.orbit, layers.subpoint, stations, ready, frame, toWorld, fixedToInertial]);

  /* ---------------- 时间游标 -> 卫星/波束沿轨道移动 ---------------- */
  useEffect(() => {
    const viewer = viewerRef.current;
    const track = trackRef.current;
    if (!viewer || !track || cursorMs === null) return;

    const position = sampleTrack(track.points, cursorMs, frame);
    if (!position) return;

    if (satelliteEntityRef.current) {
      satelliteEntityRef.current.position = new Cesium.ConstantPositionProperty(position);
    }
    const beam = beamEntityRef.current;
    if (beam?.polyline && track.stationPosition) {
      beam.polyline.positions = new Cesium.ConstantProperty([track.stationPosition, position]);
    }
    viewer.scene.requestRender();
  }, [cursorMs, frame, ready, selectedWindow]);

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="absolute inset-0" />

      <div
        ref={satArrowRef}
        className="pointer-events-none absolute z-20 hidden -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-0.5"
        style={{ left: 0, top: 0 }}
        title="卫星不在视野内"
      >
        <svg
          ref={satArrowSvgRef}
          viewBox="0 0 24 24"
          className="h-[18px] w-[18px] text-[#e8c887] drop-shadow-[0_0_3px_rgba(0,0,0,0.9)]"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 12h13M11 6l6 6-6 6" />
        </svg>
        <span className="text-[9px] font-medium text-[#e8c887]">卫星</span>
      </div>

      <div
        ref={earthArrowRef}
        className="pointer-events-none absolute z-20 hidden -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-0.5"
        style={{ left: 0, top: 0 }}
        title="地球不在视野内"
      >
        <svg
          ref={earthArrowSvgRef}
          viewBox="0 0 24 24"
          className="h-[18px] w-[18px] text-[#67b9d5] drop-shadow-[0_0_3px_rgba(0,0,0,0.9)]"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 12h13M11 6l6 6-6 6" />
        </svg>
        <span className="text-[9px] font-medium text-[#67b9d5]">地球</span>
      </div>
      {error ? (
        <div className="absolute inset-x-0 top-10 mx-auto max-w-[420px] rounded-tool border border-danger/40 bg-[rgba(198,111,104,0.12)] px-3 py-2 text-center text-[11px] text-danger">
          {error}
        </div>
      ) : null}
      {loading ? (
        <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-tool border border-line bg-[#0b1218]/90 px-2 py-1 text-[10px] text-muted">
          正在计算 {selectedWindow?.satellite} 的轨迹…
        </div>
      ) : null}
    </div>
  );
}