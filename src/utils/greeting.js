import { useEffect, useState } from 'react';

/**
 * Returns a professional local-time greeting:
 * - 05:00–11:59 -> "Good morning"
 * - 12:00–16:59 -> "Good afternoon"
 * - 17:00–20:59 -> "Good evening"
 * - 21:00–04:59 -> "Welcome back"
 */
export function getTimeGreeting(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 17) return 'Good afternoon';
  if (hour >= 17 && hour < 21) return 'Good evening';
  return 'Welcome back';
}

/**
 * Milliseconds until the next greeting boundary (05:00, 12:00, 17:00, or 21:00 local time).
 */
export function msUntilNextGreetingBoundary(date = new Date()) {
  const hour = date.getHours();
  const next = new Date(date.getTime());
  if (hour < 5) next.setHours(5, 0, 0, 50);
  else if (hour < 12) next.setHours(12, 0, 0, 50);
  else if (hour < 17) next.setHours(17, 0, 0, 50);
  else if (hour < 21) next.setHours(21, 0, 0, 50);
  else {
    next.setDate(next.getDate() + 1);
    next.setHours(5, 0, 0, 50);
  }
  return Math.max(1000, next.getTime() - date.getTime());
}

/**
 * Updates greeting on mount, on exact boundary crossing (single timer, no polling),
 * and when a suspended browser tab becomes active again.
 */
export function useTimeGreeting() {
  const [greeting, setGreeting] = useState(() => getTimeGreeting());

  useEffect(() => {
    let timer = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        setGreeting(getTimeGreeting());
        schedule();
      }, msUntilNextGreetingBoundary());
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        setGreeting(getTimeGreeting());
        schedule();
      }
    };
    schedule();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, []);

  return greeting;
}

export default getTimeGreeting;
