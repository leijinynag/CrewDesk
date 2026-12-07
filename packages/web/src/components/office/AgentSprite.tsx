import type { ReactElement } from 'react';

import type { AdapterType, NodeRole } from '@crewdesk/shared';

import type { AgentActivity } from '../../utils/officeActivity';
import { AVATAR_PALETTES } from '../PixelAvatar';

interface AgentSpriteProps {
  adapter: AdapterType;
  role: NodeRole;
  activity: AgentActivity;
  size?: number;
}

/**
 * 带上半身、双臂与角色道具的像素办公室角色。
 * 复用 AVATAR_PALETTES 配色，确保场景中的角色与列表/窗口小头像一眼识别为同一人。
 */
export function AgentSprite({ adapter, role, activity, size = 54 }: AgentSpriteProps): ReactElement {
  const palette = AVATAR_PALETTES[adapter];
  const isStopped = activity === 'stopped';
  const isFailed = activity === 'failed';
  const isQuota = activity === 'quota';
  const isHappy = activity === 'celebrating' || activity === 'stamp_pass';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 56 56"
      role="img"
      aria-label={`${role} ${adapter}`}
      className={`shrink-0 act-${activity} ${isStopped ? 'grayscale opacity-70' : ''}`}
      style={{ imageRendering: 'pixelated' }}
    >
      <g className="sprite-body">
        {/* 身体（工装衬衫） */}
        <rect x="15" y="34" width="26" height="16" rx="4" fill={palette.hat} stroke="#2C211B" strokeWidth="1.8" />
        {/* 领口 */}
        <rect x="24" y="34" width="8" height="5" fill="#FFFDF8" stroke="#2C211B" strokeWidth="1.2" />

        {/* 左右手臂（受 act-typing / act-planning / act-dispatching CSS 动画驱动） */}
        <g className="arm-l">
          <rect x="9" y="35" width="7" height="12" rx="3" fill={palette.skin} stroke="#2C211B" strokeWidth="1.6" />
        </g>
        <g className="arm-r">
          <rect x="40" y="35" width="7" height="12" rx="3" fill={palette.skin} stroke="#2C211B" strokeWidth="1.6" />
          {/* Boss 规划时手持白板笔 */}
          {activity === 'planning' ? (
            <rect x="44" y="28" width="3" height="9" rx="1" fill="#7A1E2C" stroke="#2C211B" strokeWidth="1" />
          ) : null}
          {/* Boss 巡视时端着咖啡 */}
          {activity === 'supervising' ? (
            <rect x="42" y="31" width="7" height="6" rx="1" fill="#FFFDF8" stroke="#2C211B" strokeWidth="1.2" />
          ) : null}
        </g>

        {/* 头部 */}
        <rect x="16" y="14" width="24" height="21" rx="7" fill={palette.skin} stroke="#2C211B" strokeWidth="1.8" />
        {/* 帽子 / 发型 */}
        <rect x="16" y="9" width="24" height="7" rx="3" fill={palette.hat} stroke="#2C211B" strokeWidth="1.6" />
        {/* Boss 小皇冠 */}
        {role === 'boss' ? (
          <path d="M21 9 L23 4 L27 7 L28 3 L29 7 L33 4 L35 9 Z" fill="#F4C95D" stroke="#2C211B" strokeWidth="1.3" />
        ) : (
          <rect x="20" y="7" width="8" height="3" rx="1" fill={palette.accent} stroke="#2C211B" strokeWidth="1" />
        )}

        {/* 眼睛 */}
        {isQuota ? (
          <>
            <path d="M20 22 L24 24 L20 26" fill="none" stroke="#2C211B" strokeWidth="1.8" strokeLinecap="round" />
            <path d="M36 22 L32 24 L36 26" fill="none" stroke="#2C211B" strokeWidth="1.8" strokeLinecap="round" />
          </>
        ) : isHappy ? (
          <>
            <path d="M20 25 Q22 22 24 25" fill="none" stroke="#2C211B" strokeWidth="1.8" strokeLinecap="round" />
            <path d="M32 25 Q34 22 36 25" fill="none" stroke="#2C211B" strokeWidth="1.8" strokeLinecap="round" />
          </>
        ) : isFailed ? (
          <>
            <path d="M20 22 L24 26 M24 22 L20 26" stroke="#C83737" strokeWidth="1.8" strokeLinecap="round" />
            <path d="M32 22 L36 26 M36 22 L32 26" stroke="#C83737" strokeWidth="1.8" strokeLinecap="round" />
          </>
        ) : (
          <>
            <circle cx="22" cy="24" r="2" fill="#2C211B" />
            <circle cx="34" cy="24" r="2" fill="#2C211B" />
          </>
        )}

        {/* 腮红与嘴巴 */}
        <circle cx="19" cy="28" r="1.6" fill="#FDA4AF" opacity="0.65" />
        <circle cx="37" cy="28" r="1.6" fill="#FDA4AF" opacity="0.65" />
        {isFailed || isQuota ? (
          <ellipse cx="28" cy="30" rx="2.4" ry="1.8" fill="#C83737" />
        ) : (
          <path d="M24 29.5 Q28 32.5 32 29.5" fill="none" stroke="#2C211B" strokeWidth="1.6" strokeLinecap="round" />
        )}
      </g>

      {/* === 动作专属道具层 === */}

      {/* Boss 待审批：举着方案板 + 金色问号 */}
      {activity === 'awaiting_approval' ? (
        <g>
          <rect x="41" y="10" width="11" height="14" rx="2" fill="#F4C95D" stroke="#2C211B" strokeWidth="1.4" />
          <text x="46.5" y="20.5" textAnchor="middle" fontSize="10" fontWeight="900" fill="#2C211B">
            ?
          </text>
        </g>
      ) : null}

      {/* Boss 合并中：闪电火花 */}
      {activity === 'merging' ? (
        <path d="M46 8 L42 16 H46 L43 23 L51 14 H47 Z" fill="#F4C95D" stroke="#2C211B" strokeWidth="1.1" />
      ) : null}

      {/* 思考中：三点跳动思考云 */}
      {activity === 'thinking' ? (
        <g>
          <rect x="38" y="4" width="16" height="10" rx="4" fill="#FFFDF8" stroke="#2C211B" strokeWidth="1.3" />
          <circle cx="42" cy="9" r="1.3" fill="#78695E" className="think-dot-1" />
          <circle cx="46" cy="9" r="1.3" fill="#78695E" className="think-dot-2" />
          <circle cx="50" cy="9" r="1.3" fill="#78695E" className="think-dot-3" />
        </g>
      ) : null}

      {/* Reviewer 查 Bug：左右扫描的放大镜 */}
      {activity === 'reviewing' ? (
        <g className="prop-glass">
          <circle cx="42" cy="30" r="6" fill="#E0F2FE" fillOpacity="0.85" stroke="#2C211B" strokeWidth="1.8" />
          <line x1="46.5" y1="34.5" x2="52" y2="40" stroke="#7A1E2C" strokeWidth="2.4" strokeLinecap="round" />
        </g>
      ) : null}

      {/* Reviewer 盖章（PASS / FIX） */}
      {activity === 'stamp_pass' ? (
        <g className="prop-stamp">
          <rect x="30" y="34" width="24" height="11" rx="2" fill="#E4F5EA" stroke="#2F7D4E" strokeWidth="1.6" />
          <text x="42" y="42" textAnchor="middle" fontSize="7.5" fontWeight="900" fill="#1B5E38">
            PASS
          </text>
        </g>
      ) : null}
      {activity === 'stamp_reject' ? (
        <g className="prop-stamp">
          <rect x="30" y="34" width="24" height="11" rx="2" fill="#FDE7E7" stroke="#C83737" strokeWidth="1.6" />
          <text x="42" y="42" textAnchor="middle" fontSize="7.5" fontWeight="900" fill="#9B2222">
            FIX
          </text>
        </g>
      ) : null}

      {/* 额度不足：冷汗滴 */}
      {isQuota ? (
        <path d="M44 12 C46.5 16 47.5 19 44 21 C40.5 19 41.5 16 44 12 Z" fill="#38BDF8" stroke="#0284C7" strokeWidth="1.2" />
      ) : null}

      {/* 失败：红色叉号 */}
      {isFailed ? (
        <g>
          <circle cx="45" cy="12" r="6" fill="#C83737" stroke="#2C211B" strokeWidth="1.3" />
          <path d="M42.5 9.5 L47.5 14.5 M47.5 9.5 L42.5 14.5" stroke="#FFFDF8" strokeWidth="1.8" strokeLinecap="round" />
        </g>
      ) : null}
    </svg>
  );
}
