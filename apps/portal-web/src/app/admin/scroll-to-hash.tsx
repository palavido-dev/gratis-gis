// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

/**
 * Admin forms load their values after the page opens, so the browser's
 * own scroll to `#anchor` runs before the control exists. This waits
 * for the element (up to three seconds), scrolls to it and focuses it (a section's heading, for a section),
 * so a search result that names a setting lands on the setting.
 */
export function ScrollToHash() {
  const pathname = usePathname();
  useEffect(() => {
    let timer: number | undefined;
    function go() {
      window.clearInterval(timer);
      const id = window.location.hash.replace(/^#/, '');
      if (!id) return;
      let tries = 0;
      timer = window.setInterval(() => {
        tries += 1;
        const el = document.getElementById(id);
        if (el) {
          window.clearInterval(timer);
          el.scrollIntoView({ block: 'center' });
          if (el instanceof HTMLElement && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName)) {
            el.focus({ preventScroll: true });
          } else {
            // A whole section: focus its heading, so a screen reader starts reading there.
            const heading = el.querySelector<HTMLElement>('h1, h2, h3');
            if (heading) {
              heading.tabIndex = -1;
              heading.focus({ preventScroll: true });
            }
          }
        } else if (tries >= 30) {
          window.clearInterval(timer);
        }
      }, 100);
    }
    go();
    // A second search result on the same page only changes the hash.
    window.addEventListener('hashchange', go);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('hashchange', go);
    };
  }, [pathname]);
  return null;
}
