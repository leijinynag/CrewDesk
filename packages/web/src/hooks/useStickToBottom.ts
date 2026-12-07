import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

interface UseStickToBottomResult {
  containerRef: RefObject<HTMLDivElement | null>;
  isNearBottom: boolean;
  hasUnread: boolean;
  scrollToBottom: () => void;
  onScroll: () => void;
}

const NEAR_BOTTOM_THRESHOLD_PX = 80;

/**
 * 对话窗口智能吸底钩子：
 * - 用户在底部 80px 内时，内容更新自动贴底；
 * - 用户向上翻阅历史时不再强拉，改为亮起「↓ 新消息」悬浮提示按钮。
 */
export function useStickToBottom(depKey: number): UseStickToBottomResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [hasUnread, setHasUnread] = useState(false);

  const onScroll = useCallback((): void => {
    const el = containerRef.current;
    if (el === null) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance <= NEAR_BOTTOM_THRESHOLD_PX;
    nearBottomRef.current = near;
    setIsNearBottom(near);
    if (near) {
      setHasUnread(false);
    }
  }, []);

  const scrollToBottom = useCallback((): void => {
    const el = containerRef.current;
    if (el === null) return;
    el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
    setIsNearBottom(true);
    setHasUnread(false);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null) return;
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setHasUnread(false);
    } else if (depKey > 0) {
      setHasUnread(true);
    }
  }, [depKey]);

  return { containerRef, isNearBottom, hasUnread, scrollToBottom, onScroll };
}
