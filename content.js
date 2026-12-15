// 清爽去广告 - 内容脚本
// 作用：自动隐藏广告位 + 给弹窗里的“选取广告元素”功能提供点击拾取。
(() => {
  'use strict';

  // 同一页面重复注入时（例如扩展刚更新、弹窗自动补注入），避免重复注册逻辑
  if (globalThis.__cleanAdBlockerContentScriptLoaded) return;
  globalThis.__cleanAdBlockerContentScriptLoaded = true;

  const isTopFrame = window.top === window;
  const STYLE_ID = '__clean_ad_blocker_style__';
  const BANNER_ID = '__clean_ad_blocker_banner__';
  const TOAST_ID = '__clean_ad_blocker_toast__';
  const OVERLAY_ID = '__clean_ad_blocker_overlay__';
  const CONFIRM_ID = '__clean_ad_blocker_confirm__';
  const MARQUEE_ID = '__clean_ad_blocker_marquee__';
  const LONG_PRESS_MS = 450;
  const MAX_MARQUEE_ELEMENTS = 40;

  // 常见的广告位标记，直接隐藏。这里刻意写得比较保守，避免误伤正常内容。
  const BASE_CSS = `
    .adsbygoogle,
    ins.adsbygoogle,
    iframe[id^="google_ads_iframe"],
    iframe[src*="doubleclick.net"],
    iframe[src*="googlesyndication.com"],
    iframe[src*="amazon-adsystem.com"],
    [id^="google_ads_iframe"],
    [class*="ad-banner"],
    [id*="ad-banner"],
    [class*="advert-banner"],
    [class*="advert-container"],
    [class*="ad-slot"],
    [id*="ad-slot"],
    [class*="sponsored-ad"],
    .ad-placeholder {
      display: none !important;
    }
  `;

  let enabled = true;
  let customRules = {};
  let styleEl = null;
  let picking = false;
  let hoverEl = null;
  let hoverSaved = null;
  let pendingEls = [];
  let pendingMode = 'click';
  let confirmEl = null;
  let longPressTimer = null;
  let pressStart = null;
  let lastPointer = { x: 0, y: 0 };
  let marqueeActive = false;
  let marqueeEl = null;
  let marqueeRect = null;
  let suppressNextClick = false;

  // 把 www.example.com 和 example.com 当成同一个网站
  function siteKey(hostname) {
    return hostname.replace(/^www\./i, '');
  }

  function escapeCss(text) {
    if (window.CSS && CSS.escape) return CSS.escape(text);
    return String(text).replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch);
  }

  function setImportant(el, styles) {
    for (const [prop, value] of Object.entries(styles)) {
      // 允许传 camelCase（如 zIndex）或 CSS 写法（如 z-index）
      const cssProp = prop.replace(/[A-Z]/g, (char) => '-' + char.toLowerCase());
      el.style.setProperty(cssProp, value, 'important');
    }
  }

  // ---------- 样式注入 ----------

  function selectorsForCurrentSite() {
    const key = siteKey(location.hostname);
    return Array.isArray(customRules[key]) ? customRules[key] : [];
  }

  function buildCss() {
    if (!enabled) return '';
    const customCss = selectorsForCurrentSite()
      .map((selector) => `${selector} { display: none !important; }`)
      .join('\n');
    return `${BASE_CSS}\n${customCss}`;
  }

  function attachStyle() {
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = STYLE_ID;
    }
    const parent = document.head || document.documentElement;
    if (parent && !styleEl.isConnected) {
      parent.appendChild(styleEl);
    }
  }

  function applyRules() {
    attachStyle();
    if (styleEl) styleEl.textContent = buildCss();
  }

  function readState(callback) {
    chrome.storage.local.get({ enabled: true, customRules: {} }, (data) => {
      enabled = data.enabled !== false;
      customRules = data.customRules || {};
      applyRules();
      if (callback) callback();
    });
  }

  // ---------- 提示条 / 提示气泡 ----------

  function showToast(text, duration = 2400) {
    const old = document.getElementById(TOAST_ID);
    if (old) old.remove();

    const toast = document.createElement('x-adfree-toast');
    toast.id = TOAST_ID;
    toast.textContent = text;
    setImportant(toast, {
      position: 'fixed',
      left: '50%',
      bottom: '24px',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      padding: '10px 18px',
      borderRadius: '10px',
      background: '#111827',
      color: '#ffffff',
      fontSize: '14px',
      lineHeight: '1.5',
      fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28)',
      pointerEvents: 'none',
      whiteSpace: 'nowrap'
    });

    const root = document.documentElement || document.body;
    if (root) root.appendChild(toast);
    setTimeout(() => toast.remove(), duration);
  }

  // 隐藏成功后带“撤销”按钮的提示，误点大范围时能立刻恢复
  function showUndoToast(text, onUndo, duration = 10000) {
    const old = document.getElementById(TOAST_ID);
    if (old) old.remove();

    const toast = document.createElement('x-adfree-toast');
    toast.id = TOAST_ID;
    setImportant(toast, {
      position: 'fixed',
      left: '50%',
      bottom: '24px',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      display: 'flex',
      alignItems: 'center',
      gap: '12px',
      maxWidth: 'min(92vw, 560px)',
      padding: '10px 16px',
      borderRadius: '10px',
      background: '#111827',
      color: '#ffffff',
      fontSize: '14px',
      lineHeight: '1.5',
      fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28)',
      pointerEvents: 'auto',
      boxSizing: 'border-box'
    });

    const label = document.createElement('span');
    label.textContent = text;

    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.textContent = '撤销';
    setImportant(undoBtn, {
      flexShrink: '0',
      padding: '4px 12px',
      border: 'none',
      borderRadius: '6px',
      background: '#f59e0b',
      color: '#111827',
      fontSize: '13px',
      fontWeight: '600',
      fontFamily: 'inherit',
      cursor: 'pointer',
      pointerEvents: 'auto'
    });

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      toast.remove();
    };
    undoBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      close();
      onUndo();
    });

    toast.appendChild(label);
    toast.appendChild(undoBtn);
    const root = document.documentElement || document.body;
    if (root) root.appendChild(toast);
    setTimeout(close, duration);
  }

  function showBanner(text = '把鼠标移到广告上：红框会标出将要隐藏的区域 · 按 Esc 取消') {
    const old = document.getElementById(BANNER_ID);
    if (old) old.remove();

    const banner = document.createElement('x-adfree-banner');
    banner.id = BANNER_ID;
    banner.textContent = text;
    setImportant(banner, {
      position: 'fixed',
      top: '0',
      left: '0',
      right: '0',
      zIndex: '2147483647',
      padding: '10px 16px',
      background: '#111827',
      color: '#ffffff',
      fontSize: '14px',
      lineHeight: '1.6',
      fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
      textAlign: 'center',
      pointerEvents: 'none',
      boxShadow: '0 4px 16px rgba(0, 0, 0, 0.3)',
      boxSizing: 'border-box'
    });

    const root = document.documentElement || document.body;
    if (root) root.appendChild(banner);
  }

  function getPickInfo(el) {
    const rect = el.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1;
    const viewportHeight = window.innerHeight || 1;
    const ratio = (Math.max(0, rect.width) * Math.max(0, rect.height)) / (viewportWidth * viewportHeight);
    const rawText = (el.innerText || el.getAttribute('alt') || el.getAttribute('title') || '')
      .replace(/\s+/g, ' ')
      .trim();
    const preview = rawText
      ? `“${rawText.slice(0, 28)}${rawText.length > 28 ? '…' : ''}”`
      : '';
    return {
      tag: el.tagName.toLowerCase(),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      ratio,
      preview
    };
  }

  function makeRuleLabel(el) {
    const info = getPickInfo(el);
    const size = `${info.width}×${info.height}`;
    return `${info.tag.toUpperCase()} ${size}${info.preview ? ` ${info.preview}` : ''}`;
  }

  function getGroupInfo(els) {
    const viewportWidth = window.innerWidth || 1;
    const viewportHeight = window.innerHeight || 1;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    const tags = [];
    const textParts = [];

    for (const el of els) {
      const rect = el.getBoundingClientRect();
      left = Math.min(left, rect.left);
      top = Math.min(top, rect.top);
      right = Math.max(right, rect.right);
      bottom = Math.max(bottom, rect.bottom);

      const tag = el.tagName.toLowerCase();
      if (!tags.includes(tag)) tags.push(tag);

      const rawText = (el.innerText || el.getAttribute('alt') || el.getAttribute('title') || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (rawText) textParts.push(rawText);
    }

    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);
    const rawText = textParts.join(' ').trim();
    return {
      count: els.length,
      width: Math.round(width),
      height: Math.round(height),
      ratio: (width * height) / (viewportWidth * viewportHeight),
      tags: tags.slice(0, 4),
      extraTags: Math.max(0, tags.length - 4),
      preview: rawText
        ? `“${rawText.slice(0, 28)}${rawText.length > 28 ? '…' : ''}”`
        : ''
    };
  }

  function updateHoverHint(el) {
    const banner = document.getElementById(BANNER_ID);
    if (!banner) return;
    if (!el) {
      banner.textContent = '请把鼠标移到广告本身上（红框只会框住将要隐藏的部分）· 按 Esc 取消';
      return;
    }
    const info = getPickInfo(el);
    const percent = Math.round(Math.min(1, info.ratio) * 100);
    const warning = info.ratio >= 0.4 ? ' · ⚠️ 红框范围很大，可能包含正文，别点！' : '';
    banner.textContent = `将要隐藏：<${info.tag}> ${info.width}×${info.height}，约占页面 ${percent}%${warning} · 点击后还要确认 · Esc 取消`;
  }

  function makeConfirmButton(label, styles, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    setImportant(button, styles);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  function removeConfirmPanel() {
    const panel = confirmEl || document.getElementById(CONFIRM_ID);
    if (panel) panel.remove();
    confirmEl = null;
  }

  function showConfirmPanel() {
    removeConfirmPanel();
    if (pendingEls.length === 0) return;

    const single = pendingEls.length === 1;
    let big;
    let detail;

    if (single) {
      const info = getPickInfo(pendingEls[0]);
      const percent = Math.round(Math.min(1, info.ratio) * 100);
      big = info.ratio >= 0.4;
      detail = `将隐藏：<${info.tag}> ${info.width} × ${info.height}（约占页面 ${percent}%）${info.preview ? ` · ${info.preview}` : ''}`;
    } else {
      const group = getGroupInfo(pendingEls);
      const percent = Math.round(Math.min(1, group.ratio) * 100);
      big = group.ratio >= 0.4 || group.count >= 20;
      const tagText = group.tags.map((tag) => `<${tag}>`).join('、') +
        (group.extraTags > 0 ? ` 等 ${group.tags.length + group.extraTags} 种` : '');
      detail = `框内将隐藏 ${group.count} 个区域，合计约占页面 ${percent}%（${tagText}）${group.preview ? ` · ${group.preview}` : ''}`;
    }

    const retryLabel = pendingMode === 'marquee' ? '重新框选' : '重新选择';

    const panel = document.createElement('x-adfree-confirm');
    panel.id = CONFIRM_ID;
    setImportant(panel, {
      position: 'fixed',
      left: '50%',
      bottom: '24px',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
      width: 'min(92vw, 620px)',
      padding: '14px 16px',
      borderRadius: '12px',
      background: big ? '#7f1d1d' : '#111827',
      color: '#ffffff',
      fontSize: '13px',
      lineHeight: '1.6',
      fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
      boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)',
      pointerEvents: 'auto',
      boxSizing: 'border-box',
      textAlign: 'left'
    });

    const message = document.createElement('x-adfree-confirm-message');
    message.textContent = big
      ? `⚠️ ${detail}。这个范围很大，可能包含正文或评论，建议点“${retryLabel}”。`
      : detail;
    setImportant(message, {
      display: 'block',
      whiteSpace: 'normal',
      wordBreak: 'break-word'
    });

    const row = document.createElement('x-adfree-confirm-row');
    setImportant(row, {
      display: 'flex',
      flexWrap: 'wrap',
      gap: '8px',
      justifyContent: 'flex-end'
    });

    const baseButton = {
      borderRadius: '8px',
      padding: '7px 14px',
      border: 'none',
      fontSize: '13px',
      fontWeight: '600',
      fontFamily: 'inherit',
      cursor: 'pointer',
      pointerEvents: 'auto'
    };

    const cancelButton = makeConfirmButton(
      '取消',
      { ...baseButton, background: 'transparent', color: '#d1d5db', fontWeight: '500' },
      () => {
        stopPicker();
        showToast('已取消选取');
      }
    );
    const retryButton = makeConfirmButton(
      retryLabel,
      { ...baseButton, background: '#374151', color: '#ffffff' },
      resumePicking
    );
    const confirmButton = makeConfirmButton(
      big ? '仍然隐藏' : '确认隐藏',
      {
        ...baseButton,
        background: big ? '#f59e0b' : '#10b981',
        color: big ? '#111827' : '#ffffff'
      },
      () => confirmAndSave()
    );

    row.appendChild(cancelButton);
    row.appendChild(retryButton);
    row.appendChild(confirmButton);
    panel.appendChild(message);
    panel.appendChild(row);

    const root = document.documentElement || document.body;
    if (root) root.appendChild(panel);
    confirmEl = panel;
  }

  // ---------- 高亮鼠标指向的元素 ----------

  function clearHover() {
    if (hoverEl && hoverSaved) {
      for (const prop of ['outline', 'outline-offset']) {
        const saved = hoverSaved[prop];
        if (saved && saved.value) {
          hoverEl.style.setProperty(prop, saved.value, saved.priority);
        } else {
          hoverEl.style.removeProperty(prop);
        }
      }
    }
    hoverEl = null;
    hoverSaved = null;
  }

  function setHover(el) {
    if (hoverEl === el) return;
    clearHover();
    if (!el || el.nodeType !== 1) return;

    hoverEl = el;
    hoverSaved = {};
    for (const prop of ['outline', 'outline-offset']) {
      hoverSaved[prop] = {
        value: el.style.getPropertyValue(prop),
        priority: el.style.getPropertyPriority(prop)
      };
    }
    el.style.setProperty('outline', '3px solid #ff3b30', 'important');
    el.style.setProperty('outline-offset', '2px', 'important');
  }

  // ---------- 为选中的元素生成 CSS 选择器 ----------

  function isUnique(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch (_error) {
      return false;
    }
  }

  function generateSelector(el) {
    if (!el || el.nodeType !== 1) return '';

    if (el.id) {
      const idSelector = `#${escapeCss(el.id)}`;
      if (isUnique(idSelector)) return idSelector;
    }

    const tag = el.tagName.toLowerCase();
    const classes = Array.from(el.classList).filter(
      (name) =>
        /^[A-Za-z_-][\w-]*$/.test(name) &&
        !/^(active|selected|hover|focus|open|show|hidden|visible)$/i.test(name)
    );

    for (const cls of classes) {
      const selector = `${tag}.${escapeCss(cls)}`;
      if (isUnique(selector)) return selector;
    }

    if (classes.length >= 2) {
      const selector = `${tag}.${classes.slice(0, 2).map(escapeCss).join('.')}`;
      if (isUnique(selector)) return selector;
    }

    // 兜底：从元素往上，一层层拼出 nth-of-type 路径
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node.id) {
        const idSelector = `#${escapeCss(node.id)}`;
        if (isUnique(idSelector)) {
          parts.unshift(idSelector);
          break;
        }
      }

      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter(
          (child) => child.tagName === node.tagName
        );
        if (sameTagSiblings.length > 1) {
          part += `:nth-of-type(${sameTagSiblings.indexOf(node) + 1})`;
        }
      }

      parts.unshift(part);
      if (node === document.body) break;
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  // 找出“完全落在框内”的最外层元素，嵌套的子元素会合并进外层，避免保存一大堆重复规则
  function collectElementsInRect(rect) {
    if (!document.body) return [];

    const tolerance = 2;
    const contained = [];

    for (const el of document.body.querySelectorAll('*')) {
      if (el.id && el.id.startsWith('__clean_ad_blocker_')) continue;

      const tag = el.tagName;
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|META|LINK|BR|WBR|HEAD)$/i.test(tag)) continue;

      let style;
      try {
        style = window.getComputedStyle(el);
      } catch (_error) {
        continue;
      }
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.opacity === '0'
      ) {
        continue;
      }

      const elementRect = el.getBoundingClientRect();
      if (elementRect.width < 2 || elementRect.height < 2) continue;
      if (
        elementRect.bottom < 0 ||
        elementRect.top > window.innerHeight ||
        elementRect.right < 0 ||
        elementRect.left > window.innerWidth
      ) {
        continue;
      }

      const inside =
        elementRect.left >= rect.left - tolerance &&
        elementRect.top >= rect.top - tolerance &&
        elementRect.right <= rect.right + tolerance &&
        elementRect.bottom <= rect.bottom + tolerance;
      if (!inside) continue;

      contained.push(el);
    }

    if (contained.length === 0) return [];

    const containedSet = new Set(contained);
    const outermost = [];
    for (const el of contained) {
      let ancestor = el.parentElement;
      let isNested = false;
      while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
        if (containedSet.has(ancestor)) {
          isNested = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (!isNested) outermost.push(el);
    }
    return outermost;
  }

  // ---------- 拾取模式 ----------

  // 用一个透明遮罩盖住整个页面：这样点广告时不会误触广告链接，
  // 同时也能选中 iframe 本身（把整个广告框隐藏掉）。
  function addPickerOverlay() {
    const overlay = document.createElement('x-adfree-overlay');
    overlay.id = OVERLAY_ID;
    setImportant(overlay, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483646',
      display: 'block',
      background: 'transparent',
      cursor: 'crosshair',
      userSelect: 'none',
      webkitUserSelect: 'none'
    });
    const root = document.documentElement || document.body;
    if (root) root.appendChild(overlay);
  }

  function removePickerOverlay() {
    const overlay = document.getElementById(OVERLAY_ID);
    if (overlay) overlay.remove();
  }

  function elementUnderPoint(x, y) {
    const stack = document.elementsFromPoint(x, y);
    for (const el of stack) {
      if (
        el.id === OVERLAY_ID ||
        el.id === BANNER_ID ||
        el.id === TOAST_ID ||
        el.id === CONFIRM_ID ||
        el.id === MARQUEE_ID
      ) {
        continue;
      }
      return el;
    }
    return null;
  }

  function clearLongPressTimer() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }

  function updateMarquee(x, y) {
    if (!marqueeActive || !pressStart || !marqueeEl) return;

    const left = Math.max(0, Math.min(pressStart.x, x));
    const top = Math.max(0, Math.min(pressStart.y, y));
    const right = Math.min(window.innerWidth, Math.max(pressStart.x, x));
    const bottom = Math.min(window.innerHeight, Math.max(pressStart.y, y));
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);

    marqueeRect = { left, top, right, bottom, width, height };
    setImportant(marqueeEl, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`
    });

    const banner = document.getElementById(BANNER_ID);
    if (banner) {
      banner.textContent = width < 2 && height < 2
        ? '红色框已激活：按住并拖动鼠标框住广告，松开完成 · Esc 取消'
        : `框选中：${Math.round(width)} × ${Math.round(height)} · 松开鼠标完成，松开后还会让你确认 · Esc 取消`;
    }
  }

  function beginMarquee() {
    longPressTimer = null;
    if (!picking || confirmEl || !pressStart) return;

    const overlay = document.getElementById(OVERLAY_ID);
    if (!overlay) return;

    marqueeActive = true;
    setHover(null);
    marqueeEl = document.createElement('x-adfree-marquee');
    marqueeEl.id = MARQUEE_ID;
    setImportant(marqueeEl, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '0',
      height: '0',
      display: 'block',
      zIndex: '1',
      border: '2px dashed #ef4444',
      borderRadius: '4px',
      background: 'rgba(239, 68, 68, 0.12)',
      boxSizing: 'border-box',
      pointerEvents: 'none'
    });
    overlay.appendChild(marqueeEl);
    updateMarquee(lastPointer.x, lastPointer.y);
  }

  function removeMarqueeVisual() {
    if (marqueeEl) {
      marqueeEl.remove();
      marqueeEl = null;
    }
    marqueeRect = null;
    marqueeActive = false;
  }

  function onMouseDown(event) {
    if (!picking || confirmEl) return;
    if (event.button !== 0) return;
    if (!event.target || event.target.id !== OVERLAY_ID) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    clearLongPressTimer();
    pressStart = { x: event.clientX, y: event.clientY };
    lastPointer = { x: event.clientX, y: event.clientY };
    const banner = document.getElementById(BANNER_ID);
    if (banner) {
      banner.textContent = '按住鼠标拖动，约半秒后出现红色框选框；松开完成 · Esc 取消';
    }
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      beginMarquee();
    }, LONG_PRESS_MS);
  }

  function onMouseUp(event) {
    if (!picking || confirmEl) return;
    if (event.button !== 0) return;
    clearLongPressTimer();

    if (!marqueeActive) {
      pressStart = null;
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    updateMarquee(event.clientX, event.clientY);
    const rect = marqueeRect ? { ...marqueeRect } : null;
    marqueeActive = false;
    pressStart = null;

    // 松手后浏览器还会补发一次 click，这里忽略掉，避免又选中鼠标下的元素
    suppressNextClick = true;
    setTimeout(() => {
      suppressNextClick = false;
    }, 350);

    if (!rect || rect.width < 8 || rect.height < 8) {
      removeMarqueeVisual();
      showBanner();
      showToast('请按住约半秒后拖动鼠标，框住广告再松手');
      return;
    }

    const elements = collectElementsInRect(rect);
    if (elements.length === 0) {
      removeMarqueeVisual();
      showBanner();
      showToast('框内没有找到可隐藏的内容，请重新框选');
      return;
    }

    if (elements.length > MAX_MARQUEE_ELEMENTS) {
      removeMarqueeVisual();
      showBanner();
      showToast(`框里元素太多（${elements.length} 个），请把框画小一点`);
      return;
    }

    pendingEls = elements;
    pendingMode = 'marquee';
    showBanner('已框选区域，请在下方确认；选错了就点“重新框选” · Esc 取消');
    showConfirmPanel();
  }

  function onMouseMove(event) {
    if (!picking) return;
    lastPointer = { x: event.clientX, y: event.clientY };

    if (marqueeActive) {
      updateMarquee(event.clientX, event.clientY);
      return;
    }
    if (confirmEl || pressStart) return;

    const target = elementUnderPoint(event.clientX, event.clientY);
    const next = !target || target === document.documentElement || target === document.body
      ? null
      : target;
    if (next === hoverEl) return;
    setHover(next);
    updateHoverHint(next);
  }

  function onClick(event) {
    if (!picking) return;

    // 框选松手后浏览器补发的 click 必须最先拦掉，否则可能误点到刚出现的确认按钮
    if (suppressNextClick) {
      suppressNextClick = false;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      return;
    }

    // 确认面板里的按钮不拦截，让按钮自己的点击事件生效
    if (confirmEl && confirmEl.contains(event.target)) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    // 等待确认时，点页面其他地方不改变已选中的元素
    if (confirmEl) return;

    const el = elementUnderPoint(event.clientX, event.clientY) || hoverEl;
    if (!el) return;

    if (el === document.documentElement || el === document.body) {
      showToast('不能屏蔽整个页面，请点击广告本身');
      return;
    }

    setHover(el);
    pendingEls = [el];
    pendingMode = 'click';
    showBanner('已选中一个区域，请在下方确认；选错了就点“重新选择” · Esc 取消');
    showConfirmPanel();
  }

  function onContextMenu(event) {
    if (!picking) return;
    event.preventDefault();
    event.stopPropagation();
    stopPicker();
    showToast('已取消选取');
  }

  function onKeyDown(event) {
    if (!picking || event.key !== 'Escape') return;
    event.preventDefault();
    stopPicker();
    showToast('已取消选取');
  }

  function startPicker() {
    if (picking) return;
    picking = true;
    suppressNextClick = false;
    clearLongPressTimer();
    pressStart = null;
    marqueeActive = false;
    marqueeRect = null;
    marqueeEl = null;
    pendingEls = [];
    pendingMode = 'click';

    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('contextmenu', onContextMenu, true);
    addPickerOverlay();
    showBanner();
  }

  function stopPicker() {
    clearLongPressTimer();
    pressStart = null;
    marqueeActive = false;
    if (marqueeEl) {
      marqueeEl.remove();
      marqueeEl = null;
    }
    marqueeRect = null;
    pendingEls = [];
    pendingMode = 'click';
    removeConfirmPanel();
    clearHover();
    const banner = document.getElementById(BANNER_ID);
    if (banner) banner.remove();
    removePickerOverlay();

    if (!picking) return;
    picking = false;
    document.removeEventListener('mousedown', onMouseDown, true);
    document.removeEventListener('mouseup', onMouseUp, true);
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('contextmenu', onContextMenu, true);
  }

  function resumePicking() {
    clearLongPressTimer();
    pressStart = null;
    removeMarqueeVisual();
    pendingEls = [];
    pendingMode = 'click';
    removeConfirmPanel();
    clearHover();
    showBanner();
  }

  async function confirmAndSave() {
    const els = pendingEls.slice();
    if (els.length === 0) return;
    stopPicker();
    await saveElements(els);
  }

  async function saveElements(els) {
    const selectors = [];
    const labelsBySelector = new Map();
    for (const el of els) {
      const selector = generateSelector(el);
      if (selector && !selectors.includes(selector)) {
        selectors.push(selector);
        labelsBySelector.set(selector, makeRuleLabel(el));
      }
    }

    if (selectors.length === 0) {
      showToast('没找到可屏蔽的元素，请重试');
      return;
    }

    const key = siteKey(location.hostname);
    try {
      const data = await chrome.storage.local.get({ customRules: {}, ruleLabels: {} });
      const rules = data.customRules || {};
      const labels = data.ruleLabels || {};
      const list = Array.isArray(rules[key]) ? rules[key] : [];
      const added = selectors.filter((selector) => !list.includes(selector));

      if (added.length === 0) {
        showToast(els.length > 1 ? '框里的内容都已经隐藏过了' : '这个区域已经隐藏过了');
        return;
      }

      const siteLabels = labels[key] || {};
      for (const selector of added) {
        list.push(selector);
        siteLabels[selector] = labelsBySelector.get(selector) || selector;
      }
      labels[key] = siteLabels;
      rules[key] = list;

      await chrome.storage.local.set({ customRules: rules, ruleLabels: labels });
      customRules = rules;
      applyRules();

      showUndoToast(
        added.length > 1 ? `已隐藏 ${added.length} 个区域，选错可撤销` : '已隐藏，选错可撤销',
        () => undoRules(key, added)
      );
    } catch (error) {
      showToast('保存失败，请刷新网页后重试');
      console.error('[清爽去广告] 保存规则失败：', error);
    }
  }

  async function undoRules(key, selectors) {
    try {
      const data = await chrome.storage.local.get({ customRules: {}, ruleLabels: {} });
      const rules = data.customRules || {};
      const labels = data.ruleLabels || {};
      const list = Array.isArray(rules[key]) ? rules[key] : [];
      const next = list.filter((item) => !selectors.includes(item));

      if (next.length > 0) {
        rules[key] = next;
      } else {
        delete rules[key];
      }

      if (labels[key]) {
        for (const selector of selectors) delete labels[key][selector];
        if (Object.keys(labels[key]).length === 0) delete labels[key];
      }

      await chrome.storage.local.set({ customRules: rules, ruleLabels: labels });
      customRules = rules;
      applyRules();
      showToast('已撤销，页面恢复原样');
    } catch (error) {
      showToast('撤销失败，请点扩展图标手动移除规则');
      console.error('[清爽去广告] 撤销规则失败：', error);
    }
  }

  // ---------- 与扩展弹窗通信 ----------

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return;

    if (message.type === 'START_PICKER' && isTopFrame) {
      if (!enabled) {
        showToast('请先在扩展弹窗里打开“启用去广告”开关');
        sendResponse({ ok: false, reason: 'disabled' });
        return;
      }
      startPicker();
      sendResponse({ ok: true });
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    if (Object.prototype.hasOwnProperty.call(changes, 'enabled')) {
      enabled = changes.enabled.newValue !== false;
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'customRules')) {
      customRules = changes.customRules.newValue || {};
    }
    if (!enabled) stopPicker();
    applyRules();
  });

  // 初始化：读取开关和已保存的规则
  readState();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyRules, { once: true });
  }
})();
