import type { ReactElement } from 'react';

export type PixelIconName =
  | 'gear'
  | 'refresh'
  | 'diff'
  | 'close'
  | 'stop'
  | 'send'
  | 'folder'
  | 'folderOpen'
  | 'pin'
  | 'branch'
  | 'check'
  | 'bug'
  | 'plus'
  | 'chevronDown'
  | 'chevronUp'
  | 'chevronLeft'
  | 'chevronRight'
  | 'collapse'
  | 'terminal'
  | 'file'
  | 'edit'
  | 'search'
  | 'spark'
  | 'more'
  | 'trash'
  | 'alert'
  | 'think'
  | 'clipboard'
  | 'bell'
  | 'bellOff'
  | 'externalLink';

interface PixelIconProps {
  name: PixelIconName;
  size?: number;
  className?: string;
}

/**
 * 12x12 像素网格内联 SVG 图标集。
 *
 * 为什么用统一像素 SVG 替代零散 emoji：
 * - 不同操作系统对 emoji 的渲染风格差异极大，与暖米色硬描边像素风混排会产生明显割裂感；
 * - 全套图标用 currentColor 着色、shapeRendering="crispEdges"，与按钮/徽章完全融合。
 */
export function PixelIcon({ name, size = 14, className }: PixelIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      shapeRendering="crispEdges"
      className={`inline-block shrink-0 ${className ?? ''}`}
    >
      {renderGlyph(name)}
    </svg>
  );
}

function renderGlyph(name: PixelIconName): ReactElement {
  switch (name) {
    case 'gear':
      return (
        <>
          <rect x="5" y="1" width="2" height="2" />
          <rect x="5" y="9" width="2" height="2" />
          <rect x="1" y="5" width="2" height="2" />
          <rect x="9" y="5" width="2" height="2" />
          <rect x="2" y="2" width="2" height="2" />
          <rect x="8" y="2" width="2" height="2" />
          <rect x="2" y="8" width="2" height="2" />
          <rect x="8" y="8" width="2" height="2" />
          <rect x="3" y="3" width="6" height="6" />
          <rect x="5" y="5" width="2" height="2" fill="var(--px-surface, #FFFDF8)" />
        </>
      );
    case 'refresh':
      return (
        <>
          <rect x="3" y="2" width="6" height="1.5" />
          <rect x="8" y="1" width="2" height="4" />
          <rect x="2" y="3" width="1.5" height="5" />
          <rect x="3" y="8.5" width="6" height="1.5" />
          <rect x="8.5" y="6.5" width="1.5" height="2" />
        </>
      );
    case 'diff':
      return (
        <>
          <rect x="1" y="2" width="4" height="8" opacity="0.35" />
          <rect x="7" y="2" width="4" height="8" opacity="0.35" />
          <rect x="2" y="5" width="2" height="1" />
          <rect x="8" y="4" width="2" height="1" />
          <rect x="8.5" y="3.5" width="1" height="2" />
          <rect x="5.5" y="1" width="1" height="10" />
        </>
      );
    case 'close':
      return (
        <>
          <rect x="2" y="2" width="2" height="2" />
          <rect x="4" y="4" width="2" height="2" />
          <rect x="6" y="6" width="2" height="2" />
          <rect x="8" y="8" width="2" height="2" />
          <rect x="8" y="2" width="2" height="2" />
          <rect x="6" y="4" width="2" height="2" />
          <rect x="4" y="6" width="2" height="2" />
          <rect x="2" y="8" width="2" height="2" />
        </>
      );
    case 'stop':
      return <rect x="2.5" y="2.5" width="7" height="7" />;
    case 'send':
      return (
        <>
          <rect x="1" y="2" width="3" height="2" />
          <rect x="4" y="3" width="3" height="2" />
          <rect x="7" y="4" width="3" height="4" />
          <rect x="4" y="7" width="3" height="2" />
          <rect x="1" y="8" width="3" height="2" />
          <rect x="2" y="5" width="5" height="2" />
        </>
      );
    case 'folder':
      return (
        <>
          <rect x="1" y="2" width="4" height="2" />
          <rect x="1" y="4" width="10" height="6" />
        </>
      );
    case 'branch':
      return (
        <>
          <rect x="2" y="2" width="2" height="2" />
          <rect x="2" y="8" width="2" height="2" />
          <rect x="8" y="3" width="2" height="2" />
          <rect x="2.5" y="4" width="1" height="4" />
          <rect x="3.5" y="6" width="5" height="1" />
          <rect x="8.5" y="5" width="1" height="2" />
        </>
      );
    case 'check':
      return (
        <>
          <rect x="1.5" y="6" width="1.5" height="1.5" />
          <rect x="3" y="7.5" width="1.5" height="1.5" />
          <rect x="4.5" y="9" width="1.5" height="1.5" />
          <rect x="6" y="7.5" width="1.5" height="1.5" />
          <rect x="7.5" y="6" width="1.5" height="1.5" />
          <rect x="9" y="4.5" width="1.5" height="1.5" />
          <rect x="10" y="3" width="1.5" height="1.5" />
        </>
      );
    case 'bug':
      return (
        <>
          <rect x="4" y="2" width="4" height="2" />
          <rect x="3" y="4" width="6" height="6" />
          <rect x="1" y="4" width="2" height="1" />
          <rect x="9" y="4" width="2" height="1" />
          <rect x="1" y="7" width="2" height="1" />
          <rect x="9" y="7" width="2" height="1" />
          <rect x="5.5" y="4" width="1" height="6" fill="var(--px-surface, #FFFDF8)" />
        </>
      );
    case 'plus':
      return (
        <>
          <rect x="5" y="2" width="2" height="8" />
          <rect x="2" y="5" width="8" height="2" />
        </>
      );
    case 'chevronDown':
      return (
        <>
          <rect x="2" y="4" width="2" height="1.5" />
          <rect x="8" y="4" width="2" height="1.5" />
          <rect x="3.5" y="5.5" width="2" height="1.5" />
          <rect x="6.5" y="5.5" width="2" height="1.5" />
          <rect x="5" y="7" width="2" height="1.5" />
        </>
      );
    case 'chevronUp':
      return (
        <>
          <rect x="5" y="3.5" width="2" height="1.5" />
          <rect x="3.5" y="5" width="2" height="1.5" />
          <rect x="6.5" y="5" width="2" height="1.5" />
          <rect x="2" y="6.5" width="2" height="1.5" />
          <rect x="8" y="6.5" width="2" height="1.5" />
        </>
      );
    case 'chevronLeft':
      return (
        <>
          <rect x="7" y="2" width="1.5" height="2" />
          <rect x="5.5" y="3.5" width="1.5" height="2" />
          <rect x="4" y="5" width="1.5" height="2" />
          <rect x="5.5" y="6.5" width="1.5" height="2" />
          <rect x="7" y="8" width="1.5" height="2" />
        </>
      );
    case 'chevronRight':
      return (
        <>
          <rect x="3.5" y="2" width="1.5" height="2" />
          <rect x="5" y="3.5" width="1.5" height="2" />
          <rect x="6.5" y="5" width="1.5" height="2" />
          <rect x="5" y="6.5" width="1.5" height="2" />
          <rect x="3.5" y="8" width="1.5" height="2" />
        </>
      );
    case 'collapse':
      return (
        <>
          <rect x="1.5" y="2" width="9" height="1.5" />
          <rect x="1.5" y="8.5" width="9" height="1.5" />
          <rect x="4" y="5" width="4" height="2" />
        </>
      );
    case 'terminal':
      return (
        <>
          <rect x="1" y="2" width="10" height="8" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <rect x="2.5" y="4" width="1.5" height="1.5" />
          <rect x="4" y="5.5" width="1.5" height="1.5" />
          <rect x="2.5" y="7" width="1.5" height="1.5" />
          <rect x="6" y="7" width="3" height="1.5" />
        </>
      );
    case 'file':
      return (
        <>
          <rect x="2" y="1" width="6" height="10" />
          <rect x="8" y="3" width="2" height="8" />
          <rect x="3.5" y="4" width="4" height="1" fill="var(--px-surface, #FFFDF8)" />
          <rect x="3.5" y="6.5" width="5" height="1" fill="var(--px-surface, #FFFDF8)" />
        </>
      );
    case 'edit':
      return (
        <>
          <rect x="7" y="1.5" width="3" height="2" />
          <rect x="5" y="3.5" width="3" height="2" />
          <rect x="3" y="5.5" width="3" height="2" />
          <rect x="1.5" y="7.5" width="3" height="3" />
        </>
      );
    case 'search':
      return (
        <>
          <rect x="2" y="2" width="5" height="5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <rect x="7" y="7" width="2" height="2" />
          <rect x="8.5" y="8.5" width="2" height="2" />
        </>
      );
    case 'spark':
      return (
        <>
          <rect x="5.25" y="1" width="1.5" height="10" />
          <rect x="1" y="5.25" width="10" height="1.5" />
          <rect x="3" y="3" width="1.5" height="1.5" />
          <rect x="7.5" y="7.5" width="1.5" height="1.5" />
          <rect x="7.5" y="3" width="1.5" height="1.5" />
          <rect x="3" y="7.5" width="1.5" height="1.5" />
        </>
      );
    case 'more':
      return (
        <>
          <rect x="1.5" y="5" width="2" height="2" />
          <rect x="5" y="5" width="2" height="2" />
          <rect x="8.5" y="5" width="2" height="2" />
        </>
      );
    case 'trash':
      return (
        <>
          <rect x="2" y="2" width="8" height="1.5" />
          <rect x="4.5" y="1" width="3" height="1" />
          <rect x="3" y="4" width="6" height="6.5" />
        </>
      );
    case 'alert':
      return (
        <>
          <rect x="5" y="1.5" width="2" height="5.5" />
          <rect x="5" y="8.5" width="2" height="2" />
        </>
      );
    case 'think':
      return (
        <>
          <rect x="2" y="2" width="8" height="5" />
          <rect x="3" y="7" width="2" height="1.5" />
          <rect x="2" y="9" width="1.5" height="1.5" />
        </>
      );
    case 'clipboard':
      return (
        <>
          <rect x="4" y="1" width="4" height="2" />
          <rect x="2" y="2.5" width="8" height="8.5" />
          <rect x="3.5" y="5" width="5" height="1" fill="var(--px-surface, #FFFDF8)" />
          <rect x="3.5" y="7.5" width="4" height="1" fill="var(--px-surface, #FFFDF8)" />
        </>
      );
    case 'pin':
      return (
        <>
          <rect x="4" y="1" width="4" height="1.5" />
          <rect x="4.5" y="2.5" width="3" height="3.5" />
          <rect x="3" y="6" width="6" height="1.5" />
          <rect x="5.25" y="7.5" width="1.5" height="3.5" />
        </>
      );
    case 'folderOpen':
      return (
        <>
          <rect x="1" y="2" width="4" height="1.5" />
          <rect x="1" y="3.5" width="9" height="1.5" />
          <rect x="1" y="5" width="10" height="5" />
          <rect x="2.5" y="6.5" width="7.5" height="2.2" fill="var(--px-surface, #FFFDF8)" opacity="0.55" />
        </>
      );
    case 'bell':
      return (
        <>
          <rect x="5" y="1" width="2" height="1.5" />
          <rect x="3" y="2.5" width="6" height="4.5" />
          <rect x="2" y="7" width="8" height="1.5" />
          <rect x="4.5" y="9" width="3" height="1.5" />
        </>
      );
    case 'bellOff':
      return (
        <>
          <rect x="5" y="1" width="2" height="1.5" />
          <rect x="3" y="2.5" width="6" height="4.5" opacity="0.45" />
          <rect x="2" y="7" width="8" height="1.5" opacity="0.45" />
          <rect x="1.5" y="2" width="1.5" height="1.5" />
          <rect x="3" y="3.5" width="1.5" height="1.5" />
          <rect x="4.5" y="5" width="1.5" height="1.5" />
          <rect x="6" y="6.5" width="1.5" height="1.5" />
          <rect x="7.5" y="8" width="1.5" height="1.5" />
          <rect x="9" y="9.5" width="1.5" height="1.5" />
        </>
      );
    case 'externalLink':
      return (
        <>
          <rect x="6.5" y="1.5" width="4" height="1.5" />
          <rect x="9" y="1.5" width="1.5" height="4" />
          <rect x="7" y="3" width="1.5" height="1.5" />
          <rect x="5.5" y="4.5" width="1.5" height="1.5" />
          <rect x="2" y="3.5" width="3.5" height="1.5" />
          <rect x="2" y="3.5" width="1.5" height="6.5" />
          <rect x="2" y="8.5" width="6.5" height="1.5" />
          <rect x="7" y="6.5" width="1.5" height="3.5" />
        </>
      );
  }
}
