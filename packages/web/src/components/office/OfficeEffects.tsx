import type { CSSProperties, ReactElement } from 'react';

import type { OfficeEffectItem } from '../../hooks/useOfficeEffects';

interface OfficeEffectsProps {
  effects: OfficeEffectItem[];
}

const CONFETTI_PIECES = [
  { left: '12%', color: '#F4C95D', delay: '0ms' },
  { left: '24%', color: '#2F7D4E', delay: '90ms' },
  { left: '36%', color: '#7A1E2C', delay: '160ms' },
  { left: '48%', color: '#3B6FB6', delay: '60ms' },
  { left: '60%', color: '#F4C95D', delay: '180ms' },
  { left: '72%', color: '#2F7D4E', delay: '120ms' },
  { left: '84%', color: '#D97706', delay: '40ms' },
];

/**
 * 办公室顶层特效层：纸飞机派单/提交轨迹与 PASS 彩色纸屑。
 */
export function OfficeEffects({ effects }: OfficeEffectsProps): ReactElement | null {
  if (effects.length === 0) return null;

  return (
    <div className="pointer-events-none absolute inset-0 z-30 overflow-hidden" aria-hidden="true">
      {effects.map((item) => {
        if (item.kind === 'paper') {
          const style: CSSProperties = {
            left: `${item.fromX}%`,
            top: `${item.fromY}%`,
            animation: `flyPaper 1.15s cubic-bezier(0.22, 1, 0.36, 1) ${item.delayMs}ms forwards`,
            ['--fx' as string]: '0px',
            ['--fy' as string]: '-12px',
            ['--tx' as string]: `${(item.toX - item.fromX) * 6}px`,
            ['--ty' as string]: `${(item.toY - item.fromY) * 2}px`,
          };
          return (
            <svg key={item.id} width="18" height="14" viewBox="0 0 18 14" className="absolute" style={style}>
              <path d="M1 7 L17 1 L12 13 L8 8 Z" fill={item.color} stroke="#2C211B" strokeWidth="1.4" />
            </svg>
          );
        }

        return (
          <div key={item.id} className="absolute inset-x-0 top-2">
            {CONFETTI_PIECES.map((piece, idx) => (
              <span
                key={`${item.id}-${idx}`}
                className="absolute h-2 w-2 rounded-[1px] border border-[var(--px-border)]/40"
                style={{
                  left: piece.left,
                  backgroundColor: piece.color,
                  animation: `confettiFall 1.5s ease-in ${piece.delay} forwards`,
                }}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}
