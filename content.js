// Gemini NavPilot - Content Script
(() => {
  'use strict';

  if (typeof window.__geminiNavPilotCleanup === 'function') {
    window.__geminiNavPilotCleanup(true);
  }

  const HEADER_OFFSET = 180;
  const PANEL_GAP = 12;
  const VIEWPORT_MARGIN = 8;
  const SCROLL_TOLERANCE = 20;
  const SCROLL_IDLE_MS = 3000;
  const ACTIVE_JUMP_TTL_MS = 700;

  const STRICT_SIDEBAR = 'nav, aside, [role="navigation"], mat-sidenav, bard-sidenav';
  const NON_CHAT_SCROLL =
    'input-area-v2, fieldset.input-area-fieldset, .text-input-field, rich-textarea, [contenteditable="true"], textarea, pre, code, code-block, .code-block';

  const ICONS = {
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z"/></svg>',
    top: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z"/></svg>'
  };

  let navPanel = null, prevBtn = null, nextBtn = null, scrollUpBtn = null;
  let scrollContainer = null, scrollEndTarget = null, lastScrollTop = 0;
  let activeJump = null, isScrollingToTop = false;
  let currentUrl = location.href, initialized = false;

  // Observers, timers & rAFs
  let mutObs = null, resizeObs = null, observedInput = null;
  let idleTimer = null, settleTimer = null, mutTimer = null, healthTimer = null;
  let posRaf = null, scrollRaf = null, transRaf = null, transUntil = 0;
  const timers = new Set();

  const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
  const alive = el => Boolean(el && el.isConnected);
  const isDocScroller = el =>
    el === document.documentElement || el === document.body || el === document.scrollingElement;

  const isTransparent = c => {
    if (!c || c === 'transparent') return true;
    const m = c.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+%?)\s*\)$|\/\s*([\d.]+%?)\s*\)$/i);
    return Boolean(m && parseFloat(m[1] ?? m[2]) === 0);
  };

  // --- 1. Left Sidebar Isolation (Feature + Geometry, Never Kills Main Area) ---

  const isNarrowLeftRect = r =>
    r.width > 0 && r.left <= 20 && r.width < window.innerWidth * 0.42 && r.width < 420;

  function isInLeftSidebar(el) {
    if (!(el instanceof Element)) return true;
    if (el.closest(STRICT_SIDEBAR)) return true;
    for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      const cls = typeof cur.className === 'string' ? cur.className.toLowerCase() : '';
      const isSidebarCls =
        cls.includes('sidebar') ||
        (cls.includes('sidenav') && !cls.includes('sidenav-content') && !cls.includes('sidenav-container')) ||
        (cls.includes('history') && !cls.includes('chat-history'));
      if (isSidebarCls && isNarrowLeftRect(cur.getBoundingClientRect()) && !cur.querySelector('input-area-v2, rich-textarea, [role="textbox"]')) {
        return true;
      }
    }
    return false;
  }

  const isLeftSidebarScroller = el =>
    isInLeftSidebar(el) || (!isDocScroller(el) && isNarrowLeftRect(el.getBoundingClientRect()));

  // --- 2. Outer Input Container Discovery & Panel Positioning ---

  function isValidInputRect(r, allowNarrowFull = false) {
    const minW = Math.min(300, window.innerWidth * 0.6);
    const maxW = allowNarrowFull && window.innerWidth <= 760 ? window.innerWidth - 4 : window.innerWidth * 0.9;
    return r.width >= minW && r.width <= maxW && r.height >= 44 && r.height <= window.innerHeight * 0.6;
  }

  function findInputBoxContainer() {
    const seedSelectors = [
      'div[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
      'rich-textarea',
      'textarea',
      '.input-area-switch'
    ];
    let seed = null;
    for (const sel of seedSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!alive(el) || isInLeftSidebar(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) { seed = el; break; }
      }
      if (seed) break;
    }

    if (seed) {
      let rounded = null, styled = null, commonWithBtn = null;
      for (let cur = seed.parentElement; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
        if (isInLeftSidebar(cur) || cur.tagName.toLowerCase() === 'input-container' || cur.querySelector('hallucination-disclaimer')) break;
        const r = cur.getBoundingClientRect();
        const isExplicit = cur.matches('input-area-v2, fieldset.input-area-fieldset, .text-input-field, .input-area');
        if (!isValidInputRect(r, isExplicit)) continue;

        const st = getComputedStyle(cur);
        const radius = Math.max(
          parseFloat(st.borderTopLeftRadius) || 0,
          parseFloat(st.borderTopRightRadius) || 0,
          parseFloat(st.borderBottomLeftRadius) || 0,
          parseFloat(st.borderBottomRightRadius) || 0
        );
        const hasChrome =
          ((parseFloat(st.borderTopWidth) || 0) > 0 && st.borderTopStyle !== 'none' && !isTransparent(st.borderTopColor)) ||
          (st.boxShadow && st.boxShadow !== 'none') ||
          !isTransparent(st.backgroundColor);
        const hasBtn = Boolean(cur.querySelector('button, [role="button"]'));

        if (radius >= 16) rounded = cur;
        else if (hasChrome && hasBtn) styled = cur;
        if (!commonWithBtn && hasBtn) commonWithBtn = cur;
      }
      if (rounded || styled || commonWithBtn) return rounded || styled || commonWithBtn;
    }

    for (const sel of ['input-area-v2', 'fieldset.input-area-fieldset', '.text-input-field', '.input-area-container']) {
      for (const el of document.querySelectorAll(sel)) {
        if (alive(el) && !isInLeftSidebar(el) && isValidInputRect(el.getBoundingClientRect(), true)) return el;
      }
    }
    return null;
  }

  function updatePanelPosition() {
    posRaf = null;
    if (!alive(navPanel)) return;

    const inputBox = findInputBoxContainer();

    if (typeof ResizeObserver !== 'undefined' && inputBox !== observedInput) {
      if (!resizeObs) resizeObs = new ResizeObserver(schedulePosition);
      else resizeObs.disconnect();
      observedInput = alive(inputBox) ? inputBox : null;
      if (observedInput) {
        resizeObs.observe(observedInput);
        if (observedInput.parentElement) resizeObs.observe(observedInput.parentElement);
      }
    }

    if (!inputBox) {
      Object.assign(navPanel.style, { left: 'auto', top: 'auto', right: '24px', bottom: '32px' });
      if (alive(scrollUpBtn)) scrollUpBtn.style.left = '';
      return;
    }

    const r = inputBox.getBoundingClientRect();
    const pw = navPanel.offsetWidth || navPanel.getBoundingClientRect().width || 38;
    const ph = navPanel.offsetHeight || navPanel.getBoundingClientRect().height || 76;
    const maxL = Math.max(VIEWPORT_MARGIN, window.innerWidth - VIEWPORT_MARGIN - pw);
    const maxT = Math.max(VIEWPORT_MARGIN, window.innerHeight - VIEWPORT_MARGIN - ph);
    const prefL = r.right + PANEL_GAP;
    const midT = clamp(r.top + (r.height - ph) / 2, VIEWPORT_MARGIN, maxT);

    let left, top;
    if (prefL <= maxL) {
      left = prefL; top = midT;
    } else if (maxL >= r.right + 4) {
      left = maxL; top = midT;
    } else {
      left = clamp(r.right - pw, VIEWPORT_MARGIN, maxL);
      top = clamp(r.top - ph - VIEWPORT_MARGIN, VIEWPORT_MARGIN, maxT);
    }

    left = Math.round(left); top = Math.round(top);
    Object.assign(navPanel.style, { left: `${left}px`, top: `${top}px`, right: 'auto', bottom: 'auto' });

    if (alive(scrollUpBtn)) {
      const cx = clamp(r.left + r.width / 2, VIEWPORT_MARGIN + 20, window.innerWidth - VIEWPORT_MARGIN - 20);
      scrollUpBtn.style.left = `${Math.round(cx)}px`;
    }
  }

  const schedulePosition = () => {
    if (posRaf === null) posRaf = requestAnimationFrame(updatePanelPosition);
  };

  function followTransition() {
    transUntil = performance.now() + 450;
    if (transRaf !== null) return;
    const tick = now => {
      transRaf = null;
      updatePanelPosition();
      if (now < transUntil) transRaf = requestAnimationFrame(tick);
    };
    transRaf = requestAnimationFrame(tick);
  }

  // --- 3. Prompt Anchor Discovery (Priority Groups, First Hit Wins) ---

  function measurableNode(el) {
    if (!alive(el) || isInLeftSidebar(el)) return null;
    const r = el.getBoundingClientRect();
    if (getComputedStyle(el).display !== 'contents' && r.width > 0 && r.height > 0) return el;
    const inner = el.querySelector('.user-query-container, .query-text, .query-text-line') || el.firstElementChild;
    if (alive(inner) && !isInLeftSidebar(inner)) {
      const ir = inner.getBoundingClientRect();
      if (ir.width > 0 && ir.height > 0) return inner;
    }
    return null;
  }

  function findPromptAnchors() {
    const groups = [
      ['.query-text-line', () => {
        const set = new Set();
        document.querySelectorAll('.query-text-line').forEach(line => {
          if (!alive(line) || isInLeftSidebar(line)) return;
          const bubble = line.closest('user-query, .user-query-container, .query-text') || line.parentElement;
          const node = measurableNode(bubble) || measurableNode(line.parentElement);
          if (node) set.add(node);
        });
        return set;
      }],
      ['user-query', () => {
        const set = new Set();
        document.querySelectorAll('user-query').forEach(el => { const n = measurableNode(el); if (n) set.add(n); });
        return set;
      }],
      ['.user-query-container / [data-test-id="user-query"]', () => {
        const set = new Set();
        document.querySelectorAll('.user-query-container, [data-test-id="user-query"], .query-text')
          .forEach(el => { const n = measurableNode(el); if (n) set.add(n); });
        return set;
      }]
    ];

    let matched = null;
    for (const [, collect] of groups) {
      const set = collect();
      if (set.size > 0) { matched = set; break; }
    }

    if (!matched) return [];

    const deduped = Array.from(matched).filter(el => {
      for (const other of matched) if (other !== el && other.contains(el)) return false;
      return true;
    });

    return deduped
      .map(el => ({ el, top: el.getBoundingClientRect().top }))
      .sort((a, b) => {
        if (Math.abs(a.top - b.top) > 1) return a.top - b.top;
        const pos = a.el.compareDocumentPosition(b.el);
        return pos & 4 ? -1 : pos & 2 ? 1 : 0;
      })
      .map(x => x.el);
  }

  // --- 4. Main Scroll Container Resolution ---

  function isMainAreaScrollable(el, minOverflow = 20) {
    if (!(el instanceof HTMLElement) || !el.isConnected) return false;
    if (el.scrollHeight <= el.clientHeight + minOverflow) return false;
    if (isLeftSidebarScroller(el) || el.closest(NON_CHAT_SCROLL)) return false;
    if (isDocScroller(el)) return true;

    const ovY = getComputedStyle(el).overflowY;
    if (ovY !== 'auto' && ovY !== 'scroll' && ovY !== 'overlay') return false;
    const r = el.getBoundingClientRect();
    return r.height >= 200 && (r.width >= window.innerWidth * 0.42 || r.width >= 420);
  }

  function setScrollContainer(next) {
    if (next === scrollContainer) return;
    if (scrollEndTarget) {
      scrollEndTarget.removeEventListener('scrollend', onScrollEnd);
      scrollEndTarget = null;
    }
    scrollContainer = next;
    lastScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;
    activeJump = null;
    if (scrollContainer) {
      scrollEndTarget = isDocScroller(scrollContainer) ? window : scrollContainer;
      scrollEndTarget.addEventListener('scrollend', onScrollEnd, { passive: true });
    }
  }

  function findMainScrollContainer(anchors) {
    for (const a of anchors) {
      for (let el = a.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        if (isMainAreaScrollable(el, 20)) return el;
      }
    }
    for (const el of document.querySelectorAll('infinite-scroller.chat-history, .chat-history')) {
      if (isMainAreaScrollable(el, 20)) return el;
    }
    let best = null, bestArea = 0;
    for (const el of document.querySelectorAll('infinite-scroller, main, [class*="scroll"], [class*="chat"], div')) {
      if (!(el instanceof HTMLElement) || el.scrollHeight <= el.clientHeight + 20) continue;
      if (!isMainAreaScrollable(el, 20)) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) { bestArea = area; best = el; }
    }
    if (best) return best;

    const docEl = document.scrollingElement || document.documentElement;
    return docEl instanceof HTMLElement && docEl.scrollHeight > docEl.clientHeight + 20 ? docEl : null;
  }

  function resolveScrollContainer(anchors = null, force = false) {
    const list = anchors || findPromptAnchors();
    if (!force && scrollContainer && isMainAreaScrollable(scrollContainer, 1)) {
      const ok = list.length === 0 || scrollContainer.contains(list[0]);
      if (ok && !isDocScroller(scrollContainer)) return scrollContainer;
      if (ok) {
        const inner = findMainScrollContainer(list);
        if (inner && !isDocScroller(inner)) setScrollContainer(inner);
        return scrollContainer;
      }
    }
    setScrollContainer(findMainScrollContainer(list));
    return scrollContainer;
  }

  // --- 5. Prompt Navigation & Back-to-Top ---

  function computeNav(anchors, container, refScrollTop = null) {
    if (!container || !alive(container) || anchors.length === 0) return { prev: -1, next: -1, targets: [] };
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    if (maxScroll <= 1) return { prev: -1, next: -1, targets: [] };

    const cTop = isDocScroller(container) ? 0 : container.getBoundingClientRect().top;
    const curTop = container.scrollTop;
    const base = typeof refScrollTop === 'number' ? refScrollTop : curTop;
    const targets = anchors.map(el => clamp(curTop + (el.getBoundingClientRect().top - cTop) - HEADER_OFFSET, 0, maxScroll));

    let prev = -1, next = -1;
    for (let i = targets.length - 1; i >= 0; i--) { if (targets[i] < base - SCROLL_TOLERANCE) { prev = i; break; } }
    for (let i = 0; i < targets.length; i++) { if (targets[i] > base + SCROLL_TOLERANCE) { next = i; break; } }
    return { prev, next, targets };
  }

  function updateButtonStates(refTop = null, preAnchors = null, preContainer = undefined) {
    if (!alive(prevBtn) || !alive(nextBtn)) return;
    const anchors = preAnchors || findPromptAnchors();
    const container = preContainer !== undefined ? preContainer : resolveScrollContainer(anchors, false);
    const { prev, next } = computeNav(anchors, container, refTop);
    prevBtn.classList.toggle('disabled', prev === -1);
    nextBtn.classList.toggle('disabled', next === -1);
    prevBtn.setAttribute('aria-disabled', String(prev === -1));
    nextBtn.setAttribute('aria-disabled', String(next === -1));
  }

  const clearJump = () => { activeJump = null; isScrollingToTop = false; };

  function onScrollEnd() {
    clearJump();
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    updateButtonStates();
  }

  function scrollToAnchor(dir) {
    const anchors = findPromptAnchors();
    const container = resolveScrollContainer(anchors, false) || resolveScrollContainer(anchors, true);
    if (!container || anchors.length === 0) { updateButtonStates(null, anchors, container); return; }

    const refTop = activeJump && activeJump.container === container && Date.now() < activeJump.expiresAt
      ? activeJump.top : container.scrollTop;
    const { prev, next, targets } = computeNav(anchors, container, refTop);
    const idx = dir === 'prev' ? prev : next;
    if (idx < 0 || !alive(anchors[idx])) { clearJump(); updateButtonStates(null, anchors, container); return; }

    const top = Math.round(targets[idx]);
    activeJump = { container, top, expiresAt: Date.now() + ACTIVE_JUMP_TTL_MS };
    container.scrollTo({ top, behavior: 'smooth' });
    updateButtonStates(top, anchors, container);

    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { settleTimer = null; clearJump(); updateButtonStates(); }, ACTIVE_JUMP_TTL_MS);
  }

  const hideTopBtn = () => { if (alive(scrollUpBtn)) scrollUpBtn.classList.remove('visible'); };
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };

  function scrollToTop() {
    const anchors = findPromptAnchors();
    const container = resolveScrollContainer(anchors, false) || resolveScrollContainer(anchors, true);
    if (!container) return;
    activeJump = null; isScrollingToTop = true;
    clearIdle(); hideTopBtn();
    container.scrollTo({ top: 0, behavior: 'smooth' });
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { settleTimer = null; isScrollingToTop = false; updateButtonStates(); }, ACTIVE_JUMP_TTL_MS);
  }

  function handleMainScroll() {
    scrollRaf = null;
    if (!alive(scrollContainer)) { hideTopBtn(); return; }
    const top = scrollContainer.scrollTop;
    const diff = top - lastScrollTop;
    updateButtonStates(null, findPromptAnchors(), scrollContainer);

    if (top <= 20) {
      isScrollingToTop = false; clearIdle(); hideTopBtn();
    } else if (isScrollingToTop) {
      hideTopBtn();
    } else if (diff < -3 && top > 50) {
      if (alive(scrollUpBtn)) scrollUpBtn.classList.add('visible');
      clearIdle();
      idleTimer = setTimeout(() => { idleTimer = null; hideTopBtn(); }, SCROLL_IDLE_MS);
    } else if (diff > 3) {
      clearIdle(); hideTopBtn();
    }
    lastScrollTop = top;
  }

  function onScrollEvent(e) {
    let target = e.target;
    if (target === document || target === window) target = document.scrollingElement || document.documentElement;
    if (!isMainAreaScrollable(target, 20)) return;

    if (target !== scrollContainer) {
      const prevValid = scrollContainer && isMainAreaScrollable(scrollContainer, 1);
      if (!prevValid || isDocScroller(scrollContainer) || target.matches('infinite-scroller.chat-history, .chat-history')) {
        setScrollContainer(target);
      } else {
        return;
      }
    }
    if (scrollRaf === null) scrollRaf = requestAnimationFrame(handleMainScroll);
  }

  // --- 6. UI, SPA Route Sync & Lifecycle ---

  function createUI() {
    document.getElementById('gemini-nav-pilot-panel')?.remove();
    document.getElementById('scroll-to-top')?.remove();

    navPanel = document.createElement('div');
    navPanel.id = 'gemini-nav-pilot-panel';
    navPanel.setAttribute('role', 'group');

    const makeBtn = (cls, html, title, onClick, id = '') => {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (id) btn.id = id;
      btn.className = cls;
      btn.innerHTML = html;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.addEventListener('click', onClick);
      return btn;
    };

    prevBtn = makeBtn('nav-btn', ICONS.prev, 'Previous Question', () => scrollToAnchor('prev'));
    nextBtn = makeBtn('nav-btn', ICONS.next, 'Next Question', () => scrollToAnchor('next'));
    navPanel.append(prevBtn, nextBtn);
    document.body.appendChild(navPanel);

    scrollUpBtn = makeBtn('scroll-jumper', ICONS.top, 'Back to Top', scrollToTop, 'scroll-to-top');
    document.body.appendChild(scrollUpBtn);
  }

  function delay(fn, ms) {
    const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
  }

  function refreshAll(forceScroll = false) {
    if (!alive(navPanel) || !alive(prevBtn) || !alive(nextBtn) || !alive(scrollUpBtn)) createUI();
    const anchors = findPromptAnchors();
    const container = resolveScrollContainer(anchors, forceScroll);
    updateButtonStates(null, anchors, container);
    schedulePosition();
  }

  function checkRoute() {
    if (location.href === currentUrl) return false;
    currentUrl = location.href;
    timers.forEach(clearTimeout); timers.clear();
    clearIdle(); clearJump(); hideTopBtn(); setScrollContainer(null);
    refreshAll(true);
    [200, 600, 1200].forEach(ms => delay(() => refreshAll(true), ms));
    return true;
  }

  function onMutations() {
    if (checkRoute() || mutTimer) return;
    mutTimer = setTimeout(() => { mutTimer = null; refreshAll(false); }, 120);
  }

  function onClick(e) {
    if (!(e.target instanceof Element) || e.target.closest('#gemini-nav-pilot-panel, #scroll-to-top')) return;
    if (e.target.closest('nav, aside, mat-sidenav, bard-sidenav, button, a')) {
      followTransition();
      delay(checkRoute, 100);
    }
  }

  function onTransition(e) {
    if (e.target instanceof Element && e.target !== navPanel && e.target !== scrollUpBtn &&
      ['width', 'height', 'margin-left', 'padding-left', 'transform'].includes(e.propertyName)) {
      followTransition();
    }
  }

  function onKeyInterrupt(e) {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) clearJump();
  }

  const onPageHide = () => cleanup(false);
  const onPageShow = e => { if (e.persisted && !initialized) init(); };

  function init() {
    if (initialized) return;
    initialized = true;
    currentUrl = location.href;
    createUI();
    updatePanelPosition();
    refreshAll(true);
    [300, 900].forEach(ms => delay(() => refreshAll(true), ms));

    mutObs = new MutationObserver(onMutations);
    mutObs.observe(document.body, { childList: true, subtree: true });

    window.addEventListener('scroll', onScrollEvent, { capture: true, passive: true });
    window.addEventListener('resize', schedulePosition, { passive: true });
    window.addEventListener('popstate', checkRoute);
    window.addEventListener('hashchange', checkRoute);
    window.addEventListener('wheel', clearJump, { capture: true, passive: true });
    window.addEventListener('touchstart', clearJump, { capture: true, passive: true });
    window.addEventListener('keydown', onKeyInterrupt, { capture: true, passive: true });
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);

    document.addEventListener('input', schedulePosition, { capture: true, passive: true });
    document.addEventListener('click', onClick, { capture: true, passive: true });
    document.addEventListener('transitionrun', onTransition, { capture: true, passive: true });
    document.addEventListener('transitionend', onTransition, { capture: true, passive: true });

    healthTimer = setInterval(() => { if (!checkRoute()) refreshAll(false); }, 5000);
  }

  function cleanup(permanent = false) {
    if (!initialized) { if (permanent) window.removeEventListener('pageshow', onPageShow); return; }
    initialized = false;
    mutObs?.disconnect(); mutObs = null;
    resizeObs?.disconnect(); resizeObs = null; observedInput = null;
    clearIdle(); timers.forEach(clearTimeout); timers.clear();
    clearTimeout(settleTimer); settleTimer = null;
    clearTimeout(mutTimer); mutTimer = null;
    clearInterval(healthTimer); healthTimer = null;
    if (posRaf !== null) { cancelAnimationFrame(posRaf); posRaf = null; }
    if (scrollRaf !== null) { cancelAnimationFrame(scrollRaf); scrollRaf = null; }
    if (transRaf !== null) { cancelAnimationFrame(transRaf); transRaf = null; }
    setScrollContainer(null); isScrollingToTop = false;

    window.removeEventListener('scroll', onScrollEvent, { capture: true });
    window.removeEventListener('resize', schedulePosition);
    window.removeEventListener('popstate', checkRoute);
    window.removeEventListener('hashchange', checkRoute);
    window.removeEventListener('wheel', clearJump, { capture: true });
    window.removeEventListener('touchstart', clearJump, { capture: true });
    window.removeEventListener('keydown', onKeyInterrupt, { capture: true });
    window.removeEventListener('pagehide', onPageHide);
    if (permanent) window.removeEventListener('pageshow', onPageShow);

    document.removeEventListener('input', schedulePosition, { capture: true });
    document.removeEventListener('click', onClick, { capture: true });
    document.removeEventListener('transitionrun', onTransition, { capture: true });
    document.removeEventListener('transitionend', onTransition, { capture: true });
  }

  window.__geminiNavPilotCleanup = cleanup;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
