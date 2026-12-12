import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';

import type { OfficeEffectItem } from '../../hooks/useOfficeEffects';

interface OfficeEffectsProps {
  effects: OfficeEffectItem[];
}

const CONFETTI_PIECES = [
  { left: '42%', color: '#f4c95d', delay: '0ms' },
  { left: '49%', color: '#22c55e', delay: '60ms' },
  { left: '56%', color: '#3b82f6', delay: '120ms' },
  { left: '63%', color: '#f97316', delay: '40ms' },
  { left: '70%', color: '#e11d48', delay: '160ms' },
];

const FLIGHT_DURATION_MS = 1050;
const TRAIL_DURATION_MS = 1350;

interface PixelTrajectory {
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  x2: number;
  y2: number;
  svgPath: string;
  flipY: boolean;
}

/**
 * 将百分比工位坐标换算为容器真实像素二次贝塞尔轨迹。
 *
 * 为什么使用真实像素尺寸而非拉伸的 `viewBox="0 0 100 100"`：
 * - 避免扁宽办公室画布把 SVG 虚线笔触横向拉变形；
 * - 让 CSS `offset-path` + `offset-rotate: auto` 严格沿曲线切线飞行，机头永不倒飞。
 */
function buildPixelTrajectory(
  item: Extract<OfficeEffectItem, { kind: 'paper' }>,
  width: number,
  height: number,
): PixelTrajectory {
  const x1 = (item.fromX / 100) * width;
  const y1 = (item.fromY / 100) * height;
  const x2 = (item.toX / 100) * width;
  const y2 = (item.toY / 100) * height;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);

  // 分层弧高：同批多架纸飞机错开弧线高度，避免互相遮挡
  const laneDelta = (item.laneIndex - 1) * 18;
  const baseLift = Math.max(38, Math.min(88, dist * 0.26));
  const cx = (x1 + x2) / 2;
  const cy = Math.max(14, Math.min(y1, y2) - baseLift - laneDelta);

  return {
    x1,
    y1,
    cx,
    cy,
    x2,
    y2,
    svgPath: `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`,
    flipY: dx < 0,
  };
}

/** 精修像素折纸飞机图标（默认机头指向 +X，配合 offset-rotate: auto 自动对齐切线方向）。 */
function PixelPaperPlaneSprite({
  color,
  accentColor,
  flipY,
}: {
  color: string;
  accentColor: string;
  flipY: boolean;
}): ReactElement {
  return (
    <svg
      width="26"
      height="20"
      viewBox="0 0 26 20"
      shapeRendering="crispEdges"
      style={{
        transform: flipY ? 'scaleY(-1)' : undefined,
        filter: 'drop-shadow(0 2px 0 rgba(43, 30, 22, 0.35))',
      }}
    >
      {/* 尾迹小星点 */}
      <rect x="0" y="9" width="2" height="2" fill={color} opacity="0.7" />
      <rect x="3" y="10" width="2" height="2" fill="#fff8e7" opacity="0.85" />
      {/* 上机翼亮面 */}
      <polygon points="5,2 25,10 8,10" fill="#fff8e7" stroke="#2b1e16" strokeWidth="1.4" strokeLinejoin="miter" />
      {/* 中缝折痕高亮 */}
      <polygon points="8,10 25,10 10,13" fill={color} stroke="#2b1e16" strokeWidth="1.2" strokeLinejoin="miter" />
      {/* 下机翼暗面折角 */}
      <polygon points="7,17 25,10 10,13" fill={accentColor} stroke="#2b1e16" strokeWidth="1.4" strokeLinejoin="miter" />
      {/* 机翼高光像素点 */}
      <rect x="12" y="6" width="3" height="1.5" fill={color} opacity="0.75" />
    </svg>
  );
}

/** 办公室瞬时粒子与点对点沟通轨迹层（平滑贝塞尔光轨 + 切线像素纸飞机 + 起落光效 + 验收彩带）。 */
export function OfficeEffects({ effects }: OfficeEffectsProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 960, height: 220 });

  useEffect(() => {
    const el = containerRef.current;
    if (el === null) return;
    const sync = (): void => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize({ width: rect.width, height: rect.height });
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const paperItems = effects.filter(
    (item): item is Extract<OfficeEffectItem, { kind: 'paper' }> => item.kind === 'paper',
  );
  const confettiItems = effects.filter(
    (item): item is Extract<OfficeEffectItem, { kind: 'confetti' }> => item.kind === 'confetti',
  );
  const showInlineLabels = paperItems.length <= 2;

  return (
    <div
      ref={containerRef}
      className="pointer-events-none absolute inset-0 overflow-hidden z-20"
      aria-hidden="true"
    >
      {paperItems.length > 0 ? (
        <svg
          width={size.width}
          height={size.height}
          viewBox={`0 0 ${size.width} ${size.height}`}
          className="absolute inset-0 h-full w-full"
        >
          <defs>
            {paperItems.map((item) => {
              const traj = buildPixelTrajectory(item, size.width, size.height);
              const maskId = `trail-mask-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
              return (
                <mask key={maskId} id={maskId}>
                  <path
                    d={traj.svgPath}
                    pathLength={100}
                    fill="none"
                    stroke="#ffffff"
                    strokeWidth="12"
                    strokeLinecap="round"
                    strokeDasharray="100"
                    style={{
                      animation: `officeTrailMask ${FLIGHT_DURATION_MS}ms cubic-bezier(0.22, 0.72, 0.32, 1) ${item.delayMs}ms forwards`,
                      strokeDashoffset: 100,
                    }}
                  />
                </mask>
              );
            })}
          </defs>
          {paperItems.map((item) => {
            const traj = buildPixelTrajectory(item, size.width, size.height);
            const maskId = `trail-mask-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
            return (
              <g key={`arc-${item.id}`}>
                {/* 柔和底光轨 */}
                <path
                  d={traj.svgPath}
                  pathLength={100}
                  fill="none"
                  stroke={item.color}
                  strokeWidth="6"
                  strokeLinecap="round"
                  strokeDasharray="100"
                  style={{
                    animation: `officeTrailGlow ${TRAIL_DURATION_MS}ms ease-out ${item.delayMs}ms forwards`,
                    opacity: 0,
                  }}
                />
                {/* 随纸飞机尾迹逐段绘出的像素虚线航迹 */}
                <path
                  d={traj.svgPath}
                  pathLength={100}
                  mask={`url(#${maskId})`}
                  fill="none"
                  stroke={item.accentColor}
                  strokeWidth="2.2"
                  strokeDasharray="6 4"
                  strokeLinecap="square"
                  style={{
                    animation: `officeTrailDraw ${TRAIL_DURATION_MS}ms ease-out ${item.delayMs}ms forwards`,
                    opacity: 0,
                  }}
                />
              </g>
            );
          })}
        </svg>
      ) : null}

      {paperItems.map((item) => {
        const traj = buildPixelTrajectory(item, size.width, size.height);
        const pathValue = `path("${traj.svgPath}")`;
        const planeStyle: CSSProperties = {
          offsetPath: pathValue,
          offsetRotate: 'auto 0deg',
          offsetAnchor: 'center',
          animation: `officePlaneFollow ${FLIGHT_DURATION_MS}ms cubic-bezier(0.22, 0.72, 0.32, 1) ${item.delayMs}ms forwards`,
          opacity: 0,
        };
        const shadowStyle: CSSProperties = {
          offsetPath: pathValue,
          offsetRotate: '0deg',
          animation: `officePlaneShadow ${FLIGHT_DURATION_MS}ms cubic-bezier(0.22, 0.72, 0.32, 1) ${item.delayMs}ms forwards`,
          opacity: 0,
        };
        const labelStyle: CSSProperties = {
          offsetPath: pathValue,
          offsetRotate: '0deg',
          animation: `officeLabelFollow ${FLIGHT_DURATION_MS}ms cubic-bezier(0.22, 0.72, 0.32, 1) ${item.delayMs}ms forwards`,
          opacity: 0,
        };
        const landingDelayMs = item.delayMs + Math.round(FLIGHT_DURATION_MS * 0.78);

        return (
          <div key={item.id} className="absolute inset-0">
            {/* 起飞像素火花 */}
            <div
              style={{
                left: `${traj.x1}px`,
                top: `${traj.y1}px`,
                borderColor: item.accentColor,
                backgroundColor: `${item.color}55`,
                animation: `officeLaunchPuff 360ms ease-out ${item.delayMs}ms forwards`,
                opacity: 0,
              }}
              className="absolute h-3 w-3 rounded-full border-2"
            />

            {/* 地面悬空投影 */}
            <div
              style={shadowStyle}
              className="absolute left-0 top-0 h-1.5 w-4 rounded-full bg-[#2b1e16]"
            />

            {/* 切线方向像素纸飞机 */}
            <div
              data-testid="office-paper-plane"
              style={planeStyle}
              className="absolute left-0 top-0"
            >
              <PixelPaperPlaneSprite
                color={item.color}
                accentColor={item.accentColor}
                flipY={traj.flipY}
              />
            </div>

            {/* 水平悬浮目标徽标（仅少量并发时展示，避免多架连飞时文字重叠） */}
            {showInlineLabels && item.label !== undefined ? (
              <div
                style={labelStyle}
                className="absolute left-0 top-0 whitespace-nowrap rounded border border-[#2b1e16] bg-[#fff8e7]/95 px-1.5 py-0.5 text-[10px] font-mono font-bold text-[#2b1e16] shadow-[1px_1px_0_#2b1e16]"
              >
                {item.label}
              </div>
            ) : null}

            {/* 落点双环波纹 */}
            <div
              style={{
                left: `${traj.x2}px`,
                top: `${traj.y2}px`,
                borderColor: item.accentColor,
                animation: `officeLandingRing 460ms ease-out ${landingDelayMs}ms forwards`,
                opacity: 0,
              }}
              className="absolute h-4 w-4 rounded-full border-2"
            />
            <div
              style={{
                left: `${traj.x2}px`,
                top: `${traj.y2}px`,
                borderColor: item.color,
                animation: `officeLandingRing 460ms ease-out ${landingDelayMs + 90}ms forwards`,
                opacity: 0,
              }}
              className="absolute h-3 w-3 rounded-full border-2"
            />
          </div>
        );
      })}

      {confettiItems.map((item) =>
        CONFETTI_PIECES.map((piece, idx) => (
          <div
            key={`${item.id}-${idx}`}
            style={{
              left: piece.left,
              top: '18%',
              background: piece.color,
              animation: `confettiFall 1.3s ease-in ${piece.delay} forwards`,
            }}
            className="absolute h-2 w-1.5 border border-[#2b1e16]"
          />
        )),
      )}
    </div>
  );
}
