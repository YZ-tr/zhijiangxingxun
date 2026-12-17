import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Cesium from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import { fetchSatelliteTrajectory } from "../lib/backend";
import weatherRaw from "../data/weather.json";
import type { GroundStation, SceneFrame, SceneLayers, TrackPoint, WindowData } from "../types";

type CesiumViewerProps = {
  stations: GroundStation[];
  selectedWindow: WindowData | null;
  layers: SceneLayers;
  /** 地固系（ECEF）/ 惯性系（GCRS，绘制时转到冻结的地固系） */
  frame: SceneFrame;
  /** 惯性系的参考时刻（ISO）：以该时刻的恒星时为基准 */
  referenceTime: string | null;
  /** 时间游标（ms）：卫星沿轨道移动到该时刻 */
  cursorMs: number | null;
};

const HOME = { lon: 100, lat: 28, height: 2.2e7 };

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

/** 按时间在轨迹上插值出经纬高（用于地固系下的地平线判断） */
function interpolateTrackPoint(points: TrackPoint[], ms: number): TrackPoint | null {
  if (points.length === 0) return null;
  if (ms <= Date.parse(points[0].t)) return points[0];
  const last = points[points.length - 1];
  if (ms >= Date.parse(last.t)) return last;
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
  const a = points[low];
  const b = points[high];
  return {
    t: a.t,
    lat: a.lat + (b.lat - a.lat) * ratio,
    lon: a.lon + (b.lon - a.lon) * ratio,
    alt: a.alt + (b.alt - a.alt) * ratio,
  };
}

/** 在轨迹上按时间插值出卫星位置（线性插值，60 s 采样下足够平滑） */
function sampleTrack(
  points: TrackPoint[],
  ms: number,
  toScene: (point: TrackPoint) => Cesium.Cartesian3,
): Cesium.Cartesian3 | null {
  if (points.length === 0) return null;

  const first = points[0];
  const last = points[points.length - 1];
  if (ms <= Date.parse(first.t)) return toScene(first);
  if (ms >= Date.parse(last.t)) return toScene(last);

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
  return Cesium.Cartesian3.lerp(toScene(points[low]), toScene(points[high]), ratio, new Cesium.Cartesian3());
}

/**
 * 卫星是否在地面站本地地平线以上。
 * 用测地法线判断（等价仰角 > 0°），不能拿"到地心的距离 > 6371 km"来判——
 * 站点自身的地心距是 6356.8（极点）~ 6378.1（赤道），高纬站点会被恒判为不可见。
 */
function isAboveHorizon(station: Cesium.Cartesian3, satellite: Cesium.Cartesian3): boolean {
  const normal = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(station, new Cesium.Cartesian3());
  const toSatellite = Cesium.Cartesian3.normalize(
    Cesium.Cartesian3.subtract(satellite, station, new Cesium.Cartesian3()),
    new Cesium.Cartesian3(),
  );
  return Cesium.Cartesian3.dot(normal, toSatellite) > 0;
}

/**
 * 离线 CesiumJS 场景。
 *   · 底图用随包的 world.jpg（SingleTileImageryProvider）+ EllipsoidTerrainProvider —— 有海陆轮廓，
 *     但不访问任何在线底图 / 地形 / Ion 服务；
 *   · 默认只画地球与当前任务的地面站；
 *   · 只有选中某条窗口时才向后端要这一颗星的轨迹（绝不全量加载）；
 *   · 地固系 / 惯性系切换只改变卫星的坐标表达（惯性系把 GCRS 转回冻结的地固系），
 *     站点与贴图都不动 —— 否则站点会离开自己的经纬度看起来"漂了"半个地球。
 */
export function CesiumViewer({ stations, selectedWindow, layers, frame, referenceTime, cursorMs }: CesiumViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<Cesium.Viewer | null>(null);
  /** 云层占位：public/earth/clouds.png；替换该文件即可升级为真实云图 */
  const cloudLayerRef = useRef<Cesium.ImageryLayer | null>(null);
  /** 环境包 ERA5 站点天气：station_id -> 逐小时记录 */
  const weatherRef = useRef<Map<string, { t: number; tcc: number; lcc: number; tp: number }[]>>(new Map());
  const cloudEntitiesRef = useRef<Cesium.Entity[]>([]);
  const [weatherReady, setWeatherReady] = useState(false);
  const satArrowRef = useRef<HTMLDivElement | null>(null);
  const satArrowSvgRef = useRef<SVGSVGElement | null>(null);
  const earthArrowRef = useRef<HTMLDivElement | null>(null);
  const earthArrowSvgRef = useRef<SVGSVGElement | null>(null);
  /** 屏幕空间观测线：绕开 Entity/深度裁剪，保证播放时始终可见 */
  const beamOverlayRef = useRef<HTMLDivElement | null>(null);
  const stationEntitiesRef = useRef<Cesium.Entity[]>([]);
  const trackEntitiesRef = useRef<Cesium.Entity[]>([]);
  const cacheRef = useRef<{ key: string; frame: SceneFrame; points: TrackPoint[] } | null>(null);
  /** 当前画出来的轨道：供游标插值使用 */
  const trackRef = useRef<{
    points: TrackPoint[];
    frame: SceneFrame;
    stationPosition: Cesium.Cartesian3 | null;
    stationEcef: Cesium.Cartesian3 | null;
  } | null>(null);
  const satelliteEntityRef = useRef<Cesium.Entity | null>(null);
  const beamEntityRef = useRef<Cesium.Entity | null>(null);

  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  /**
   * 惯性系：把后端给的 GCRS 坐标转到「以参考时刻冻结的地固系」。
   *
   * Cesium 的 globe 只能钉在地固系、本体转不动。早先的做法是反过来把站点旋进惯性系，
   * 站点就会离开自己的经纬度（贴图上最多偏半个地球），看上去就是"站漂了"。
   * 这里改成：站点/贴图都不动，用 Rz(-GMST) 把卫星轨道转回来。
   * 星-站相对几何完全不变，站点仍然压在自己的真实位置上。
   */
  const inertialToFixed = useMemo(() => {
    if (frame !== "eci") return null;
    const date = Cesium.JulianDate.fromIso8601(referenceTime ?? new Date().toISOString());
    const rotation = Cesium.Matrix3.fromRotationZ(-greenwichSiderealTime(date));
    return Cesium.Matrix4.fromRotationTranslation(rotation, Cesium.Cartesian3.ZERO, new Cesium.Matrix4());
  }, [frame, referenceTime]);

  const toWorld = useCallback(
    (lon: number, lat: number, height: number) => Cesium.Cartesian3.fromDegrees(lon, lat, height),
    [],
  );

  /** 轨迹点 -> 场景坐标（惯性系下把 GCRS 转回冻结地固系，其余情况直接按经纬高） */
  const toScene = useCallback(
    (point: TrackPoint) => {
      if (frame === "eci" && typeof point.x === "number") {
        const eci = new Cesium.Cartesian3(point.x * 1000, (point.y ?? 0) * 1000, (point.z ?? 0) * 1000);
        return inertialToFixed
          ? Cesium.Matrix4.multiplyByPoint(inertialToFixed, eci, new Cesium.Cartesian3())
          : eci;
      }
      return Cesium.Cartesian3.fromDegrees(point.lon, point.lat, point.alt * 1000);
    },
    [frame, inertialToFixed],
  );

  /**
   * 全适应（CATIA 风格）：
   * 地球 + 当前卫星 + 地面站一起框进视野；即使相机被甩到地球背面/地下，
   * 也能一键回到可读的全局视角。
   */
  const fitAll = useCallback(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const sphere = new Cesium.BoundingSphere(
      Cesium.Cartesian3.ZERO,
      Cesium.Ellipsoid.WGS84.maximumRadius * 1.02,
    );
    const time = viewer.clock.currentTime;
    const satellitePosition = satelliteEntityRef.current?.position?.getValue(time);
    const focus: Cesium.BoundingSphere[] = [sphere];
    if (satellitePosition) {
      focus.push(new Cesium.BoundingSphere(satellitePosition, 1.0e5));
    }
    for (const station of stationEntitiesRef.current) {
      const position = station.position?.getValue(time);
      if (position) focus.push(new Cesium.BoundingSphere(position, 1.0e5));
    }
    const total = focus.reduce(
      (acc, item) => Cesium.BoundingSphere.union(acc, item, new Cesium.BoundingSphere()),
      focus[0],
    );
    viewer.camera.flyToBoundingSphere(total, {
      duration: 0.75,
      offset: new Cesium.HeadingPitchRange(
        0,
        Cesium.Math.toRadians(-90),
        Math.max(total.radius * 2.55, Cesium.Ellipsoid.WGS84.maximumRadius * 2.2),
      ),
    });
    viewer.scene.requestRender();
  }, []);

  /* ---------------- 初始化 Viewer（一次） ---------------- */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    /*
     * 离线地球贴图：public/earth/world.jpg（Vite 原样复制到 dist/earth/）。
     * 4096×2048 等经纬度贴图，够看清海陆轮廓，又不需要任何在线瓦片 / Ion 服务。
     * nightAlpha = 0.6：夜半球只压暗到六成，否则整片大陆看不见。
     */
    const globeImagery = new Cesium.ImageryLayer(
      new Cesium.SingleTileImageryProvider({
        url: "/earth/world.jpg",
        // 单张贴图必须显式给尺寸（Cesium 不会解析图片头），要和 world.jpg 一致
        tileWidth: 4096,
        tileHeight: 2048,
        rectangle: Cesium.Rectangle.MAX_VALUE,
      }),
    );
    globeImagery.nightAlpha = 0.76;

    let viewer: Cesium.Viewer;
    try {
      viewer = new Cesium.Viewer(container, {
        baseLayer: globeImagery,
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
    viewer.scene.globe.depthTestAgainstTerrain = false;
    // 云层占位：与底图同一套离线单张纹理；图层先创建但默认隐藏，
    // 后续把 public/earth/clouds.png 换成真实云图即可，不需改 UI。
    try {
      const cloudLayer = new Cesium.ImageryLayer(
        new Cesium.SingleTileImageryProvider({
          url: "/earth/clouds.png",
          tileWidth: 2048,
          tileHeight: 1024,
          rectangle: Cesium.Rectangle.MAX_VALUE,
        }),
      );
      cloudLayer.alpha = 0.52;
      cloudLayer.brightness = 1.05;
      cloudLayer.show = false;
      viewer.imageryLayers.add(cloudLayer);
      cloudLayerRef.current = cloudLayer;
    } catch (cloudError) {
      // 云层是可选展示，不应阻塞地球与轨道
      console.warn("云层贴图加载失败（可替换 public/earth/clouds.png）", cloudError);
    }
    // 晨昏线：太阳方向取自场景时钟（下面有把时钟对齐到任务时刻的 effect）
    viewer.scene.globe.enableLighting = true;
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

      // 屏幕空间观测线：即使 3D Entity 被地球深度裁剪/属性更新丢失，也能看见站星连线。
      const line = beamOverlayRef.current;
      const stationPosition = trackRef.current?.stationPosition ?? null;
      if (line && stationPosition && satellitePosition) {
        const a = Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, stationPosition);
        const b = Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, satellitePosition);
        if (a && b) {
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const length = Math.hypot(dx, dy);
          line.style.display = length > 2 ? "block" : "none";
          line.style.left = a.x + "px";
          line.style.top = a.y + "px";
          line.style.width = length + "px";
          line.style.transform = "rotate(" + Math.atan2(dy, dx) + "rad)";
        } else {
          line.style.display = "none";
        }
      } else if (line) {
        line.style.display = "none";
      }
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

  /* ---------------- 晨昏线：把场景时钟对齐到正在看的时刻 ---------------- */
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !ready) return;

    // 惯性系下地球本体不跟着转（贴图恒为地固系），画晨昏线会和物体对不上，所以只在
    // "万物都以地固系表达"的 ECEF 模式下开光照。
    viewer.scene.globe.enableLighting = frame === "ecef";

    // 太阳方向取自场景时钟，不取真实时间 —— 否则回放 7 月的计划会出现 11 月的晨昏线
    const iso = selectedWindow?.startTime ?? referenceTime;
    const ms = cursorMs ?? (iso ? Date.parse(iso) : Number.NaN);
    if (Number.isFinite(ms)) {
      viewer.clock.currentTime = Cesium.JulianDate.fromDate(new Date(ms));
    }
    viewer.scene.requestRender();
  }, [ready, frame, cursorMs, selectedWindow, referenceTime]);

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
          // 不再穿透地球显示，避免"站点其实在背面却以为在正面"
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
        },
      });
    });

    // 站点在球背面时，点会被球体挡住，但标签会"从球缘露出一截"，屏幕上就是半个 "STA-"。
    // 每帧用椭球遮挡测试把背面站点的标签关掉，保证要么完整显示、要么不显示。
    const scene = viewer.scene;
    const showOn = new Cesium.ConstantProperty(true);
    const showOff = new Cesium.ConstantProperty(false);
    const syncLabelVisibility = () => {
      const occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, scene.camera.positionWC);
      const time = viewer.clock.currentTime;
      for (const entity of stationEntitiesRef.current) {
        const position = entity.position?.getValue(time);
        if (position && entity.label) {
          entity.label.show = occluder.isPointVisible(position) ? showOn : showOff;
        }
      }
    };
    const removeVisibilityListener = scene.preRender.addEventListener(syncLabelVisibility);
    viewer.scene.requestRender();
    return () => {
      removeVisibilityListener();
    };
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

      const orbitPositions = points.map((point) => toScene(point));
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
              position: toScene(point),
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
      const satellitePosition = toScene(nearest);

      // "TBA - TO BE ASSIGNED" 这类占位名要带上编目号才能区分
      const satelliteLabel = /TBA|TO BE ASSIGNED|UNKNOWN/i.test(selectedWindow.satellite)
        ? selectedWindow.satellite + " #" + selectedWindow.satId
        : selectedWindow.satellite;
      const satelliteEntity = viewer.entities.add({
        name: satelliteLabel,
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

      const satelliteEntityRefCurrent = satelliteEntity;
      let stationPosition: Cesium.Cartesian3 | null = null;
      let stationEcef: Cesium.Cartesian3 | null = null;
      const station = stations.find(
        (item) => item.name === selectedWindow.station || item.id === selectedWindow.station,
      ) ?? stations.find((item) => {
        const a = item.id.replace(/^site_/i, "").replace(/^STA-?/i, "").replace(/^0+/, "");
        const b = selectedWindow.station.replace(/^site_/i, "").replace(/^STA-?/i, "").replace(/^0+/, "");
        return a === b || item.name === "STA-" + b.padStart(2, "0");
      });
      if (station) {
        stationPosition = toWorld(station.lon, station.lat, station.altM);
        stationEcef = Cesium.Cartesian3.fromDegrees(station.lon, station.lat, station.altM);
        // 站星视线：用 CallbackProperty 跟随卫星实体，避免播放时属性更新丢失。
        // show 始终为 true；只有游标被拖出观测窗口时才在 cursor effect 里关闭。
        const beamPositions = new Cesium.CallbackProperty(() => {
          const current =
            satelliteEntityRefCurrent.position?.getValue(viewer.clock.currentTime)
            ?? satellitePosition;
          return [stationPosition, current];
        }, false);
        const beamEntity = viewer.entities.add({
          name: "可见性波束",
          show: true,
          polyline: {
            positions: beamPositions,
            width: 2.8,
            // 直线的站星视线：不按测地线插值，否则 2 个点会被画成沿地表弯出去的弧
            arcType: Cesium.ArcType.NONE,
            material: new Cesium.ColorMaterialProperty(
              Cesium.Color.fromCssColorString("#7de0b0").withAlpha(1.0),
            ),
            // 被地球挡住的部分用淡色兜底，站点转到球背面时也能看出方向
            depthFailMaterial: new Cesium.ColorMaterialProperty(
              Cesium.Color.fromCssColorString("#61aa84").withAlpha(0.55),
            ),
          },
        });
        beamEntityRef.current = beamEntity;
        trackEntitiesRef.current.push(beamEntity);
      }

      trackRef.current = { points, frame, stationPosition, stationEcef };

      if (fly) {
        // 惯性系里卫星也是转回地固系画的，两种模式几何一致：
        // 同时框住「地面站 + 卫星」，保证波束一定在画面里
        const focus: Cesium.Cartesian3[] = [satellitePosition];
        if (stationPosition) focus.push(stationPosition);
        const sphere = Cesium.BoundingSphere.fromPoints(focus);
        viewer.camera.flyToBoundingSphere(sphere, {
          duration: 1.3,
          offset: new Cesium.HeadingPitchRange(
            0,
            Cesium.Math.toRadians(-52),
            Math.max(2.2e6, sphere.radius * 3.4),
          ),
        });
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
  }, [selectedWindow, layers.orbit, layers.subpoint, stations, ready, frame, toWorld, toScene]);

  /* ---------------- 环境包 ERA5 站点天气（构建期内置，避免 Tauri fetch 失败） ---------------- */
  useEffect(() => {
    const map = new Map<string, { t: number; tcc: number; lcc: number; tp: number }[]>();
    for (const [key, rows] of Object.entries(weatherRaw as Record<string, { t: string; tcc: number; lcc: number; tp: number }[]>)) {
      const list = rows
        .map((row) => ({ t: Date.parse(row.t), tcc: row.tcc, lcc: row.lcc, tp: row.tp }))
        .filter((row) => Number.isFinite(row.t))
        .sort((a, b) => a.t - b.t);
      if (list.length) map.set(key, list);
    }
    weatherRef.current = map;
    setWeatherReady(map.size > 0);
  }, []);

  /* ---------------- 站点云量图层 ---------------- */
  const weatherHour = useMemo(() => {
    const timeMs = cursorMs
      ?? (selectedWindow ? Date.parse(selectedWindow.startTime) : referenceTime ? Date.parse(referenceTime) : Date.now());
    return Math.floor(timeMs / 3_600_000);
  }, [cursorMs, selectedWindow, referenceTime]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !ready) return;
    cloudEntitiesRef.current.forEach((entity) => viewer.entities.remove(entity));
    cloudEntitiesRef.current = [];
    if (!layers.clouds || !weatherReady) {
      viewer.scene.requestRender();
      return;
    }

    const timeMs = weatherHour * 3_600_000;
    for (const station of stations) {
      const key = String(station.id).replace(/^site_/i, "").replace(/^STA-?/i, "").replace(/^0+/, "") || "0";
      const series = weatherRef.current.get(key) ?? weatherRef.current.get(String(station.id));
      if (!series?.length) continue;
      let nearest = series[0];
      for (const item of series) {
        if (Math.abs(item.t - timeMs) < Math.abs(nearest.t - timeMs)) nearest = item;
      }
      // 低云在低仰角更关键；这里用总云量做主视觉，降水单独提高不透明度。
      const cover = Math.max(0, Math.min(1, nearest.tcc));
      const alpha = Math.max(0.04, cover * layers.cloudOpacity);
      const rainy = nearest.tp > 0 ? 0.18 : 0;
      const radius = 110_000 + cover * 150_000;
      const entity = viewer.entities.add({
        name: station.name + " 云量 " + Math.round(cover * 100) + "%",
        position: toWorld(station.lon, station.lat, 5000),
        ellipse: {
          semiMajorAxis: radius,
          semiMinorAxis: radius * 0.72,
          height: 6000,
          material: Cesium.Color.WHITE.withAlpha(Math.min(0.72, alpha + rainy)),
          outline: false,
        },
      });
      cloudEntitiesRef.current.push(entity);
    }
    viewer.scene.requestRender();
  }, [layers.clouds, layers.cloudOpacity, weatherReady, weatherHour, selectedWindow, referenceTime, stations, ready, toWorld]);

  /* ---------------- 云层开关（贴图占位） ---------------- */
  useEffect(() => {
    const layer = cloudLayerRef.current;
    if (!layer) return;
    // 有 ERA5 站点云量时隐藏静态占位图，避免“真数据 + 假云图”叠在一起。
    layer.show = layers.clouds && !weatherReady;
    layer.alpha = layers.cloudOpacity;
    viewerRef.current?.scene.requestRender();
  }, [layers.clouds, layers.cloudOpacity, weatherReady, ready]);

  /* ---------------- 全适应：按钮 / F / Home / 双击空白 ---------------- */
  useEffect(() => {
    if (!ready) return;
    const viewer = viewerRef.current;
    if (!viewer) return;

    const onFitEvent = () => fitAll();
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key === "Home" || event.key.toLowerCase() === "f") {
        event.preventDefault();
        fitAll();
      }
    };
    const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction((event: Cesium.ScreenSpaceEventHandler.PositionedEvent) => {
      // 双击空白才全适应；双击卫星/站点保持拾取行为
      if (!viewer.scene.pick(event.position)) fitAll();
    }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

    window.addEventListener("scene-fit-all", onFitEvent);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scene-fit-all", onFitEvent);
      window.removeEventListener("keydown", onKeyDown);
      handler.destroy();
    };
  }, [ready, fitAll]);

  /* ---------------- 时间游标 -> 卫星/波束沿轨道移动 ---------------- */
  useEffect(() => {
    const viewer = viewerRef.current;
    const track = trackRef.current;
    if (!viewer || !track || cursorMs === null) return;

    const position = sampleTrack(track.points, cursorMs, toScene);
    if (!position) return;

    if (satelliteEntityRef.current) {
      satelliteEntityRef.current.position = new Cesium.ConstantPositionProperty(position);
    }
    const beam = beamEntityRef.current;
    if (beam?.polyline && track.stationPosition) {
      // beam.polyline.positions 是 CallbackProperty，已经直接跟随卫星实体；
      // 这里只负责窗口内/外 show 的切换，避免播放时反复替换 Property。
      const windowStart = selectedWindow ? Date.parse(selectedWindow.startTime) : Number.NaN;
      const windowEnd = selectedWindow
        ? windowStart + selectedWindow.duration * 1000
        : Number.NaN;
      const insideWindow =
        Number.isFinite(windowStart) &&
        cursorMs >= windowStart - 1000 &&
        cursorMs <= windowEnd + 1000;
      const point = interpolateTrackPoint(track.points, cursorMs);
      if (insideWindow) {
        beam.show = true;
      } else if (track.stationEcef && point) {
        const satelliteEcef = Cesium.Cartesian3.fromDegrees(point.lon, point.lat, point.alt * 1000);
        beam.show = isAboveHorizon(track.stationEcef, satelliteEcef);
      }
    }
    viewer.scene.requestRender();
  }, [cursorMs, frame, ready, selectedWindow, toScene]);

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="absolute inset-0" />
      {/* 屏幕空间观测线：HTML 图层，位于 Cesium canvas 与标签之上 */}
      <div
        ref={beamOverlayRef}
        className="pointer-events-none absolute z-30"
        style={{
          display: "none",
          height: 2,
          background: "#7de0b0",
          boxShadow: "0 0 5px rgba(125,224,176,0.9)",
          transformOrigin: "0 50%",
          opacity: 0.95,
        }}
      />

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