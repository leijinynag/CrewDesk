import type { ReactElement } from 'react';

import type { AdapterType } from '@crewdesk/shared';

export type AvatarStatus = 'idle' | 'working' | 'done' | 'paused_quota' | 'failed';

interface PixelAvatarProps {
  adapter: AdapterType;
  status?: AvatarStatus;
  size?: number;
  className?: string;
}

export interface AvatarPalette {
  bg: string;
  hat: string;
  skin: string;
  accent: string;
}

export const AVATAR_PALETTES: Record<AdapterType, AvatarPalette> = {
  codex: { bg: '#DCFCE7', hat: '#15803D', skin: '#FFD9B3', accent: '#10B981' },
  pi: { bg: '#FEF3C7', hat: '#D97706', skin: '#FFE4C4', accent: '#F97316' },
  claude: { bg: '#FFE4E6', hat: '#BE123C', skin: '#FDE2CC', accent: '#E11D48' },
  agy: { bg: '#E0E7FF', hat: '#4F46E5', skin: '#FFE0C2', accent: '#F59E0B' },
  custom: { bg: '#E2E8F0', hat: '#475569', skin: '#FFE0C2', accent: '#64748B' },
};

/**
 * 手绘可爱 SVG 像素角色头像。
 * 全部使用内联 SVG，不依赖外部图片或图标字体，保证离线可用。
 */
export function PixelAvatar({ adapter, status = 'idle', size = 40, className }: PixelAvatarProps): ReactElement {
  const palette = AVATAR_PALETTES[adapter];
  const animClass = status === 'working' ? 'anim-bob' : '';

  const eyes = (() => {
    if (status === 'paused_quota') {
      return (
        <>
          <path d="M16 24 L20 26 L16 28" fill="none" stroke="#1E293B" strokeWidth="2" strokeLinecap="round" />
          <path d="M32 24 L28 26 L32 28" fill="none" stroke="#1E293B" strokeWidth="2" strokeLinecap="round" />
        </>
      );
    }
    if (status === 'done') {
      return (
        <>
          <path d="M16 26 Q18 23 20 26" fill="none" stroke="#1E293B" strokeWidth="2" strokeLinecap="round" />
          <path d="M28 26 Q30 23 32 26" fill="none" stroke="#1E293B" strokeWidth="2" strokeLinecap="round" />
        </>
      );
    }
    if (status === 'failed') {
      return (
        <>
          <circle cx="18" cy="24" r="3" fill="none" stroke="#1E293B" strokeWidth="2" />
          <circle cx="30" cy="24" r="3" fill="none" stroke="#1E293B" strokeWidth="2" />
          <circle cx="18" cy="24" r="1.2" fill="#1E293B" />
          <circle cx="30" cy="24" r="1.2" fill="#1E293B" />
        </>
      );
    }
    return (
      <>
        <circle cx="18" cy="25" r="2.2" fill="#1E293B" />
        <circle cx="30" cy="25" r="2.2" fill="#1E293B" />
      </>
    );
  })();

  const mouth =
    status === 'paused_quota' ? (
      <ellipse cx="24" cy="32" rx="3" ry="2.2" fill="#EF4444" stroke="#1E293B" strokeWidth="1.2" />
    ) : status === 'failed' ? (
      <ellipse cx="24" cy="32" rx="2.6" ry="3.2" fill="#1E293B" />
    ) : (
      <path d="M20 31 Q24 34.5 28 31" fill="none" stroke="#1E293B" strokeWidth="1.8" strokeLinecap="round" />
    );

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      role="img"
      aria-label={`${adapter} 角色头像`}
      className={`shrink-0 ${animClass} ${className ?? ''}`}
      style={{ imageRendering: 'pixelated' }}
    >
      <rect x="2" y="2" width="44" height="44" rx="10" fill={palette.bg} stroke="#1E293B" strokeWidth="2" />
      <rect x="12" y="15" width="24" height="22" rx="8" fill={palette.skin} stroke="#1E293B" strokeWidth="1.8" />
      <rect x="13" y="9" width="22" height="7" rx="3" fill={palette.hat} stroke="#1E293B" strokeWidth="1.6" />
      <rect x="16" y="7" width="7" height="3" rx="1" fill={palette.accent} stroke="#1E293B" strokeWidth="1" />
      {eyes}
      {mouth}
      <circle cx="15" cy="29" r="1.8" fill="#FDA4AF" opacity="0.65" />
      <circle cx="33" cy="29" r="1.8" fill="#FDA4AF" opacity="0.65" />
      {status === 'paused_quota' ? (
        <path d="M36 15 C38 19 39 22 36 24 C33 22 34 19 36 15 Z" fill="#38BDF8" stroke="#0284C7" strokeWidth="1.2" />
      ) : null}
      {status === 'failed' ? (
        <>
          <rect x="22.4" y="2.5" width="3" height="6" fill="#1E293B" />
          <rect x="22.4" y="10.5" width="3" height="3" fill="#1E293B" />
        </>
      ) : null}
    </svg>
  );
}
