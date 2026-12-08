// IUSI WebApp — Qishki qor effekti (yengil va silliq versiya)
// O'chirish uchun ushbu faylni o'chirish kifoya — asosiy tizimga ta'sir qilmaydi.
(function () {
  if (window.__iusiSnowLoaded) return;
  window.__iusiSnowLoaded = true;

  const canvas = document.createElement('canvas');
  canvas.id = 'iusi-snow-canvas';
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9999;';
  document.body.appendChild(canvas);

  const ctx = canvas.getContext('2d', { alpha: true });
  let W = (canvas.width = window.innerWidth);
  let H = (canvas.height = window.innerHeight);

  const TARGET_SELECTOR = 'button, .tab, .fbtn, .shift-btn, .day-btn, .btn';
  const caps = new Map();
  const flakes = [];
  const fallingCaps = [];
  let cachedTargets = [];
  let targetsDirty = true;

  const MAX_FLAKES = 26;
  for (let i = 0; i < MAX_FLAKES; i++) {
    flakes.push(createFlake(Math.random() * H));
  }

  function createFlake(yStart = -10) {
    return {
      x: Math.random() * W,
      y: yStart,
      r: 1.5 + Math.random() * 2.2,
      vy: 0.55 + Math.random() * 0.75,
      vx: -0.2 + Math.random() * 0.4,
      alpha: 0.45 + Math.random() * 0.4,
      sway: Math.random() * Math.PI * 2
    };
  }

  function refreshTargets() {
    targetsDirty = false;
    const list = [];
    const els = document.querySelectorAll(TARGET_SELECTOR);
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const rect = el.getBoundingClientRect();
      if (rect.width > 16 && rect.height > 12 && rect.bottom > 0 && rect.top < H) {
        list.push({ el, left: rect.left, right: rect.right, top: rect.top, width: rect.width });
      }
    }
    cachedTargets = list;
  }

  let scrollTicking = false;
  function markDirty() {
    if (scrollTicking) return;
    scrollTicking = true;
    requestAnimationFrame(() => {
      scrollTicking = false;
      targetsDirty = true;
    });
  }

  window.addEventListener('resize', () => {
    W = canvas.width = window.innerWidth;
    H = canvas.height = window.innerHeight;
    targetsDirty = true;
  }, { passive: true });

  window.addEventListener('scroll', markDirty, { passive: true, capture: true });

  function shedAllSnow() {
    for (let i = 0; i < cachedTargets.length; i++) {
      const t = cachedTargets[i];
      const cap = caps.get(t.el);
      if (!cap || cap.level <= 0.25) continue;
      const count = Math.min(8, Math.ceil(cap.level * 2));
      for (let j = 0; j < count; j++) {
        fallingCaps.push({
          x: t.left + Math.random() * t.width,
          y: t.top + 1,
          r: 1.5 + Math.random() * 1.8,
          vx: -1 + Math.random() * 2,
          vy: 1.2 + Math.random() * 2,
          alpha: 0.85
        });
      }
      cap.level = 0;
    }
    setTimeout(() => { targetsDirty = true; }, 60);
  }

  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest(TARGET_SELECTOR)) {
      shedAllSnow();
    }
  }, true);

  function tick() {
    if (targetsDirty) refreshTargets();
    ctx.clearRect(0, 0, W, H);

    // Tugmalar ustida yig'ilgan qor qatlami
    ctx.fillStyle = 'rgba(255, 255, 255, 0.86)';
    for (let i = 0; i < cachedTargets.length; i++) {
      const t = cachedTargets[i];
      const cap = caps.get(t.el);
      if (cap && cap.level > 0.2) {
        const h = Math.min(4, cap.level);
        ctx.fillRect(t.left + 4, t.top - h * 0.4, Math.max(0, t.width - 8), h);
      }
    }

    // Yog'ayotgan qor parchalari
    for (let i = 0; i < flakes.length; i++) {
      const f = flakes[i];
      f.sway += 0.02;
      f.x += f.vx + Math.sin(f.sway) * 0.22;
      f.y += f.vy;

      let landed = false;
      for (let j = 0; j < cachedTargets.length; j++) {
        const t = cachedTargets[j];
        if (f.x >= t.left + 2 && f.x <= t.right - 2 && f.y >= t.top - 2 && f.y <= t.top + 3) {
          const cap = caps.get(t.el) || { level: 0 };
          if (cap.level < 4) cap.level += 0.16;
          caps.set(t.el, cap);
          landed = true;
          break;
        }
      }

      if (landed || f.y > H + 10) {
        flakes[i] = createFlake(-8);
        continue;
      }
      if (f.x < -10) f.x = W + 8;
      if (f.x > W + 10) f.x = -8;

      ctx.fillStyle = `rgba(255, 255, 255, ${f.alpha})`;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // To'kilayotgan qor zarralari
    for (let i = fallingCaps.length - 1; i >= 0; i--) {
      const p = fallingCaps[i];
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.08;
      p.alpha -= 0.022;
      if (p.alpha <= 0 || p.y > H + 10) {
        fallingCaps.splice(i, 1);
        continue;
      }
      ctx.fillStyle = `rgba(255, 255, 255, ${p.alpha})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
})();
