import { useRef, useState } from 'react';

// Touch keeps the browser's native scrolling. Mouse/trackpad presses can grab
// either a cell or the empty timeline, while a normal click still selects it.
export default function useGuidePan(scroller) {
  const gesture = useRef(null);
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState(false);
  const finish = event => {
    if (gesture.current?.id !== event.pointerId) return;
    gesture.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  return {
    dragging,
    handlers: {
      onPointerDown(event) {
        if (event.button !== 0 || event.pointerType === 'touch' || !event.isPrimary) return;
        suppressClick.current = false;
        const control = event.target.closest('button, input, select, textarea, a');
        if (control && !control.matches('.event, .channelCell')) return;
        const element = scroller.current;
        const rect = element.getBoundingClientRect();
        if (event.clientX >= rect.left + element.clientWidth || event.clientY >= rect.top + element.clientHeight) return;
        gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, active: false };
      },
      onPointerMove(event) {
        const pan = gesture.current;
        if (!pan || pan.id !== event.pointerId) return;
        if (!(event.buttons & 1)) { finish(event); return; }
        const dx = event.clientX - pan.x;
        const dy = event.clientY - pan.y;
        if (!pan.active) {
          if (Math.hypot(dx, dy) < 6) return;
          pan.active = true;
          suppressClick.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
        }
        event.preventDefault();
        // Incremental movement also works when the infinite timeline recenters.
        scroller.current.scrollLeft -= dx;
        scroller.current.scrollTop -= dy;
        pan.x = event.clientX;
        pan.y = event.clientY;
      },
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onPointerLeave(event) { if (!gesture.current?.active) finish(event); },
      onClickCapture(event) {
        if (!suppressClick.current || event.detail === 0) return;
        suppressClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
      onDragStart(event) { event.preventDefault(); },
    },
  };
}
