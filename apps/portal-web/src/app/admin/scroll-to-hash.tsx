// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

/**
 * Admin forms load their values after the page opens, so the browser's
 * own scroll to `#anchor` runs before the control exists. This waits
 * for the element (up to three seconds), scrolls to it and focuses it,
 * so a search result that names a setting lands on the setting.
 */
export function ScrollToHash() {
  const pathname = usePathname();
  useEffect(() => {
    const id = window.location.hash.replace(/^#/, '');
    if (!id) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      const el = document.getElementById(id);
      if (el) {
        window.clearInterval(timer);
        el.scrollIntoView({ block: 'center' });
        if (el instanceof HTMLElement && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName)) {
          el.focus({ preventScroll: true });
        }
      } else if (tries >= 30) {
        window.clearInterval(timer);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [pathname]);
  return null;
}
