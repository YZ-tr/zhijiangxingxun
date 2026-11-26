import { useEffect, useRef, useState } from "react";
import * as Cesium from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import { fetchSatelliteTrajectory } from "../lib/backend";
import type { GroundStation, SceneLayers, TrackPoint, WindowData } from "../types";

type CesiumViewerProps = {
  stations: GroundStation[];
  selectedWindow: WindowData | null;
  layers: SceneLayers;
};

const HOME = { lon: 100, lat: 28, height: 2.2e7 };

/**
 * 离线 CesiumJS 场景。
 *   · baseLayer: false + EllipsoidTerrainProvider —— 不访问任何在线底图 / 地形 / Ion 服务；
 *   · 默认只画地球与当前任务的地面站；
 *   · 只有选中某条窗口时才向后端要这一颗星的轨迹（绝不全量加载）。
 */
export function CesiumViewer({ stations, selectedWindow, layers }: CesiumViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<Cesium.Viewer | null>(null);
  const stationEntitiesRef = useRef<Cesium.Entity[]>([]);
  const trackEntitiesRef = useRef<Cesium.Entity[]>([]);
  const cacheRef = useRef<{ key: string; points: TrackPoint[] } | null>(null);

  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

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

    viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#05080b");
    viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#0b141b");
    viewer.scene.globe.showGroundAtmosphere = false;
    viewer.scene.globe.enableLighting = false;
    viewer.scene.screenSpaceCameraController.minimumZoomDistance = 5e5;
    if (viewer.cesiumWidget?.creditContainer instanceof HTMLElement) {
      viewer.cesiumWidget.creditContainer.style.display = "none";
    }
    viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(HOME.lon, HOME.lat, HOME.height),
    });

    viewerRef.current = viewer;
    setReady(true);

    return () => {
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
      const position = Cesium.Cartesian3.fromDegrees(station.lon, station.lat, station.altM);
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
          font: "11px monospace",
          fillColor: Cesium.Color.fromCssColorString("#aab7c3"),
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString("#0b1218cc"),
          pixelOffset: new Cesium.Cartesian2(0, -14),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    });
  }, [stations, ready]);

  /* ---------------- 选中窗口 -> 只取这一颗星的轨迹 ---------------- */
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !ready) return;

    trackEntitiesRef.current.forEach((entity) => viewer.entities.remove(entity));
    trackEntitiesRef.current = [];

    if (!selectedWindow) {
      cacheRef.current = null;
      viewer.scene.requestRender();
      return;
    }

    const startMs = Date.parse(selectedWindow.startTime);
    const fromIso = new Date(startMs - 45 * 60 * 1000).toISOString();
    const toIso = new Date(startMs + (selectedWindow.duration + 45 * 60) * 1000).toISOString();
    const key = selectedWindow.id + "|" + selectedWindow.satellite;

    let cancelled = false;

    const draw = (points: TrackPoint[], fly: boolean) => {
      if (cancelled || points.length < 2) return;
      const orbitPositions = points.map((point) => Cesium.Cartesian3.fromDegrees(point.lon, point.lat, point.alt * 1000));
      const groundPositions = points.map((point) => Cesium.Cartesian3.fromDegrees(point.lon, point.lat, 1000));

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
      }
      // 轨迹点：部分无头/软件渲染环境对 polyline 支持不好时，点阵也能看清轨道
      const step = Math.max(1, Math.round(points.length / 48));
      points.forEach((point, index) => {
        if (index % step !== 0) return;
        trackEntitiesRef.current.push(
          viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(point.lon, point.lat, point.alt * 1000),
            point: {
              pixelSize: 3,
              color: Cesium.Color.fromCssColorString("#8fd0e8").withAlpha(0.85),
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          }),
        );
      });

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
      const satellitePosition = Cesium.Cartesian3.fromDegrees(nearest.lon, nearest.lat, nearest.alt * 1000);

      trackEntitiesRef.current.push(
        viewer.entities.add({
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
            font: "11px monospace",
            fillColor: Cesium.Color.fromCssColorString("#e8c887"),
            showBackground: true,
            backgroundColor: Cesium.Color.fromCssColorString("#0b1218cc"),
            pixelOffset: new Cesium.Cartesian2(0, -16),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }),
      );

      const station = stations.find((item) => item.name === selectedWindow.station);
      if (station) {
        const stationPosition = Cesium.Cartesian3.fromDegrees(station.lon, station.lat, station.altM);
        trackEntitiesRef.current.push(
          viewer.entities.add({
            name: "可见性波束",
            polyline: {
              positions: [stationPosition, satellitePosition],
              width: 1,
              material: new Cesium.PolylineDashMaterialProperty({
                color: Cesium.Color.fromCssColorString("#61aa84").withAlpha(0.9),
                dashLength: 10,
              }),
            },
          }),
        );
      }

      if (fly) {
        // 飞到卫星星下点上方，保证轨道弧段落在可见半球
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(
            nearest.lon,
            Math.max(-55, Math.min(55, nearest.lat - 22)),
            9.5e6,
          ),
          orientation: {
            heading: 0,
            pitch: Cesium.Math.toRadians(-72),
            roll: 0,
          },
          duration: 1.4,
        });
      }
      viewer.scene.requestRender();
    };

    const cached = cacheRef.current;
    if (cached && cached.key === key) {
      draw(cached.points, false);
      return () => {
        cancelled = true;
      };
    }

    setLoading(true);
    setError(null);
    void fetchSatelliteTrajectory(selectedWindow.satellite, fromIso, toIso)
      .then((track) => {
        if (cancelled) return;
        cacheRef.current = { key, points: track.points };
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
  }, [selectedWindow, layers.orbit, layers.subpoint, stations, ready]);

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="absolute inset-0" />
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