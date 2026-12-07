import { useEffect, useState, type ReactElement } from 'react';

interface OfficeDecorProps {
  isPlanning: boolean;
  compact?: boolean;
}

function getSkyPalette(hour: number): { sky: string; accent: string; isNight: boolean } {
  if (hour >= 6 && hour < 17) {
    return { sky: '#BFE4FA', accent: '#FFFDF8', isNight: false };
  }
  if (hour >= 17 && hour < 20) {
    return { sky: '#F7C28B', accent: '#FFE6B8', isNight: false };
  }
  return { sky: '#2B3552', accent: '#F4C95D', isNight: true };
}

/**
 * 像素办公室背景墙面：昼夜窗户、实时挂钟、规划白板、书架、摇摆绿植与冒热气咖啡杯。
 * 纯内联 SVG + CSS 动画，pointer-events-none 不遮挡工位点击。
 */
export function OfficeDecor({ isPlanning, compact = false }: OfficeDecorProps): ReactElement {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const hour = now.getHours();
  const minute = now.getMinutes();
  const sky = getSkyPalette(hour);
  const hourAngle = ((hour % 12) + minute / 60) * 30;
  const minAngle = minute * 6;

  if (compact) {
    return (
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div
          className="absolute inset-x-0 top-0 h-7 border-b-2 border-[var(--px-border)]/25"
          style={{ background: 'linear-gradient(180deg, #EFE5D4 0%, #E6D8C2 100%)' }}
        />
        {/* 迷你窗户 */}
        <svg width="44" height="22" viewBox="0 0 44 22" className="absolute left-3 top-1.5 opacity-90">
          <rect x="1" y="1" width="42" height="20" rx="2" fill={sky.sky} stroke="#3B2D26" strokeWidth="1.6" />
          <line x1="22" y1="1" x2="22" y2="21" stroke="#3B2D26" strokeWidth="1.2" />
          {sky.isNight ? (
            <>
              <rect x="7" y="5" width="2" height="2" fill={sky.accent} />
              <rect x="31" y="6" width="2" height="2" fill={sky.accent} />
            </>
          ) : (
            <rect x="6" y="6" width="10" height="4" rx="2" fill={sky.accent} opacity="0.85" />
          )}
        </svg>
        {/* 右侧小绿植 */}
        <svg width="24" height="28" viewBox="0 0 24 28" className="decor-plant absolute right-4 top-2">
          <rect x="7" y="19" width="10" height="7" rx="1" fill="#B5653B" stroke="#3B2D26" strokeWidth="1.4" />
          <rect x="9" y="10" width="6" height="9" rx="2" fill="#2F7D4E" stroke="#3B2D26" strokeWidth="1.4" />
          <rect x="5" y="13" width="5" height="5" rx="2" fill="#3D9A62" stroke="#3B2D26" strokeWidth="1.2" />
          <rect x="14" y="12" width="5" height="6" rx="2" fill="#3D9A62" stroke="#3B2D26" strokeWidth="1.2" />
        </svg>
      </div>
    );
  }

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
      {/* 办公室米色护墙板 */}
      <div
        className="absolute inset-x-0 top-0 h-[34%] border-b-2 border-[var(--px-border)]/30"
        style={{ background: 'linear-gradient(180deg, #F1E7D7 0%, #E7D9C2 100%)' }}
      />

      {/* 左侧白板（Boss 规划时出现流程草图） */}
      <svg width="86" height="46" viewBox="0 0 86 46" className="absolute left-[4%] top-2.5">
        <rect x="2" y="2" width="82" height="40" rx="2" fill="#FFFDF8" stroke="#3B2D26" strokeWidth="2" />
        <rect x="6" y="42" width="74" height="3" fill="#B89F84" />
        {/* 固定草图标题条 */}
        <rect x="8" y="8" width="24" height="3" rx="1" fill="#7A1E2C" opacity="0.7" />
        {isPlanning ? (
          <>
            <rect x="8" y="15" width="18" height="9" rx="1.5" fill="#F4C95D" stroke="#3B2D26" strokeWidth="1.2" />
            <line x1="26" y1="19.5" x2="36" y2="19.5" stroke="#3B2D26" strokeWidth="1.4" />
            <rect x="36" y="13" width="18" height="6" rx="1" fill="#DCFCE7" stroke="#3B2D26" strokeWidth="1.1" />
            <rect x="36" y="22" width="18" height="6" rx="1" fill="#E0E7FF" stroke="#3B2D26" strokeWidth="1.1" />
            <line x1="54" y1="19.5" x2="64" y2="19.5" stroke="#3B2D26" strokeWidth="1.4" />
            <rect x="64" y="15" width="14" height="9" rx="1.5" fill="#FFE4E6" stroke="#3B2D26" strokeWidth="1.2" />
          </>
        ) : (
          <>
            <rect x="8" y="16" width="38" height="2.5" rx="1" fill="#3B2D26" opacity="0.22" />
            <rect x="8" y="22" width="52" height="2.5" rx="1" fill="#3B2D26" opacity="0.16" />
            <rect x="8" y="28" width="28" height="2.5" rx="1" fill="#2F7D4E" opacity="0.35" />
          </>
        )}
      </svg>

      {/* 居中双格昼夜窗户 */}
      <svg width="116" height="48" viewBox="0 0 116 48" className="absolute left-[34%] top-2">
        <rect x="2" y="2" width="112" height="42" rx="3" fill={sky.sky} stroke="#3B2D26" strokeWidth="2" />
        {sky.isNight ? (
          <>
            <circle cx="94" cy="14" r="5" fill={sky.accent} />
            <rect x="18" y="12" width="2.5" height="2.5" fill={sky.accent} />
            <rect x="44" y="18" width="2" height="2" fill={sky.accent} />
            <rect x="70" y="10" width="2.5" height="2.5" fill={sky.accent} />
          </>
        ) : (
          <>
            <rect x="14" y="12" width="22" height="6" rx="3" fill={sky.accent} opacity="0.9" />
            <rect x="72" y="16" width="26" height="6" rx="3" fill={sky.accent} opacity="0.85" />
          </>
        )}
        <line x1="58" y1="2" x2="58" y2="44" stroke="#3B2D26" strokeWidth="2" />
        <line x1="2" y1="26" x2="114" y2="26" stroke="#3B2D26" strokeWidth="1.6" />
        <rect x="0" y="43" width="116" height="4" rx="1" fill="#C9B393" stroke="#3B2D26" strokeWidth="1.4" />
      </svg>

      {/* 实时走动挂钟 */}
      <svg width="34" height="34" viewBox="0 0 34 34" className="absolute left-[58%] top-3">
        <circle cx="17" cy="17" r="14" fill="#FFFDF8" stroke="#3B2D26" strokeWidth="2" />
        <circle cx="17" cy="17" r="1.6" fill="#7A1E2C" />
        <line
          x1="17"
          y1="17"
          x2="17"
          y2="10"
          stroke="#3B2D26"
          strokeWidth="2"
          strokeLinecap="round"
          transform={`rotate(${hourAngle} 17 17)`}
        />
        <line
          x1="17"
          y1="17"
          x2="17"
          y2="7"
          stroke="#7A1E2C"
          strokeWidth="1.4"
          strokeLinecap="round"
          transform={`rotate(${minAngle} 17 17)`}
        />
      </svg>

      {/* 右侧书架 + 咖啡角 */}
      <svg width="74" height="46" viewBox="0 0 74 46" className="absolute right-[10%] top-2.5">
        <rect x="2" y="4" width="70" height="40" rx="2" fill="#C9A87D" stroke="#3B2D26" strokeWidth="2" />
        <line x1="2" y1="24" x2="72" y2="24" stroke="#3B2D26" strokeWidth="1.8" />
        {/* 彩色像素书脊 */}
        <rect x="7" y="9" width="6" height="14" fill="#7A1E2C" stroke="#3B2D26" strokeWidth="1" />
        <rect x="14" y="11" width="5" height="12" fill="#2F7D4E" stroke="#3B2D26" strokeWidth="1" />
        <rect x="20" y="8" width="6" height="15" fill="#F4C95D" stroke="#3B2D26" strokeWidth="1" />
        <rect x="27" y="12" width="5" height="11" fill="#3B6FB6" stroke="#3B2D26" strokeWidth="1" />
        {/* 咖啡杯 + 袅袅热气 */}
        <rect x="46" y="15" width="10" height="8" rx="1.5" fill="#FFFDF8" stroke="#3B2D26" strokeWidth="1.2" />
        <path d="M56 17 H59 V21 H56" fill="none" stroke="#3B2D26" strokeWidth="1.2" />
        <path d="M49 13 Q50 10 49 8" fill="none" stroke="#78695E" strokeWidth="1.2" className="decor-steam" />
        <path d="M53 13 Q54 10 53 8" fill="none" stroke="#78695E" strokeWidth="1.2" className="decor-steam" />
        {/* 下层文件盒 */}
        <rect x="8" y="28" width="16" height="14" fill="#EAE1D3" stroke="#3B2D26" strokeWidth="1.2" />
        <rect x="28" y="28" width="16" height="14" fill="#F4EFE6" stroke="#3B2D26" strokeWidth="1.2" />
        <rect x="48" y="28" width="16" height="14" fill="#EAE1D3" stroke="#3B2D26" strokeWidth="1.2" />
      </svg>

      {/* 角落摇摆绿植 */}
      <svg width="32" height="44" viewBox="0 0 32 44" className="decor-plant absolute right-3 top-6">
        <rect x="9" y="29" width="14" height="12" rx="1.5" fill="#B5653B" stroke="#3B2D26" strokeWidth="1.8" />
        <rect x="7" y="27" width="18" height="4" rx="1" fill="#C9794E" stroke="#3B2D26" strokeWidth="1.6" />
        <rect x="12" y="12" width="8" height="15" rx="3" fill="#2F7D4E" stroke="#3B2D26" strokeWidth="1.6" />
        <rect x="6" y="17" width="8" height="9" rx="3" fill="#3D9A62" stroke="#3B2D26" strokeWidth="1.4" />
        <rect x="18" y="15" width="8" height="10" rx="3" fill="#3D9A62" stroke="#3B2D26" strokeWidth="1.4" />
      </svg>
    </div>
  );
}
